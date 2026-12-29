import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import {
  addColombianDays,
  addColombianMonths,
  formatColombianISODate,
  getColombianToday,
} from 'src/common/utils/dateColombia';
import { PrismaService } from 'src/prisma/prisma.service';
import { normalizeVesselName, rankSimilar } from './vessel-search';

type ServiceError = { status: number; message: string };

/** Consulta pública "Movimiento de naves de tráfico internacional" de DIMAR (SITMAR) */
const DIMAR_URL = 'https://sitmar.dimar.mil.co/sitmarapi/api/zona-consultas-descargas/mov-naves/obtener';
/** Se consulta por trimestres: unos 2.600 movimientos y 4 segundos cada uno */
const CHUNK_MONTHS = 3;
const INITIAL_MONTHS = 36;
export const MAX_IMPORT_MONTHS = 60;
/** Los avisos de arribo se publican con días de anticipación */
const DAYS_AHEAD = 60;
const DAILY_DAYS_BACK = 15;
/** Yates y veleros: no son operación portuaria y llenarían la lista */
const EXCLUDED_TYPES = new Set(['RECREO']);
const MAX_RESULTS = 50;

const SELECT = { omi: true, name: true, vesselType: true, flag: true, lastEta: true, searchText: true } as const;

interface DimarMovement {
  Omi: string | null;
  NombreNave: string | null;
  Bandera: string | null;
  TipoBuqueAndino: string | null;
  /** dd/MM/yyyy */
  FechaETA: string | null;
}

interface Entry {
  omi: string;
  name: string;
  vesselType: string | null;
  flag: string | null;
  /** yyyy-MM-dd */
  lastEta: string;
}

const clean = (text: unknown) => String(text ?? '').replace(/\s+/g, ' ').trim().toUpperCase();

/**
 * Catálogo de buques que arriban a Colombia, para que la embarcación de una
 * operación se elija y no se escriba a mano. Se carga de DIMAR y se busca
 * siempre en la BD: DIMAR no se consulta mientras el usuario escribe.
 */
@Injectable()
export class VesselService implements OnApplicationBootstrap {
  private readonly logger = new Logger(VesselService.name);
  private importing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  private get autoImport() {
    return this.config.get<string>('VESSEL_AUTO_IMPORT') !== 'false';
  }

  /** Catálogo vacío (por ejemplo, en un despliegue nuevo): se carga de DIMAR en segundo plano */
  onApplicationBootstrap() {
    if (!this.autoImport) return;
    void this.prisma.vessel
      .count()
      .then(async (total) => {
        if (total > 0) return;
        this.logger.log(`Vessel catalog initial load: ${JSON.stringify(await this.importRemote())}`);
      })
      .catch((error) => this.logger.warn(`Vessel catalog could not be loaded: ${error}`));
  }

  /** Buques nuevos y cambios de nombre de los últimos días */
  @Cron('30 3 * * *', { name: 'vessel-catalog-update', timeZone: 'America/Bogota' })
  async updateDaily() {
    if (!this.autoImport) return;
    try {
      const today = getColombianToday();
      const result = await this.importRange(addColombianDays(today, -DAILY_DAYS_BACK), addColombianDays(today, DAYS_AHEAD));
      this.logger.log(`Vessel catalog daily update: ${JSON.stringify(result)}`);
    } catch (error) {
      this.logger.warn(`Vessel catalog daily update failed: ${error}`);
    }
  }

  /**
   * Nombres que contienen todas las palabras escritas (los que empiezan igual,
   * primero; luego los de arribo más reciente). Sin coincidencias se devuelven
   * los más parecidos, marcados con `approximate`.
   */
  async search(term: string, limit = 15) {
    const text = normalizeVesselName(term);
    if (text.length < 2) return [];
    const take = Math.min(Math.max(Math.trunc(limit), 1), MAX_RESULTS);

    const matches = await this.prisma.vessel.findMany({
      where: { AND: text.split(' ').map((word) => ({ searchText: { contains: word } })) },
      select: SELECT,
      orderBy: [{ lastEta: 'desc' }, { name: 'asc' }],
    });
    // Nombre exacto, luego los que empiezan igual y luego el resto (el orden por fecha se conserva)
    const rank = (name: string) => (name === text ? 0 : name.startsWith(text) ? 1 : 2);
    const approximate = matches.length === 0;
    const rows = approximate
      ? text.length < 4
        ? []
        : rankSimilar(text, await this.prisma.vessel.findMany({ select: SELECT }), take)
      : matches.sort((a, b) => rank(a.searchText) - rank(b.searchText)).slice(0, take);

    return rows.map(({ searchText: _, lastEta, ...vessel }) => ({
      ...vessel,
      lastEta: formatColombianISODate(lastEta),
      approximate,
    }));
  }

