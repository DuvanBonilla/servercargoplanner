import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class CreateMedicalAttentionDto {
  @ApiProperty({ example: 120, description: 'Worker that reported being sick' })
  @Type(() => Number)
  @IsInt()
  id_worker: number;

  @ApiProperty({
    example: 'Llamó al supervisor: dolor de estómago, no irá al médico.',
    description: 'Required: what the worker reported (at least 5 characters)',
  })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MinLength(5)
  @MaxLength(1000)
  observation: string;

  @ApiProperty({
    required: false,
    type: [Number],
    example: [60, 61],
    description:
      'Supervisors to notify (one or more). Required when the reporter is not a SUPERVISOR; a supervisor reporter is the supervisor in charge and this is ignored',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @Type(() => Number)
  @IsInt({ each: true })
  supervisorIds?: number[];
}

export const CLOSE_REASONS = ['RETURNED_TO_WORK', 'OTHER'] as const;

export class CloseMedicalAttentionDto {
  @ApiProperty({ enum: CLOSE_REASONS, example: 'RETURNED_TO_WORK', description: 'RETURNED_TO_WORK = came back without a certificate' })
  @IsIn(CLOSE_REASONS)
  reason: (typeof CLOSE_REASONS)[number];

  @ApiProperty({ example: 'Se presentó a trabajar el día siguiente sin incapacidad.', description: 'Required (at least 5 characters)' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MinLength(5)
  @MaxLength(1000)
  observation: string;
}

export class FilterMedicalAttentionDto {
  @ApiProperty({ required: false, enum: ['OPEN', 'CLOSED', 'ALL'], example: 'OPEN', description: 'Default OPEN' })
  @IsOptional()
  @IsIn(['OPEN', 'CLOSED', 'ALL'])
  status?: 'OPEN' | 'CLOSED' | 'ALL';

  @ApiProperty({ required: false, example: 120 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  id_worker?: number;

  @ApiProperty({ required: false, example: 'perez', description: 'Worker name, document or code' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  search?: string;
}
