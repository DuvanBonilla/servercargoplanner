import { ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { IsDateString, IsOptional, Matches } from 'class-validator';
import { CreateTariffDto } from './create-tariff.dto';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export class UpdateTariffDto extends PartialType(CreateTariffDto) {
  @ApiPropertyOptional({
    example: '2027-12-31',
    description:
      'New end date (YYYY-MM-DD) of the payroll rate range in force today. The start date cannot be changed.',
  })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'paysheetCurrentEndDate must be YYYY-MM-DD' })
  @IsDateString({ strict: true })
  paysheetCurrentEndDate?: string;

  @ApiPropertyOptional({
    example: '2027-12-31',
    description:
      'New end date (YYYY-MM-DD) of the billing rate range in force today. The start date cannot be changed.',
  })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'facturationCurrentEndDate must be YYYY-MM-DD' })
  @IsDateString({ strict: true })
  facturationCurrentEndDate?: string;
}
