import { Injectable, Logger } from '@nestjs/common';
import { SharePointClient, sharePointName } from 'src/common/graph/sharepoint.client';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { extname, join, normalize, sep } from 'path';
import type { UploadedCertificate } from './certificate-extraction.service';
import { formatColombianMonthAbbrDate } from 'src/common/utils/dateColombia';

/** Una lectura sin registrar se descarta después de este tiempo */
const TEMP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXTENSIONS: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/tiff': '.tif',
  'image/webp': '.webp',
};

/**
 * Nombre del certificado de una incapacidad: cédula, guion, espacio, día de inicio, mes abreviado
 * y año ("71979590- 10 DIC 2026"), en vez del nombre con que se descargó del portal.
 */
export const inabilityFileName = (dni: string, start: Date) =>
  `${dni.replace(/\D/g, '') || 'sin-documento'}- ${formatColombianMonthAbbrDate(start)}`;

/** Carpeta del certificado en SharePoint: Sede / Documento / nombre (ver inabilityFileName) */
export interface DocumentFolder {
  site: string;
  dni: string;
  /** Fecha que encabeza el nombre del archivo (inicio de la incapacidad o día de recepción) */
  date: Date;
  /** Encabeza el nombre del archivo: Incapacidad, Recibida, "Carta terminación P2"... */
  kind: string;
}

/**
 * Nombre original del archivo subido. El navegador lo envía en UTF-8 pero multer lo entrega como
 * latin1 ("GestiÃ³n" en vez de "Gestión"); se corrige solo si la conversión es válida.
 */
export const uploadName = (name: string) => {
  if (!/[Â-Ã]/.test(name)) return name;
  const fixed = Buffer.from(name, 'latin1').toString('utf8');
  return fixed.includes('�') ? name : fixed;
};

/** Prefijo de las rutas guardadas en SharePoint (las demás son de la carpeta del servidor) */
const SHAREPOINT = 'sharepoint:';

/** Formulario a medio llenar, para continuar el registro sin volver a leer el certificado */
export interface CertificateDraft {
  form: Record<string, unknown>;
  selectedWorkerId?: number;
}

/** Lo que se guarda junto al archivo al leerlo, para validar el registro en el servidor */
export interface PendingCertificate {
  id_user: number;
  id_worker?: number | null;
  draft?: CertificateDraft;
  originalName: string;
  mimetype: string;
  size: number;
  createdAt: string;
  /** Respuesta del extractor: el registro compara la cédula con esta lectura, no con lo que envíe el cliente */
  extraction: any;
  /** Viene de una incapacidad recibida por Recepción: al registrar se marca como registrada */
  receptionId?: number;
}

/**
 * Almacena los certificados. Al leer un certificado se guarda temporalmente
 * (token); al registrar la incapacidad pasa a su carpeta definitiva por año.
 * Hoy es una carpeta del servidor (INABILITY_STORAGE_DIR); al habilitar el
 * acceso SFTP a Hostinger solo cambia esta clase.
 */
@Injectable()
export class CertificateStorageService {
  private readonly logger = new Logger(CertificateStorageService.name);
  private readonly sharePoint = new SharePointClient();

  constructor(private readonly config: ConfigService) {}

  /** Dónde quedan los certificados definitivos: SharePoint si está configurado, si no la carpeta del servidor */
  get driver(): 'sharepoint' | 'local' {
    return SharePointClient.configured() ? 'sharepoint' : 'local';
  }

  sharePointStatus() {
    return this.sharePoint.status();
  }

  /**
   * Guarda un certificado definitivo. Con SharePoint configurado va SIEMPRE a SharePoint
   * (Sede / Documento / "AAAA-MM-DD Tipo nombre") y en la base solo queda la ruta; si SharePoint
   * falla, la operación falla (nunca se guarda en el servidor). Sin SharePoint, a la carpeta del servidor.
   */
  private async saveDocument(
    buffer: Buffer,
    mimetype: string,
    originalName: string,
    localDir: string,
    folder?: DocumentFolder,
    baseFolder?: string,
  ): Promise<string> {
    const ext = this.extensionOf(mimetype, originalName);
    if (this.driver === 'sharepoint') {
      const target = folder ?? { site: 'Sin sede', dni: '', date: new Date(), kind: 'Incapacidad' as const };
      const base = sharePointName(uploadName(originalName).replace(/\.[^.]+$/, ''));
      const day = target.date.toISOString().slice(0, 10);
      // Incapacidad: "71979590- 10 DIC 2026.pdf"; si ya existe uno igual SharePoint le agrega " 1"
      const name = target.kind === 'Incapacidad' ? inabilityFileName(target.dni, target.date) : `${day} ${target.kind} ${base}`;
      const path = `${sharePointName(target.site)}/${target.dni.replace(/\D/g, '') || 'sin-documento'}/${name}${ext}`;
      return SHAREPOINT + (await this.sharePoint.upload(path, buffer, mimetype, baseFolder));
    }
    const relative = join(localDir, `${randomUUID()}${ext}`);
    await fs.mkdir(join(this.root, localDir), { recursive: true });
    await fs.writeFile(join(this.root, relative), buffer);
    return relative.split(sep).join('/');
  }

