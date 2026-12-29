// Prueba manual del catálogo de buques contra la BD del .env. Lee movimientos reales de DIMAR
// (se conservan) y usa buques ficticios que se borran al final.
// Uso: npx ts-node -r tsconfig-paths/register test/vessel.e2e-manual.ts
process.env.VESSEL_AUTO_IMPORT = 'false';
import { ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { PrismaModule } from 'src/prisma/prisma.module';
import { PrismaService } from 'src/prisma/prisma.service';
import { VesselModule } from 'src/vessel/vessel.module';
import { VesselService } from 'src/vessel/vessel.service';

let failures = 0;
function check(label: string, cond: boolean, detail?: any) {
  if (!cond) failures++;
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond ? '' : ' -> ' + JSON.stringify(detail)}`);
}

const FAKE = ['TEST-V1', 'TEST-V2', 'TEST-V3'];

async function main() {
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, VesselModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }));
  await app.init();
  const prisma = app.get(PrismaService);
  const service = app.get(VesselService) as any;
  if (await prisma.vessel.count({ where: { omi: { in: FAKE } } })) throw new Error('The test vessels already exist');
  const user = await prisma.user.findFirst({ where: { status: 'ACTIVE' }, orderBy: { id: 'asc' } });
  const token = (role: string) => ({
    Authorization: `Bearer ${app.get(JwtService).sign({ id: user!.id, username: user!.username, id_site: user!.id_site, id_subsite: null, role })}`,
  });
  const http = () => request(app.getHttpServer());
  const search = async (term: string) => (await http().get('/vessels').query({ search: term }).set(token('SUPERVISOR'))).body;
  const movement = (Omi: string, NombreNave: string, FechaETA: string, TipoBuqueAndino = 'GRANELERO') => ({ Omi, NombreNave, FechaETA, TipoBuqueAndino, Bandera: 'PANAMA' });

  try {
    let r = await http().get('/vessels').query({ search: 'msc' });
    check('sin token -> 401', r.status === 401, r.status);
    r = await http().post('/vessels/import/remote').set(token('SUPERVISOR'));
    check('SUPERVISOR no importa -> 403', r.status === 403, r.status);
    r = await http().post('/vessels/import/remote').query({ months: 0 }).set(token('ADMIN'));
    check('meses inválidos -> 400', r.status === 400, r.body);

    r = await http().post('/vessels/import/remote').query({ months: 1 }).set(token('ADMIN'));
    check('importa de DIMAR', r.status === 201 && r.body.imported > 300, r.body);
    r = await http().post('/vessels/import/remote').query({ months: 1 }).set(token('ADMIN'));
    check('importar de nuevo no duplica', r.status === 201 && r.body.created === 0, r.body);
    r = await http().get('/vessels/summary').set(token('ADMIN'));
    check('resumen', r.body.total > 300 && !!r.body.lastUpdate, r.body);

    const { entries, skipped } = service.toEntries([
      movement(FAKE[0], 'ZZQ Nombre  Viejo ', '01/02/2020'),
      movement(FAKE[0], 'ZZQ PEÑÓN III', '01/03/2020'),
      movement(FAKE[1], 'ALFA ZZQ', '01/03/2020'),
      movement(FAKE[2], 'YATE ZZQ', '01/03/2020', 'RECREO'),
      movement('', 'SIN OMI ZZQ', '01/03/2020'),
      movement(FAKE[2], 'SIN FECHA ZZQ', ''),
    ]);
    check('un registro por OMI; omite recreo, sin OMI y sin fecha', entries.length === 2 && skipped === 3, { entries, skipped });
    await service.save(entries);
    let found = await search('zzq');
    check('los que empiezan igual van primero', found.map((v: any) => v.omi).join() === `${FAKE[0]},${FAKE[1]}`, found);
    check('conserva el nombre más reciente y la fecha', found[0]?.name === 'ZZQ PEÑÓN III' && found[0]?.lastEta === '2020-03-01' && !('searchText' in found[0]), found[0]);
    await service.save(service.toEntries([movement(FAKE[0], 'ZZQ ANTERIOR', '01/01/2019')]).entries);
    found = await search('penon zzq');
    check('un movimiento viejo no pisa el nombre; palabras en otro orden y sin tildes', found.length === 1 && !found[0].approximate, found);
    check('menos de 2 caracteres -> vacío', (await search('m')).length === 0);
    check('solo signos -> vacío', (await search('%%|||')).length === 0);
    check('texto sin parecido -> vacío', (await search('xqwkjhvbzpq')).length === 0);
    found = await search('MSC CALDIRIS III');
    check('mal escrito -> sugiere parecidos', found[0]?.name === 'MSC CALIDRIS III' && found[0].approximate, found.slice(0, 3));
    const slot = service.importing;
    service.importing = true;
    r = await http().post('/vessels/import/remote').set(token('ADMIN'));
    service.importing = slot;
    check('importación en curso -> 409', r.status === 409, r.body);
    process.env.DIMAR_VESSELS_URL = 'http://127.0.0.1:1/';
    r = await http().post('/vessels/import/remote').set(token('ADMIN'));
    check('DIMAR caído -> 502', r.status === 502, r.body);
  } finally {
    await prisma.vessel.deleteMany({ where: { omi: { in: FAKE } } });
    await app.close();
  }
  console.log(failures ? `\n${failures} FALLAS` : '\nTodo OK');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
