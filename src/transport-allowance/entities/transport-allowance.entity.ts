import { ApiProperty } from '@nestjs/swagger';

export class TransportAllowanceEntity {
  @ApiProperty({ example: 1 })
  id: number;

  @ApiProperty({ example: 2026 })
  year: number;

  @ApiProperty({ example: 249095, description: 'Monthly transport allowance in Colombian pesos' })
  value: number;

  @ApiProperty({ example: 8303.17, description: 'Daily value (value / 30): paid once per worker per day, split across the services of that day' })
  dailyValue: number;

  @ApiProperty({ example: 36, description: 'User who registered the value' })
  id_user: number;

  @ApiProperty({ example: '2026-10-27T15:00:00.000Z' })
  createdAt: Date;

  @ApiProperty({ example: '2026-10-27T15:00:00.000Z' })
  updatedAt: Date;
}