  private get root() {
    return this.config.get<string>('INABILITY_STORAGE_DIR') || join(process.cwd(), 'storage');
  }

  private tempPaths(token: string) {
    const dir = join(this.root, 'tmp');
    return { dir, file: join(dir, `${token}.bin`), meta: join(dir, `${token}.json`) };
  }

  isAllowedType(mimetype: string) {
    return mimetype in EXTENSIONS;
  }

  /** Guarda directo en la ubicación definitiva (certificado cargado sin lectura) */
  async saveFinal(file: UploadedCertificate, year: number, folder?: DocumentFolder): Promise<string> {
    return this.saveDocument(file.buffer, file.mimetype, file.originalname, join('inability', String(year)), folder);
  }

  /** El archivo puede faltar si el almacenamiento se movió o se borró a mano */
  async exists(path: string) {
    return fs.access(path).then(
      () => true,
      () => false,
    );
  }

  /** Nombre con que se descarga el certificado de una incapacidad ("71979590- 10 DIC 2026.pdf") */
  inabilityDocumentName(dni: string, start: Date, mimetype: string, originalName: string) {
    return `${inabilityFileName(dni, start)}${this.extensionOf(mimetype, originalName)}`;
  }

  extensionOf(mimetype: string, originalName: string) {
    return EXTENSIONS[mimetype] ?? (extname(originalName).toLowerCase() || '.bin');
  }

  async saveTemp(file: UploadedCertificate, id_user: number, extraction: any, id_worker?: number | null, receptionId?: number): Promise<string> {
    await this.cleanupTemp();
    const token = randomUUID();
    const paths = this.tempPaths(token);
    await fs.mkdir(paths.dir, { recursive: true });
    const meta: PendingCertificate = {
      id_user,
      id_worker: id_worker ?? null,
      originalName: uploadName(file.originalname),
      mimetype: file.mimetype,
      size: file.size,
      createdAt: new Date().toISOString(),
      extraction,
      ...(receptionId ? { receptionId } : {}),
    };
    await fs.writeFile(paths.file, file.buffer);
    await fs.writeFile(paths.meta, JSON.stringify(meta));
    return token;
  }

  /** null si el token no existe, expiró o no tiene formato válido */
  async readTemp(token: string): Promise<PendingCertificate | null> {
    if (!TOKEN_RE.test(token)) return null;
    try {
      const meta: PendingCertificate = JSON.parse(await fs.readFile(this.tempPaths(token).meta, 'utf-8'));
      if (Date.now() - new Date(meta.createdAt).getTime() > TEMP_TTL_MS) return null;
      return meta;
    } catch {
      return null;
    }
  }

