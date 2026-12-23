import { ApiHideProperty, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { StatusActivation, YES_NO } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsDateString,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Min,
} from 'class-validator';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export class CreateTariffDto {
  @ApiHideProperty()
  @IsString()
  @IsOptional()
  code!: string;

  @ApiProperty({ example: '1' })
  @IsNumber()
  @Type(() => Number)
  id_subtask!: number;

  @ApiProperty({ example: '1' })
  @IsNumber()
  @Type(() => Number)
  id_costCenter!: number;

  @ApiProperty({ example: '1' })
  @IsNumber()
  @Type(() => Number)
  id_unidOfMeasure!: number;

  @ApiProperty({ example: '1' })
  @IsNumber()
  @Type(() => Number)
  @IsOptional()
  id_facturation_unit?: number;

  @ApiProperty({ example: '100.00' })
  @IsNumber()
  @Type(() => Number)
  paysheet_tariff!: number;

  @ApiProperty({ example: '150.00' })
  @IsNumber()
  @Type(() => Number)
  facturation_tariff!: number;

  @ApiProperty({ example: `${Object.values(YES_NO).join(', ')}` })
  @IsEnum(YES_NO, {
    message: `full_tariff debe ser uno de los siguientes valores: ${Object.values(YES_NO).join(', ')}`,
  })
  full_tariff!: YES_NO;

  @ApiProperty({ example: `${Object.values(YES_NO).join(', ')}` })
  @IsEnum(YES_NO, {
    message: `compensatory debe ser uno de los siguientes valores: ${Object.values(YES_NO).join(', ')}`,
  })
  compensatory!: YES_NO;

  @ApiProperty({ example: `${Object.values(YES_NO).join(', ')}` })
  @IsEnum(YES_NO, {
    message: `alternative_paid_service debe ser uno de los siguientes valores: ${Object.values(YES_NO).join(', ')}`,
  })
  alternative_paid_service!: YES_NO;

  @ApiProperty({ example: `${Object.values(YES_NO).join(', ')}` })
  @IsEnum(YES_NO, {
    message: `settle_payment debe ser uno de los siguientes valores: ${Object.values(YES_NO).join(', ')}`,
  })
  settle_payment!: YES_NO;

  @ApiProperty({ example: `${Object.values(YES_NO).join(', ')}` })
  @IsEnum(YES_NO, {
    message: `group_tariff debe ser uno de los siguientes valores: ${Object.values(YES_NO).join(', ')}`,
  })
  group_tariff!: YES_NO;

  @ApiProperty({ example: '16.56' })
  @IsNumber()
  @Type(() => Number)
  @IsOptional()
  agreed_hours!: number;

  @ApiProperty({
    example: 'YES',
    required: false,
    description:
      'Holiday surcharge applies. NO forces FOD, FON, FED, FEN and FAC_FOD, FAC_FON, FAC_FED, FAC_FEN to 1. Defaults to YES.',
  })
  @IsEnum(YES_NO, {
    message: `holiday must be one of: ${Object.values(YES_NO).join(', ')}`,
  })
  @IsOptional()
  holiday?: YES_NO;

  @ApiProperty({
    example: '0.9',
    required: false,
    description:
      'Holiday surcharge added to each ordinary factor (e.g. FOD = OD + 0.9). Informational; the holiday factors are stored as sent.',
  })
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  @IsOptional()
  holiday_surcharge?: number;

  @ApiProperty({
    example: 'YES',
    required: false,
    description:
      'Transport allowance applies to this service. Paid once per worker per day and split across the services of that day. Defaults to YES for Santa Marta site tariffs, NO otherwise.',
  })
  @IsEnum(YES_NO, {
    message: `transport_allowance must be one of: ${Object.values(YES_NO).join(', ')}`,
  })
  @IsOptional()
  transport_allowance?: YES_NO;

  @ApiProperty({ example: '1.00' })
  @IsNumber()
  @Type(() => Number)
  OD!: number;

  @ApiProperty({ example: '1.35' })
  @IsNumber()
  @Type(() => Number)
  ON!: number;

  @ApiProperty({ example: '1.50' })
  @IsNumber()
  @Type(() => Number)
  ED!: number;

  @ApiProperty({ example: '1.75' })
  @IsNumber()
  @Type(() => Number)
  EN!: number;

  @ApiProperty({ example: '1.75' })
  @IsNumber()
  @Type(() => Number)
  FOD!: number;

  @ApiProperty({ example: '2.10' })
  @IsNumber()
  @Type(() => Number)
  FON!: number;

  @ApiProperty({ example: '2.00' })
  @IsNumber()
  @Type(() => Number)
  FED!: number;

  @ApiProperty({ example: '2.50' })
  @IsNumber()
  @Type(() => Number)
  FEN!: number;

    @ApiProperty({ example: '1.00' })
  @IsNumber()
  @Type(() => Number)
  FAC_OD!: number;

  @ApiProperty({ example: '1.35' })
  @IsNumber()
  @Type(() => Number)
  FAC_ON!: number;

  @ApiProperty({ example: '1.50' })
  @IsNumber()
  @Type(() => Number)
  FAC_ED!: number;

  @ApiProperty({ example: '1.75' })
  @IsNumber()
  @Type(() => Number)
  FAC_EN!: number;

  @ApiProperty({ example: '1.75' })
  @IsNumber()
  @Type(() => Number)
  FAC_FOD!: number;

  @ApiProperty({ example: '2.10' })
  @IsNumber()
  @Type(() => Number)
  FAC_FON!: number;

  @ApiProperty({ example: '2.00' })
  @IsNumber()
  @Type(() => Number)
  FAC_FED!: number;

  @ApiProperty({ example: '2.50' })
  @IsNumber()
  @Type(() => Number)
  FAC_FEN!: number;

  @ApiHideProperty()
  @IsNumber()
  @Type(() => Number)
  @IsOptional()
  id_user!: number;

   @ApiProperty({ example: `${Object.values(YES_NO).join(', ')}` })
  @IsEnum(YES_NO, {
    message: `isSpecial debe ser uno de los siguientes valores: ${Object.values(YES_NO).join(', ')}`,
  })
  @IsOptional()
  isSpecial?: YES_NO;

  @ApiProperty({ example: `${Object.values(StatusActivation).join(', ')} ` })
  @IsEnum(StatusActivation, {
    message: `status debe ser uno de los siguientes valores: ${Object.values(StatusActivation).join(', ')}`,
  })
  status!: StatusActivation;

  @ApiPropertyOptional({
    example: '2027-02-01',
    description: 'Start date (YYYY-MM-DD) of the payroll rate and payroll surcharges. Defaults to today.',
  })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'paysheetStartDate must be YYYY-MM-DD' })
  @IsDateString({ strict: true })
  paysheetStartDate?: string;

  @ApiPropertyOptional({
    example: '2027-12-31',
    description: 'End date (YYYY-MM-DD) of the payroll rate. Defaults to December 31 of the start year. An expired rate keeps applying until another one replaces it.',
  })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'paysheetEndDate must be YYYY-MM-DD' })
  @IsDateString({ strict: true })
  paysheetEndDate?: string;

  @ApiPropertyOptional({
    example: '2027-03-01',
    description: 'Start date (YYYY-MM-DD) of the billing rate and billing surcharges. Defaults to today.',
  })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'facturationStartDate must be YYYY-MM-DD' })
  @IsDateString({ strict: true })
  facturationStartDate?: string;

  @ApiPropertyOptional({
    example: '2027-12-31',
    description: 'End date (YYYY-MM-DD) of the billing rate. Defaults to December 31 of the start year.',
  })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'facturationEndDate must be YYYY-MM-DD' })
  @IsDateString({ strict: true })
  facturationEndDate?: string;
}
