import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpException,
  Param,
  Patch,
  Post,
  Query,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ReceptionChannel, ReceptionStatus, Role } from '@prisma/client';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { CurrentUser } from 'src/auth/decorators/current-user.decorator';
import { SiteInterceptor } from 'src/common/interceptors/site.interceptor';
import { ParseIntPipe } from 'src/pipes/parse-int/parse-int.pipe';
import type { UploadedCertificate } from './service/certificate-extraction.service';
import { InabilityReceptionService } from './service/inability-reception.service';

const CHANNELS = Object.values(ReceptionChannel);
const STATUSES = [...Object.values(ReceptionStatus), 'ALL'];
const READ_ROLES = [Role.SUPERADMIN, Role.ADMIN, Role.GH, Role.RECEPTION, Role.NOMINA];
const REVIEW = [Role.SUPERADMIN, Role.ADMIN, Role.NOMINA];

const EXAMPLE = {
  id: 7,
  id_worker: 120,
  channel: 'WHATSAPP',
  originalReceived: false,
  observation: 'Llegó por WhatsApp al supervisor',
  documentName: 'incapacidad.jpg',
  status: 'PENDING',
  createAt: '2026-12-01T14:10:00.000Z',
  worker: { id: 120, name: 'NOMBRE DEL TRABAJADOR', dni: '1000000001' },
  receivedBy: { id: 41, name: 'NOMBRE DE RECEPCIÓN', role: 'RECEPTION' },
  reviewedBy: null,
  inability: null,
  reading: { format: 'AI_EPS', engine: 'openai', startDate: '2026-11-30', endDate: '2026-12-02', days: 3, entity: 'EPS', warnings: [] },
  seenBy: [{ id: 50, name: 'NOMBRE DE NÓMINA', role: 'NOMINA', readAt: '2026-12-01T14:30:00.000Z' }],
};

@ApiTags('Inability reception')
@Controller('inability-receptions')
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(SiteInterceptor)
@ApiBearerAuth('access-token')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'User role is not allowed or worker of another site' })
export class InabilityReceptionController {
  constructor(private readonly service: InabilityReceptionService) {}

  private handle<T>(response: T) {
    const error = response as { status?: unknown; message?: string; details?: Record<string, unknown> };
    if (typeof error?.status === 'number' && error.message) {
      throw new HttpException({ statusCode: error.status, message: error.message, ...(error.details ?? {}) }, error.status);
    }
    return response;
  }

