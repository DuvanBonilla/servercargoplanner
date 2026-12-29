import { BadRequestException, Controller, Get, HttpException, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { MAX_IMPORT_MONTHS, VesselService } from './vessel.service';

const EXAMPLE = [
  {
    omi: '9445899',
    name: 'MSC CALIDRIS III',
    vesselType: 'TRANSPORTADOR DE CONTENEDORES',
    flag: 'CHIPRE',
    lastEta: '2026-12-28',
    approximate: false,
  },
];

@ApiTags('Vessels')
@Controller('vessels')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
export class VesselController {
  constructor(private readonly vesselService: VesselService) {}

  @Get()
  @ApiOperation({
    summary: 'Search vessels by name',
    description:
      'Autocomplete over the local catalog of vessels that call at Colombian ports (source: DIMAR). Returns names containing every typed word. ' +
      'When there is no match, returns the most similar names with approximate=true (e.g. MAERKS BOGOR -> MAERSK BOGOR). Any authenticated user.',
  })
  @ApiQuery({ name: 'search', required: true, example: 'calidris', description: 'Vessel name or part of it, at least 2 characters' })
  @ApiQuery({ name: 'limit', required: false, example: 15, description: 'Maximum results (up to 50)' })
  @ApiResponse({ status: 200, description: 'Matching vessels', schema: { example: EXAMPLE } })
  search(@Query('search') search = '', @Query('limit') limit?: string) {
    return this.vesselService.search(search, Number(limit) || 15);
  }

  @Get('summary')
  @Roles(Role.SUPERADMIN, Role.ADMIN)
  @ApiOperation({ summary: 'Vessel catalog size', description: 'Number of vessels loaded and date of the last update. Roles: SUPERADMIN, ADMIN.' })
  @ApiResponse({ status: 200, description: 'Catalog size', schema: { example: { total: 5000, lastUpdate: '2026-12-29T08:30:00.000Z' } } })
  @ApiResponse({ status: 403, description: 'User role is not allowed' })
  summary() {
    return this.vesselService.summary();
  }

  @Post('import/remote')
  @Roles(Role.SUPERADMIN, Role.ADMIN)
  @ApiOperation({
    summary: 'Import vessels from DIMAR',
    description:
      'Loads the vessels of the international traffic movements published by DIMAR. Recreational vessels are left out. Existing vessels are updated. ' +
      'The server does it by itself when the catalog is empty and every day at 3:30 a.m. (VESSEL_AUTO_IMPORT=false disables both). Roles: SUPERADMIN, ADMIN.',
  })
  @ApiQuery({ name: 'months', required: false, example: 36, description: `Months of history to read (1 to ${MAX_IMPORT_MONTHS}, default 36)` })
  @ApiResponse({ status: 201, description: 'Import result', schema: { example: { source: 'DIMAR', received: 31235, skipped: 3226, imported: 5000, created: 12, total: 5012 } } })
  @ApiResponse({ status: 400, description: 'Invalid months' })
  @ApiResponse({ status: 403, description: 'User role is not allowed' })
  @ApiResponse({ status: 409, description: 'An import is already running' })
  @ApiResponse({ status: 502, description: 'DIMAR is unavailable' })
  async importRemote(@Query('months') months?: string) {
    const value = months === undefined ? undefined : Number(months);
    if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > MAX_IMPORT_MONTHS)) {
      throw new BadRequestException(`months must be an integer between 1 and ${MAX_IMPORT_MONTHS}`);
    }
    const result = await this.vesselService.importRemote(value);
    if ('message' in result) throw new HttpException(result.message, result.status);
    return result;
  }
}
