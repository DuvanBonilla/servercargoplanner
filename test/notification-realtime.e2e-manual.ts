// Prueba manual de notificaciones en tiempo real (Socket.IO en /api/socket.io): autenticación con JWT,
// salas por usuario / rol / sede, aviso después del commit y sincronización de lecturas.
// Usa la BD del .env: crea notificaciones temporales, las borra y restaura las secuencias.
// Uso: npx ts-node -r tsconfig-paths/register test/notification-realtime.e2e-manual.ts
import 'dotenv/config';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Notification, Role } from '@prisma/client';
import { io, Socket } from 'socket.io-client';
import { NotificationModule } from 'src/notification/notification.module';
import { NotificationService } from 'src/notification/notification.service';
import { PrismaModule } from 'src/prisma/prisma.module';
import { PrismaService } from 'src/prisma/prisma.service';

let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function seq(prisma: PrismaService, table: string) {
  const [row] = await prisma.$queryRawUnsafe<any[]>(`SELECT last_value, is_called FROM "${table}_id_seq"`);
  return `${row.last_value}/${row.is_called}`;
}
async function restoreSeq(prisma: PrismaService, table: string, snapshot: string) {
  const [value, called] = snapshot.split('/');
  await prisma.$queryRawUnsafe(`SELECT setval('"${table}_id_seq"', ${Number(value)}, ${called === 'true'})`);
}

type Client = { name: string; socket: Socket; events: (string | null)[] };

