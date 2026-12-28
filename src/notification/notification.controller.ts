import { BadRequestException, Body, Controller, Get, HttpException, Param, Patch, Query, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { CurrentUser } from 'src/auth/decorators/current-user.decorator';
import { SiteInterceptor } from 'src/common/interceptors/site.interceptor';
import { ParseIntPipe } from 'src/pipes/parse-int/parse-int.pipe';
import { NotificationService } from './notification.service';

const EXAMPLE_ITEM = {
  id: 12,
  type: 'MEDICAL_ATTENTION_OPENED',
  title: 'Gestión de atención médica',
  message: 'NOMBRE DEL TRABAJADOR (C.C. 1000000001) reportó que no puede asistir. Observación: dolor de estómago.',
  roles: ['GH', 'SUPERVISOR'],
  id_site: 1,
  entityType: 'MEDICAL_ATTENTION',
  entityId: 4,
  createAt: '2026-11-27T13:05:00.000Z',
  read: false,
  readAt: null,
  seenBy: [{ id: 60, name: 'NOMBRE DEL SUPERVISOR', role: 'SUPERVISOR', readAt: '2026-11-27T13:20:00.000Z' }],
};

@ApiTags('Notifications')
@Controller('notifications')
@UseGuards(JwtAuthGuard)
@UseInterceptors(SiteInterceptor)
@ApiBearerAuth('access-token')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
export class NotificationController {
  constructor(private readonly notificationService: NotificationService) {}

  private handle<T>(response: T) {
    const error = response as { status?: number; message?: string };
    if (typeof error?.status === 'number' && error.message) throw new HttpException(error.message, error.status);
    return response;
  }

  @Get()
  @ApiOperation({
    summary: 'List my notifications',
    description:
      'Notifications for the role of the current user in their site (SUPERADMIN and NOMINA: all sites), most recent first, with their read state. ' +
      'Notifications are kept: reading one only marks it as read. Any authenticated role.',
  })
  @ApiQuery({ name: 'unreadOnly', required: false, example: false })
  @ApiQuery({ name: 'limit', required: false, example: 20, description: 'Up to 100' })
  @ApiQuery({ name: 'page', required: false, example: 1 })
  @ApiResponse({ status: 200, description: 'Page of notifications', schema: { example: { items: [EXAMPLE_ITEM], total: 1, page: 1, limit: 20, unreadCount: 1 } } })
  list(
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
    @Query('unreadOnly') unreadOnly?: string,
    @Query('limit') limit?: string,
    @Query('page') page?: string,
  ) {
    return this.notificationService.list(
      { userId, role, siteId },
      { unreadOnly: unreadOnly === 'true', limit: limit ? Number(limit) || 20 : 20, page: page ? Number(page) || 1 : 1 },
    );
  }

  @Get('unread-count')
  @ApiOperation({ summary: 'Count my unread notifications', description: 'Any authenticated role.' })
  @ApiResponse({ status: 200, description: 'Unread count', schema: { example: { unreadCount: 3 } } })
  async unreadCount(@CurrentUser('userId') userId: number, @CurrentUser('role') role: string, @CurrentUser('siteId') siteId: number) {
    return { unreadCount: await this.notificationService.unreadCount({ userId, role, siteId }) };
  }

  @Patch('read-all')
  @ApiOperation({ summary: 'Mark all my notifications as read', description: 'Any authenticated role.' })
  @ApiResponse({ status: 200, description: 'Marked', schema: { example: { marked: 3, unreadCount: 0 } } })
  markAllRead(@CurrentUser('userId') userId: number, @CurrentUser('role') role: string, @CurrentUser('siteId') siteId: number) {
    return this.notificationService.markAllRead({ userId, role, siteId });
  }

  @Patch('seen')
  @ApiOperation({
    summary: 'Mark the notifications shown on screen as seen',
    description:
      'Called when the notifications page shows them, so seeing one counts as reading it (no click needed). ' +
      'Only notifications addressed to the user are marked; other ids are ignored. Any authenticated role.',
  })
  @ApiBody({ schema: { type: 'object', required: ['ids'], properties: { ids: { type: 'array', items: { type: 'integer' }, example: [12, 13] } } } })
  @ApiResponse({ status: 200, description: 'Marked', schema: { example: { marked: 2, unreadCount: 0 } } })
  @ApiResponse({ status: 400, description: 'ids must be an array of integers' })
  markSeen(
    @Body('ids') ids: unknown,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    if (!Array.isArray(ids) || ids.length > 200 || !ids.every((id) => Number.isInteger(id))) {
      throw new BadRequestException('ids must be an array of up to 200 integers');
    }
    return this.notificationService.markSeen(ids as number[], { userId, role, siteId });
  }

  @Patch(':id/read')
  @ApiOperation({ summary: 'Mark a notification as read', description: 'Only notifications addressed to the role and site of the user. Any authenticated role.' })
  @ApiParam({ name: 'id', example: 12 })
  @ApiResponse({ status: 200, description: 'Marked', schema: { example: { id: 12, read: true, unreadCount: 2 } } })
  @ApiResponse({ status: 404, description: 'Notification not found for this user' })
  async markRead(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    return this.handle(await this.notificationService.markRead(id, { userId, role, siteId }));
  }

  @Get(':id/reads')
  @ApiOperation({
    summary: 'Who read a notification',
    description: 'Users that read the notification and when (e.g. Reception checks whether Payroll already reviewed it). Same site only. Any authenticated role.',
  })
  @ApiParam({ name: 'id', example: 12 })
  @ApiResponse({
    status: 200,
    description: 'Reads',
    schema: { example: { id: 12, roles: ['NOMINA'], reads: [{ id: 40, name: 'NOMBRE DEL USUARIO', role: 'NOMINA', readAt: '2026-11-27T15:10:00.000Z' }] } },
  })
  @ApiResponse({ status: 404, description: 'Notification not found' })
  async reads(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser('userId') userId: number,
    @CurrentUser('role') role: string,
    @CurrentUser('siteId') siteId: number,
  ) {
    return this.handle(await this.notificationService.reads(id, { userId, role, siteId }));
  }
}
