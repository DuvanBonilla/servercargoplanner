// Prueba manual de la recepción de incapacidades contra la BD del .env, sin gastar IA (la lectura
// se simula y se cuenta cuántas veces se pide). Recepción recibe el certificado una vez, Nómina lo
// abre (queda visto) y registra la incapacidad sin volver a leerlo; también se prueba la devolución.
// Al final borra lo creado y restaura las secuencias.
// Uso: npx ts-node -r tsconfig-paths/register test/inability-reception.e2e-manual.ts
import { ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { PrismaModule } from 'src/prisma/prisma.module';
import { PrismaService } from 'src/prisma/prisma.service';
import { InabilityModule } from 'src/inability/inability.module';
import { CertificateExtractionService } from 'src/inability/service/certificate-extraction.service';
import { CertificateStorageService } from 'src/inability/service/certificate-storage.service';

let failures = 0;
function check(label: string, cond: boolean, detail?: any) {
  if (!cond) failures++;
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond ? '' : ' -> ' + JSON.stringify(detail)}`);
}
async function seq(prisma: PrismaService, table: string) {
  const [row] = await prisma.$queryRawUnsafe<any[]>(`SELECT last_value, is_called FROM "${table}_id_seq"`);
  return `${row.last_value}/${row.is_called}`;
}
async function restoreSeq(prisma: PrismaService, table: string, snapshot: string) {
  const [value, called] = snapshot.split('/');
  await prisma.$queryRawUnsafe(`SELECT setval('"${table}_id_seq"', ${Number(value)}, ${called === 'true'})`);
}

async function main() {
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, InabilityModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }));
  await app.init();
  const prisma = app.get(PrismaService);
  const storage = app.get(CertificateStorageService);
  const jwt = app.get(JwtService);
  const http = () => request(app.getHttpServer());

  const users = await prisma.user.findMany({ where: { status: 'ACTIVE' }, orderBy: { id: 'asc' }, take: 2 });
  const [receiver, payroll] = users;
  const sign = (u: (typeof users)[number], role: string) => ({
    Authorization: `Bearer ${jwt.sign({ id: u.id, username: u.username, id_site: receiver.id_site, id_subsite: null, role })}`,
  });
  const reception = sign(receiver, 'RECEPTION');
  const nomina = sign(payroll, 'NOMINA');

  const worker = await prisma.worker.findFirst({
    where: { id_site: receiver.id_site!, status: 'AVALIABLE', inability: { none: {} }, contracts: { none: {} } },
    orderBy: { id: 'asc' },
  });
  const company = await prisma.company.findFirst({ where: { status: 'ACTIVE' } });
  const eps = await prisma.eps.findFirst({ where: { status: 'ACTIVE' } });
  if (!worker || !company || !eps) throw new Error('Se requiere un trabajador libre, una empresa y una EPS activas');

  const seqs = Object.fromEntries(
    await Promise.all(
      ['Inability', 'InabilityFollowUp', 'InabilityReception', 'Notification', 'WorkerContract', 'MinimumWage'].map(
        async (t) => [t, await seq(prisma, t)] as const,
      ),
    ),
  );
  const max = {
    reception: (await prisma.inabilityReception.aggregate({ _max: { id: true } }))._max.id ?? 0,
    notification: (await prisma.notification.aggregate({ _max: { id: true } }))._max.id ?? 0,
    inability: (await prisma.inability.aggregate({ _max: { id: true } }))._max.id ?? 0,
  };
  const workerBefore = { status: worker.status, dateDisableStart: worker.dateDisableStart, dateDisableEnd: worker.dateDisableEnd };
  const createdWage = (await prisma.minimumWage.findUnique({ where: { year: 2026 } }))
    ? null
    : await prisma.minimumWage.create({ data: { year: 2026, value: 1750905, id_user: receiver.id } });
  const contract = await prisma.workerContract.create({
    data: {
      id_worker: worker.id, id_company: company.id, startDate: new Date('2026-01-01T00:00:00Z'),
      endDate: new Date('2026-12-31T00:00:00Z'), workerType: 'OPERATIVE', contractType: 'FIXED_1_YEAR', id_user: receiver.id,
    },
  });

  // Lectura simulada: cuenta las veces que se pediría a la IA
  let reads = 0;
  let readDni: string | null = worker.dni;
  app.get(CertificateExtractionService).readCertificate = (async () => {
    reads++;
    return {
      extraction: {
        format: 'TEST', engine: 'test', entity: { type: 'EPS', name: eps.name, nit: eps.nit }, warnings: [],
        fields: {
          workerDocumentNumber: { value: readDni, confidence: 'high' },
          workerName: { value: 'NOMBRE DEL CERTIFICADO', confidence: 'high' },
          startDate: { value: '2026-08-03', confidence: 'high' },
          endDate: { value: '2026-08-05', confidence: 'high' },
          classification: { value: 'INITIAL', confidence: 'high' },
        },
      },
      context: {},
    };
  }) as any;
  const pdf = (text: string) => Buffer.from(`%PDF-1.4 incapacidad ${text}`);
  const receive = (headers: Record<string, string>, content: Buffer, fields: Record<string, string> = { channel: 'WHATSAPP' }) => {
    let req = http().post('/inability-receptions').set(headers).attach('file', content, { filename: 'incapacidad.pdf', contentType: 'application/pdf' });
    req = req.field('id_worker', String(worker.id));
    for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
    return req;
  };
  const files: string[] = [];

  try {
    let r = await receive(nomina, pdf('a'));
    check('NOMINA no recibe -> 403', r.status === 403, r.status);
    r = await receive(reception, pdf('a'), {});
    check('sin medio de llegada -> 400', r.status === 400, r.body);

    r = await receive(reception, pdf('a'), { channel: 'WHATSAPP', originalReceived: 'true', observation: 'Llegó por WhatsApp' });
    const first = r.body;
    check('RECEPTION recibe -> 201 pendiente, con medio y original', r.status === 201 && first.status === 'PENDING' && first.channel === 'WHATSAPP' && first.originalReceived === true, r.body);
    check('se leyó una sola vez y queda el resumen de la lectura', reads === 1 && first.reading?.startDate === '2026-08-03', { reads, reading: first.reading });
    const row = await prisma.inabilityReception.findUnique({ where: { id: first.id } });
    if (row) files.push(row.documentPath);
    check('guarda la huella del archivo y el archivo', !!row?.fileHash && row.fileHash.length === 64 && !!(await storage.read(row.documentPath)), row);
    const notice = row?.id_notification ? await prisma.notification.findUnique({ where: { id: row.id_notification } }) : null;
    check('avisa a Nómina y Administración de la sede', notice?.type === 'INABILITY_RECEIVED' && notice.roles.join() === 'NOMINA,ADMIN' && notice.id_site === worker.id_site, notice);

    r = await receive(reception, pdf('a'));
    check('el mismo archivo otra vez -> 409 ALREADY_RECEIVED sin volver a leer', r.status === 409 && r.body.code === 'ALREADY_RECEIVED' && reads === 1, { body: r.body, reads });
    readDni = '999999999';
    r = await receive(reception, pdf('otro'));
    check('cédula de otra persona -> 409 WORKER_MISMATCH y no se guarda', r.status === 409 && r.body.code === 'WORKER_MISMATCH' && (await prisma.inabilityReception.count({ where: { id: { gt: max.reception } } })) === 1, r.body);
    readDni = worker.dni;
    // Ese era otro archivo y sí se leyó; desde aquí no debe haber más lecturas
    const readsAfterMismatch = reads;

    r = await http().get('/inability-receptions').set(reception);
    let listed = r.body.find?.((x: any) => x.id === first.id);
    check('Recepción la ve pendiente y aún nadie de Nómina la vio', r.status === 200 && listed?.seenBy.length === 0 && listed?.extractedData === undefined, listed);

    // Nómina la abre: queda vista y recibe la lectura guardada
    r = await http().post(`/inability-receptions/${first.id}/open`).set(reception);
    check('Recepción no la abre para registrar -> 403', r.status === 403, r.status);
    r = await http().post(`/inability-receptions/${first.id}/open`).set(nomina);
    const draft = r.body;
    check('Nómina la abre: token con la lectura guardada, sin volver a leer', r.status === 201 && !!draft.fileToken && draft.receptionId === first.id && reads === readsAfterMismatch && draft.workerCheck?.status === 'MATCH', { status: r.status, reads, body: r.body });
    r = await http().post(`/inability-receptions/${first.id}/open`).set(nomina);
    check('abrirla otra vez devuelve el mismo borrador', r.body.fileToken === draft.fileToken, r.body);
    r = await http().get('/inability-receptions').set(reception);
    listed = r.body.find((x: any) => x.id === first.id);
    check('Recepción ve que Nómina ya la vio (quién y cuándo)', listed?.seenBy.length === 1 && listed.seenBy[0].id === payroll.id && !!listed.seenBy[0].readAt, listed?.seenBy);

    // Registro con el token de la recepción
    r = await http().post('/inability/register').set(nomina).send({
      fileToken: draft.fileToken, id_worker: worker.id, startDate: '2026-08-03', endDate: '2026-08-05', origin: 'GENERAL',
      diagnosisPrincipal: 'M545', ibc: 1750905, ipsInNetwork: true, id_eps: eps.id, certificateNumber: 'TEST-RECEPTION-1',
    });
    const inabilityId = r.body.inability?.id;
    check('Nómina registra la incapacidad con lo recibido', r.status === 201 && !!inabilityId, r.body);
    if (r.body.inability?.documentPath) files.push(r.body.inability.documentPath);
    r = await http().get(`/inability-receptions/${first.id}`).set(reception);
    check('la recepción queda REGISTRADA con su incapacidad y quién la registró',
      r.body.status === 'REGISTERED' && r.body.inability?.id === inabilityId && r.body.reviewedBy?.id === payroll.id, r.body);
    r = await http().post(`/inability-receptions/${first.id}/open`).set(nomina);
    check('ya registrada no se vuelve a abrir -> 409', r.status === 409, r.body);
    check('abrir y registrar no volvió a leer el certificado (una lectura por archivo)', reads === readsAfterMismatch, reads);

    // Devolución
    r = await receive(reception, pdf('b'), { channel: 'PHYSICAL' });
    const second = r.body;
    const row2 = await prisma.inabilityReception.findUnique({ where: { id: second.id } });
    if (row2) files.push(row2.documentPath);
    r = await http().patch(`/inability-receptions/${second.id}/return`).set(nomina).send({ reason: 'x' });
    check('devolver sin motivo -> 400', r.status === 400, r.body);
    r = await http().patch(`/inability-receptions/${second.id}/return`).set(nomina).send({ reason: 'La foto está borrosa' });
    check('Nómina la devuelve con el motivo', r.status === 200 && r.body.status === 'RETURNED' && r.body.returnReason === 'La foto está borrosa', r.body);
    const back = await prisma.notification.findFirst({ where: { type: 'INABILITY_RETURNED', entityId: second.id } });
    check('avisa solo a quien la recibió', back?.roles.length === 0 && back?.userIds.join() === String(receiver.id), back);
    const readsBefore = reads;
    r = await receive(reception, pdf('b'), { channel: 'PHYSICAL' });
    const row3 = r.body.id ? await prisma.inabilityReception.findUnique({ where: { id: r.body.id } }) : null;
    if (row3) files.push(row3.documentPath);
    check('devuelta se puede volver a recibir y usa la lectura guardada (sin IA)', r.status === 201 && reads === readsBefore, { status: r.status, reads });
  } finally {
    const createdInabilities = await prisma.inability.findMany({ where: { id: { gt: max.inability } }, select: { id: true, documentPath: true } });
    await prisma.inabilityReception.deleteMany({ where: { id: { gt: max.reception } } });
    for (const i of createdInabilities) {
      if (i.documentPath) files.push(i.documentPath);
      await prisma.inability.delete({ where: { id: i.id } });
    }
    await prisma.notification.deleteMany({ where: { id: { gt: max.notification } } });
    for (const f of files) await storage.remove(f);
    for (const t of await storage.listTemp(worker.id)) if (t.meta.id_user === payroll.id) await storage.discardTemp(t.token);
    await prisma.workerContract.delete({ where: { id: contract.id } });
    if (createdWage) await prisma.minimumWage.delete({ where: { id: createdWage.id } });
    await prisma.worker.update({ where: { id: worker.id }, data: workerBefore });
    for (const [table, snap] of Object.entries(seqs)) await restoreSeq(prisma, table, snap);
    await app.close();
  }
  console.log(failures ? `\n${failures} fallas` : '\nTodo OK');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
