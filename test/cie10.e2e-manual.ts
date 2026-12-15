// Prueba manual del catálogo CIE-10 contra la BD del .env. Carga los códigos públicos
// del IHCE (datos reales del catálogo, se conservan) y prueba la importación de archivos con
// códigos ficticios que se borran al final.
// Uso: npx ts-node -r tsconfig-paths/register test/cie10.e2e-manual.ts
import { ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import * as ExcelJS from 'exceljs';
import * as request from 'supertest';
import { PrismaModule } from 'src/prisma/prisma.module';
import { PrismaService } from 'src/prisma/prisma.service';
import { Cie10Module } from 'src/cie10/cie10.module';

let failures = 0;
function check(label: string, cond: boolean, detail?: any) {
  if (!cond) failures++;
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond ? '' : ' -> ' + JSON.stringify(detail)}`);
}

const FAKE = ['Q98Y', 'Q99Y'];

async function main() {
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, Cie10Module],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }));
  await app.init();

  const prisma = app.get(PrismaService);
  const user = await prisma.user.findFirst({ where: { status: 'ACTIVE' }, orderBy: { id: 'asc' } });
  const jwt = app.get(JwtService);
  const token = (role: string) => ({
    Authorization: `Bearer ${jwt.sign({ id: user!.id, username: user!.username, id_site: user!.id_site, id_subsite: null, role })}`,
  });
  const http = () => request(app.getHttpServer());
  const existing = await prisma.cie10.count({ where: { code: { in: FAKE } } });
  if (existing) throw new Error('The test codes already exist in the catalog');

  try {
    let r = await http().get('/cie10').query({ search: 'colera' });
    check('sin token -> 401', r.status === 401, r.status);
    r = await http().get('/cie10').query({ search: 'colera' }).set(token('SUPERVISOR'));
    check('SUPERVISOR no consulta -> 403', r.status === 403, r.status);
    r = await http().post('/cie10/import/remote').set(token('GH'));
    check('GH no importa -> 403', r.status === 403, r.status);

    r = await http().post('/cie10/import/remote').query({ source: 'otra' }).set(token('ADMIN'));
    check('fuente inválida -> 400', r.status === 400, r.body);
    r = await http().post('/cie10/import/remote').query({ source: 'ihce' }).set(token('ADMIN'));
    check('importa la fuente FHIR del IHCE', r.status === 201 && r.body.imported > 300, r.body);
    r = await http().post('/cie10/import/remote').set(token('ADMIN'));
    check('importa la tabla completa de SISPRO (más de 12.000 códigos)', r.status === 201 && r.body.imported > 12000 && r.body.total >= r.body.imported, r.body);
    r = await http().post('/cie10/import/remote').set(token('ADMIN'));
    check('importar de nuevo no duplica', r.status === 201 && r.body.created === 0, r.body);
    r = await http().get('/cie10/codes').query({ codes: 'M545,M542,S400,F431' }).set(token('GH'));
    check('ya están los diagnósticos que faltaban (M545, M542, S400, F431)', r.body.length === 4, r.body);
    r = await http().get('/cie10').query({ search: 'lumbago' }).set(token('GH'));
    check('busca "lumbago" por nombre', r.body.some((d: any) => d.code === 'M545'), r.body);

    const gh = token('GH');
    r = await http().get('/cie10').query({ search: 'a09' }).set(gh);
    check('busca por código (prefijo, sin importar mayúsculas)',
      r.status === 200 && r.body.every((d: any) => d.code.startsWith('A09')) && r.body.some((d: any) => d.code === 'A099'), r.body);
    r = await http().get('/cie10').query({ search: 'COLERA' }).set(gh);
    check('busca por nombre sin tildes', r.body.length >= 3 && r.body.every((d: any) => /colera/i.test(d.description.normalize('NFD').replace(/[\u0300-\u036f]/g, ''))), r.body);
    r = await http().get('/cie10').query({ search: 'a' }).set(gh);
    check('menos de 2 caracteres -> vacío', Array.isArray(r.body) && r.body.length === 0, r.body);
    r = await http().get('/cie10/codes').query({ codes: 'a09.9,J00X,ZZZZ' }).set(gh);
    check('nombres por código (normaliza y omite los que no existen)', r.body.length === 2 && r.body[0].code === 'A099', r.body);

    // Archivo tipo SISPRO (Excel) y CSV
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('CIE10');
    sheet.addRow(['Tabla de referencia CIE10']);
    sheet.addRow(['Tabla', 'Codigo', 'Nombre', 'Descripcion']);
    sheet.addRow(['CIE10', FAKE[0], 'Diagnóstico de prueba uno', '']);
    sheet.addRow(['CIE10', 'no-es-codigo', 'Fila inválida', '']);
    const xlsx = Buffer.from(await workbook.xlsx.writeBuffer());
    r = await http().post('/cie10/import').set(token('SUPERADMIN')).attach('file', xlsx, 'cie10-test.xlsx');
    check('importa Excel con columnas Codigo y Nombre', r.status === 201 && r.body.imported === 1 && r.body.skipped === 1, r.body);
    r = await http().post('/cie10/import').set(token('SUPERADMIN')).attach('file', Buffer.from(`Codigo;Nombre\n${FAKE[1]};Diagnóstico de prueba dos\n`), 'cie10-test.csv');
    check('importa CSV', r.status === 201 && r.body.imported === 1, r.body);
    r = await http().get('/cie10').query({ search: 'diagnostico de prueba' }).set(gh);
    check('los importados se encuentran por nombre', r.body.length === 2, r.body);
    r = await http().post('/cie10/import').set(token('SUPERADMIN')).attach('file', Buffer.from('x'), 'cie10.pdf');
    check('tipo de archivo no soportado -> 415', r.status === 415, r.body);
    r = await http().post('/cie10/import').set(token('SUPERADMIN')).attach('file', Buffer.from('a;b\n1;2\n'), 'x.csv');
    check('archivo sin columnas de código -> 422', r.status === 422, r.body);

    const doc = SwaggerModule.createDocument(app, new DocumentBuilder().addBearerAuth({ type: 'http', scheme: 'bearer' }, 'access-token').build());
    check('swagger: documentado', !!(doc.paths['/cie10']?.get as any)?.summary && (doc.paths['/cie10/import']?.post as any)?.tags?.includes('CIE-10'));
  } finally {
    await prisma.cie10.deleteMany({ where: { code: { in: FAKE } } });
    await app.close();
  }
  console.log(failures ? `\n${failures} FALLAS` : '\nTodo OK');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
