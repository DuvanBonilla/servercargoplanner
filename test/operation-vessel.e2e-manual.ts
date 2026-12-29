// Prueba manual: una operación solo guarda buques del catálogo (o vacío). Usa la BD del .env;
// no crea operaciones y deja como estaba la que modifica.
// Uso: npx ts-node -r tsconfig-paths/register test/operation-vessel.e2e-manual.ts
process.env.VESSEL_AUTO_IMPORT = 'false';
import { ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { OperationModule } from 'src/operation/operation.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { PrismaService } from 'src/prisma/prisma.service';

let failures = 0;
function check(label: string, cond: boolean, detail?: any) {
  if (!cond) failures++;
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond ? '' : ' -> ' + JSON.stringify(detail)}`);
}

async function main() {
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, OperationModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }));
  await app.init();
  const prisma = app.get(PrismaService);
  const user = await prisma.user.findFirst({ where: { status: 'ACTIVE', role: 'SUPERADMIN' }, orderBy: { id: 'asc' } });
  const auth = {
    Authorization: `Bearer ${app.get(JwtService, { strict: false }).sign({ id: user!.id, username: user!.username, id_site: user!.id_site, id_subsite: null, role: user!.role })}`,
  };
  const http = () => request(app.getHttpServer());
  const vessel = await prisma.vessel.findFirst({ where: { name: 'MAERSK BOGOR' } });
  const op = await prisma.operation.findFirst({ where: { status: 'COMPLETED' }, orderBy: { id: 'desc' } });
  if (!vessel || !op) throw new Error('The vessel catalog and a completed operation are required');
  const stored = async () => (await prisma.operation.findUnique({ where: { id: op.id } }))!.motorShip;
  const before = await prisma.operation.count();

  try {
    await prisma.operation.update({ where: { id: op.id }, data: { motorShip: 'NOMBRE ANTIGUO QWX' } });
    for (const name of ['jjjjjj', 'msc', 'MSc', 'Mcs', '|||']) {
      let r = await http().patch(`/operation/${op.id}/vessel`).set(auth).send({ motorShip: name });
      check(`factura rechaza "${name}"`, r.status === 400, r.body);
      r = await http().patch(`/operation/${op.id}`).set(auth).send({ motorShip: name });
      check(`editar rechaza "${name}"`, r.status === 400 && /not in the catalog/.test(r.body.message), r.body);
    }
    check('los rechazos no cambian la operación', (await stored()) === 'NOMBRE ANTIGUO QWX');
    let r = await http().patch(`/operation/${op.id}/vessel`).set(auth).send({ motorShip: 'NOMBRE ANTIGUO QWX' });
    check('conserva el nombre antiguo si no cambia', r.status === 200, r.body);
    r = await http().patch(`/operation/${op.id}/vessel`).set(auth).send({ motorShip: ' maersk bogor ' });
    check('guarda el nombre del catálogo', r.status === 200 && (await stored()) === 'MAERSK BOGOR', r.body);
    r = await http().patch(`/operation/${op.id}/vessel`).set(auth).send({ motorShip: '' });
    check('se puede dejar vacío', r.status === 200 && (await stored()) === '', r.body);

    // Cliente inexistente: con un buque válido la creación llega a esa validación y no inserta nada
    const base = { status: 'PENDING', dateStart: '2026-12-29', timeStrat: '08:00', id_user: user!.id, id_area: op.id_area, id_client: 999999999, workerIds: [], inChargedIds: [], groups: [] };
    r = await http().post('/operation').set(auth).send({ ...base, motorShip: 'jjjjjj' });
    check('crear rechaza "jjjjjj"', r.status === 400 && /not in the catalog/.test(String(r.body.message)), r.body);
    for (const name of ['MAERSK BOGOR', '']) {
      r = await http().post('/operation').set(auth).send({ ...base, motorShip: name });
      check(`crear acepta "${name}" (falla después, por el cliente)`, r.status >= 400 && r.status < 500 && !/catalog/.test(String(r.body.message)), r.body);
    }
    check('no se creó ninguna operación', (await prisma.operation.count()) === before);
  } finally {
    await prisma.$executeRaw`UPDATE "Operation" SET "motorShip" = ${op.motorShip}, "updateAt" = ${op.updateAt} WHERE id = ${op.id}`;
    await app.close();
  }
  console.log(failures ? `\n${failures} FALLAS` : '\nTodo OK');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
