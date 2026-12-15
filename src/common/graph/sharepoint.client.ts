import { getGraphToken, graphConfigured, graphRoles } from './graph-token';

const GRAPH = 'https://graph.microsoft.com/v1.0';
/** Caracteres que SharePoint no permite en nombres de carpetas o archivos */
const INVALID = /["*:<>?/\\|#%~&{}]/g;

/** Nombre seguro para una carpeta o archivo de SharePoint */
export const sharePointName = (value: string) =>
  value.normalize('NFC').replace(INVALID, '-').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120) || 'sin-nombre';

/**
 * Biblioteca de documentos de SharePoint donde se guardan los certificados. Se activa con
 *   SHAREPOINT_SITE=cargoban3.sharepoint.com:/sites/GHIncapacidades
 *   SHAREPOINT_LIBRARY=Documentos         (opcional; sin ella se usa la biblioteca principal del sitio)
 *   SHAREPOINT_FOLDER=Incapacidades       (opcional; carpeta dentro de la biblioteca)
 * La app de Azure necesita el permiso Sites.Selected y acceso de escritura a ese sitio.
 */
export class SharePointClient {
  private driveId: string | null = null;

  static configured() {
    return graphConfigured() && !!process.env.SHAREPOINT_SITE;
  }

  get site() {
    return process.env.SHAREPOINT_SITE ?? '';
  }

  /** Vacío = biblioteca principal del sitio ("Documentos" / "Documentos compartidos") */
  get library() {
    return process.env.SHAREPOINT_LIBRARY ?? '';
  }

  get folder() {
    return (process.env.SHAREPOINT_FOLDER ?? '').replace(/^\/+|\/+$/g, '');
  }

  private async request(path: string, init: RequestInit = {}) {
    const token = await getGraphToken();
    return fetch(`${GRAPH}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
  }

  private async fail(action: string, response: Response): Promise<never> {
    const body = await response.text().catch(() => '');
    throw new Error(`SharePoint ${action} failed (${response.status}): ${body.slice(0, 300)}`);
  }

  /** Id de la biblioteca de documentos (se busca una vez) */
  private async drive() {
    if (this.driveId) return this.driveId;
    const site = await this.request(`/sites/${this.site}`);
    if (!site.ok) await this.fail('site lookup', site);
    const { id } = (await site.json()) as { id: string };
    if (!this.library) {
      const main = await this.request(`/sites/${id}/drive?$select=id`);
      if (!main.ok) await this.fail('library lookup', main);
      this.driveId = ((await main.json()) as { id: string }).id;
      return this.driveId;
    }
    const drives = await this.request(`/sites/${id}/drives?$select=id,name,webUrl`);
    if (!drives.ok) await this.fail('library lookup', drives);
    const list = ((await drives.json()) as { value: { id: string; name: string; webUrl?: string }[] }).value;
    const wanted = this.library.toLowerCase();
    // Se acepta el nombre que muestra SharePoint o el de la dirección ("Documentos compartidos")
    const drive = list.find(
      (d) => d.name.toLowerCase() === wanted || decodeURIComponent(d.webUrl?.split('/').pop() ?? '').toLowerCase() === wanted,
    );
    if (!drive) throw new Error(`SharePoint library "${this.library}" not found in ${this.site} (libraries: ${list.map((d) => d.name).join(', ')})`);
    this.driveId = drive.id;
    return drive.id;
  }

  private itemPath(path: string) {
    return path.split('/').map(encodeURIComponent).join('/');
  }

  /**
   * Sube el archivo (crea las carpetas que falten) y devuelve la ruta dentro de la biblioteca.
   * `baseFolder` reemplaza a SHAREPOINT_FOLDER (p. ej. "Contratos" para las cartas de terminación).
   */
  async upload(path: string, content: Buffer, mimetype: string, baseFolder?: string) {
    const drive = await this.drive();
    // La ruta devuelta incluye la carpeta base, así descargar/borrar no dependen de la configuración actual
    const base = (baseFolder ?? this.folder).replace(/^\/+|\/+$/g, '');
    if (base) path = `${base}/${path}`;
    // Si ya existe un archivo con ese nombre, SharePoint le pone otro: nunca se reemplaza un certificado
    const response = await this.request(`/drives/${drive}/root:/${this.itemPath(path)}:/content?@microsoft.graph.conflictBehavior=rename`, {
      method: 'PUT',
      headers: { 'Content-Type': mimetype || 'application/octet-stream' },
      body: new Uint8Array(content),
    });
    if (!response.ok) await this.fail('upload', response);
    const item = (await response.json()) as { name: string; parentReference?: { path?: string } };
    const parent = item.parentReference?.path?.split('root:')[1]?.replace(/^\//, '') ?? path.split('/').slice(0, -1).join('/');
    return parent ? `${decodeURIComponent(parent)}/${item.name}` : item.name;
  }

  async download(path: string): Promise<Buffer | null> {
    const drive = await this.drive();
    const response = await this.request(`/drives/${drive}/root:/${this.itemPath(path)}:/content`);
    if (response.status === 404) return null;
    if (!response.ok) await this.fail('download', response);
    return Buffer.from(await response.arrayBuffer());
  }

  async remove(path: string) {
    const drive = await this.drive();
    const response = await this.request(`/drives/${drive}/root:/${this.itemPath(path)}`, { method: 'DELETE' });
    if (!response.ok && response.status !== 404) await this.fail('delete', response);
  }

  /** Diagnóstico para el administrador: permisos de la app y acceso a la biblioteca */
  async status() {
    const result: { configured: boolean; site: string; library: string; folder: string; roles: string[]; ok: boolean; error: string | null } = {
      configured: SharePointClient.configured(),
      site: this.site,
      library: this.library || '(biblioteca principal)',
      folder: this.folder,
      roles: [],
      ok: false,
      error: null,
    };
    if (!graphConfigured()) return { ...result, error: 'AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET are not configured' };
    try {
      result.roles = await graphRoles();
      if (!this.site) return { ...result, error: 'SHAREPOINT_SITE is not configured' };
      await this.drive();
      return { ...result, ok: true };
    } catch (error: any) {
      return { ...result, error: error?.message ?? String(error) };
    }
  }
}