  @Post()
  @Roles(Role.SUPERADMIN, Role.ADMIN, Role.RECEPTION)
  @ApiOperation({
    summary: 'Receive an inability certificate',
    description:
      'Reception receives the certificate of the selected worker. It is read ONCE (local reader or AI) and the reading is stored with the file ' +
      'SHA-256: the same file cannot be received again and is never read again. Payroll (NOMINA, ADMIN) of the site is notified. ' +
      'Rejected when the file is not an inability (no AI spent) or the document number read does not match the worker. ' +
      'Roles: SUPERADMIN, ADMIN, RECEPTION.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'id_worker', 'channel'],
      properties: {
        file: { type: 'string', format: 'binary', description: 'Certificate PDF or image (max 15 MB)' },
        id_worker: { type: 'integer', example: 120 },
        channel: { type: 'string', enum: CHANNELS, example: 'WHATSAPP', description: 'How the certificate arrived' },
        originalReceived: { type: 'boolean', example: false, description: 'The physical original was received' },
        observation: { type: 'string', example: 'Llegó por WhatsApp al supervisor' },
      },
    },
  })
  @ApiResponse({ status: 201, description: 'Reception registered and Payroll notified', schema: { example: EXAMPLE } })
  @ApiResponse({ status: 400, description: 'Missing file, invalid worker or channel' })
  @ApiResponse({ status: 404, description: 'Worker not found' })
  @ApiResponse({ status: 409, description: 'ALREADY_RECEIVED (same file), WORKER_MISMATCH, or the worker is DISABLE (already incapacitated) or DEACTIVATED' })
  @ApiResponse({ status: 415, description: 'Unsupported file type' })
  @ApiResponse({ status: 422, description: 'The document is not an inability certificate' })
  @ApiResponse({ status: 503, description: 'Extraction service unavailable' })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 15 * 1024 * 1024 } }))
  async receive(
    @UploadedFile() file: UploadedCertificate | undefined,
    @Body('id_worker') idWorker: string,
    @Body('channel') channel: string,
    @Body('originalReceived') originalReceived: string | boolean | undefined,
    @Body('observation') observation: string | undefined,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    if (!file) throw new BadRequestException('file is required');
    const id_worker = Number(idWorker);
    if (!Number.isInteger(id_worker) || id_worker <= 0) throw new BadRequestException('id_worker must be an integer');
    if (!CHANNELS.includes(channel as ReceptionChannel)) {
      throw new BadRequestException(`channel must be one of the following: ${CHANNELS.join(', ')}`);
    }
    const text = typeof observation === 'string' ? observation.trim().slice(0, 1000) : '';
    return this.handle(
      await this.service.receive(
        file,
        {
          id_worker,
          channel: channel as ReceptionChannel,
          originalReceived: originalReceived === true || originalReceived === 'true',
          observation: text || undefined,
        },
        { userId, role, siteId },
      ),
    );
  }

  @Get()
  @Roles(...READ_ROLES)
  @ApiOperation({
    summary: 'List received inabilities',
    description:
      'Receptions of the user site (SUPERADMIN: all), most recent first, with a summary of the reading and who of Payroll already saw them. ' +
      'Default status PENDING. Roles: SUPERADMIN, ADMIN, GH, RECEPTION, NOMINA.',
  })
  @ApiQuery({ name: 'status', required: false, enum: STATUSES, example: 'PENDING' })
  @ApiQuery({ name: 'id_worker', required: false, example: 120 })
  @ApiResponse({ status: 200, description: 'Receptions', schema: { example: [EXAMPLE] } })
  list(
    @Query('status') status: string | undefined,
    @Query('id_worker') idWorker: string | undefined,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    if (status && !STATUSES.includes(status)) throw new BadRequestException(`status must be one of the following: ${STATUSES.join(', ')}`);
    return this.service.list(
      { status: status as ReceptionStatus | 'ALL' | undefined, id_worker: idWorker ? Number(idWorker) || undefined : undefined },
      { userId, role, siteId },
    );
  }

  @Get(':id')
  @Roles(...READ_ROLES)
  @ApiOperation({ summary: 'Get a received inability', description: 'Roles: SUPERADMIN, ADMIN, GH, RECEPTION, NOMINA.' })
  @ApiParam({ name: 'id', example: 7 })
  @ApiResponse({ status: 200, description: 'Reception', schema: { example: EXAMPLE } })
  @ApiResponse({ status: 404, description: 'Reception not found' })
  async findOne(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    return this.handle(await this.service.findOne(id, { userId, role, siteId }));
  }

  @Get(':id/file')
  @Roles(...READ_ROLES)
  @ApiOperation({ summary: 'Download the received certificate', description: 'Roles: SUPERADMIN, ADMIN, GH, RECEPTION, NOMINA.' })
  @ApiParam({ name: 'id', example: 7 })
  @ApiResponse({ status: 200, description: 'Certificate file' })
  @ApiResponse({ status: 404, description: 'Reception or file not found' })
  async file(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    const file = this.handle(await this.service.file(id, { userId, role, siteId })) as { buffer: Buffer; name: string; mimetype: string };
    return new StreamableFile(file.buffer, { type: file.mimetype, disposition: `inline; filename="${encodeURIComponent(file.name)}"` });
  }

  @Post(':id/open')
  @Roles(...REVIEW)
  @ApiOperation({
    summary: 'Open a received inability to register it',
    description:
      'Marks it as seen by the user and returns the stored reading as a draft (fileToken) for POST /inability/register. ' +
      'The certificate is NOT read again (no AI). Registering with that token marks the reception as REGISTERED. Roles: SUPERADMIN, ADMIN, NOMINA.',
  })
  @ApiParam({ name: 'id', example: 7 })
  @ApiResponse({ status: 201, description: 'Draft with the stored reading (same shape as GET /inability/certificate/drafts)' })
  @ApiResponse({ status: 404, description: 'Reception or file not found' })
  @ApiResponse({ status: 409, description: 'Already registered or returned' })
  async open(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    return this.handle(await this.service.open(id, { userId, role, siteId }));
  }

  @Patch(':id/return')
  @Roles(...REVIEW)
  @ApiOperation({
    summary: 'Return a received inability to Reception',
    description: 'Payroll returns it (illegible, another worker, incomplete...) with a required reason; the receiver is notified. Roles: SUPERADMIN, ADMIN, NOMINA.',
  })
  @ApiParam({ name: 'id', example: 7 })
  @ApiBody({ schema: { type: 'object', required: ['reason'], properties: { reason: { type: 'string', example: 'La foto está borrosa, no se leen las fechas' } } } })
  @ApiResponse({ status: 200, description: 'Reception returned', schema: { example: { ...EXAMPLE, status: 'RETURNED' } } })
  @ApiResponse({ status: 400, description: 'reason is required (5 to 500 characters)' })
  @ApiResponse({ status: 404, description: 'Reception not found' })
  @ApiResponse({ status: 409, description: 'Already registered or returned' })
  async returnToReception(
    @Param('id', ParseIntPipe) id: number,
    @Body('reason') reason: unknown,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    const text = typeof reason === 'string' ? reason.trim() : '';
    if (text.length < 5 || text.length > 500) throw new BadRequestException('reason is required (5 to 500 characters)');
    return this.handle(await this.service.returnToReception(id, text, { userId, role, siteId }));
  }
}
