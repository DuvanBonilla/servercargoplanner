import { Module } from '@nestjs/common';
import { AuthModule } from 'src/auth/auth.module';
import { TariffHistoryController } from './tariff-history.controller';
import { TariffHistoryService } from './tariff-history.service';
import { TariffSchedulerService } from './tariff-scheduler.service';

@Module({
  imports: [AuthModule],
  controllers: [TariffHistoryController],
  providers: [TariffHistoryService, TariffSchedulerService],
})
export class TariffHistoryModule {}
