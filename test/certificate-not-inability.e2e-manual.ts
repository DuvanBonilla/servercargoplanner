// Prueba manual: un archivo que no es incapacidad se rechaza sin gastar IA, al leer, al
// adjuntar a mano y al reemplazar el certificado. Requiere el extractor actualizado
// (EXTRACTOR_URL) y las muestras fuera del repositorio:
//   SAMPLES_DIR=C:/Users/LENOVO/Desktop/scan npx ts-node -r tsconfig-paths/register test/certificate-not-inability.e2e-manual.ts
// NOT_CERTIFICATE (opcional): otro archivo que no sea incapacidad (por ejemplo una imagen de un QR).
import { ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { readFileSync } from 'fs';
import { basename, join } from 'path';
import * as request from 'supertest';
import { PrismaModule } from 'src/prisma/prisma.module';
import { PrismaService } from 'src/prisma/prisma.service';
import { InabilityModule } from 'src/inability/inability.module';

let failures = 0;
function check(label: string, cond: boolean, detail?: any) {
  if (!cond) failures++;
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond ? '' : ' -> ' + JSON.stringify(detail)}`);
}

async function main() {
  const samples = process.env.SAMPLES_DIR;
  if (!samples) throw new Error('SAMPLES_DIR is required');
  const files = [join(samples, '20261106142502455.pdf'), ...(process.env.NOT_CERTIFICATE ? [process.env.NOT_CERTIFICATE] : [])];
  const certificate = join(samples, 'EPS SURA.pdf');

  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, InabilityModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ transform: true }));
  await app.init();
  const prisma = app.get(PrismaService);
  const jwt = app.get(JwtService);
  const worker = await prisma.worker.findFirst({ where: { status: { not: 'DEACTIVATED' } }, orderBy: { id: 'asc' } });
  const user = await prisma.user.findFirst({ where: { status: 'ACTIVE', id_site: worker!.id_site }, orderBy: { id: 'asc' } });
  const gh = { Authorization: `Bearer ${jwt.sign({ id: user!.id, username: user!.username, id_site: user!.id_site, id_subsite: null, role: 'GH' })}` };
  const http = () => request(app.getHttpServer());
  const usageBefore = await prisma.aiUsageLog.count();
  const inability = await prisma.inability.findFirst({ where: { recoveryStatus: { not: 'PAID' } }, select: { id: true, documentPath: true, documentName: true } });

  try {
    for (const path of files) {
      const name = basename(path);
      const type = name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/png';
      let r = await http().post('/inability/certificate/extract').set(gh).field('id_worker', String(worker!.id))
        .attach('file', readFileSync(path), { filename: name, contentType: type });
      check(`leer "${name}" -> 422 no es incapacidad`, r.status === 422 && /not an inability certificate/.test(r.body.message), r.body);
      r = await http().post('/inability/certificate/manual').set(gh).field('id_worker', String(worker!.id))
        .attach('file', readFileSync(path), { filename: name, contentType: type });
      check(`adjuntar a mano "${name}" -> 422`, r.status === 422, r.body);
      if (inability) {
        r = await http().post(`/inability/${inability.id}/certificate`).set(gh)
          .attach('file', readFileSync(path), { filename: name, contentType: type });
        check(`reemplazar el certificado con "${name}" -> 422`, r.status === 422, r.body);
      }
    }
    check('no se registró consumo de IA', (await prisma.aiUsageLog.count()) === usageBefore);

    const r = await http().post('/inability/certificate/manual').set(gh).field('id_worker', String(worker!.id))
      .attach('file', readFileSync(certificate), { filename: 'EPS SURA.pdf', contentType: 'application/pdf' });
    check('adjuntar a mano un certificado real sí se permite', r.status === 201 && !!r.body.fileToken, r.body);
    if (r.body.fileToken) await http().delete(`/inability/certificate/drafts/${r.body.fileToken}`).set(gh);
  } finally {
    if (inability) {
      const now = await prisma.inability.findUnique({ where: { id: inability.id }, select: { documentPath: true } });
      check('el certificado de la incapacidad no cambió', now?.documentPath === inability.documentPath, now);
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