  /**
   * Nombre del buque que se puede guardar en una operación: el del catálogo, o
   * vacío (es opcional). `current` es el que ya tiene la operación: se conserva
   * aunque no esté en el catálogo, para poder editar operaciones antiguas.
   */
  async resolveName(name: string, current?: string | null): Promise<{ name: string } | ServiceError> {
    const typed = name.trim();
    if (!typed || typed === current?.trim()) return { name: typed };
    const text = normalizeVesselName(typed);
    const vessel = text
      ? await this.prisma.vessel.findFirst({ where: { searchText: text }, orderBy: { lastEta: 'desc' }, select: { name: true } })
      : null;
    return vessel ?? { status: 400, message: `Vessel "${typed}" is not in the catalog: select it from the list` };
  }

  async summary() {
    const { _count, _max } = await this.prisma.vessel.aggregate({ _count: { _all: true }, _max: { updateAt: true } });
    return { total: _count._all, lastUpdate: _max.updateAt };
  }

  /** Movimientos de los últimos `months` meses y los arribos ya anunciados */
  async importRemote(months = INITIAL_MONTHS) {
    const today = getColombianToday();
    return this.importRange(addColombianMonths(today, -months), addColombianDays(today, DAYS_AHEAD));
  }

  private async importRange(from: Date, to: Date) {
    if (this.importing) return { status: 409, message: 'A vessel import is already running' } as ServiceError;
    this.importing = true;
    try {
      const before = await this.prisma.vessel.count();
      let received = 0;
      let skipped = 0;
      const imported = new Set<string>();
      // Un trimestre a la vez, y se guarda cada uno: si DIMAR falla, lo anterior queda
      for (let start = from; start <= to; start = addColombianMonths(start, CHUNK_MONTHS)) {
        const end = addColombianDays(addColombianMonths(start, CHUNK_MONTHS), -1);
        let movements: DimarMovement[];
        try {
          movements = await this.fetchMovements(start, end < to ? end : to);
        } catch (error) {
          return { status: 502, message: `DIMAR is unavailable: ${error}` } as ServiceError;
        }
        const { entries, skipped: ignored } = this.toEntries(movements);
        await this.save(entries);
        received += movements.length;
        skipped += ignored;
        for (const e of entries) imported.add(e.omi);
      }
      const total = await this.prisma.vessel.count();
      return { source: 'DIMAR', received, skipped, imported: imported.size, created: total - before, total };
    } finally {
      this.importing = false;
    }
  }

  private async fetchMovements(from: Date, to: Date): Promise<DimarMovement[]> {
    const day = (date: Date) => date.toISOString().slice(0, 10).replace(/-/g, '/');
    const response = await fetch(this.config.get<string>('DIMAR_VESSELS_URL') || DIMAR_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        OmiMatricula: '',
        NombreNave: '',
        PaisProcedencia: '',
        FechaInicioETA: `${day(from)} 00:00:00`,
        FechaFinETA: `${day(to)} 23:59:59`,
        NoSolZarpe: '',
        Capitania: '',
        TipoBuque: '',
        Usuario: null,
      }),
      signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok) throw new Error(`DIMAR responded ${response.status}`);
    const data: unknown = await response.json();
    if (!Array.isArray(data)) throw new Error('unexpected response');
    return data as DimarMovement[];
  }

  /** Un buque por OMI/matrícula, con el nombre de su movimiento más reciente */
  private toEntries(movements: DimarMovement[]) {
    const byOmi = new Map<string, Entry>();
    let skipped = 0;
    for (const m of movements) {
      const omi = clean(m.Omi);
      const name = clean(m.NombreNave);
      const vesselType = clean(m.TipoBuqueAndino) || null;
      const eta = String(m.FechaETA ?? '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
      if (!omi || omi.length > 30 || !normalizeVesselName(name) || !eta || EXCLUDED_TYPES.has(vesselType ?? '')) {
        skipped++;
        continue;
      }
      const lastEta = `${eta[3]}-${eta[2]}-${eta[1]}`;
      const current = byOmi.get(omi);
      if (!current || lastEta > current.lastEta) byOmi.set(omi, { omi, name, vesselType, flag: clean(m.Bandera) || null, lastEta });
    }
    return { entries: [...byOmi.values()], skipped };
  }

  /** Inserta o actualiza por OMI; un movimiento viejo no pisa el nombre más reciente */
  private async save(entries: Entry[]) {
    for (let i = 0; i < entries.length; i += 1000) {
      const values = entries
        .slice(i, i + 1000)
        .map((e) => Prisma.sql`(${e.omi}, ${e.name}, ${normalizeVesselName(e.name)}, ${e.vesselType}, ${e.flag}, ${e.lastEta}::date, NOW())`);
      await this.prisma.$executeRaw`
        INSERT INTO "Vessel" ("omi", "name", "searchText", "vesselType", "flag", "lastEta", "updateAt")
        VALUES ${Prisma.join(values)}
        ON CONFLICT ("omi") DO UPDATE SET
          "name" = EXCLUDED."name",
          "searchText" = EXCLUDED."searchText",
          "vesselType" = EXCLUDED."vesselType",
          "flag" = EXCLUDED."flag",
          "lastEta" = EXCLUDED."lastEta",
          "updateAt" = NOW()
        WHERE EXCLUDED."lastEta" >= "Vessel"."lastEta"`;
    }
  }
}
