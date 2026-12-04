import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpException,
  Param,
  Post,
  Query,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ContractType, Role } from '@prisma/client';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { CurrentUser } from 'src/auth/decorators/current-user.decorator';
import { ParseIntPipe } from 'src/pipes/parse-int/parse-int.pipe';
import type { UploadedCertificate } from 'src/inability/service/certificate-extraction.service';
import { formatColombianISODate, getColombianToday } from 'src/common/utils/dateColombia';
import {
  CONTRACT_STATUSES,
  ContractFilters,
  ContractStatusFilter,
  ContractTrackingService,
  NOTICE_FILTERS,
  NoticeFilter,
} from './contract-tracking.service';

const ROLES = [Role.SUPERADMIN, Role.ADMIN, Role.GH, Role.NOMINA];
const TYPES = Object.values(ContractType);

const PERIOD_EXAMPLE = {
  id: 31,
  number: 2,
  total: 4,
  startDate: '2027-04-01',
  endDate: '2027-06-30',
  noticeDate: '2027-05-30',
  noticeStatus: 'DUE',
  daysLeft: 25,
  alertedAt: '2027-05-30T12:00:00.000Z',
  deliveredDate: null,
  documentName: null,
  hasDocument: false,
  noticeUser: null,
  noticeRegisteredAt: null,
  archiveNotifiedAt: null,
  cancelledAt: null,
};
const ROW_EXAMPLE = {
  id: 12,
  worker: { id: 120, name: 'NOMBRE DEL TRABAJADOR', dni: '1000000001', status: 'AVALIABLE' },
  site: { id: 1, name: 'Sede' },
  company: { id: 2, name: 'EMPRESA S.A.S.' },
  contractType: 'FIXED_3_MONTHS_RENEWABLE',
  workerType: 'OPERATIVE',
  startDate: '2027-01-01',
  endDate: '2027-12-30',
  isRelocated: false,
  status: 'ACTIVE',
  daysLeft: 208,
  currentPeriod: PERIOD_EXAMPLE,
  nextExpiry: { date: '2027-06-30', label: 'Periodo 2 de 4', daysLeft: 25 },
  pendingNotices: 1,
  periods: [PERIOD_EXAMPLE],
};

@ApiTags('Contracts')
@Controller('contracts')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth('access-token')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'User role is not allowed' })
export class ContractController {
  constructor(private readonly service: ContractTrackingService) {}

  private handle<T>(response: T) {
    const error = response as { status?: unknown; message?: string };
    if (typeof error?.status === 'number' && error.message) {
      throw new HttpException({ statusCode: error.status, message: error.message }, error.status);
    }
    return response;
  }

  private int(value: string | undefined, name: string, min = 0) {
    if (value === undefined || value === '') return undefined;
    const n = Number(value);
    if (!Number.isInteger(n) || n < min) throw new BadRequestException(`${name} must be an integer >= ${min}`);
    return n;
  }

  private filters(query: Record<string, string | undefined>): ContractFilters {
    if (query.contractType && !TYPES.includes(query.contractType as ContractType)) {
      throw new BadRequestException(`contractType must be one of the following: ${TYPES.join(', ')}`);
    }
    if (query.status && !CONTRACT_STATUSES.includes(query.status as ContractStatusFilter)) {
      throw new BadRequestException(`status must be one of the following: ${CONTRACT_STATUSES.join(', ')}`);
    }
    if (query.notice && !NOTICE_FILTERS.includes(query.notice as NoticeFilter)) {
      throw new BadRequestException(`notice must be one of the following: ${NOTICE_FILTERS.join(', ')}`);
    }
    return {
      search: query.search?.slice(0, 100),
      id_site: this.int(query.id_site, 'id_site', 1),
      id_company: this.int(query.id_company, 'id_company', 1),
      contractType: query.contractType as ContractType | undefined,
      status: query.status as ContractStatusFilter | undefined,
      expiringDays: this.int(query.expiringDays, 'expiringDays'),
      notice: query.notice as NoticeFilter | undefined,
      page: this.int(query.page, 'page', 1),
      limit: this.int(query.limit, 'limit', 1),
    };
  }

  @Get()
  @Roles(...ROLES)
  @ApiOperation({
    summary: 'List contracts',
    description:
      'Contracts of the user site (SUPERADMIN: all, or id_site), ordered by what expires first. nextExpiry is the current period ' +
      '("Periodo 2 de 4") of a FIXED_3_MONTHS_RENEWABLE contract, otherwise the contract end. Each period has the state of its ' +
      'termination letter: UPCOMING, DUE (from 1 month before the period ends), MISSING (period ended without letter), DELIVERED, CANCELLED. ' +
      'Roles: SUPERADMIN, ADMIN, GH, NOMINA.',
  })
  @ApiQuery({ name: 'search', required: false, description: 'Worker name or document', example: '1000000001' })
  @ApiQuery({ name: 'id_site', required: false, example: 1, description: 'Only SUPERADMIN; other roles see their site' })
  @ApiQuery({ name: 'id_company', required: false, example: 2 })
  @ApiQuery({ name: 'contractType', required: false, enum: TYPES })
  @ApiQuery({ name: 'status', required: false, enum: CONTRACT_STATUSES, example: 'ACTIVE', description: 'Default ACTIVE' })
  @ApiQuery({ name: 'expiringDays', required: false, example: 30, description: 'Expiring: current period (or contract) ends within N days' })
  @ApiQuery({ name: 'notice', required: false, enum: NOTICE_FILTERS, description: 'Has a period with this letter state' })
  @ApiQuery({ name: 'page', required: false, example: 1 })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  @ApiResponse({
    status: 200,
    description: 'Contracts page',
    schema: { example: { items: [ROW_EXAMPLE], total: 1, page: 1, limit: 50, summary: { expiring30: 1, noticesDue: 1, noticesMissing: 0 } } },
  })
  list(
    @Query() query: Record<string, string | undefined>,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    return this.service.list(this.filters(query), { userId, role, siteId });
  }