async function main() {
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, NotificationModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const prisma = app.get(PrismaService);
  const jwt = app.get(JwtService);
  const notifications = app.get(NotificationService);

  const tables = ['Notification']; // NotificationRead usa llave compuesta (sin secuencia)
  const before = Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await seq(prisma, t)])));
  const created: number[] = [];

  // Un usuario real de NOMINA (las lecturas tienen llave foránea al usuario); sede B es cualquier otra
  const nomina = await prisma.user.findFirstOrThrow({ where: { role: Role.NOMINA, status: 'ACTIVE', id_site: { not: null } } });
  const siteA = nomina.id_site!;
  const siteB = (await prisma.site.findFirstOrThrow({ where: { id: { not: siteA } }, select: { id: true } })).id;

  const token = (id: number, role: string, id_site: number | null, expiresIn: number | `${number}m` = '5m') =>
    jwt.sign({ id, username: `t${id}`, role, id_site }, { expiresIn });

  const connect = (name: string, auth: Record<string, unknown>) =>
    new Promise<Client>((resolve) => {
      const socket = io(url, { path: '/api/socket.io', auth, transports: ['websocket'], reconnection: false });
      const client: Client = { name, socket, events: [] };
      socket.on('notifications:changed', (e: { type: string | null }) => client.events.push(e.type));
      socket.on('connect', () => setTimeout(() => resolve(client), 100));
      socket.on('disconnect', () => resolve(client));
      socket.on('connect_error', () => resolve(client));
    });

  const clients: Client[] = [];
  try {
    // ── Autenticación ──
    const anon = await connect('sin token', {});
    await sleep(300);
    check('sin token: el servidor corta la conexión', !anon.socket.connected);
    const forged = await connect('token falso', { token: jwt.sign({ id: 1, role: 'SUPERADMIN' }, { secret: 'otro-secreto' }) });
    await sleep(300);
    check('token firmado con otro secreto: se corta', !forged.socket.connected);

    const nominaA = await connect('NOMINA sede A', { token: token(nomina.id, Role.NOMINA, siteA) });
    const receptionA = await connect('RECEPTION sede A (nombrado)', { token: token(990001, Role.RECEPTION, siteA) });
    const ghB = await connect('GH sede B', { token: token(990002, Role.GH, siteB) });
    const nominaB = await connect('NOMINA sede B', { token: token(990003, Role.NOMINA, siteB) });
    const superadmin = await connect('SUPERADMIN', { token: token(990004, Role.SUPERADMIN, siteA) });
    clients.push(anon, forged, nominaA, receptionA, ghB, nominaB, superadmin);
    check('usuarios con token válido conectan', [nominaA, receptionA, ghB, nominaB, superadmin].every((c) => c.socket.connected));

    const reset = () => clients.forEach((c) => (c.events = []));
    const got = (...expected: Client[]) => {
      const who = clients.filter((c) => c.events.length).map((c) => c.name);
      return JSON.stringify(who.sort()) === JSON.stringify(expected.map((c) => c.name).sort()) ? true : who;
    };

    // ── Sin transacción: avisa al crear, solo a su rol en su sede y a los nombrados ──
    reset();
    const n1 = await notifications.create({
      type: 'INABILITY_RECEIVED',
      title: 'Prueba tiempo real',
      message: 'Prueba',
      roles: [Role.NOMINA],
      userIds: [990001],
      id_site: siteA,
    });
    created.push(n1.id);
    await sleep(300);
    const r1 = got(nominaA, receptionA);
    check('rol NOMINA en sede A + nombrado: solo NOMINA A y el nombrado', r1 === true, r1);
    check('el evento trae el tipo (para recargar la página de avisos)', nominaA.events[0] === 'INABILITY_RECEIVED', nominaA.events);

    // ── Dentro de una transacción: nadie recibe hasta publish() tras el commit ──
    reset();
    let pending: Notification | undefined;
    await prisma.$transaction(async (tx) => {
      pending = await notifications.create(
        { type: 'CONTRACT_NOTICE_DUE', title: 'Prueba', message: 'Prueba', roles: [Role.GH, Role.SUPERADMIN], id_site: siteB },
        tx,
      );
    });
    created.push(pending!.id);
    await sleep(300);
    check('dentro de una transacción no se avisa antes del commit', got() === true, got());
    notifications.publish(pending);
    await sleep(300);
    const r2 = got(ghB, superadmin);
    check('tras publish(): GH de la sede B y SUPERADMIN (todas las sedes); no NOMINA', r2 === true, r2);

    // ── Sin sede: todos los de ese rol ──
    reset();
    const n3 = await notifications.create({ type: 'CONTRACT_NOTICE_DUE', title: 'Prueba', message: 'Prueba', roles: [Role.NOMINA], id_site: null });
    created.push(n3.id);
    await sleep(300);
    const r3 = got(nominaA, nominaB);
    check('sin sede: NOMINA de todas las sedes', r3 === true, r3);

    // ── Lectura: sincroniza solo las pestañas del mismo usuario (sin tipo) ──
    const other = await connect('NOMINA sede A, otra pestaña', { token: token(nomina.id, Role.NOMINA, siteA) });
    clients.push(other);
    reset();
    await notifications.markRead(n1.id, { userId: nomina.id, role: Role.NOMINA, siteId: siteA });
    await sleep(300);
    const r4 = got(nominaA, other);
    check('leer avisa a las pestañas del mismo usuario', r4 === true, r4);
    check('el aviso de lectura no trae tipo (no recarga la página de avisos)', other.events[0] === null, other.events);
    reset();
    await notifications.markRead(n1.id, { userId: nomina.id, role: Role.NOMINA, siteId: siteA });
    await sleep(300);
    check('leer otra vez (ya leída): no avisa', got() === true, got());

    // ── El socket no sobrevive al token ──
    const short = await connect('token de 1 s', { token: token(990005, Role.GH, siteA, 1) });
    clients.push(short);
    const wasConnected = short.socket.connected;
    await sleep(1800);
    check('al vencer el token se corta la conexión', wasConnected && !short.socket.connected, { wasConnected });
  } finally {
    clients.forEach((c) => c.socket.disconnect());
    await prisma.notificationRead.deleteMany({ where: { id_notification: { in: created } } });
    await prisma.notification.deleteMany({ where: { id: { in: created } } });
    for (const t of tables) await restoreSeq(prisma, t, before[t]);
    const after = Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await seq(prisma, t)])));
    check(`secuencias restauradas ${JSON.stringify(after)}`, JSON.stringify(after) === JSON.stringify(before), before);
    await app.close();
  }
  console.log(failures ? `\n${failures} FALLAS` : '\nTodo OK');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
