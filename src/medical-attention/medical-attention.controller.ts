import { Body, Controller, Get, HttpException, Param, Patch, Post, Query, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { CurrentUser } from 'src/auth/decorators/current-user.decorator';
import { SiteInterceptor } from 'src/common/interceptors/site.interceptor';
import { ParseIntPipe } from 'src/pipes/parse-int/parse-int.pipe';
import { CloseMedicalAttentionDto, CreateMedicalAttentionDto, FilterMedicalAttentionDto } from './dto/medical-attention.dto';
import { MedicalAttentionService } from './medical-attention.service';

const EXAMPLE = {
  id: 4,
  id_worker: 120,
  id_site: 1,
  reportDate: '2026-11-27',
  observation: 'Llamó al supervisor: dolor de estómago, no irá al médico.',
  previousStatus: 'AVALIABLE',
  status: 'OPEN',
  days: 1,
  worker: { id: 120, name: 'NOMBRE DEL TRABAJADOR', dni: '1000000001', code: '220', payroll_code: '100001', status: 'MEDICAL_ATTENTION' },
  reportedBy: { id: 40, name: 'NOMBRE DEL USUARIO', role: 'GH' },
  supervisors: [{ id: 60, name: 'NOMBRE DEL SUPERVISOR', role: 'SUPERVISOR' }],
  calledAttention: null,
  closedAt: null,
  closedBy: null,
  closeReason: null,
  closeReasonOther: null,
  processType: null,
  closeObservation: null,
  inability: null,
};

const READ_ROLES = [Role.SUPERADMIN, Role.ADMIN, Role.GH, Role.SUPERVISOR, Role.RECEPTION, Role.NOMINA];

@ApiTags('Medical attention')
@Controller('medical-attention')
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(SiteInterceptor)
@ApiBearerAuth('access-token')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'User role is not allowed' })
export class MedicalAttentionController {
  constructor(private readonly service: MedicalAttentionService) {}

  private handle<T>(response: T) {
    const error = response as { status?: number; message?: string };
    // Los casos tienen status de texto (OPEN/CLOSED); los errores, numérico
    if (typeof error?.status === 'number' && error.message) throw new HttpException(error.message, error.status);
    return response;
  }

  @Post()
  @Roles(Role.SUPERADMIN, Role.ADMIN, Role.GH, Role.NOMINA, Role.SUPERVISOR, Role.RECEPTION)
  @ApiOperation({
    summary: 'Report a worker in medical attention',
    description:
      'The worker said they are sick but has no certificate yet. The worker becomes MEDICAL_ATTENTION (cannot be assigned to operations), ' +
      'a notification goes to GH users of the worker site and to the supervisors in charge, and they are emailed (users with email). ' +
      'A SUPERVISOR reporter is the supervisor in charge; other roles must send supervisorIds, one or more (see GET /medical-attention/supervisors). ' +
      'The observation is required and the date is today (Colombia). pendingAssignments lists the operations the worker is still scheduled in. ' +
      'Roles: SUPERADMIN, ADMIN, GH, NOMINA, SUPERVISOR, RECEPTION.',
  })
  @ApiResponse({ status: 201, description: 'Case opened', schema: { example: { ...EXAMPLE, notificationId: 12, emailRecipients: 3, pendingAssignments: [] } } })
  @ApiResponse({ status: 400, description: 'Missing or too short observation, or missing/invalid supervisorIds' })
  @ApiResponse({ status: 404, description: 'Worker not found' })
  @ApiResponse({ status: 409, description: 'Worker already has an open case or is not AVALIABLE/ASSIGNED' })
  async report(
    @Body() dto: CreateMedicalAttentionDto,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    return this.handle(await this.service.report(dto, { userId, role, siteId }));
  }

  @Get()
  @Roles(...READ_ROLES)
  @ApiOperation({
    summary: 'List medical attention cases',
    description: 'Cases of the user site (SUPERADMIN: all), open first. Default status OPEN. Roles: SUPERADMIN, ADMIN, GH, SUPERVISOR, RECEPTION, NOMINA.',
  })
  @ApiResponse({ status: 200, description: 'Cases', schema: { example: [EXAMPLE] } })
  list(
    @Query() filter: FilterMedicalAttentionDto,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    return this.service.list(filter, { userId, role, siteId });
  }

  @Get('supervisors')
  @Roles(Role.SUPERADMIN, Role.ADMIN, Role.GH, Role.NOMINA, Role.SUPERVISOR, Role.RECEPTION)
  @ApiOperation({
    summary: 'Supervisors that can be notified',
    description: 'Active SUPERVISOR users of the worker site, to choose who is notified when the reporter is not a supervisor. Roles: SUPERADMIN, ADMIN, GH, NOMINA, SUPERVISOR, RECEPTION.',
  })
  @ApiQuery({ name: 'id_worker', required: true, example: 120 })
  @ApiResponse({ status: 200, description: 'Supervisors', schema: { example: [{ id: 60, name: 'NOMBRE DEL SUPERVISOR', email: 'supervisor@empresa.com' }] } })
  @ApiResponse({ status: 404, description: 'Worker not found' })
  async supervisors(
    @Query('id_worker', ParseIntPipe) id_worker: number,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    return this.handle(await this.service.supervisors(id_worker, { userId, role, siteId }));
  }

  @Get(':id')
  @Roles(...READ_ROLES)
  @ApiOperation({ summary: 'Get a medical attention case', description: 'Roles: SUPERADMIN, ADMIN, GH, SUPERVISOR, RECEPTION, NOMINA.' })
  @ApiParam({ name: 'id', example: 4 })
  @ApiResponse({ status: 200, description: 'Case', schema: { example: { ...EXAMPLE, pendingAssignments: [] } } })
  @ApiResponse({ status: 404, description: 'Case not found' })
  async findOne(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    return this.handle(await this.service.findOne(id, { userId, role, siteId }));
  }

  @Patch(':id/close')
  @Roles(Role.SUPERADMIN, Role.ADMIN, Role.GH, Role.NOMINA)
  @ApiOperation({
    summary: 'Close a medical attention case',
    description:
      'GH closes the case with a concept (WITHOUT_TRIAGE, WITH_TRIAGE, RETURNED_WITH_INABILITY or OTHER with reasonOther), ' +
      'the process type (DISCIPLINARY / NON_DISCIPLINARY) and a required observation. ' +
      'The worker goes back to AVALIABLE (or PERMISSION/DISABLE if one is active). Registering an inability closes the case automatically. ' +
      'Every close creates an INASSISTANCE fault (called attention) with the case data and notifies GH, the supervisors in charge and the reporter in Planner only (no email). ' +
      'Roles: SUPERADMIN, ADMIN, GH, NOMINA.',
  })
  @ApiParam({ name: 'id', example: 4 })
  @ApiResponse({ status: 200, description: 'Case closed', schema: { example: { ...EXAMPLE, status: 'CLOSED', closeReason: 'WITHOUT_TRIAGE', processType: 'NON_DISCIPLINARY' } } })
  @ApiResponse({ status: 404, description: 'Case not found' })
  @ApiResponse({ status: 409, description: 'Case already closed' })
  async close(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CloseMedicalAttentionDto,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    return this.handle(await this.service.close(id, dto, { userId, role, siteId }));
  }
}
