import { NestFactory } from '@nestjs/core';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';
import { join } from 'path';
import { NestExpressApplication } from '@nestjs/platform-express';
import * as cookieParser from 'cookie-parser';
import { AuthService } from './auth/auth.service';
import { DocsAuthMiddleware } from './common/middleware/docs-auth.middleware';
import { PrismaService } from './prisma/prisma.service';
import { startExtractor } from './common/extractor/extractor-launcher';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.set('trust proxy', 'loopback');
  
  // ✅ Validar conexión a BD antes de iniciar servidor
  try {
    const prisma = app.get(PrismaService);
    await prisma.$queryRaw`SELECT 1`;
    console.log('✅ Base de datos conectada correctamente');
  } catch (error) {
    console.error('❌ Error conectando a base de datos:', (error as Error).message);
    process.exit(1);
  }
  
  app.use(cookieParser());
  
  // ✅ Agregar prefijo global /api a todas las rutas
  app.setGlobalPrefix('api');
  
  const authService = app.get(AuthService);

  const docsAuthMiddleware = new DocsAuthMiddleware(authService);
  app.use('/docs', docsAuthMiddleware.use.bind(docsAuthMiddleware));
  
  // Configuración de CORS para producción y desarrollo
  app.enableCors({
    origin: [
      'https://seal-app-55opl.ondigitalocean.app',
      'https://cargoban.com.co', // Dominio de tu frontend en producción
      'https://www.cargoban.com.co', // Dominio alternativo en producción
      //  'http://localhost:3001',   // Para desarrollo local
      //  'http://127.0.0.1:3001',  // Alternativa para desarrollo local
    ],
    ///-------------------------------HABILITAR EN DESARROLLO LOCAL CON CUALQUIER PUERTO---------------------------
    // origin: (origin, callback) => {
    //   const allowedOrigins = [
    //     // 'https://seal-app-55opl.ondigitalocean.app',
    //     // 'https://cargoban.com.co',
    //     // 'https://www.cargoban.com.co',
    //     'http://localhost:3001'
    //   ];
    //   // Permitir cualquier puerto en localhost, 127.0.0.1 y redes privadas
    //   const localhostRegex = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
    //   const privateNetworkRegex = /^http:\/\/(192\.168\.|10\.|172\.(1[6-9]|2\d|3[0-1])\.)[\d.]+:\d+$/;
      
    //   if (!origin || allowedOrigins.includes(origin) || localhostRegex.test(origin) || privateNetworkRegex.test(origin)) {
    //     callback(null, true);
    //   } else {
    //     callback(new Error('Not allowed by CORS'));
    //   }
    // },
    ///-------------------------------------------------------------------------------------------------------
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
  'Content-Type',
  'Authorization',
  'if-none-match',
  'cache-control',
  'pragma',
  'expires',
  'X-Requested-With',
  'Accept',
  'Origin',
],
exposedHeaders: ['Content-Range', 'X-Total-Count'],
credentials: true,
preflightContinue: false,
optionsSuccessStatus: 204,
});
app.useGlobalPipes(
  new ValidationPipe({
    transform: true,
    transformOptions: {
      enableImplicitConversion: true,
    },
  }),
);

const config = new DocumentBuilder()
.setTitle('Planner API')
    .setDescription('API app planner operations')
    .setVersion('1.0')
    .addTag('Planner operations')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        name: 'JWT',
        description: 'Ingresa tu token JWT',
        in: 'header',
      },
      'access-token',)
    .build();
  const documentFactory = () => SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api', app, documentFactory, {
    swaggerOptions: {
      persistAuthorization: true, // Permite que la autorización persista entre recargas
    },
  });


  const docsPath = join(process.cwd(), 'docs');
  app.useStaticAssets(docsPath, {
    prefix: '/docs/',
  });
  
  // Configuración para archivos públicos (como login.html)
  const publicPath = join(process.cwd(), 'public');
  app.useStaticAssets(publicPath);

  app.enableShutdownHooks();

  // ⏱️ Timeout global de 30 segundos para solicitudes
  app.use((req, res, next) => {
    req.setTimeout(30000); // 30 segundos máximo por solicitud
    next();
  });

  await app.listen(process.env.PORT ?? 3001, '0.0.0.0');

  // 📄 Lector de certificados de incapacidad (extractor/, FastAPI); no bloquea el arranque
  void startExtractor();
}
bootstrap();