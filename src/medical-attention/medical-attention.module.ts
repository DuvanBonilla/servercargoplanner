import { Module } from '@nestjs/common';
import { AuthModule } from 'src/auth/auth.module';
import { NotificationModule } from 'src/notification/notification.module';
import { MedicalAttentionController } from './medical-attention.controller';
import { MedicalAttentionService } from './medical-attention.service';

@Module({
  imports: [AuthModule, NotificationModule],
  controllers: [MedicalAttentionController],
  providers: [MedicalAttentionService],
  exports: [MedicalAttentionService],
})
export class MedicalAttentionModule {}
