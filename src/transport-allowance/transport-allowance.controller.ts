import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { CurrentUser } from 'src/auth/decorators/current-user.decorator';
import { ParseIntPipe } from 'src/pipes/parse-int/parse-int.pipe';
import { TransportAllowanceService } from './transport-allowance.service';
import { CreateTransportAllowanceDto, UpdateTransportAllowanceDto } from './dto/create-transport-allowance.dto';
import { TransportAllowanceEntity } from './entities/transport-allowance.entity';

@ApiTags('Transport allowance')
@Controller('transport-allowance')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
export class TransportAllowanceController {
  constructor(private readonly transportAllowanceService: TransportAllowanceService) {}

  private handle(response: any) {
    if (response?.status === 404) throw new NotFoundException(response.message);
    if (response?.status === 409) throw new ConflictException(response.message);
    return response;
  }

  @Post()
  @Roles(Role.SUPERADMIN, Role.ADMIN)
  @ApiOperation({
    summary: 'Create transport allowance for a year',
    description: 'Registers the monthly transport allowance of a year. Previous years are kept as history. Roles: SUPERADMIN, ADMIN.',
  })
  @ApiResponse({ status: 201, description: 'Transport allowance created', type: TransportAllowanceEntity })
  @ApiResponse({ status: 400, description: 'Invalid year or value' })
  @ApiResponse({ status: 403, description: 'User role is not allowed' })
  @ApiResponse({ status: 409, description: 'The year already has a transport allowance' })
  async create(@Body() dto: CreateTransportAllowanceDto, @CurrentUser('userId') userId: number) {
    dto.id_user = userId;
    return this.handle(await this.transportAllowanceService.create(dto));
  }

  @Get()
  @ApiOperation({ summary: 'List transport allowances', description: 'History of the transport allowance by year, most recent first.' })
  @ApiResponse({ status: 200, description: 'Transport allowance history', type: [TransportAllowanceEntity] })
  async findAll() {
    return this.transportAllowanceService.findAll();
  }

  @Get('year/:year')
  @ApiOperation({
    summary: 'Get transport allowance of a year',
    description: 'Transport allowance of the year and its daily value (value / 30), paid once per worker per day.',
  })
  @ApiParam({ name: 'year', type: Number, example: 2026 })
  @ApiResponse({ status: 200, description: 'Transport allowance of the year', type: TransportAllowanceEntity })
  @ApiResponse({ status: 404, description: 'The year has no transport allowance registered' })
  async findByYear(@Param('year', ParseIntPipe) year: number) {
    return this.handle(await this.transportAllowanceService.findByYear(year));
  }

  @Patch(':id')
  @Roles(Role.SUPERADMIN, Role.ADMIN)
  @ApiOperation({ summary: 'Update transport allowance', description: 'Corrects the year or value. Roles: SUPERADMIN, ADMIN.' })
  @ApiParam({ name: 'id', type: Number, example: 1 })
  @ApiResponse({ status: 200, description: 'Transport allowance updated', type: TransportAllowanceEntity })
  @ApiResponse({ status: 403, description: 'User role is not allowed' })
  @ApiResponse({ status: 404, description: 'Transport allowance not found' })
  @ApiResponse({ status: 409, description: 'The year already has a transport allowance' })
  async update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateTransportAllowanceDto) {
    return this.handle(await this.transportAllowanceService.update(id, dto));
  }

  @Delete(':id')
  @Roles(Role.SUPERADMIN, Role.ADMIN)
  @ApiOperation({ summary: 'Delete transport allowance', description: 'Deletes a value registered by mistake. Roles: SUPERADMIN, ADMIN.' })
  @ApiParam({ name: 'id', type: Number, example: 1 })
  @ApiResponse({ status: 200, description: 'Transport allowance deleted', type: TransportAllowanceEntity })
  @ApiResponse({ status: 403, description: 'User role is not allowed' })
  @ApiResponse({ status: 404, description: 'Transport allowance not found' })
  async remove(@Param('id', ParseIntPipe) id: number) {
    return this.handle(await this.transportAllowanceService.remove(id));
  }
}