  @Get('export')
  @Roles(...ROLES)
  @ApiOperation({
    summary: 'Download the contracts list as Excel',
    description: 'Same filters as GET /contracts, without pagination. Sheet "Contratos" and sheet "Periodos". Roles: SUPERADMIN, ADMIN, GH, NOMINA.',
  })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'id_site', required: false })
  @ApiQuery({ name: 'id_company', required: false })
  @ApiQuery({ name: 'contractType', required: false, enum: TYPES })
  @ApiQuery({ name: 'status', required: false, enum: CONTRACT_STATUSES })
  @ApiQuery({ name: 'expiringDays', required: false })
  @ApiQuery({ name: 'notice', required: false, enum: NOTICE_FILTERS })
  @ApiResponse({ status: 200, description: 'Excel file (.xlsx)' })
  async export(
    @Query() query: Record<string, string | undefined>,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    const buffer = await this.service.export(this.filters(query), { userId, role, siteId });
    return new StreamableFile(buffer, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: `attachment; filename="contratos-${formatColombianISODate(getColombianToday())}.xlsx"`,
    });
  }

  @Post('sync-periods')
  @Roles(Role.SUPERADMIN)
  @ApiOperation({
    summary: 'Generate missing periods',
    description:
      'Creates the 4 periods of every FIXED_3_MONTHS_RENEWABLE contract that has none (e.g. contracts loaded directly into the database). ' +
      'It also runs every morning before the notice alerts. Roles: SUPERADMIN.',
  })
  @ApiResponse({ status: 201, description: 'Contracts that got their periods', schema: { example: { contracts: 120 } } })
  syncPeriods() {
    return this.service.ensurePeriods();
  }

  @Get(':id')
  @Roles(...ROLES)
  @ApiOperation({ summary: 'Get a contract with its periods', description: 'Roles: SUPERADMIN, ADMIN, GH, NOMINA.' })
  @ApiParam({ name: 'id', example: 12 })
  @ApiResponse({ status: 200, description: 'Contract', schema: { example: ROW_EXAMPLE } })
  @ApiResponse({ status: 404, description: 'Contract not found' })
  async findOne(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    return this.handle(await this.service.findOne(id, { userId, role, siteId }));
  }

  @Post(':id/periods/:number/notice')
  @Roles(...ROLES)
  @ApiOperation({
    summary: 'Register the signed termination letter of a period',
    description:
      'GH delivers the termination letter to the employee 1 month before the period ends and uploads the letter signed by the employee. ' +
      'It is stored in SharePoint (Contratos / Site / Document) and the archive area (ARCHIVE_EMAIL, default archivo@cargoban.com) is ' +
      'notified by email to file it (informative only). Registering again replaces the letter. Roles: SUPERADMIN, ADMIN, GH, NOMINA.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'deliveredDate'],
      properties: {
        file: { type: 'string', format: 'binary', description: 'Signed letter: PDF, JPG or PNG (max 15 MB)' },
        deliveredDate: { type: 'string', example: '2027-05-30', description: 'Day the employee signed the letter (within the period)' },
      },
    },
  })
  @ApiParam({ name: 'id', example: 12 })
  @ApiParam({ name: 'number', example: 2, description: 'Period 1 to 4' })
  @ApiResponse({ status: 201, description: 'Contract with the updated period and archiveNotified', schema: { example: { ...ROW_EXAMPLE, archiveNotified: true } } })
  @ApiResponse({ status: 400, description: 'Missing file or invalid deliveredDate' })
  @ApiResponse({ status: 404, description: 'Contract or period not found' })
  @ApiResponse({ status: 409, description: 'Not a FIXED_3_MONTHS_RENEWABLE contract or the period was cancelled' })
  @ApiResponse({ status: 415, description: 'Unsupported file type' })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 15 * 1024 * 1024 } }))
  async registerNotice(
    @Param('id', ParseIntPipe) id: number,
    @Param('number', ParseIntPipe) number: number,
    @UploadedFile() file: UploadedCertificate | undefined,
    @Body('deliveredDate') deliveredDate: string | undefined,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    if (!file) throw new BadRequestException('file is required');
    if (!deliveredDate) throw new BadRequestException('deliveredDate is required');
    return this.handle(await this.service.registerNotice(id, number, file, deliveredDate, { userId, role, siteId }));
  }

  @Get(':id/periods/:number/notice')
  @Roles(...ROLES)
  @ApiOperation({ summary: 'Download the signed termination letter of a period', description: 'Roles: SUPERADMIN, ADMIN, GH, NOMINA.' })
  @ApiParam({ name: 'id', example: 12 })
  @ApiParam({ name: 'number', example: 2 })
  @ApiResponse({ status: 200, description: 'Signed letter file' })
  @ApiResponse({ status: 404, description: 'Contract, period or letter not found' })
  async noticeFile(
    @Param('id', ParseIntPipe) id: number,
    @Param('number', ParseIntPipe) number: number,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    const file = this.handle(await this.service.noticeFile(id, number, { userId, role, siteId })) as {
      buffer: Buffer;
      name: string;
      mimetype: string;
    };
    return new StreamableFile(file.buffer, { type: file.mimetype, disposition: `inline; filename="${encodeURIComponent(file.name)}"` });
  }
}
