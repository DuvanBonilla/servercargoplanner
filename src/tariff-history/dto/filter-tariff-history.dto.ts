import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export const TARIFF_HISTORY_SORT_FIELDS = [
  'createdAt',
  'valid_from',
  'valid_to',
  'code',
  'subTaskName',
  'clientName',
  'costCenterName',
  'unitOfMeasureName',
  'facturationUnitName',
  'paysheet_tariff',
  'facturation_tariff',
] as const;

export type TariffHistorySortField = (typeof TARIFF_HISTORY_SORT_FIELDS)[number];

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export class ExportTariffHistoryDto {
  @ApiPropertyOptional({
    description: 'Versions in force on or after this date (YYYY-MM-DD, Colombia time)',
    example: '2027-01-01',
  })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'dateFrom must be formatted as YYYY-MM-DD' })
  dateFrom?: string;

  @ApiPropertyOptional({
    description: 'Versions in force on or before this date (YYYY-MM-DD, Colombia time)',
    example: '2027-12-31',
  })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'dateTo must be formatted as YYYY-MM-DD' })
  dateTo?: string;

  @ApiPropertyOptional({ description: 'Client ID' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  id_client?: number;

  @ApiPropertyOptional({ description: 'Cost center ID' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  id_costCenter?: number;

  @ApiPropertyOptional({
    description:
      'ACTIVE: version in force today. SCHEDULED: version that starts later. INACTIVE: superseded version or inactive tariff',
    enum: ['ACTIVE', 'INACTIVE', 'SCHEDULED'],
  })
  @IsOptional()
  @IsIn(['ACTIVE', 'INACTIVE', 'SCHEDULED'])
  status?: 'ACTIVE' | 'INACTIVE' | 'SCHEDULED';

  @ApiPropertyOptional({ description: 'Tariff code or service name' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({
    description: 'Column to sort by (default: createdAt, last modified first)',
    enum: TARIFF_HISTORY_SORT_FIELDS,
  })
  @IsOptional()
  @IsIn(TARIFF_HISTORY_SORT_FIELDS as unknown as string[])
  sortBy?: TariffHistorySortField;

  @ApiPropertyOptional({ description: 'Sort direction (default: desc)', enum: ['asc', 'desc'] })
  @IsOptional()
  @IsIn(['asc', 'desc'])
  sortDir?: 'asc' | 'desc';
}

export class FilterTariffHistoryDto extends ExportTariffHistoryDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 10, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
