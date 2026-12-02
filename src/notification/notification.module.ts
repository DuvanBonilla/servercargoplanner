import { Module } from '@nestjs/common';
import { AuthModule } from 'src/auth/auth.module';
import { GraphMailService } from 'src/common/mail/graph-mail.service';
import { NotificationController } from './notification.controller';
import { NotificationService } from './notification.service';

@Module({
  imports: [AuthModule],
  controllers: [NotificationController],
  providers: [NotificationService, GraphMailService],
  exports: [NotificationService, GraphMailService],
})
export class NotificationModule {}
