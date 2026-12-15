// Prueba manual: el registro antiguo de incapacidades (POST/PATCH /inability, usado por la app
// móvil) no permite dos incapacidades del mismo trabajador en fechas que se cruzan; una
// prórroga que empieza el día siguiente al fin de la anterior sí se permite.
// Usa fechas de 2031 de un trabajador real y al final borra lo creado y restaura la secuencia.
// Uso: npx ts-node -r tsconfig-paths/register test/inability-overlap.e2e-manual.ts
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaModule } from 'src/prisma/prisma.module';
import { PrismaService } from 'src/prisma/prisma.service';
import { InabilityModule } from 'src/inability/inability.module';
import { InabilityService } from 'src/inability/inability.service';

let failures = 0;
function check(label: string, cond: boolean, detail?: any) {
  if (!cond) failures++;
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond ? '' : ' -> ' + JSON.stringify(detail)}`);
}

async function main() {
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, InabilityModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  await app.init();
  const prisma = app.get(PrismaService);
  const service = app.get(InabilityService);

  const worker = await prisma.worker.findFirst({
    where: { status: 'AVALIABLE', inability: { none: { dateDisableEnd: { gte: new Date('2031-01-01') } } } },
    orderBy: { id: 'asc' },
  });
  const user = await prisma.user.findFirst({ where: { status: 'ACTIVE' }, orderBy: { id: 'asc' } });
  if (!worker || !user) throw new Error('No worker/user to test with');
  const before = {
    max: (await prisma.inability.aggregate({ _max: { id: true } }))._max.id ?? 0,
    worker: { status: worker.status, dateDisableStart: worker.dateDisableStart, dateDisableEnd: worker.dateDisableEnd },
  };
  const create = (start: string, end: string, type: 'INITIAL' | 'EXTENSION' = 'INITIAL') =>
    service.create({ id_worker: worker.id, id_user: user.id, type, cause: 'DISEASE', dateDisableStart: start, dateDisableEnd: end } as any, worker.id_site, 'SUPERADMIN') as any;

  try {
    const first = await create('2031-11-28', '2031-12-01');
    check('crea la inicial del 28/11 al 01/12', !!first.id, first);
    let r = await create('2031-11-28', '2031-12-01');
    check('las mismas fechas -> 409', r.status === 409 && /overlap another inability/.test(r.message) && r.message.includes(`#${first.id}`), r);
    r = await create('2031-11-30', '2031-12-03');
    check('cruce parcial -> 409', r.status === 409, r);
    r = await create('2031-12-01', '2031-12-04', 'EXTENSION');
    check('empieza el mismo día en que termina la anterior -> 409', r.status === 409, r);
    r = await create('2031-11-20', '2031-11-28');
    check('termina el mismo día en que empieza la anterior -> 409', r.status === 409, r);
    const extension = await create('2031-12-02', '2031-12-04', 'EXTENSION');
    check('prórroga del 02/12 al 04/12 (día siguiente al fin) -> se crea', !!extension.id, extension);
    r = await create('2031-12-05', '2031-12-04');
    check('fin antes del inicio -> 409', r.status === 409, r);

    r = await service.update(extension.id, { dateDisableStart: '2031-12-01' } as any, worker.id_site, 'SUPERADMIN');
    check('editar la prórroga para que se cruce -> 409', r.status === 409, r);
    r = await service.update(extension.id, { dateDisableEnd: '2031-12-06' } as any, worker.id_site, 'SUPERADMIN');
    check('editar sin cruzarse (alargar el fin) -> se guarda', !r.status && r.id === extension.id, r);
    r = await service.update(first.id, { dateDisableEnd: '2031-12-01' } as any, worker.id_site, 'SUPERADMIN');
    check('editar una sin cambiar sus propias fechas no choca consigo misma', !r.status && r.id === first.id, r);
  } finally {
    await prisma.inability.deleteMany({ where: { id: { gt: before.max } } });
    await prisma.worker.update({ where: { id: worker.id }, data: before.worker });
    await prisma.$executeRawUnsafe(`SELECT setval(pg_get_serial_sequence('"Inability"', 'id'), ${Math.max(before.max, 1)}, ${before.max > 0})`);
    await app.close();
  }
  console.log(failures ? `\n${failures} fallas` : '\nTodo OK');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
