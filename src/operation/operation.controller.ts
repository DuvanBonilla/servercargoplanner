import {
  Controller, Get, Post, Body, Patch, Param, Delete, UsePipes, NotFoundException,
  UseGuards, Query, Res, Req, BadRequestException, ValidationPipe, ConflictException, UseInterceptors,
  ForbiddenException, ParseEnumPipe,
  StreamableFile,
} from '@nestjs/common';
import { OperationService } from './operation.service';
import { Response } from 'express';
import { Request } from 'express';
import { CreateOperationDto } from './dto/create-operation.dto';
import { UpdateOperationDto } from './dto/update-operation.dto';
import { ParseIntPipe } from 'src/pipes/parse-int/parse-int.pipe';
import { DateTransformPipe } from 'src/pipes/date-transform/date-transform.pipe';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiParam, ApiQuery, ApiResponse } from '@nestjs/swagger';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { CurrentUser } from 'src/auth/decorators/current-user.decorator';
import { Role, StatusOperation } from '@prisma/client';
import { Public } from 'src/auth/decorators/public.decorator';
import { OperationFilterDto } from './dto/fliter-operation.dto';
import { PaginatedOperationQueryDto } from './dto/paginated-operation-query.dto';
import { BooleanTransformPipe } from 'src/pipes/boolean-transform/boolean-transform.pipe';
import { WorkerAnalyticsService } from './services/workerAnalytics.service';
import { SiteInterceptor } from 'src/common/interceptors/site.interceptor';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { WorkerDistributionQueryDto } from './dto/worker-distribution-query.dto';
import { getColombianDateTime } from 'src/common/utils/dateColombia';
import { getColombiaHolidayDates } from 'src/common/utils/dateType';
import { WorkerHoursReportQueryDto } from './dto/worker-hours-report-query.dto';
import { OperationExportService } from './services/operation-export.service';
import { ExportOperationsDto, ExportReportType } from './dto/export-operations.dto';
import { ResubmitOperationDto } from './dto/resubmit-operation.dto';
import { ConfirmOperationDto } from './dto/confirm-operation.dto';
import { SendConfirmationEmailDto } from './dto/send-confirmation-email.dto';
import { TokenPreviewDto } from './dto/token-preview.dto';
import { SubmitRadicadoDto } from './dto/submit-radicado.dto';
import { UpdateVesselDto } from './dto/update-vessel.dto';
// import { OperationsCronService } from 'src/cron-job/cron-job.service';
@Controller('operation')
@UseInterceptors(SiteInterceptor)
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SUPERVISOR, Role.PROGRAMMER, Role.ADMIN, Role.SUPERADMIN, Role.RECEPTION)
@ApiBearerAuth('access-token')
export class OperationController {
  constructor(
    private readonly operationService: OperationService,
    private readonly workerAnalyticsService: WorkerAnalyticsService,
    private readonly operationExportService: OperationExportService,
  ) { }

  // @Post()
  // @UsePipes(new DateTransformPipe())
  // @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  // async create(
  //   @Body() createOperationDto: CreateOperationDto,
  //   @CurrentUser('siteId') siteId: number,
  //   @CurrentUser('subsiteId') subsiteId: number,
  //    @CurrentUser('userId') userId: number,
  // ) {
  //   createOperationDto.id_user = userId;
  //   createOperationDto.id_site = siteId;
  //   createOperationDto.id_subsite = subsiteId;
  //   const response = await this.operationService.createWithWorkers(
  //     createOperationDto,
  //     subsiteId,
  //     siteId,
  //   );
  //   if (response['status'] === 404) {
  //     throw new NotFoundException(response['message']);
  //   } else if (response['status'] === 409) {
  //     throw new ConflictException(response['message']);
  //   } else if (response['status'] === 400) {
  //     throw new BadRequestException(response['message']);
  //   } else if (response['status'] === 403) {
  //     throw new ForbiddenException(response['message']);
  //   }
  //   return response;
  // }

  @Post()
  @UsePipes(new DateTransformPipe())
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async create(
    @Body() createOperationDto: CreateOperationDto,
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number,
    @CurrentUser('userId') userId: number,
  ) {

    // console.log('Body crudo recibido:', arguments[0]);
    // LOG para ver lo que llega del frontend
    // console.log('DTO recibido en controlador:', createOperationDto);
    createOperationDto.id_user = userId;

    if (typeof createOperationDto.id_site === 'undefined' || createOperationDto.id_site === null) {
      createOperationDto.id_site = siteId;
    }

    // Si el frontend NO envía id_subsite, usa el del usuario (puede ser null)
    if (typeof createOperationDto.id_subsite === 'undefined' || createOperationDto.id_subsite === null) {
      createOperationDto.id_subsite = subsiteId;
    }

    const response = await this.operationService.createWithWorkers(
      createOperationDto,
      createOperationDto.id_subsite,
      createOperationDto.id_site,
    );

    if (response['status'] === 404) {
      throw new NotFoundException(response['message']);
    } else if (response['status'] === 409) {
      throw new ConflictException(response['message']);
    } else if (response['status'] === 400) {
      throw new BadRequestException(response['message']);
    } else if (response['status'] === 403) {
      throw new ForbiddenException(response['message']);
    }
    return response;
  }

