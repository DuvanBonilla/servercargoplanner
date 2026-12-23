import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Query,
  StreamableFile,
  UseGuards,
  UseInterceptors,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { CurrentUser } from 'src/auth/decorators/current-user.decorator';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { SiteInterceptor } from 'src/common/interceptors/site.interceptor';
import { ParseIntPipe } from 'src/pipes/parse-int/parse-int.pipe';
import {
  ExportTariffHistoryDto,
  FilterTariffHistoryDto,
} from './dto/filter-tariff-history.dto';
import { TariffHistoryService } from './tariff-history.service';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

@ApiTags('Tariff history')
@Controller('tariff-history')
@UseInterceptors(SiteInterceptor)
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SUPERADMIN, Role.ADMIN)
@ApiBearerAuth('access-token')
@UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
export class TariffHistoryController {
  constructor(private readonly tariffHistoryService: TariffHistoryService) {}

  @Get()
  @ApiOperation({ summary: 'List tariff versions with filters and pagination' })
  findAll(
    @Query() filters: FilterTariffHistoryDto,
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number | null,
  ) {
    return this.tariffHistoryService.findPaginated(filters, { siteId, subsiteId });
  }

  @Delete(':id')
  @Roles(Role.SUPERADMIN)
  @ApiOperation({ summary: 'Delete a scheduled tariff change that has not started yet' })
  async removeScheduled(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number | null,
    @CurrentUser('userId') userId: number,
  ) {
    const result = await this.tariffHistoryService.removeScheduled(
      id,
      { siteId, subsiteId },
      userId,
    );
    if (result === 'NOT_FOUND') {
      throw new NotFoundException('Tariff version not found');
    }
    if (result !== 'REMOVED') {
      throw new BadRequestException(
        'Only a scheduled change that starts a new rate range can be deleted',
      );
    }
    return { message: 'Scheduled change deleted' };
  }

  @Get('filters')
  @ApiOperation({ summary: 'Available clients and cost centers' })
  findFilters(
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number | null,
  ) {
    return this.tariffHistoryService.findFilterOptions({ siteId, subsiteId });
  }

  @Get('export/excel')
  @ApiOperation({ summary: 'Download the tariff history as Excel' })
  @ApiProduces(XLSX)
  exportExcel(
    @Query() filters: ExportTariffHistoryDto,
    @CurrentUser('siteId') siteId: number,
    @CurrentUser('subsiteId') subsiteId: number | null,
  ): StreamableFile {
    const file = this.tariffHistoryService.exportToExcel(filters, { siteId, subsiteId });

    return new StreamableFile(file.stream, {
      type: XLSX,
      disposition: `attachment; filename="${file.fileName}"`,
    });
  }
}
