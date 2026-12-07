// Prueba manual de gestión de atención médica y notificaciones contra la BD del .env.
// Usa un trabajador disponible real y un supervisor real de su sede, y al final deja todo
// como estaba (casos, notificaciones, faltas, estado del trabajador y secuencias de ids).
// Uso: npx ts-node -r tsconfig-paths/register test/medical-attention.e2e-manual.ts
import { ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { PrismaModule } from 'src/prisma/prisma.module';
import { PrismaService } from 'src/prisma/prisma.service';
import { MedicalAttentionModule } from 'src/medical-attention/medical-attention.module';
import { MedicalAttentionService } from 'src/medical-attention/medical-attention.service';
import { idleWorkerStatus } from 'src/common/utils/medical-attention.utils';
import { GraphMailService } from 'src/common/mail/graph-mail.service';
import { addColombianDays, getColombianToday } from 'src/common/utils/dateColombia';

let failures = 0;
function check(label: string, cond: boolean, detail?: any) {
  if (!cond) failures++;
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond ? '' : ' -> ' + JSON.stringify(detail)}`);
}

async function main() {
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, MedicalAttentionModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, transformOptions: { enableImplicitConversion: true } }));
  await app.init();

  const prisma = app.get(PrismaService);
  const service = app.get(MedicalAttentionService);
  const jwt = app.get(JwtService);
  const http = () => request(app.getHttpServer());
  // Nunca se envían correos reales desde la prueba
  const mails: string[] = [];
  app.get(GraphMailService).send = async (to, subject) => {
    mails.push(subject);
    return { sent: false, recipients: to.length, reason: 'test' };
  };
  // El aviso del día siguiente recorre todos los casos abiertos: no se corre con casos reales
  if (await prisma.medicalAttention.count({ where: { status: 'OPEN' } })) {
    throw new Error('There are open medical attention cases in the database: close them before running this test');
  }

  // Sede con un supervisor activo y otro usuario (para los roles que no son supervisor)
  const sup = await prisma.user.findFirst({ where: { status: 'ACTIVE', role: 'SUPERVISOR' }, orderBy: { id: 'asc' } });
  if (!sup) throw new Error('No active SUPERVISOR user');
  const worker = await prisma.worker.findFirst({ where: { status: 'AVALIABLE', id_site: sup.id_site! }, orderBy: { id: 'asc' } });
  if (!worker) throw new Error('No AVALIABLE worker in the supervisor site');
  const user = await prisma.user.findFirst({
    where: { status: 'ACTIVE', id_site: worker.id_site, id: { not: sup.id }, role: { not: 'SUPERVISOR' } },
    orderBy: { id: 'asc' },
  });
  if (!user) throw new Error('No other active non-supervisor user in the worker site');
  // Segundo supervisor de la sede (para notificar a varios)
  const sup2 = await prisma.user.findFirst({ where: { status: 'ACTIVE', role: 'SUPERVISOR', id_site: worker.id_site, id: { not: sup.id } }, orderBy: { id: 'asc' } });
  if (!sup2) throw new Error('A second active SUPERVISOR is needed in the worker site');
  const otherSite = await prisma.site.findFirst({ where: { id: { not: worker.id_site } }, select: { id: true } });
  const sign = (id: number, role: string, id_site: number | null) => ({
    Authorization: `Bearer ${jwt.sign({ id, username: 'test', id_site, id_subsite: null, role })}`,
  });
  const token = (role: string, id_site = user.id_site) => sign(user.id, role, id_site);
  const supToken = sign(sup.id, 'SUPERVISOR', worker.id_site);
  // Usuario inexistente: solo para comprobar lo que NO ve (no marca lecturas)
  const outsider = (role: string) => sign(999999999, role, worker.id_site);
  const before = {
    attention: (await prisma.medicalAttention.aggregate({ _max: { id: true } }))._max.id ?? 0,
    notification: (await prisma.notification.aggregate({ _max: { id: true } }))._max.id ?? 0,
    fault: (await prisma.calledAttention.aggregate({ _max: { id: true } }))._max.id ?? 0,
    worker: { status: worker.status, dateDisableStart: worker.dateDisableStart, dateDisableEnd: worker.dateDisableEnd, failures: worker.failures },
  };
  const inability = await prisma.inability.findFirst({ select: { id: true } });
  const today = getColombianToday().toISOString().slice(0, 10);

  try {
    let r = await http().get('/medical-attention');
    check('sin token -> 401', r.status === 401, r.status);
    r = await http().post('/medical-attention').set(token('NOMINA')).send({ id_worker: worker.id, observation: 'Dolor de cabeza' });
    check('NOMINA no reporta -> 403', r.status === 403, r.status);
    r = await http().post('/medical-attention').set(token('PROGRAMMER')).send({ id_worker: worker.id, observation: 'Dolor de cabeza' });
    check('PROGRAMMER no reporta -> 403', r.status === 403, r.status);
    r = await http().post('/medical-attention').set(supToken).send({ id_worker: worker.id, observation: '  ' });
    check('observación obligatoria -> 400', r.status === 400, r.body);
    r = await http().post('/medical-attention').set(supToken).send({ id_worker: worker.id, observation: 'ok' });
    check('observación muy corta -> 400', r.status === 400, r.body);
    if (otherSite) {
      r = await http().post('/medical-attention').set(sign(sup.id, 'SUPERVISOR', otherSite.id)).send({ id_worker: worker.id, observation: 'Dolor de estómago' });
      check('supervisor de otra sede -> 403', r.status === 403, r.body);
    }
    r = await http().post('/medical-attention').set(supToken).send({ id_worker: 999999999, observation: 'Dolor de estómago' });
    check('trabajador inexistente -> 404', r.status === 404, r.body);

    // Quien no es supervisor debe elegir al supervisor a cargo
    r = await http().get('/medical-attention/supervisors').query({ id_worker: worker.id }).set(token('GH'));
    check('lista los supervisores de la sede', r.status === 200 && r.body.some((u: any) => u.id === sup.id), r.body);
    r = await http().post('/medical-attention').set(token('GH')).send({ id_worker: worker.id, observation: 'Dolor de estómago' });
    check('GH sin supervisores -> 400', r.status === 400 && /supervisorIds is required/.test(r.body.message), r.body);
    r = await http().post('/medical-attention').set(token('GH')).send({ id_worker: worker.id, observation: 'Dolor de estómago', supervisorIds: [] });
    check('GH con lista vacía -> 400', r.status === 400, r.body);
    r = await http().post('/medical-attention').set(token('GH')).send({ id_worker: worker.id, observation: 'Dolor de estómago', supervisorIds: [sup.id, user.id] });
    check('GH con un usuario que no es supervisor -> 400', r.status === 400 && /not active supervisors/.test(r.body.message), r.body);

    // Reporte de un supervisor: él queda a cargo (lo que envíe en id_supervisor se ignora)
    r = await http().post('/medical-attention').set(supToken)
      .send({ id_worker: worker.id, observation: '  Llamó: dolor de estómago, no irá al médico.  ', supervisorIds: [sup2.id] });
    const caseId = r.body.id;
    check('SUPERVISOR reporta -> 201 abierto con fecha de hoy y él a cargo',
      r.status === 201 && r.body.status === 'OPEN' && r.body.reportDate === today && r.body.days === 1 && r.body.supervisors?.map((s: any) => s.id).join() === String(sup.id), r.body);
    check('guarda la observación sin espacios y el estado previo',
      r.body.observation === 'Llamó: dolor de estómago, no irá al médico.' && r.body.previousStatus === 'AVALIABLE', r.body);
    check('devuelve la programación pendiente', Array.isArray(r.body.pendingAssignments), r.body);
    let w = await prisma.worker.findUnique({ where: { id: worker.id } });
    check('trabajador queda MEDICAL_ATTENTION', w?.status === 'MEDICAL_ATTENTION', w?.status);
    const notification = await prisma.notification.findUnique({ where: { id: r.body.notificationId } });
    check('notificación para GH de la sede y el supervisor a cargo',
      notification?.type === 'MEDICAL_ATTENTION_OPENED' && notification.roles.join() === 'GH' && notification.userIds.join() === String(sup.id) &&
        notification.id_site === worker.id_site && notification.entityId === caseId,
      notification);

    r = await http().post('/medical-attention').set(token('GH')).send({ id_worker: worker.id, observation: 'Otra vez enfermo', supervisorIds: [sup.id] });
    check('segundo reporte con caso abierto -> 409', r.status === 409, r.body);
    check('sin incapacidad ni permiso sigue en MEDICAL_ATTENTION (rutinas)', (await idleWorkerStatus(prisma, worker.id)) === 'MEDICAL_ATTENTION');

    // Notificaciones
    r = await http().get('/notifications').set(token('GH'));
    const mine = r.body.items?.find((n: any) => n.id === notification?.id);
    check('GH la ve sin leer', r.status === 200 && mine && mine.read === false && r.body.unreadCount >= 1, r.body);
    r = await http().get('/notifications').set(supToken);
    check('el supervisor a cargo la ve', r.body.items?.some((n: any) => n.id === notification?.id), r.body);
    r = await http().get('/notifications').set(outsider('SUPERVISOR'));
    check('otro supervisor de la sede no la ve', !r.body.items?.some((n: any) => n.id === notification?.id), r.body);
    r = await http().get('/notifications').set(outsider('NOMINA'));
    check('NOMINA no la ve', !r.body.items?.some((n: any) => n.id === notification?.id), r.body);
    if (otherSite) {
      r = await http().get('/notifications').set(sign(999999999, 'GH', otherSite.id));
      check('GH de otra sede no la ve', !r.body.items?.some((n: any) => n.id === notification?.id), r.body);
    }
    r = await http().patch(`/notifications/${notification?.id}/read`).set(outsider('NOMINA'));
    check('NOMINA no puede marcarla -> 404', r.status === 404, r.body);
    r = await http().patch('/notifications/seen').set(supToken).send({ ids: 'x' });
    check('seen con ids inválidos -> 400', r.status === 400, r.body);
    // Ver la página marca como visto, sin hacer clic
    r = await http().patch('/notifications/seen').set(supToken).send({ ids: [notification?.id, 999999999] });
    check('el supervisor la ve en pantalla y queda vista (ignora ids ajenos)', r.status === 200 && r.body.marked === 1, r.body);
    const unreadBefore = (await http().get('/notifications/unread-count').set(token('GH'))).body.unreadCount;
    r = await http().patch(`/notifications/${notification?.id}/read`).set(token('GH'));
    check('GH la marca leída y baja el contador', r.status === 200 && r.body.unreadCount === unreadBefore - 1, { r: r.body, unreadBefore });
    r = await http().patch(`/notifications/${notification?.id}/read`).set(token('GH'));
    check('marcar dos veces no falla', r.status === 200, r.body);
    r = await http().get('/notifications').set(token('GH'));
    const seen = r.body.items?.find((n: any) => n.id === notification?.id)?.seenBy ?? [];
    check('muestra quién la vio: supervisor y GH, con fecha',
      seen.length === 2 && seen[0].id === sup.id && seen[0].role === 'SUPERVISOR' && seen[1].id === user.id && !!seen[0].readAt, seen);
    r = await http().get('/notifications').query({ unreadOnly: 'true' }).set(token('GH'));
    check('ya no sale en no leídas', !r.body.items?.some((n: any) => n.id === notification?.id), r.body);
    r = await http().get(`/notifications/${notification?.id}/reads`).set(token('RECEPTION'));
    check('se ve quién la leyó y cuándo', r.status === 200 && r.body.reads.length === 2, r.body);

    // Listado (el supervisor también puede consultar)
    r = await http().get('/medical-attention').set(supToken);
    check('el supervisor lista los abiertos', r.status === 200 && r.body.some((c: any) => c.id === caseId && c.worker.dni === worker.dni), r.body);
    r = await http().get(`/medical-attention/${caseId}`).set(supToken);
    check('el supervisor ve el detalle', r.status === 200 && r.body.id === caseId && r.body.supervisors?.[0]?.id === sup.id, r.body);
    r = await http().get('/medical-attention').query({ search: worker.dni }).set(token('NOMINA'));
    check('NOMINA busca por documento', r.status === 200 && r.body.length === 1 && r.body[0].id === caseId, r.body);
    r = await http().get('/medical-attention').query({ status: 'CLOSED', id_worker: worker.id }).set(token('GH'));
    check('filtro CLOSED no trae el abierto', r.status === 200 && !r.body.some((c: any) => c.id === caseId), r.body);
    if (otherSite) {
      r = await http().get(`/medical-attention/${caseId}`).set(token('GH', otherSite.id));
      check('GH de otra sede no lo ve -> 404', r.status === 404, r.body);
    }

    // Aviso al día siguiente
    check('el mismo día no se avisa', (await service.sendReminders()) === 0);
    await prisma.medicalAttention.update({ where: { id: caseId }, data: { reportDate: addColombianDays(getColombianToday(), -1) } });
    const sent = await service.sendReminders();
    const reminded = await prisma.medicalAttention.findUnique({ where: { id: caseId } });
    const reminder = await prisma.notification.findFirst({ where: { entityId: caseId, type: 'MEDICAL_ATTENTION_REMINDER' } });
    check('al día siguiente avisa a GH y al supervisor a cargo',
      sent >= 1 && !!reminded?.reminderSentAt && reminder?.roles.join() === 'GH' && reminder.userIds.includes(sup.id), { sent, reminder });
    check('el aviso solo se envía una vez', (await service.sendReminders()) === 0);

    // Cierre manual: crea la falta de inasistencia
    r = await http().patch(`/medical-attention/${caseId}/close`).set(supToken).send({ reason: 'WITHOUT_TRIAGE', processType: 'NON_DISCIPLINARY', observation: 'Volvió a trabajar' });
    check('SUPERVISOR no cierra -> 403', r.status === 403, r.status);
    r = await http().patch(`/medical-attention/${caseId}/close`).set(token('GH')).send({ reason: 'WITHOUT_TRIAGE', processType: 'NON_DISCIPLINARY' });
    check('cierre sin observación -> 400', r.status === 400, r.body);
    r = await http().patch(`/medical-attention/${caseId}/close`).set(token('GH')).send({ reason: 'INABILITY_REGISTERED', processType: 'NON_DISCIPLINARY', observation: 'Trajo incapacidad' });
    check('concepto INABILITY_REGISTERED no es manual -> 400', r.status === 400, r.body);
    r = await http().patch(`/medical-attention/${caseId}/close`).set(token('GH')).send({ reason: 'RETURNED_TO_WORK', processType: 'NON_DISCIPLINARY', observation: 'Se presentó' });
    check('concepto antiguo RETURNED_TO_WORK ya no se acepta -> 400', r.status === 400, r.body);
    r = await http().patch(`/medical-attention/${caseId}/close`).set(token('GH')).send({ reason: 'WITH_TRIAGE', observation: 'Se presentó' });
    check('cierre sin tipo de proceso -> 400', r.status === 400, r.body);
    r = await http().patch(`/medical-attention/${caseId}/close`).set(token('GH')).send({ reason: 'OTHER', processType: 'DISCIPLINARY', observation: 'Se presentó' });
    check('concepto OTHER sin texto -> 400', r.status === 400, r.body);
    r = await http().patch(`/medical-attention/${caseId}/close`).set(token('GH'))
      .send({ reason: 'OTHER', reasonOther: 'Cita con medicina laboral', processType: 'DISCIPLINARY', observation: 'Se presentó sin incapacidad' });
    check('GH cierra -> CLOSED con quién, concepto, texto y tipo de proceso',
      r.status === 200 && r.body.status === 'CLOSED' && r.body.closedBy?.id === user.id && r.body.closeReason === 'OTHER' &&
        r.body.closeReasonOther === 'Cita con medicina laboral' && r.body.processType === 'DISCIPLINARY' && r.body.days === 2, r.body);
    const fault = r.body.calledAttention?.id ? await prisma.calledAttention.findUnique({ where: { id: r.body.calledAttention.id } }) : null;
    const text = fault?.description ?? '';
    check('se registró la falta de inasistencia con la información del caso',
      fault?.type === 'INASSISTANCE' && fault.dni_worker === worker.dni && fault.id_user === user.id &&
        /gestión de atención médica/.test(text) && /dolor de estómago/.test(text) && /Se presentó sin incapacidad/.test(text) &&
        /Cita con medicina laboral, proceso disciplinario/.test(text),
      fault);
    w = await prisma.worker.findUnique({ where: { id: worker.id } });
    check('trabajador vuelve a AVALIABLE y suma la falta', w?.status === 'AVALIABLE' && w.failures === worker.failures + 1, w);
    const closedNotice = await prisma.notification.findFirst({ where: { entityId: caseId, type: 'MEDICAL_ATTENTION_CLOSED' } });
    check('notifica el cierre a GH y al supervisor a cargo', closedNotice?.roles.join() === 'GH' && closedNotice.userIds.includes(sup.id), closedNotice);
    r = await http().patch(`/medical-attention/${caseId}/close`).set(token('GH')).send({ reason: 'WITH_TRIAGE', processType: 'NON_DISCIPLINARY', observation: 'Otra vez' });
    check('cerrar de nuevo -> 409', r.status === 409, r.body);
    check('correo al abrir y al día siguiente, nunca al cerrar',
      mails.length === 2 && mails[0].startsWith('Gestión de atención médica -') && mails[1].includes('sin cerrar'), mails);

    // Cierre por incapacidad (en una transacción que se revierte): también crea la falta
    r = await http().post('/medical-attention').set(token('RECEPTION'))
      .send({ id_worker: worker.id, observation: 'Avisó por WhatsApp que está con gripa', supervisorIds: [sup.id, sup2.id, sup.id] });
    const second = r.body.id;
    const ids = (r.body.supervisors ?? []).map((s: any) => s.id).sort();
    check('RECEPTION reporta eligiendo varios supervisores (sin repetir) -> 201',
      r.status === 201 && ids.join() === [sup.id, sup2.id].sort().join(), r.body);
    const notice2 = await prisma.notification.findUnique({ where: { id: r.body.notificationId } });
    check('se notifica a todos los supervisores elegidos', [sup.id, sup2.id].every((id) => notice2?.userIds.includes(id)), notice2);
    r = await http().get('/notifications').set(sign(sup2.id, 'SUPERVISOR', worker.id_site));
    check('el segundo supervisor la ve', r.body.items?.some((n: any) => n.id === notice2?.id), r.body);
    if (inability) {
      const rollback = new Error('rollback');
      try {
        await prisma.$transaction(async (tx) => {
          const old = await service.closeForInability(tx, worker.id, inability.id, addColombianDays(getColombianToday(), -1), user.id);
          check('un certificado anterior al reporte no cierra el caso', old.length === 0, old);
          const closed = await service.closeForInability(tx, worker.id, inability.id, getColombianToday(), user.id);
          const row = await tx.medicalAttention.findUnique({ where: { id: second }, include: { calledAttention: true } });
          check('registrar la incapacidad cierra el caso, la enlaza y crea la falta',
            closed.length === 1 && row?.status === 'CLOSED' && row.closeReason === 'INABILITY_REGISTERED' && row.id_inability === inability.id &&
              row.calledAttention?.type === 'INASSISTANCE',
            row);
          throw rollback;
        });
      } catch (e) {
        if (e !== rollback) throw e;
      }
    }
    await http().patch(`/medical-attention/${second}/close`).set(token('ADMIN')).send({ reason: 'RETURNED_WITH_INABILITY', processType: 'NON_DISCIPLINARY', observation: 'Cierre de la prueba' });
  } finally {
    await prisma.medicalAttention.deleteMany({ where: { id: { gt: before.attention } } });
    await prisma.notification.deleteMany({ where: { id: { gt: before.notification } } });
    await prisma.calledAttention.deleteMany({ where: { id: { gt: before.fault } } });
    await prisma.worker.update({ where: { id: worker.id }, data: before.worker });
    for (const [table, max] of [['MedicalAttention', before.attention], ['Notification', before.notification], ['CalledAttention', before.fault]] as const) {
      await prisma.$executeRawUnsafe(`SELECT setval(pg_get_serial_sequence('"${table}"', 'id'), ${Math.max(max, 1)}, ${max > 0})`);
    }
    await app.close();
  }
  console.log(failures ? `\n${failures} fallas` : '\nTodo OK');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