  /**
   * Lecturas sin registrar de un trabajador, de la más reciente a la más antigua. Son del
   * trabajador, no de quien las leyó: otro usuario con acceso (ej. Nómina) puede continuarlas.
   */
  async listTemp(id_worker: number) {
    await this.cleanupTemp();
    const names = await fs.readdir(this.tempPaths('x').dir).catch(() => [] as string[]);
    const tokens = names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -'.json'.length));
    const items = await Promise.all(tokens.map(async (token) => ({ token, meta: await this.readTemp(token) })));
    return items
      .filter((i): i is { token: string; meta: PendingCertificate } => i.meta?.id_worker === id_worker)
      .sort((a, b) => b.meta.createdAt.localeCompare(a.meta.createdAt));
  }

  /** Se escribe a un archivo aparte y se renombra: un registro simultáneo nunca lee un JSON a medias */
  async saveDraft(token: string, meta: PendingCertificate, draft: CertificateDraft) {
    const paths = this.tempPaths(token);
    const part = `${paths.meta}.part`;
    await fs.writeFile(part, JSON.stringify({ ...meta, draft }));
    await fs.rename(part, paths.meta);
  }

  tempFilePath(token: string) {
    return this.tempPaths(token).file;
  }

  expiresAt(meta: PendingCertificate) {
    return new Date(new Date(meta.createdAt).getTime() + TEMP_TTL_MS).toISOString();
  }

  /**
   * Copia el archivo temporal a su ubicación definitiva y devuelve la ruta
   * relativa. Se hace ANTES de insertar la incapacidad para no consumir un id
   * si falla el archivo; si falla el insert, se borra con remove().
   */
  async promote(token: string, meta: PendingCertificate, year: number, folder?: DocumentFolder): Promise<string> {
    const buffer = await fs.readFile(this.tempPaths(token).file);
    return this.saveDocument(buffer, meta.mimetype, meta.originalName, join('inability', String(year)), folder);
  }

  /** Guarda el certificado recibido por Recepción (definitivo: no vence como las lecturas temporales) */
  async saveReception(file: UploadedCertificate, folder?: DocumentFolder): Promise<string> {
    return this.saveDocument(file.buffer, file.mimetype, file.originalname, join('receptions', String(new Date().getFullYear())), folder);
  }

  /**
   * Carta de terminación de contrato firmada. En SharePoint va a la carpeta SHAREPOINT_CONTRACTS_FOLDER
   * (por defecto "Contratos") / Sede / Documento, separada de las incapacidades.
   */
  async saveContractNotice(file: UploadedCertificate, folder: DocumentFolder): Promise<string> {
    const base = process.env.SHAREPOINT_CONTRACTS_FOLDER || 'Contratos';
    return this.saveDocument(file.buffer, file.mimetype, file.originalname, join('contracts', String(folder.date.getUTCFullYear())), folder, base);
  }

  /** Contenido de un certificado guardado (SharePoint o carpeta del servidor); null si no está */
  async read(documentPath: string): Promise<Buffer | null> {
    if (documentPath.startsWith(SHAREPOINT)) return this.sharePoint.download(documentPath.slice(SHAREPOINT.length));
    const full = this.resolve(documentPath);
    return full ? fs.readFile(full).catch(() => null) : null;
  }

  isSharePointPath(documentPath: string) {
    return documentPath.startsWith(SHAREPOINT);
  }

  /** Tipo del archivo según su extensión (para subir los certificados que quedaron en el servidor) */
  mimetypeOf(path: string) {
    const ext = extname(path).toLowerCase();
    return Object.keys(EXTENSIONS).find((type) => EXTENSIONS[type] === ext) ?? 'application/octet-stream';
  }

  /**
   * Pasa a SharePoint un certificado que está en la carpeta del servidor: lo sube, comprueba que
   * quedó idéntico y solo entonces borra la copia local. Devuelve la nueva ruta (null si no existe).
   */
  async moveToSharePoint(documentPath: string, originalName: string, folder: DocumentFolder): Promise<string | null> {
    const buffer = await this.read(documentPath);
    if (!buffer) return null;
    const mimetype = this.mimetypeOf(documentPath);
    const name = extname(originalName) ? originalName : `${originalName}${this.extensionOf(mimetype, documentPath)}`;
    const target = await this.saveDocument(buffer, mimetype, name, '', folder);
    const copy = await this.read(target);
    if (!copy || Buffer.compare(copy, buffer) !== 0) {
      await this.remove(target);
      throw new Error(`The copy of ${documentPath} in SharePoint does not match the original`);
    }
    return target;
  }

  /** Borra la copia local después de guardar la nueva ruta en la base */
  async removeLocal(documentPath: string) {
    if (!this.isSharePointPath(documentPath)) await this.remove(documentPath);
  }

  async discardTemp(token: string) {
    const paths = this.tempPaths(token);
    await Promise.all([fs.rm(paths.file, { force: true }), fs.rm(paths.meta, { force: true })]);
  }

  /** Ruta absoluta de un archivo guardado; null si la ruta intenta salir del almacenamiento */
  resolve(relativePath: string): string | null {
    const full = normalize(join(this.root, relativePath));
    return full.startsWith(normalize(this.root) + sep) ? full : null;
  }

  async remove(documentPath: string) {
    if (documentPath.startsWith(SHAREPOINT)) {
      // Si falla, el archivo queda huérfano en SharePoint, pero no se interrumpe la operación
      await this.sharePoint.remove(documentPath.slice(SHAREPOINT.length)).catch((error) => this.logger.warn(`${error}`));
      return;
    }
    const full = this.resolve(documentPath);
    if (full) await fs.rm(full, { force: true });
  }

  private async cleanupTemp() {
    const dir = this.tempPaths('x').dir;
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    const now = Date.now();
    await Promise.all(
      names.map(async (name) => {
        const path = join(dir, name);
        const stat = await fs.stat(path).catch(() => null);
        if (stat && now - stat.mtimeMs > TEMP_TTL_MS) await fs.rm(path, { force: true });
      }),
    );
  }
}
