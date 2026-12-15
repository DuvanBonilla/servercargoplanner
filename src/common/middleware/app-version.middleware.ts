import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { StatusActivation } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';

/**
 * Bloquea las versiones de la app móvil más viejas que la configuración
 * VERSION_MINIMA_APP (versionCode de Android, el número después del "+" en
 * pubspec.yaml). Responde 426 y la app muestra "Debes actualizar".
 *
 * - Sin la configuración, o INACTIVE, no bloquea a nadie.
 * - Solo aplica a la app móvil: peticiones con el encabezado X-App-Version, o
 *   versiones antiguas de la app que no lo envían (User-Agent "Dart/...").
 *   La web (navegador) nunca se bloquea.
 * - /health siempre responde, para que la app pueda comprobar la conexión.
 */
@Injectable()
export class AppVersionMiddleware implements NestMiddleware {
  static readonly CONFIG_NAME = 'VERSION_MINIMA_APP';
  private static readonly CACHE_TTL_MS = 60 * 1000;

  private readonly logger = new Logger('AppVersion');
  private cache: { minVersion: number | null; at: number } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /** versionCode mínimo, o null si no hay que bloquear. Caché de 1 minuto. */
  private async getMinVersion(): Promise<number | null> {
    const now = Date.now();
    if (this.cache && now - this.cache.at < AppVersionMiddleware.CACHE_TTL_MS) {
      return this.cache.minVersion;
    }

    const config = await this.prisma.configuration.findFirst({
      where: {
        name: { equals: AppVersionMiddleware.CONFIG_NAME, mode: 'insensitive' },
      },
    });

    let minVersion: number | null = null;
    if (config && config.status === StatusActivation.ACTIVE) {
      const parsed = parseInt(config.value, 10);
      minVersion = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }

    this.cache = { minVersion, at: now };
    return minVersion;
  }

  async use(req: Request, res: Response, next: NextFunction) {
    if (req.originalUrl.split('?')[0].endsWith('/health')) return next();

    const header = req.headers['x-app-version'];
    const userAgent = String(req.headers['user-agent'] ?? '');
    const isMobileApp = header !== undefined || userAgent.startsWith('Dart/');
    if (!isMobileApp) return next();

    let minVersion: number | null;
    try {
      minVersion = await this.getMinVersion();
    } catch (error) {
      // Si falla la consulta, no se bloquea el trabajo de nadie
      this.logger.error(`No se pudo leer ${AppVersionMiddleware.CONFIG_NAME}: ${error}`);
      return next();
    }
    if (minVersion === null) return next();

    const appVersion = parseInt(String(header ?? '0'), 10) || 0;
    if (appVersion >= minVersion) return next();

    res.status(426).json({
      statusCode: 426,
      error: 'Upgrade Required',
      code: 'APP_UPDATE_REQUIRED',
      message:
        'Hay una nueva versión de la app. Actualízala desde Google Play para continuar.',
      minVersion,
      currentVersion: appVersion,
    });
  }
}
