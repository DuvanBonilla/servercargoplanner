import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';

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

/** Conceptos que se eligen al cerrar a mano (RETURNED_TO_WORK queda solo en casos antiguos) */
export const CLOSE_REASONS = ['WITHOUT_TRIAGE', 'WITH_TRIAGE', 'RETURNED_WITH_INABILITY', 'OTHER'] as const;
export const PROCESS_TYPES = ['DISCIPLINARY', 'NON_DISCIPLINARY'] as const;

export class CloseMedicalAttentionDto {
  @ApiProperty({
    enum: CLOSE_REASONS,
    example: 'WITHOUT_TRIAGE',
    description: 'Close concept: without triage, with triage, came back with an inability certificate, or OTHER (requires reasonOther)',
  })
  @IsIn(CLOSE_REASONS)
  reason: (typeof CLOSE_REASONS)[number];

  @ApiProperty({ required: false, example: 'Cita con medicina laboral', description: 'Required when reason is OTHER (3 to 200 characters)' })
  @ValidateIf((o: CloseMedicalAttentionDto) => o.reason === 'OTHER')
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'reasonOther is required when reason is OTHER' })
  @MinLength(3)
  @MaxLength(200)
  reasonOther?: string;

  @ApiProperty({ enum: PROCESS_TYPES, example: 'NON_DISCIPLINARY', description: 'Disciplinary or non-disciplinary process' })
  @IsIn(PROCESS_TYPES)
  processType: (typeof PROCESS_TYPES)[number];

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
