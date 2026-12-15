// Prueba manual del contrato "3 meses prorrogable (1 año)": periodos, terminación anticipada, aviso diario
// a GH, carta de terminación firmada (correo a archivo), lista de Contratos y Excel.
// Usa la BD del .env con trabajadores y empresa temporales; NO toca SharePoint ni envía correos (se simulan).
// Uso: npx ts-node -r tsconfig-paths/register test/contract-periods.e2e-manual.ts
import { ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import * as ExcelJS from 'exceljs';
import { PrismaModule } from 'src/prisma/prisma.module';
import { PrismaService } from 'src/prisma/prisma.service';
import { WorkerModule } from 'src/worker/worker.module';
import { GraphMailService } from 'src/common/mail/graph-mail.service';
import { CertificateStorageService } from 'src/inability/service/certificate-storage.service';
import { ContractTrackingService } from 'src/worker-contract/contract-tracking.service';
import { contractPeriods } from 'src/worker-contract/contract-rules';
import { addColombianDays, addColombianMonths, formatColombianISODate, getColombianToday } from 'src/common/utils/dateColombia';

let failures = 0;
function check(label: string, cond: boolean, detail?: any) {
  if (!cond) failures++;
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond ? '' : ' -> ' + JSON.stringify(detail)}`);
}
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const day = (v: any) => (v ? new Date(v).toISOString().slice(0, 10) : null);

async function seq(prisma: PrismaService, table: string) {
  const [row] = await prisma.$queryRawUnsafe<any[]>(`SELECT last_value, is_called FROM "${table}_id_seq"`);
  return `${row.last_value}/${row.is_called}`;
}
async function restoreSeq(prisma: PrismaService, table: string, snapshot: string) {
  const [value, called] = snapshot.split('/');
  await prisma.$queryRawUnsafe(`SELECT setval('"${table}_id_seq"', ${Number(value)}, ${called === 'true'})`);
}

async function main() {
  // ── Reglas puras ──
  const plan = contractPeriods(d('2027-01-01'), d('2027-12-30'));
  check(
    'periodos de 2027-01-01: 4 de 3 meses, el último termina con el contrato',
    JSON.stringify(plan.map((p) => [day(p.startDate), day(p.endDate)])) ===
      JSON.stringify([['2027-01-01', '2027-03-31'], ['2027-04-01', '2027-06-30'], ['2027-07-01', '2027-09-30'], ['2027-10-01', '2027-12-30']]),
    plan,
  );
  check(
    'aviso 1 mes antes del fin (31-mar -> 28-feb)',
    JSON.stringify(plan.map((p) => day(p.noticeDate))) === JSON.stringify(['2027-02-28', '2027-05-30', '2027-08-30', '2027-11-30']),
    plan.map((p) => day(p.noticeDate)),
  );
  const early = contractPeriods(d('2027-01-01'), d('2027-05-15'));
  check(
    'terminado el 2027-05-15: periodo 2 termina ese día, 3 y 4 cancelados',
    day(early[1].endDate) === '2027-05-15' && day(early[1].noticeDate) === '2027-04-15' && early[2].cancelled && early[3].cancelled && !early[1].cancelled,
    early,
  );

  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, WorkerModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }));

  // Sin correos reales ni SharePoint: se simulan
  const mails: { to: string[]; subject: string }[] = [];
  const mail = app.get(GraphMailService);
  mail.send = async (to, subject) => {
    mails.push({ to: to.filter(Boolean) as string[], subject });
    return { sent: true, recipients: to.length };
  };
  const files = new Map<string, Buffer>();
  const storage = app.get(CertificateStorageService);
  storage.saveContractNotice = async (file, folder) => {
    const path = `sharepoint:Contratos/${folder.site}/${folder.dni}/${day(folder.date)} ${folder.kind} ${file.originalname}`;
    files.set(path, file.buffer);
    return path;
  };
  storage.read = async (path) => files.get(path) ?? null;
  storage.remove = async (path) => void files.delete(path);
  await app.init();

  const prisma = app.get(PrismaService);
  const tracking = app.get(ContractTrackingService);
  const tables = ['Worker', 'WorkerContract', 'Company', 'ContractPeriod', 'Notification'];
  const before = Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await seq(prisma, t)])));
  const notificationsBefore = await prisma.notification.count();

  const user = await prisma.user.findFirst({ where: { status: 'ACTIVE', role: 'SUPERADMIN' }, orderBy: { id: 'asc' } });
  const jwt = app.get(JwtService);
  const base = { id: user!.id, username: user!.username, id_site: user!.id_site, id_subsite: user!.id_subsite };
  const token = (role: string) => ({ Authorization: `Bearer ${jwt.sign({ ...base, role })}` });
  const gh = token('GH');
  const reception = token('RECEPTION');
  const http = () => request(app.getHttpServer());
  const stamp = Date.now().toString().slice(-8);
  const site = user!.id_site ?? 1;
  const today = getColombianToday();
  const iso = (date: Date) => formatColombianISODate(date);

  const company = await prisma.company.create({ data: { name: `EMP PERIODOS ${stamp}`, nit: `6${stamp}`, id_user: user!.id } });
  const mk = (suffix: string) =>
    prisma.worker.create({ data: { dni: `${suffix}${stamp}`, name: `PRUEBA PERIODOS ${suffix}`, id_user: user!.id, id_site: site } });
  const future = await mk('P');
  const current = await mk('C');
  const yearly = await mk('Y');
  const testWorkerIds = [future.id, current.id, yearly.id];
  const body = (extra: any = {}) => ({
    id_company: company.id, contractType: 'FIXED_3_MONTHS_RENEWABLE', workerType: 'OPERATIVE', startDate: '2027-01-01', ...extra,
  });

  try {
    // ── Registro: periodos automáticos ──
    let r = await http().post(`/worker/${future.id}/contracts`).set(gh).send(body());
    const c1 = r.body;
    check('contrato prorrogable sin endDate -> 1 año (termina 2027-12-30) con 4 periodos',
      r.status === 201 && day(c1.endDate) === '2027-12-30' && c1.periods?.length === 4 && day(c1.periods[3].endDate) === '2027-12-30', r.body);

    r = await http().patch(`/worker/${future.id}/contracts/${c1.id}`).set(gh).send({ endDate: '2027-05-15' });
    const cancelled = r.body.periods?.filter((p: any) => p.cancelledAt).map((p: any) => p.number);
    check('terminación anticipada: periodo 2 hasta 2027-05-15 y 3, 4 cancelados',
      r.status === 200 && day(r.body.periods[1].endDate) === '2027-05-15' && JSON.stringify(cancelled) === '[3,4]', r.body);
    const periodIds = r.body.periods.map((p: any) => p.id);
    r = await http().patch(`/worker/${future.id}/contracts/${c1.id}`).set(gh).send({ endDate: '2027-12-30' });
    check('al volver a extenderlo se reactivan los mismos periodos (sin ids nuevos)',
      r.status === 200 && r.body.periods.every((p: any) => !p.cancelledAt) && JSON.stringify(r.body.periods.map((p: any) => p.id)) === JSON.stringify(periodIds), r.body);

    r = await http().post(`/worker/${yearly.id}/contracts`).set(gh).send(body({ contractType: 'FIXED_1_YEAR' }));
    check('otra modalidad no tiene periodos', r.status === 201 && r.body.periods?.length === 0, r.body);
    const yearlyContract = r.body;

    // Contrato en curso cuyo primer periodo termina en ~10 días: su aviso ya llegó
    const start = addColombianDays(addColombianMonths(today, -3), 10);
    r = await http().post(`/worker/${current.id}/contracts`).set(gh).send(body({ startDate: iso(start) }));
    const c2 = r.body;
    const p1 = c2.periods?.[0];
    check('contrato en curso: periodo 1 termina en 9-10 días', r.status === 201 && p1 && new Date(p1.endDate) >= today, r.body);

    // ── Aviso diario a GH ──
    mails.length = 0;
    const alerted = await tracking.sendNoticeAlerts();
    const notification = await prisma.notification.findFirst({ where: { type: 'CONTRACT_NOTICE_DUE', entityId: c2.id }, orderBy: { id: 'desc' } });
    check('aviso: notificación CONTRACT_NOTICE_DUE para GH de la sede', alerted >= 1 && !!notification && notification.roles.includes('GH') && notification.id_site === site, { alerted, notification });
    check('aviso: correo a GH', mails.some((m) => m.subject.includes(current.name)), mails);
    check('el aviso se envía una sola vez', (await tracking.sendNoticeAlerts()) === 0);

    // ── Lista de Contratos ──
    r = await http().get('/contracts').set(reception);
    check('RECEPTION no ve Contratos -> 403', r.status === 403, r.status);
    r = await http().get(`/contracts?search=${current.dni}`).set(gh);
    const row = r.body.items?.[0];
    check('lista: periodo en curso "Periodo 1 de 4" con carta por entregar',
      r.status === 200 && row?.id === c2.id && row.nextExpiry?.label === 'Periodo 1 de 4' && row.currentPeriod?.noticeStatus === 'DUE' && row.pendingNotices === 1, r.body);
    r = await http().get(`/contracts?search=PRUEBA PERIODOS&notice=DUE`).set(gh);
    check('filtro notice=DUE', r.status === 200 && r.body.items.map((i: any) => i.id).join() === String(c2.id), r.body);
    r = await http().get(`/contracts?search=PRUEBA PERIODOS&expiringDays=30`).set(gh);
    check('filtro próximos a vencer (30 días)', r.status === 200 && r.body.items.some((i: any) => i.id === c2.id) && !r.body.items.some((i: any) => i.id === c1.id), r.body);
    r = await http().get(`/contracts?search=PRUEBA PERIODOS&status=UPCOMING`).set(gh);
    check('filtro por iniciar', r.status === 200 && r.body.items.some((i: any) => i.id === c1.id) && !r.body.items.some((i: any) => i.id === c2.id), r.body);
    r = await http().get('/contracts?status=OTRO').set(gh);
    check('filtro inválido -> 400', r.status === 400, r.body);

    // ── Carta de terminación firmada ──
    const pdf = Buffer.from('%PDF-1.4 carta firmada');
    const notice = (id: number, n: number, date: string, file = pdf, name = 'carta firmada.pdf') =>
      http().post(`/contracts/${id}/periods/${n}/notice`).set(gh).field('deliveredDate', date).attach('file', file, name);
    r = await notice(c2.id, 1, iso(addColombianDays(today, 1)));
    check('fecha de firma futura -> 400', r.status === 400, r.body);
    r = await notice(c2.id, 1, '2020-01-01');
    check('fecha fuera del periodo -> 400', r.status === 400, r.body);
    r = await http().post(`/contracts/${c2.id}/periods/1/notice`).set(gh).field('deliveredDate', iso(today)).attach('file', Buffer.from('x'), 'carta.txt');
    check('archivo que no es PDF/imagen -> 415', r.status === 415, r.body);
    r = await notice(yearlyContract.id, 1, iso(today));
    check('contrato de otra modalidad -> 409', r.status === 409, r.body);
    r = await http().post(`/contracts/${c2.id}/periods/1/notice`).set(gh).field('deliveredDate', iso(today));
    check('sin archivo -> 400', r.status === 400, r.body);

    mails.length = 0;
    r = await notice(c2.id, 1, iso(today));
    const delivered = r.body.periods?.[0];
    check('carta registrada: periodo 1 DELIVERED con quien la registró',
      r.status === 201 && delivered?.noticeStatus === 'DELIVERED' && delivered.hasDocument && delivered.noticeUser?.id === user!.id && r.body.pendingNotices === 0, r.body);
    check('correo informativo a archivo@cargoban.com', r.body.archiveNotified === true && mails.some((m) => m.to.includes('archivo@cargoban.com')), mails);
    check('la carta se guarda en Contratos / Sede / Documento', [...files.keys()].some((k) => k.includes(`/${current.dni}/`) && k.includes('Carta terminación P1')), [...files.keys()]);
    r = await http().get(`/contracts/${c2.id}/periods/1/notice`).set(gh);
    check('descargar la carta', r.status === 200 && Buffer.compare(Buffer.from(r.body), pdf) === 0, r.status);
    r = await notice(c2.id, 1, iso(today), Buffer.from('%PDF-1.4 otra'), 'carta v2.pdf');
    check('volver a registrarla reemplaza la anterior (un solo archivo)', r.status === 201 && files.size === 1, [...files.keys()]);

    await http().patch(`/worker/${future.id}/contracts/${c1.id}`).set(gh).send({ endDate: '2027-05-15' });
    r = await notice(c1.id, 3, '2027-07-01');
    check('periodo cancelado (contrato terminado antes) -> 409', r.status === 409, r.body);

    // ── Excel ──
    r = await http().get(`/contracts/export?search=PRUEBA PERIODOS&status=ALL`).set(gh).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(r.body);
    const sheet = book.getWorksheet('Contratos');
    const periods = book.getWorksheet('Periodos');
    check('Excel: hoja Contratos con los 3 contratos y hoja Periodos con sus periodos',
      r.status === 200 && sheet?.rowCount === 4 && (periods?.rowCount ?? 0) >= 1 + 4 + 2, { status: r.status, rows: sheet?.rowCount, periods: periods?.rowCount });
    check('Excel: encabezados en español', sheet?.getRow(1).getCell(2).value === 'Documento' && sheet?.getRow(1).getCell(11).value === 'Próximo vencimiento', sheet?.getRow(1).values);

    // ── Carga masiva directa en la BD: se generan los periodos ──
    const bulk = await prisma.workerContract.create({
      data: { id_worker: yearly.id, id_company: company.id, contractType: 'FIXED_3_MONTHS_RENEWABLE', workerType: 'OPERATIVE', startDate: d('2028-01-01'), endDate: d('2028-12-30'), id_user: user!.id },
    });
    r = await http().post('/contracts/sync-periods').set(gh);
    check('generar periodos: solo SUPERADMIN', r.status === 403, r.status);
    r = await http().post('/contracts/sync-periods').set(token('SUPERADMIN'));
    const bulkPeriods = await prisma.contractPeriod.count({ where: { id_contract: bulk.id } });
    check('contrato cargado en la BD recibe sus 4 periodos', r.status === 201 && r.body.contracts === 1 && bulkPeriods === 4, { body: r.body, bulkPeriods });

    // ── Cambio de modalidad: se quitan los periodos sin carta ──
    r = await http().patch(`/worker/${future.id}/contracts/${c1.id}`).set(gh).send({ contractType: 'FIXED_1_YEAR', endDate: '2027-12-29' });
    check('cambiar a otra modalidad quita los periodos sin carta', r.status === 200 && r.body.periods.length === 0, r.body);
  } finally {
    await prisma.notification.deleteMany({ where: { type: 'CONTRACT_NOTICE_DUE', entityType: 'CONTRACT', message: { contains: 'PRUEBA PERIODOS' } } });
    await prisma.workerContract.deleteMany({ where: { id_worker: { in: testWorkerIds } } });
    await prisma.worker.deleteMany({ where: { id: { in: testWorkerIds } } });
    await prisma.company.delete({ where: { id: company.id } });
    for (const t of tables) await restoreSeq(prisma, t, before[t]);
    const after = Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await seq(prisma, t)])));
    check(`secuencias restauradas ${JSON.stringify(after)}`, JSON.stringify(after) === JSON.stringify(before), before);
    check('sin notificaciones de prueba', (await prisma.notification.count()) === notificationsBefore);
    await app.close();
  }
  console.log(failures ? `\n${failures} FALLAS` : '\nTodo OK');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