  /**
   * Inicializa manualmente las operaciones pendientes que ya deberían estar en progreso
   */
  @Post('initialize-pending')
  @ApiOperation({
    summary: 'Inicializar operaciones pendientes',
    description: 'Inicializa manualmente todas las operaciones que están en estado PENDING y ya deberían estar en INPROGRESS según su fecha y hora programada'
  })
  @ApiResponse({
    status: 200,
    description: 'Operaciones inicializadas exitosamente',
    schema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        updatedCount: { type: 'number' },
        status: { type: 'number' }
      }
    }
  })
  async initializePendingOperations() {
    try {
      const result = await this.operationService.initializePendingOperations();
      return result;
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
  }

  /**
   * Despierta manualmente el sistema del modo sueño profundo
   */
  @Post('wake-up')
  @ApiOperation({
    summary: 'Despertar sistema automático',
    description: 'Despierta manualmente el sistema del modo sueño profundo para que verifique operaciones inmediatamente'
  })
  async wakeUpSystem() {
    try {
      const { UpdateOperationService } = await import('../cron-job/services/update-operation.service');
      const updateService = this.operationService['moduleRef'].get(UpdateOperationService, { strict: false });

      const statusBefore = updateService.getSystemStatus();
      updateService.wakeUpFromDeepSleep('Despertar manual solicitado por usuario');

      return {
        message: 'Sistema despertado exitosamente',
        statusBefore: {
          wasInDeepSleep: statusBefore.isInDeepSleep,
          consecutiveEmptyRuns: statusBefore.consecutiveEmptyRuns
        },
        recommendation: 'El sistema verificará operaciones en la próxima ejecución del cron job (máximo 5 minutos)',
        status: 200
      };
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
  }

  // /**
  //  * 🚀 Despierta y procesa inmediatamente - SOLUCIÓN PARA FLUTTER
  //  */
  // @Post('wake-up-immediate')
  // @ApiOperation({
  //   summary: 'Despertar y procesar inmediatamente',
  //   description: 'Despierta el sistema del modo sueño profundo y ejecuta verificación inmediata. Ideal para apps móviles que necesitan respuesta rápida.'
  // })
  // async wakeUpAndProcessImmediate() {
  //   try {
  //     await this.cronService.wakeUpAndProcess('Despertar inmediato solicitado desde Flutter/App');

  //     const systemStatus = this.cronService.getSystemStatus();

  //     return {
  //       message: '🚀 Sistema despertado y operaciones verificadas inmediatamente',
  //       timestamp: new Date().toISOString(),
  //       systemStatus: {
  //         cronEnabled: systemStatus.isEnabled,
  //         operationStatus: systemStatus.updateOperationStatus
  //       },
  //       recommendation: 'Las operaciones pendientes han sido verificadas al instante',
  //       status: 200
  //     };
  //   } catch (error) {
  //     throw new BadRequestException(`Error al despertar y procesar: ${(error as Error).message}`);
  //   }
  // }

  // /**
  //  * 🚨 Fuerza la activación de operaciones atascadas
  //  */
  // @Post('force-activate-stuck')
  // @ApiOperation({
  //   summary: 'Forzar activación de operaciones atascadas',
  //   description: 'Fuerza la activación de operaciones que quedaron atoradas en PENDING por problemas de tiempo o período de gracia. Ignora completamente el período de gracia de 3 minutos.'
  // })
  // async forceActivateStuckOperations() {
  //   try {
  //     const { UpdateOperationService } = await import('../cron-job/services/update-operation.service');
  //     const updateService = this.operationService['moduleRef'].get(UpdateOperationService, { strict: false });

  //     const result = await updateService.forceActivateStuckOperations();

  //     return {
  //       message: '🚨 Operaciones atascadas procesadas forzadamente',
  //       timestamp: new Date().toISOString(),
  //       result: {
  //         forceActivatedCount: result.forceUpdatedCount
  //       },
  //       warning: 'Este endpoint ignora el período de gracia y debe usarse solo para resolver problemas',
  //       status: 200
  //     };
  //   } catch (error) {
  //     throw new BadRequestException(`Error al forzar activación: ${(error as Error).message}`);
  //   }
  // }

  /**
   * Controla la activación del sistema automático de operaciones
   */
  @Post('cron-control')
  @ApiOperation({
    summary: 'Controlar sistema automático',
    description: 'Habilita o deshabilita el sistema automático de inicialización de operaciones'
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'true para habilitar, false para deshabilitar' }
      },
      required: ['enabled']
    }
  })
  async controlCronJob(@Body() body: { enabled: boolean }) {
    try {
      // Importar dinámicamente para evitar dependencia circular
      const { OperationsCronService } = await import('../cron-job/cron-job.service');
      const cronService = this.operationService['moduleRef'].get(OperationsCronService, { strict: false });

      cronService.setOperationsCronEnabled(body.enabled);

      return {
        message: `Sistema automático ${body.enabled ? 'habilitado' : 'deshabilitado'} exitosamente`,
        enabled: body.enabled,
        status: 200,
        recommendation: body.enabled
          ? 'El sistema verificará operaciones automáticamente cada 5 minutos'
          : 'Usa POST /operation/initialize-pending para inicializar operaciones manualmente'
      };
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
  }

  //Envia una operacion special rechazada a la aprobacion

  @Post('resubmit/:id')
  @ApiOperation({
    summary: 'Reenviar operación especial rechazada a aprobación',
    description:
      'Transiciona una operación especial de REJECTED a TO_APPROVED. ' +
      'Invalida los tokens anteriores, genera uno nuevo y reenvía el correo de confirmación al cliente. ' +
      'Solo aplica a operaciones con tarifa isSpecial=YES en estado REJECTED.',
  })
  @ApiParam({
    name: 'id',
    type: Number,
    description: 'ID de la operación rechazada',
    example: 1792,
  })
  @ApiResponse({ status: 200, description: 'Operación reenviada a TO_APPROVED exitosamente' })
  @ApiResponse({ status: 400, description: 'operationId inválido' })
  @ApiResponse({ status: 404, description: 'Operación no encontrada' })
  @ApiResponse({ status: 409, description: 'La operación no está en estado REJECTED o no es especial' })
  @ApiBody({ type: ResubmitOperationDto, required: false })
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async resubmit(
    @Param('id', ParseIntPipe) operationId: number,
    @Body() body: ResubmitOperationDto,
  ) {
    return this.operationService.resubmitRejectedOperation(
      operationId,
      body?.supervisorObservation,
    );
  }

  // @Post('complete/:id')
  // @ApiOperation({
  //   summary: 'Completar operacion',
  //   description:
  //     'Completa una operacion. Si la operacion es especial, valida que todos sus grupos ya esten finalizados (dateEnd y timeEnd) para pasar a TO_APPROVED.',
  // })
  // @ApiParam({
  //   name: 'id',
  //   type: Number,
  //   description: 'ID de la operacion',
  //   example: 1792,
  // })
  // async complete(@Param('id', ParseIntPipe) operationId: number) {
  //   return this.operationService.completeOperation(operationId);
  // }

  @Post('confirm')
  @Public()
  @ApiOperation({
    summary: 'Confirmar operacion especial',
    description:
      'Confirma una operacion especial con token. Use action=APPROVE para aprobar o action=REJECT para rechazar.',
  })
  @ApiBody({ type: ConfirmOperationDto })
  @ApiResponse({ status: 200, description: 'Operacion confirmada exitosamente' })
  @ApiResponse({ status: 400, description: 'Token o accion invalida' })
  @ApiResponse({ status: 409, description: 'La operacion no esta pendiente de confirmacion' })
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async confirm(@Body() body: ConfirmOperationDto, @Req() req: Request) {
    const ipAddress = this.getClientIp(req);
    const device = this.getSimplifiedDevice(req.get('user-agent'));

    return this.operationService.confirmOperation(
      body.token,
      body.action,
      ipAddress,
      device,
      body.clientObservation,
      body.supervisorObservation,
    );
  }
  @Post('liquidation-preview')
  @Public()
  @ApiOperation({
    summary: 'Preview del portal de liquidacion por token',
    description: 'Devuelve informacion de la operacion para el portal de liquidacion sin consumir el token.',
  })
  @ApiBody({ type: TokenPreviewDto })
  @ApiResponse({ status: 200, description: 'Preview obtenido exitosamente' })
  @ApiResponse({ status: 400, description: 'Token invalido o faltante' })
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async liquidationPreview(@Body() body: TokenPreviewDto) {
    return this.operationService.getLiquidationPreviewByToken(body.token);
  }

  @Post('submit-radicado')
  @Public()
  @ApiOperation({
    summary: 'Registrar numero de radicado',
    description: 'Registra el radicado de la operacion confirmada y activa las bills asociadas.',
  })
  @ApiBody({ type: SubmitRadicadoDto })
  @ApiResponse({ status: 201, description: 'Radicado registrado exitosamente' })
  @ApiResponse({ status: 400, description: 'Token o radicado invalido' })
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async submitRadicado(@Body() body: SubmitRadicadoDto) {
    return this.operationService.submitRadicado(body.token, body.fileCode);
  }

  @Post('confirm/preview')
  @Public()
  @ApiOperation({
    summary: 'Obtener preview de operación por token',
    description:
      'Devuelve informacion minima para el portal de confirmacion y el estado del token sin requerir autenticacion.',
  })
  @ApiBody({ type: TokenPreviewDto })
  @ApiResponse({ status: 200, description: 'Preview obtenido exitosamente' })
  @ApiResponse({ status: 400, description: 'Token invalido o faltante' })
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async confirmPreview(@Body() body: TokenPreviewDto) {
    return this.operationService.getConfirmationPreviewByToken(body.token);
  }

  @Post('regenerate-confirmation-token/:id')
  @ApiOperation({
    summary: 'Regenerar token de confirmacion',
    description:
      'Regenera un token de confirmación para una operación especial. Invalida tokens anteriores. Útil cuando el token ha expirado o no funciona.',
  })
  @ApiParam({ name: 'id', description: 'ID de la operación', type: 'number' })
  @ApiResponse({
    status: 201,
    description: 'Token regenerado exitosamente',
    schema: {
      properties: {
        operationId: { type: 'number' },
        link: { type: 'string', description: 'URL completa con el nuevo token' },
        tokenTtlMinutes: { type: 'number', description: 'Minutos de validez del token' },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'operationId inválido' })
  @ApiResponse({ status: 404, description: 'Operación no encontrada' })
  @ApiResponse({
    status: 429,
    description: 'Debe esperar antes de volver a regenerar el token',
  })
  @ApiResponse({
    status: 409,
    description: 'La operación no está pendiente de confirmación o no es especial',
  })
  async regenerateConfirmationToken(
    @Param('id', ParseIntPipe) id: number,
  ) {
    const result = await this.operationService.regenerateConfirmationToken(
      id,
    );

    const tokenTtlMs = result.tokenTtlMinutes * 60 * 1000;
    const expiresAt = new Date(result.token.createdAt.getTime() + tokenTtlMs);

    return {
      operationId: result.operationId,
      link: result.link,
      tokenTtlMinutes: result.tokenTtlMinutes,
      token: {
        id: result.token.id,
        status: result.token.status,
        created_at: result.token.createdAt.toISOString(),
        expires_at: expiresAt.toISOString(),
      },
      message: `Token regenerado exitosamente. Los tokens activos anteriores fueron marcados como EXPIRED.`,
    };
  }

  @Get(':id/confirmation-link')
  @ApiOperation({
    summary: 'Obtener link de confirmación para operación especial',
    description:
      'Retorna el link de confirmación para una operación especial que está en estado TO_APPROVED. Si la operación no tiene confirmación aún, la crea.',
  })
  @ApiParam({ name: 'id', description: 'ID de la operación especial' })
  @ApiResponse({
    status: 200,
    description: 'Link de confirmación obtenido exitosamente',
    schema: {
      properties: {
        operationId: { type: 'number' },
        link: {
          type: 'string',
          description: 'Link con token embebido para confirmación',
        },
        status: { type: 'string', example: 'TO_APPROVED' },
        tokenCreatedAt: {
          type: 'string',
          format: 'date-time',
          description: 'Fecha de creación del token activo',
        },
        tokenExpiresAt: {
          type: 'string',
          format: 'date-time',
          description: 'Fecha de expiración del token activo',
        },
        remainingSeconds: {
          type: 'number',
          description: 'Segundos restantes para que expire el token activo',
        },
        tokenStatus: {
          type: 'string',
          example: 'ACTIVE',
        },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'ID de operación inválido' })
  @ApiResponse({ status: 404, description: 'Operación no encontrada' })
  @ApiResponse({
    status: 409,
    description:
      'La operación no es especial o no está en estado TO_APPROVED. No tiene link de confirmación.',
  })
  async getConfirmationLink(@Param('id', ParseIntPipe) operationId: number) {
    return await this.operationService.getConfirmationLinkForSpecialOperation(
      operationId,
    );
  }

  @Post(':id/send-confirmation-email')
  @ApiOperation({
    summary: 'Enviar correo de confirmación de operación especial',
    description:
      'Envía el enlace de confirmación (sin QR) al correo destino indicado. ' +
      'El correo se escribe manualmente por ahora. Se permite personalizar el asunto y el cuerpo.',
  })
  @ApiParam({ name: 'id', description: 'ID de la operación especial' })
  @ApiBody({ type: SendConfirmationEmailDto })
  @ApiResponse({ status: 201, description: 'Correo enviado exitosamente' })
  @ApiResponse({ status: 400, description: 'operationId o correo inválido' })
  @ApiResponse({ status: 404, description: 'Operación no encontrada' })
  @ApiResponse({
    status: 409,
    description: 'La operación no es especial o no se pudo enviar el correo',
  })
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async sendConfirmationEmail(
    @Param('id', ParseIntPipe) operationId: number,
    @Body() body: SendConfirmationEmailDto,
  ) {
    return await this.operationService.sendConfirmationEmailManually(
      operationId,
      body,
    );
  }

  @Post(':id/resend-liquidation-email')
  @ApiOperation({
    summary: 'Reenviar correo de liquidación',
    description:
      'Reenvía el correo de liquidación (radicado pendiente) de una operación cuya factura ya ' +
      'fue creada y está en estado TO_APPROVED. Genera un nuevo enlace y expira los anteriores.',
  })
  @ApiParam({ name: 'id', description: 'ID de la operación' })
  @ApiResponse({ status: 201, description: 'Correo reenviado exitosamente' })
  @ApiResponse({ status: 400, description: 'operationId inválido' })
  @ApiResponse({ status: 404, description: 'Operación no encontrada' })
  @ApiResponse({
    status: 409,
    description:
      'La operación no tiene una factura pendiente de radicado, no tiene correos de liquidación configurados, o no se pudo enviar el correo',
  })
  async resendLiquidationEmail(@Param('id', ParseIntPipe) operationId: number) {
    return await this.operationService.resendLiquidationEmail(operationId);
  }

  private getClientIp(req: Request): string | null {
    const forwardedFor = req.headers['x-forwarded-for'];

    if (Array.isArray(forwardedFor) && forwardedFor.length > 0) {
      return forwardedFor[0].split(',')[0].trim();
    }

    if (typeof forwardedFor === 'string' && forwardedFor.trim()) {
      return forwardedFor.split(',')[0].trim();
    }

    return req.ip || null;
  }

  private getSimplifiedDevice(userAgent?: string): string | null {
    if (!userAgent) {
      return null;
    }

    const ua = userAgent.toLowerCase();

    const browser = ua.includes('edg/')
      ? 'Edge'
      : ua.includes('opr/') || ua.includes('opera')
        ? 'Opera'
        : ua.includes('chrome/')
          ? 'Chrome'
          : ua.includes('firefox/')
            ? 'Firefox'
            : ua.includes('safari/') && !ua.includes('chrome/')
              ? 'Safari'
              : 'Unknown Browser';

    const os = ua.includes('windows')
      ? 'Windows'
      : ua.includes('android')
        ? 'Android'
        : ua.includes('iphone') || ua.includes('ipad') || ua.includes('ios')
          ? 'iOS'
          : ua.includes('mac os') || ua.includes('macintosh')
            ? 'macOS'
            : ua.includes('linux')
              ? 'Linux'
              : 'Unknown OS';

    return `${browser} on ${os}`;
  }


  @Get('holidays')
  @ApiOperation({
    summary: 'Festivos colombianos de uno o más años',
    description:
      'Devuelve las fechas festivas colombianas (formato YYYY-MM-DD) del/los año(s) pedido(s). ' +
      'Usado por móvil/web para evaluar client-side las excepciones de HORAS_REGISTRO_OPERACIONES ' +
      'que dependen de festivos (ver validateHoursLimitForCompleteOrDelete), sin duplicar la ' +
      'librería de festivos que ya usa el backend.',
  })
  @ApiQuery({ name: 'years', required: false, description: 'Años separados por coma, p.ej. "2026,2027". Por defecto el año actual y el siguiente.' })
  @ApiResponse({ status: 200, description: 'Lista de fechas festivas' })
  async getHolidays(@Query('years') years?: string) {
    const currentYear = new Date().getFullYear();
    const requestedYears = years
      ? years.split(',').map((y) => parseInt(y.trim(), 10)).filter((y) => !isNaN(y))
      : [currentYear, currentYear + 1];

    const dates = Array.from(
      new Set(requestedYears.flatMap((year) => getColombiaHolidayDates(year))),
    ).sort();

    return { dates };
  }

  @Get('pending-status')
  @ApiOperation({
    summary: 'Estado de operaciones pendientes',
    description: 'Obtiene información sobre operaciones pendientes y métricas del sistema de inicialización automática'
  })
  @ApiResponse({
    status: 200,
    description: 'Estado de operaciones pendientes',
  })
  async getPendingOperationsStatus() {
    try {
      const now = new Date();
      const threeMinutesAgo = new Date(now.getTime() - 3 * 60 * 1000);

      // Importar dinámicamente para evitar dependencia circular
      const { UpdateOperationService } = await import('../cron-job/services/update-operation.service');
      const updateService = this.operationService['moduleRef'].get(UpdateOperationService, { strict: false });
      const systemStatus = updateService.getSystemStatus();

      // Obtener conteo de operaciones pendientes
      const totalPending = await this.operationService['prisma'].operation.count({
        where: {
          status: 'PENDING',
          dateStart: {
            lte: new Date(), // Operaciones que ya deberían haber iniciado
          }
        }
      });

      const todayPending = await this.operationService['prisma'].operation.count({
        where: {
          status: 'PENDING',
          dateStart: {
            gte: new Date(new Date().setHours(0, 0, 0, 0)),
            lt: new Date(new Date().setHours(23, 59, 59, 999))
          }
        }
      });

      // 🛡️ Operaciones en período de gracia (creadas hace menos de 3 minutos)
      const gracePeriodOperations = await this.operationService['prisma'].operation.count({
        where: {
          status: 'PENDING',
          createAt: {
            gte: threeMinutesAgo
          }
        }
      });

      return {
        message: 'Estado del sistema de operaciones',
        data: {
          totalPendingOverdue: totalPending,
          todayPending: todayPending,
          gracePeriodOperations: gracePeriodOperations,
          systemOptimization: {
            isInDeepSleep: systemStatus.isInDeepSleep,
            consecutiveEmptyRuns: systemStatus.consecutiveEmptyRuns,
            lastProcessedTime: systemStatus.lastProcessedTime,
            status: systemStatus.isInDeepSleep ? 'deep_sleep' : 'active'
          },
          systemStatus: totalPending > gracePeriodOperations ? 'needs_attention' : 'healthy',
          lastChecked: new Date().toISOString(),
          gracePeriodInfo: {
            description: 'Operaciones creadas en los últimos 3 minutos que no se activarán automáticamente',
            purpose: 'Permite editar fechas/horas en operaciones duplicadas sin interferencia del sistema automático'
          },
          recommendation: this.getSystemRecommendation(totalPending, gracePeriodOperations, systemStatus.isInDeepSleep)
        },
        status: 200
      };
    } catch (error) {
      throw new BadRequestException((error as Error).message);
    }
  }

  private getSystemRecommendation(totalPending: number, gracePeriodOperations: number, isInDeepSleep: boolean): string {
    if (totalPending > gracePeriodOperations) {
      if (isInDeepSleep) {
        return 'Hay operaciones pendientes y el sistema está en sueño profundo. Usa POST /operation/wake-up para despertar el sistema o POST /operation/initialize-pending para procesamiento inmediato.';
      } else {
        return 'Hay operaciones pendientes que deberían haberse iniciado. Considera ejecutar la inicialización manual.';
      }
    }
    return 'Sistema funcionando correctamente.';
  }

  @Get('summary')
  @ApiOperation({
    summary: 'Resumen de operaciones para el dashboard',
    description:
      'Conteo de operaciones por estado (PENDING/INPROGRESS/COMPLETED/CANCELED/...) calculado en base de datos ' +
      '(sin traer todos los registros) más las 5 operaciones más recientes. Pensado para alimentar las tarjetas ' +
      'y gráficas del dashboard sin paginar todo el dataset en el frontend.',
  })
  @ApiResponse({ status: 200, description: 'Resumen de operaciones' })
  async getSummary(
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number,
  ) {
    return this.operationService.getSummary(siteId, subsiteId);
  }

  @Get()
  @ApiQuery({
    name: 'format',
    required: false,
    enum: ['json', 'excel', 'base64'],
    description:
      'Formato de respuesta: json por defecto o excel para exportación',
  })
  async findAll(
    @Query('format') format: 'json' | 'excel' | 'base64',
    @Res({ passthrough: true }) res: Response,
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number,
  ) {
    const response = await this.operationService.findAll(siteId, subsiteId);

    if (!Array.isArray(response)) {
      return response;
    }
    if (format === 'excel') {
      const { buffer, fileName } =
        await this.operationExportService.exportProgramming(response);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`); // Asegura que el archivo se descargue con el nombre correcto
      return res.send(buffer);
    }
    if (format === 'base64') {
      const { buffer, fileName } =
        await this.operationExportService.exportProgramming(response); // Reutilizamos el mismo método de exportación para generar  Excel
      return {
        base64: buffer.toString('base64'),
        fileName,
      };
    }
    return response;
  }

  @Get('analytics/worker-distribution')
  @ApiOperation({
    summary: 'Get worker distribution by hour for a specific date',
  })
  async getWorkerDistributionByHour(
    @Query(new ValidationPipe({ transform: true, whitelist: true }))
    queryDto: WorkerDistributionQueryDto,
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number,
  ) {
    if (!queryDto.date) {
      const today = getColombianDateTime();
      queryDto.date = today.toISOString().split('T')[0];
    }
    return this.workerAnalyticsService.getWorkerDistributionByHour(
      queryDto.date,
      siteId,
      subsiteId,
    );
  }

  @Get('analytics/worker-hours')
  @ApiOperation({ summary: 'Get monthly report of hours worked per worker' })
  async getWorkerHoursReport(
    @Query(new ValidationPipe({ transform: true, whitelist: true }))
    queryDto: WorkerHoursReportQueryDto,
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number,
  ) {
    const month = queryDto.month || new Date().getMonth() + 1;
    const year = queryDto.year || new Date().getFullYear();
    return this.workerAnalyticsService.getWorkerHoursReport(
      month,
      year,
      siteId,
      subsiteId,
    );
  }

  @Get('paginated')
  @ApiOperation({
    summary: 'Obtener operaciones con paginación y filtros opcionales',
    description: `
    Endpoint optimizado para manejar grandes volúmenes de datos (1000+ registros).
    
    **Características:**
    - Paginación inteligente que ajusta automáticamente los límites para datasets grandes
    - Filtros por área, estado, fechas, usuario y búsqueda de texto
    - Metadatos de rendimiento incluidos en la respuesta
    - Cache optimizado para mejor performance
    
    **Para datasets > 1000 registros:**
    - Límite máximo automático: 100 registros por página
    - Recomendación de usar filtros para reducir el conjunto de datos
    - Información adicional de rendimiento en la respuesta
    
    **Ejemplos de uso:**
    
    Paginación básica:
    \`GET /operation/paginated?page=1&limit=50\`
    
    Con filtros por estado:
    \`GET /operation/paginated?page=1&limit=20&status=PENDING,INPROGRESS\`
    
    Con filtro por área y fecha:
    \`GET /operation/paginated?jobAreaId=5&dateStart=2024-01-01&dateEnd=2024-12-31\`
    
    Búsqueda de texto:
    \`GET /operation/paginated?search=proyecto&limit=30\`
    `,
    tags: ['Operations', 'Pagination']
  })
  @ApiQuery({
    name: 'page',
    required: false,
    type: Number,
    description: 'Número de página (por defecto: 1)',
    example: 1,
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Elementos por página. Máximo: 500, Recomendado para datasets grandes: 100',
    example: 10,
  })
  @ApiQuery({
    name: 'status',
    required: false,
    type: [String],
    description: 'Filtrar por estado(s). Puede ser un array separado por comas',
    example: 'PENDING,INPROGRESS',
  })
  @ApiQuery({
    name: 'jobAreaId',
    required: false,
    type: Number,
    description: 'ID del área de trabajo para filtrar',
    example: 1,
  })
  @ApiQuery({
    name: 'dateStart',
    required: false,
    type: String,
    description: 'Fecha de inicio mínima (formato: YYYY-MM-DD)',
    example: '2024-01-01',
  })
  @ApiQuery({
    name: 'dateEnd',
    required: false,
    type: String,
    description: 'Fecha de fin máxima (formato: YYYY-MM-DD)',
    example: '2024-12-31',
  })
  @ApiQuery({
    name: 'inChargedId',
    required: false,
    type: Number,
    description: 'ID del usuario encargado',
    example: 1,
  })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description: 'Búsqueda por operación, código o subservicio',
    example: 'proyecto',
  })
  @ApiQuery({
    name: 'activatePaginated',
    required: false,
    type: Boolean,
    description: 'OBSOLETO: Siempre se aplica paginación para evitar saturación. Por defecto: true',
    example: true,
  })
  @ApiResponse({
    status: 200,
    description: 'Operaciones obtenidas exitosamente con paginación optimizada',
    schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: 'Lista de operaciones para la página actual',
          items: {
            type: 'object',
            description: 'Datos completos de la operación con relaciones incluidas'
          }
        },
        pagination: {
          type: 'object',
          properties: {
            totalItems: {
              type: 'number',
              description: 'Total de registros en la base de datos',
              example: 2500
            },
            currentPage: {
              type: 'number',
              description: 'Página actual',
              example: 1
            },
            totalPages: {
              type: 'number',
              description: 'Total de páginas disponibles',
              example: 25
            },
            itemsPerPage: {
              type: 'number',
              description: 'Elementos por página',
              example: 100
            },
            hasNextPage: {
              type: 'boolean',
              description: 'Indica si hay página siguiente',
              example: true
            },
            hasPreviousPage: {
              type: 'boolean',
              description: 'Indica si hay página anterior',
              example: false
            },
            isLargeDataset: {
              type: 'boolean',
              description: 'Indica si es un dataset grande (>1000 registros)',
              example: true
            },
            recommendedPageSize: {
              type: 'number',
              description: 'Tamaño de página recomendado para óptimo rendimiento',
              example: 100
            },
            performanceHint: {
              type: 'object',
              description: 'Sugerencias de optimización (solo para datasets grandes)',
              properties: {
                message: {
                  type: 'string',
                  example: 'Dataset grande detectado. Considera usar filtros para reducir el conjunto de datos.'
                },
                recommendedPageSize: {
                  type: 'number',
                  example: 100
                },
                totalDataSizeCategory: {
                  type: 'string',
                  enum: ['large', 'very-large'],
                  example: 'large'
                }
              }
            }
          }
        },
        nextPages: {
          type: 'array',
          description: 'Páginas adicionales pre-cargadas (optimización deshabilitada para datasets grandes)',
          items: {
            type: 'object'
          }
        }
      }
    }
  })
  @ApiResponse({
    status: 400,
    description: 'Parámetros de consulta inválidos'
  })
  @ApiResponse({
    status: 401,
    description: 'Token de autenticación inválido o faltante'
  })
  @ApiResponse({
    status: 403,
    description: 'Sin permisos para acceder a este recurso'
  })
  async findAllPaginated(
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') userRole: Role,
    @Query(new ValidationPipe({ transform: true, whitelist: true }))
    queryParams: PaginatedOperationQueryDto,
    @Query('activatePaginated', new BooleanTransformPipe(true))
    activatePaginated: boolean,
  ) {
    try {
      // Construir el objeto de filtros
      const filters: OperationFilterDto = {};

      if (siteId) {
        filters.id_site = siteId;
      }
      if (subsiteId) {
        filters.id_subsite = subsiteId;
      }
      if (queryParams.status && queryParams.status.length > 0) {
        filters.status = queryParams.status;
      }

      if (queryParams.dateStart) {
        filters.dateStart = queryParams.dateStart;
      }

      if (queryParams.dateEnd) {
        filters.dateEnd = queryParams.dateEnd;
      }

      if (queryParams.jobAreaId && queryParams.jobAreaId > 0) {
        filters.jobAreaId = queryParams.jobAreaId;
      }

      if (queryParams.userId && queryParams.userId > 0) {
        filters.userId = queryParams.userId;
      }

      // El SUPERVISOR solo ve las operaciones donde él es encargado,
      // sin importar el inChargedId que envíe el cliente.
      if (userRole === Role.SUPERVISOR && userId) {
        filters.inChargedId = userId;
      } else if (queryParams.inChargedId && queryParams.inChargedId > 0) {
        filters.inChargedId = queryParams.inChargedId;
      }

      if (queryParams.search && queryParams.search.trim() !== '') {
        filters.search = queryParams.search.trim();
      }

      // Validar y ajustar límite para grandes datasets
      let adjustedLimit = queryParams.limit || 10;

      // Para evitar sobrecarga, sugerir límites menores en requests grandes
      if (adjustedLimit > 200) {
        console.warn(`Límite alto solicitado: ${adjustedLimit}. Considera usar límites menores para mejor rendimiento.`);
      }

      // Obtener los datos paginados con el valor transformado
      const result = await this.operationService.findAllPaginated(
        queryParams.page || 1,
        adjustedLimit,
        filters,
        activatePaginated, // Usar el valor transformado por el pipe
      );

      // Agregar metadatos útiles para el frontend
      if (result.pagination && result.pagination.totalItems > 20) {
        result.pagination['performanceHint'] = {
          message: 'Dataset grande detectado. Considera usar filtros para reducir el conjunto de datos.',
          recommendedPageSize: Math.min(20, adjustedLimit),
          totalDataSizeCategory: result.pagination.totalItems > 5000 ? 'very-large' : 'large'
        };
      }

      return result;
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      throw new Error(`Error processing paginated request: ${(error as Error).message}`);
    }
  }

  @Get('by-status')
  async findByStatus(
    @Query('status') statusParam: StatusOperation | StatusOperation[],
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number,
  ) {
    // Si no se proporciona un parámetro, usar los estados por defecto
    const statuses = statusParam
      ? Array.isArray(statusParam)
        ? statusParam
        : [statusParam]
      : [StatusOperation.INPROGRESS, StatusOperation.PENDING];

    // Validar que todos los estados sean del enum StatusOperation
    const validStatuses = Object.values(StatusOperation);
    const filteredStatuses = statuses.filter((status) =>
      validStatuses.includes(status as StatusOperation),
    ) as StatusOperation[];

    // Si después de filtrar no quedan estados válidos, usar los por defecto
    const statusesToUse =
      filteredStatuses.length > 0
        ? filteredStatuses
        : [StatusOperation.INPROGRESS, StatusOperation.PENDING];

    const response = await this.operationService.findActiveOperations(
      statusesToUse,
      siteId,
      subsiteId,
    );

    if (response['status'] === 404) {
      throw new NotFoundException(response['message']);
    }

    return response;
  }

  @Get('by-date')
  async findByDate(
    @Query('dateStart', DateTransformPipe) dateStart: Date,
    @Query('dateEnd', DateTransformPipe) dateEnd: Date,
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number,
  ) {
    const response = await this.operationService.findOperationRangeDate(
      dateStart,
      dateEnd,
      siteId,
      subsiteId,
    );
    if (response['status'] === 404) {
      throw new NotFoundException(response['message']);
    }
    return response;
  }

  @Get('by-user')
  async findByWorker(
    @CurrentUser('userId') id: number,
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number,
  ) {
    const response = await this.operationService.findOperationByUser(
      id,
      siteId,
      subsiteId,
    );
    if (response['status'] === 404) {
      throw new NotFoundException(response['message']);
    }
    return response;
  }

  // (asignaciones de tabajadores a operaciones)Nuevo endpoint para obtener operaciones por ID de trabajador
  @Get('by-worker/:id_worker')
  @ApiOperation({ summary: 'Obtener operaciones de un trabajador específico' })
  async findOperationsByWorker(
    @Param('id_worker', ParseIntPipe) idWorker: number,
    @Query('page') page = '1',
    @Query('limit') limit?: string,
    @Query('status') status?: string,
    @CurrentUser('siteId') siteId?: number,
  ) {
    const parsedLimit = limit ? Number(limit) : undefined;
    const statuses = status ? status.split(',') : ['INPROGRESS'];
    const response = await this.operationService.findByWorker(
      idWorker,
      siteId,
      Number(page),
      parsedLimit,
      statuses,
    );
    if (response?.['status'] === 404) throw new NotFoundException(response['message']);
    if (response?.['status'] === 403) throw new ForbiddenException(response['message']);
    return response;
  }

  @Get('detailsTariff/:id')
  async getOperationWithDetailedTariffs(@Param('id', ParseIntPipe) id: number) {
    const response =
      await this.operationService.getOperationWithDetailedTariffs(id);
    if (response['status'] === 404) {
      throw new NotFoundException(response['message']);
    }
    return response;
  }

  @Get(':id')
  async findOne(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number,
  ) {
    const response = await this.operationService.findOne(id, siteId, subsiteId);
    if (response['status'] === 404) {
      throw new NotFoundException(response['message']);
    }
    return response;
  }

  @Patch(':id/vessel')
  @ApiOperation({
    summary: 'Actualizar la embarcación (motorShip) de una operación',
    description: `
Actualiza únicamente el campo 'motorShip' (Embarcación) de la operación, sin
pasar por el flujo completo de actualización (que maneja trabajadores, grupos
y cambios de estado). Pensado para editarse rápidamente desde la pantalla de
la Bill, incluso cuando la operación ya está COMPLETED.

**Ejemplo de uso:**
\`\`\`json
PATCH /operation/17702/vessel
{
  "motorShip": "MSC ANNA"
}
\`\`\`
    `,
  })
  @ApiParam({ name: 'id', description: 'ID de la operación', type: 'number' })
  @ApiResponse({ status: 200, description: 'Embarcación actualizada exitosamente' })
  @ApiResponse({ status: 400, description: 'The vessel is not in the catalog (GET /vessels)' })
  @ApiResponse({ status: 404, description: 'Operación no encontrada' })
  async updateVessel(
    @Param('id', ParseIntPipe) id: number,
    @Body() updateVesselDto: UpdateVesselDto,
  ) {
    return this.operationService.updateVessel(id, updateVesselDto.motorShip);
  }

  @Patch(':id')
  @UsePipes(new DateTransformPipe())
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() updateOperationDto: UpdateOperationDto,
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number,
    @CurrentUser('isSupervisor') isSupervisor: boolean,
    @CurrentUser('role') role: Role,
  ) {
    const response = await this.operationService.update(
      id,
      updateOperationDto,
      subsiteId,
      siteId,
      isSupervisor,
      role === Role.RECEPTION,
    );
    if (response && response['status'] === 404) {
      throw new NotFoundException(response['message']);
    } else if (response && response['status'] === 400) {
      throw new BadRequestException(response['message']);
    }
    return response;
  }

