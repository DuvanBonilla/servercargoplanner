import { Module } from '@nestjs/common';
import { AuthModule } from 'src/auth/auth.module';
import { VesselController } from './vessel.controller';
import { VesselService } from './vessel.service';

@Module({
  imports: [AuthModule],
  controllers: [VesselController],
  providers: [VesselService],
  exports: [VesselService],
})
export class VesselModule {}
