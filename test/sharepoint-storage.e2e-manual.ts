// Prueba manual del almacenamiento de certificados en SharePoint SIN tocar Microsoft 365: se simula
// Microsoft Graph (token, sitio, biblioteca, subir, descargar, borrar) con un almacén en memoria.
// Uso: npx ts-node -r tsconfig-paths/register test/sharepoint-storage.e2e-manual.ts
import { ConfigService } from '@nestjs/config';
import { CertificateStorageService } from 'src/inability/service/certificate-storage.service';
import { sharePointName } from 'src/common/graph/sharepoint.client';

let failures = 0;
function check(label: string, cond: boolean, detail?: any) {
  if (!cond) failures++;
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond ? '' : ' -> ' + JSON.stringify(detail)}`);
}

async function main() {
  process.env.AZURE_TENANT_ID = 'tenant';
  process.env.AZURE_CLIENT_ID = 'client';
  process.env.AZURE_CLIENT_SECRET = 'secret';
  process.env.SHAREPOINT_SITE = 'empresa.sharepoint.com:/sites/GestionHumana';
  delete process.env.SHAREPOINT_LIBRARY; // biblioteca principal del sitio
  process.env.SHAREPOINT_FOLDER = 'Incapacidades';

  const files = new Map<string, Buffer>();
  const calls: string[] = [];
  const payload = Buffer.from(JSON.stringify({ roles: ['Mail.Send', 'Sites.Selected'] })).toString('base64url');
  (globalThis as any).fetch = async (url: string, init: any = {}) => {
    const method = init.method ?? 'GET';
    calls.push(`${method} ${url}`);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.includes('login.microsoftonline.com')) return json({ access_token: `x.${payload}.y`, expires_in: 3600 });
    if (url.endsWith('/sites/empresa.sharepoint.com:/sites/GestionHumana')) return json({ id: 'site-1' });
    if (url.includes('/sites/site-1/drive?')) return json({ id: 'drive-1' });
    if (url.includes('/sites/site-1/drives')) return json({ value: [{ id: 'drive-1', name: 'Documentos', webUrl: 'https://x/sites/GH/Documentos%20compartidos' }] });
    const m = url.match(/\/drives\/drive-1\/root:\/(.+?)(:\/content)?(\?.*)?$/);
    if (!m) return json({ error: 'unexpected' }, 400);
    const path = decodeURIComponent(m[1]);
    if (method === 'PUT') {
      let name = path;
      if (files.has(name)) name = name.replace(/(\.[^.]+)$/, ' 1$1'); // conflictBehavior=rename
      files.set(name, Buffer.from(init.body));
      const parent = name.split('/').slice(0, -1).join('/');
      return json({ name: name.split('/').pop(), parentReference: { path: `/drives/drive-1/root:/${parent}` } }, 201);
    }
    if (method === 'DELETE') return new Response(null, { status: files.delete(path) ? 204 : 404 });
    const content = files.get(path);
    return content ? new Response(new Uint8Array(content), { status: 200 }) : new Response('not found', { status: 404 });
  };

  const storage = new CertificateStorageService(new ConfigService({}));
  check('con SHAREPOINT_SITE el almacenamiento es SharePoint', storage.driver === 'sharepoint', storage.driver);

  const pdf = Buffer.from('%PDF-1.4 certificado');
  const folder = { site: 'Uraba', dni: '1.038.813.394', date: new Date('2026-11-25T00:00:00Z'), kind: 'Incapacidad' as const };
  const path = await storage.saveFinal({ buffer: pdf, originalname: 'foto sura.pdf', mimetype: 'application/pdf', size: pdf.length }, 2026, folder);
  check('se guarda en Sede / Documento / "fecha tipo nombre"', path === 'sharepoint:Incapacidades/Uraba/1038813394/2026-11-25 Incapacidad foto sura.pdf', path);
  check('se lee de SharePoint', Buffer.compare((await storage.read(path))!, pdf) === 0);

  const again = await storage.saveFinal({ buffer: Buffer.from('otro'), originalname: 'foto sura.pdf', mimetype: 'application/pdf', size: 4 }, 2026, folder);
  check('un archivo con el mismo nombre no reemplaza al anterior', again !== path && files.size === 2, { again, files: [...files.keys()] });

  const received = await storage.saveReception(
    { buffer: pdf, originalname: 'WhatsApp Image: 9.20 AM?.jpeg', mimetype: 'image/jpeg', size: pdf.length },
    { site: 'Santa Marta', dni: '123', date: new Date('2026-12-01T15:00:00Z'), kind: 'Recibida' },
  );
  check('la recepción también va a la carpeta del trabajador, con nombre válido', received === 'sharepoint:Incapacidades/Santa Marta/123/2026-12-01 Recibida WhatsApp Image- 9.20 AM-.jpg', received);

  await storage.remove(path);
  check('se borra de SharePoint', !files.has('Incapacidades/Uraba/1038813394/2026-11-25 Incapacidad foto sura.pdf') && (await storage.read(path)) === null);
  check('la biblioteca se busca una sola vez', calls.filter((c) => c.includes('/sites/site-1/drive')).length === 1, calls);
  check('nombres inválidos se limpian', sharePointName('a:b*c?"d<e>|f#g%h') === 'a-b-c--d-e--f-g-h', sharePointName('a:b*c?"d<e>|f#g%h'));

  const status = await storage.sharePointStatus();
  check('diagnóstico: permisos de la app y acceso a la biblioteca', status.ok && status.roles.includes('Sites.Selected'), status);

  const byUrl = new CertificateStorageService(new ConfigService({}));
  process.env.SHAREPOINT_LIBRARY = 'Documentos compartidos';
  const st2 = await byUrl.sharePointStatus();
  check('la biblioteca también se encuentra por el nombre de la dirección', st2.ok, st2);
  delete process.env.SHAREPOINT_SITE;
  check('sin SHAREPOINT_SITE vuelve a la carpeta del servidor', storage.driver === 'local', storage.driver);

  console.log(failures ? `\n${failures} fallas` : '\nTodo OK');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