@Delete(':id')
@ApiOperation({
  summary: 'Eliminar operación o grupo',
  description:
    'Siempre se debe enviar un id_group. Si la operación solo tiene un grupo, se elimina toda la operación (solo ADMIN y SUPERADMIN). Si tiene varios grupos, únicamente se elimina el grupo indicado.',
})
@ApiQuery({
  name: 'id_group',
  required: true,
  type: String,
  description: 'UUID del grupo a eliminar',
})
async remove(
  @Param('id', ParseIntPipe) id: number,
  @Query('id_group') id_group: string,
  @CurrentUser('userId') userId: number,
  @CurrentUser('isSupervisor') isSupervisor: number,
  @CurrentUser('isProgrammer') isProgrammer: number,
  @CurrentUser('isAdmin') isAdmin: number,
  @CurrentUser('siteId') siteId: number,
  @CurrentUser('subsiteId') subsiteId: number,
  @CurrentUser('role') role: Role,
  @Query('confirmDelete') confirmDelete?: string,
) {
  if (!id_group) {
    throw new BadRequestException(
      'El parámetro id_group es obligatorio.',
    );
  }

  const response = await this.operationService.remove(
    id,
    isAdmin ? siteId : undefined,
    (isSupervisor || isProgrammer) ? subsiteId : undefined,
    id_group,
    userId,
    confirmDelete === 'true',
    !!isSupervisor,
    role === Role.RECEPTION,
  );

  if (response['status'] === 404) {
    throw new NotFoundException(response['message']);
  }

  if (response['status'] === 400) {
    throw new BadRequestException(response['message']);
  }

  if (response['status'] === 403) {
    throw new ForbiddenException(response['message']);
  }
  if (response['status'] === 409) {
    return response;
}

  return response;
}
@Delete(':id/groups/bulk')
@ApiOperation({
  summary: 'Eliminar múltiples grupos de una operación',
  description:
    'Elimina múltiples grupos. Si al eliminar un grupo este corresponde al último grupo de la operación, se eliminará automáticamente toda la operación (solo ADMIN y SUPERADMIN).',
})
@ApiBody({
  description: 'Array de IDs de grupos a eliminar',
  schema: {
    type: 'object',
    properties: {
      id_groups: {
        type: 'array',
        items: {
          type: 'string',
        },
        example: [
          '83f2e536-f56c-4af4-8cf6-28b880b89309',
          'a19a3bde-a8c8-4b7e-a8cc-cd24e51f8d67',
          'f4d3c2b1-a0e9-4d8c-b7a6-5e4d3c2b1a09',
        ],
        description: 'Lista de UUIDs de los grupos a eliminar',
      },
    },
    required: ['id_groups'],
  },
})
async removeMultipleGroups(
  @Param('id', ParseIntPipe) id: number,
  @Body('id_groups') id_groups: string[],
  @CurrentUser('userId') userId: number,
  @CurrentUser('isSupervisor') isSupervisor: number,
  @CurrentUser('isProgrammer') isProgrammer: number,
  @CurrentUser('isAdmin') isAdmin: number,
  @CurrentUser('siteId') siteId: number,
  @CurrentUser('subsiteId') subsiteId: number,
  @CurrentUser('role') role: Role,
  @Query('confirmDelete') confirmDelete?: string,
) {
  if (!id_groups || !Array.isArray(id_groups) || id_groups.length === 0) {
    throw new BadRequestException(
      'Se requiere un array de id_groups con al menos un elemento',
    );
  }

  const response = await this.operationService.removeMultipleGroups(
    id,
    id_groups,
    isAdmin ? siteId : undefined,
    (isSupervisor || isProgrammer) ? subsiteId : undefined,
    userId,
    confirmDelete === 'true',
    !!isSupervisor,
    role === Role.RECEPTION,
  );

  if (response['status'] === 404) {
    throw new NotFoundException(response['message']);
  }

  if (response['status'] === 400) {
    throw new BadRequestException(response['message']);
  }

  if (response['status'] === 403) {
    throw new ForbiddenException(response['message']);
  }

  if (response['status'] === 207) {
    return response;
  }

  return response;
}


  // Nuevo endpoint para exportar operaciones
  @Post('export')
  @ApiOperation({
    summary: 'Exportar operaciones en XLSX (WORKER/NORMAL)',
  })
  @ApiConsumes('application/x-www-form-urlencoded', 'application/json')
  @ApiBody({
    required: true,
    schema: {
      type: 'object',
      required: ['reportType', 'dateStart', 'dateEnd'],
      properties: {
        reportType: {
          type: 'string',
          enum: ['WORKER', 'NORMAL'],
          example: 'NORMAL',
        },
        dateStart: {
          type: 'string',
          example: '2026-03-01',
        },
        dateEnd: {
          type: 'string',
          example: '2026-03-19',
        },
        status: {
          type: 'string',
          example: 'COMPLETED',
        },
        jobAreaIds: {
          type: 'string',
          example: '1,2,3',
        },
        inChargedId: {
          type: 'number',
          example: 10,
        },
        search: {
          type: 'string',
          example: 'muelle norte',
        },
      },
    },
  })
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async exportOperations(
    @Body() body: any,
    @Body('reportType', new ParseEnumPipe(ExportReportType))
    reportType: ExportReportType,
    @Body('dateStart') dateStart: string,
    @Body('dateEnd') dateEnd: string,
    @CurrentUser() user: any,
    @CurrentUser('userId') userIdClaim: number,
    @CurrentUser('siteId') siteIdClaim: number,
    @CurrentUser('subsiteId') subsiteIdClaim: number,
    @CurrentUser('role') userRole: Role,
  ): Promise<StreamableFile> {
    const userId = userIdClaim ?? user?.userId ?? user?.id;
    const siteId = siteIdClaim ?? user?.siteId;
    const subsiteId = subsiteIdClaim ?? user?.subsiteId;

    const normalizeStringArray = (value: unknown): string[] | undefined => {
      if (!value) return undefined;
      if (Array.isArray(value)) return value.map(String);
      if (typeof value === 'string') return value.split(',').map(v => v.trim());
      return undefined;
    };

    const normalizeNumberArray = (value: unknown): number[] | undefined => {
      if (!value) return undefined;
      if (Array.isArray(value)) return value.map(Number);
      if (typeof value === 'string') return value.split(',').map(v => Number(v.trim()));
      return undefined;
    };

    const dto: ExportOperationsDto = {
      reportType,
      filters: {
        dateStart,
        dateEnd,
        status: normalizeStringArray(body?.status),
        jobAreaIds: normalizeNumberArray(body?.jobAreaIds),
        // El SUPERVISOR solo exporta sus propias operaciones
        inChargedId:
          userRole === Role.SUPERVISOR && userId
            ? Number(userId)
            : body?.inChargedId
              ? Number(body.inChargedId)
              : undefined,
        search: body?.search,
      },
    };

    const exportResult = await this.operationExportService.export(dto, {
      userId,
      siteId,
      subsiteId,
    });

    // console.log('Export result:', body);

    if ('noContent' in exportResult) {
      throw new NotFoundException('No hay datos para exportar');
    }

    const { buffer, fileName } = exportResult;

    return new StreamableFile(buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="${fileName}"`,
    });
  }
}
