import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import * as ExcelJS from 'exceljs';
import { PrismaService } from 'src/prisma/prisma.service';

type ServiceError = { status: number; message: string };

/** Tabla de referencia CIE-10 de SISPRO (Ministerio de Salud): la completa, unos 12.600 códigos */
const SISPRO_URL = 'https://web.sispro.gov.co/WebPublico/Consultas/ConsultarDetalleReferenciaBasica.aspx?Code=CIE10';
/** Fuente FHIR del IHCE: hoy publica solo un fragmento (unos 400 códigos) */
const IHCE_URL = 'https://vulcano.ihcecol.gov.co/CodeSystem-ICD10CO.json';
const SISPRO_PAGE_SIZE = '2000';
const SISPRO_MAX_PAGES = 20;
const GRID = 'ctl00$cntContenido$dpggrvTablaReferencia';

const decodeHtml = (text: string) =>
  text
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
const CODE = /^[A-Z]\d{2}[0-9A-Z]?$/;
const MAX_RESULTS = 50;

export const normalizeCode = (code: unknown) => String(code ?? '').toUpperCase().replace(/[\s.\-]/g, '');
/** Texto comparable: minúsculas y sin tildes */
export const normalizeText = (text: unknown) =>
  String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

interface Entry {
  code: string;
  description: string;
}

/**
 * Catálogo CIE-10: búsqueda por código o nombre para el registro de
 * incapacidades. Se importa de un archivo (Excel/CSV de SISPRO o JSON FHIR)
 * o de la fuente pública del IHCE.
 */
