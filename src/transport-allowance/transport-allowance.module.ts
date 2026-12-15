import { Module } from '@nestjs/common';
import { AuthModule } from 'src/auth/auth.module';
import { TransportAllowanceService } from './transport-allowance.service';
import { TransportAllowanceController } from './transport-allowance.controller';

@Module({
  imports: [AuthModule],
  controllers: [TransportAllowanceController],
  providers: [TransportAllowanceService],
  exports: [TransportAllowanceService],
})
export class TransportAllowanceModule {}