@Injectable()
export class Cie10Service implements OnApplicationBootstrap {
  private readonly logger = new Logger(Cie10Service.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /** Catálogo vacío (por ejemplo, en un despliegue nuevo): se carga de SISPRO en segundo plano */
  onApplicationBootstrap() {
    if (this.config.get<string>('CIE10_AUTO_IMPORT') === 'false') return;
    void this.prisma.cie10
      .count()
      .then(async (total) => {
        if (total > 0) return;
        const result = await this.importRemote('sispro');
        this.logger.log(`CIE-10 catalog loaded from SISPRO: ${JSON.stringify(result)}`);
      })
      .catch((error) => this.logger.warn(`CIE-10 catalog could not be loaded: ${error}`));
  }

  /** Coincidencias por código (prefijo) o por nombre (contiene), primero las de código */
  async search(term: string, limit = 20) {
    const text = normalizeText(term);
    if (text.length < 2) return [];
    const code = normalizeCode(term);
    const rows = await this.prisma.cie10.findMany({
      where: { OR: [{ code: { startsWith: code } }, { searchText: { contains: text } }] },
      select: { code: true, description: true },
      orderBy: { code: 'asc' },
      take: MAX_RESULTS,
    });
    return rows
      .sort((a, b) => Number(!a.code.startsWith(code)) - Number(!b.code.startsWith(code)))
      .slice(0, Math.min(Math.max(limit, 1), MAX_RESULTS));
  }

  /** Nombre de los códigos guardados (los que no están en el catálogo no se devuelven) */
  async byCodes(codes: string[]) {
    const list = [...new Set(codes.map(normalizeCode).filter((c) => CODE.test(c)))].slice(0, 100);
    if (!list.length) return [];
    return this.prisma.cie10.findMany({
      where: { code: { in: list } },
      select: { code: true, description: true },
      orderBy: { code: 'asc' },
    });
  }

  async count() {
    const [total, sources] = await Promise.all([
      this.prisma.cie10.count(),
      this.prisma.cie10.groupBy({ by: ['source'], _count: { _all: true } }),
    ]);
    return { total, sources: sources.map((s) => ({ source: s.source, codes: s._count._all })) };
  }

  async importRemote(source: 'sispro' | 'ihce' = 'sispro') {
    if (source === 'sispro') return this.importSispro();
    const url = this.config.get<string>('CIE10_IHCE_URL') || IHCE_URL;
    let data: unknown;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) return { status: 502, message: `CIE-10 source responded ${response.status}` } as ServiceError;
      data = await response.json();
    } catch (error) {
      return { status: 502, message: `CIE-10 source is unavailable: ${error}` } as ServiceError;
    }
    const entries = this.fromFhir(data);
    if (!entries.length) return { status: 422, message: 'The CIE-10 source has no codes' } as ServiceError;
    return this.save(entries, new URL(url).hostname);
  }

  async importFile(file: { buffer: Buffer; originalname: string }) {
    const name = file.originalname.toLowerCase();
    let entries: Entry[];
    try {
      if (name.endsWith('.json')) entries = this.fromFhir(JSON.parse(file.buffer.toString('utf-8')));
      else if (name.endsWith('.xlsx')) entries = await this.fromXlsx(file.buffer);
      else if (name.endsWith('.csv') || name.endsWith('.txt')) entries = this.fromCsv(file.buffer.toString('utf-8'));
      else return { status: 415, message: 'Unsupported file: send .xlsx, .csv or .json' } as ServiceError;
    } catch (error) {
      return { status: 422, message: `The file could not be read: ${error}` } as ServiceError;
    }
    if (!entries.length) {
      return { status: 422, message: 'No CIE-10 codes were found: the file needs a code column and a name/description column' } as ServiceError;
    }
    return this.save(entries, file.originalname);
  }

  /**
   * La consulta de SISPRO es una página ASP.NET: se abre, se pide la tabla de
   * 2.000 en 2.000 registros y se avanza con el botón "siguiente", reenviando
   * el estado de la página (__VIEWSTATE) y la cookie de sesión en cada paso.
   */
  private async importSispro() {
    const url = this.config.get<string>('CIE10_SISPRO_URL') || SISPRO_URL;
    let cookie = '';
    const request = async (form?: Record<string, string>) => {
      const response = await fetch(url, {
        method: form ? 'POST' : 'GET',
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        },
        body: form ? new URLSearchParams(form).toString() : undefined,
        signal: AbortSignal.timeout(90_000),
      });
      const setCookie = response.headers.getSetCookie?.() ?? [];
      if (setCookie.length) cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
      if (!response.ok) throw new Error(`SISPRO responded ${response.status}`);
      return response.text();
    };
    // Campos ocultos de la página (estado de ASP.NET) + filtros vacíos
    const formFrom = (html: string, target: string) => {
      const form: Record<string, string> = {};
      for (const m of html.matchAll(/<input[^>]*type="hidden"[^>]*>/g)) {
        const name = m[0].match(/name="([^"]*)"/)?.[1];
        if (name) form[name] = decodeHtml(m[0].match(/value="([^"]*)"/)?.[1] ?? '');
      }
      return {
        ...form,
        __EVENTTARGET: target,
        __EVENTARGUMENT: '',
        'ctl00$cntContenido$txtBuscarCodigo': '',
        'ctl00$cntContenido$txtBuscarNombre': '',
        'ctl00$cntContenido$TxtEmail': '',
        [`${GRID}$ddlPageSize`]: SISPRO_PAGE_SIZE,
      };
    };
    const rowsOf = (html: string) => {
      const table = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => m[1]);
      const header = table
        .map((r) => [...r.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((c) => normalizeText(decodeHtml(c[1]))))
        .find((h) => h.includes('codigo'));
      if (!header) return [];
      const codeCol = header.indexOf('codigo');
      const nameCol = header.indexOf('nombre');
      return table
        .map((r) => [...r.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => decodeHtml(c[1])))
        .filter((cells) => cells.length > Math.max(codeCol, nameCol))
        .map((cells) => ({ code: cells[codeCol], description: cells[nameCol] }));
    };

    const entries: Entry[] = [];
    let total = 0;
    try {
      let html = await request();
      html = await request(formFrom(html, `${GRID}$ddlPageSize`));
      total = Number(html.match(/class="lblRowCount">(\d+)/)?.[1] ?? 0);
      for (let page = 1; page <= SISPRO_MAX_PAGES; page++) {
        const rows = rowsOf(html);
        if (!rows.length) break;
        entries.push(...rows);
        if (entries.length >= total || !html.includes(`${GRID}$imgNext`)) break;
        html = await request(formFrom(html, `${GRID}$imgNext`));
      }
    } catch (error) {
      return { status: 502, message: `SISPRO is unavailable: ${error}` } as ServiceError;
    }
    if (!entries.length) return { status: 422, message: 'SISPRO returned no CIE-10 codes' } as ServiceError;
    if (total && entries.length < total) {
      return { status: 502, message: `SISPRO returned ${entries.length} of ${total} codes; try again later` } as ServiceError;
    }
    return this.save(entries, 'SISPRO');
  }

  /** CodeSystem (concept) o ValueSet (compose.include[].concept / expansion.contains) de FHIR */
  private fromFhir(data: any): Entry[] {
    const concepts: any[] = [
      ...(data?.concept ?? []),
      ...(data?.compose?.include ?? []).flatMap((i: any) => i.concept ?? []),
      ...(data?.expansion?.contains ?? []),
    ];
    const flat = (list: any[]): any[] => list.flatMap((c) => [c, ...flat(c.concept ?? [])]);
    return flat(concepts).map((c) => ({ code: c.code, description: c.display }));
  }

  private fromCsv(text: string): Entry[] {
    const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
    if (!lines.length) return [];
    const separator = [';', '\t', ','].find((s) => lines[0].includes(s)) ?? ',';
    const rows = lines.map((l) => l.split(separator).map((v) => v.trim().replace(/^"|"$/g, '')));
    return this.fromRows(rows);
  }

  private async fromXlsx(buffer: Buffer): Promise<Entry[]> {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as any);
    const sheet = workbook.worksheets[0];
    const rows: string[][] = [];
    sheet.eachRow((row) => {
      const values = row.values as unknown[];
      rows.push(values.slice(1).map((v: any) => String(v?.text ?? v?.result ?? v ?? '').trim()));
    });
    return this.fromRows(rows);
  }

  /** Busca la fila de encabezados con una columna de código y otra de nombre (SISPRO: Codigo, Nombre) */
  private fromRows(rows: string[][]): Entry[] {
    const headerIndex = rows.findIndex((r) => r.some((v) => /^c[oó]digo$|^code$/i.test(v)));
    if (headerIndex < 0) return [];
    const header = rows[headerIndex].map((v) => normalizeText(v));
    const codeCol = header.findIndex((h) => h === 'codigo' || h === 'code');
    const nameCol = ['nombre', 'descripcion', 'description', 'display'].map((n) => header.indexOf(n)).find((i) => i >= 0) ?? -1;
    if (codeCol < 0 || nameCol < 0) return [];
    return rows.slice(headerIndex + 1).map((r) => ({ code: r[codeCol], description: r[nameCol] }));
  }

  /** Inserta o actualiza por código; no usa secuencias, así que no deja huecos */
  private async save(raw: Entry[], source: string) {
    const byCode = new Map<string, string>();
    let skipped = 0;
    for (const { code, description } of raw) {
      const normalized = normalizeCode(code);
      const text = String(description ?? '').trim();
      if (!CODE.test(normalized) || !text) {
        skipped++;
        continue;
      }
      byCode.set(normalized, text);
    }
    const entries = [...byCode.entries()];
    const before = await this.prisma.cie10.count();
    for (let i = 0; i < entries.length; i += 1000) {
      const values = entries
        .slice(i, i + 1000)
        .map(([code, description]) => Prisma.sql`(${code}, ${description}, ${normalizeText(`${code} ${description}`)}, ${source}, NOW())`);
      await this.prisma.$executeRaw`
        INSERT INTO "Cie10" ("code", "description", "searchText", "source", "updateAt")
        VALUES ${Prisma.join(values)}
        ON CONFLICT ("code") DO UPDATE SET
          "description" = EXCLUDED."description",
          "searchText" = EXCLUDED."searchText",
          "source" = EXCLUDED."source",
          "updateAt" = NOW()`;
    }
    const total = await this.prisma.cie10.count();
    return { source, received: raw.length, imported: entries.length, created: total - before, skipped, total };
  }
}
