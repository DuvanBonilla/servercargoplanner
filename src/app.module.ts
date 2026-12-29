import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import { UserModule } from './user/user.module';
import { PrismaService } from './prisma/prisma.service';
import { AreaModule } from './area/area.module';
import { LoginModule } from './login/login.module';
import { AuthModule } from './auth/auth.module';
import { ConfigModule } from '@nestjs/config';
import { WorkerModule } from './worker/worker.module';
import { TaskModule } from './task/task.module';
import { OperationModule } from './operation/operation.module';
import { CronJobModule } from './cron-job/cron-job.module';
import { ScheduleModule } from '@nestjs/schedule';
import { ClientModule } from './client/client.module';
import { ValidationModule } from './common/validation/validation.module';
import { CalledAttentionModule } from './called-attention/called-attention.module';
import { OperationWorkerModule } from './operation-worker/operation-worker.module';
import { OperationInChargeModule } from './in-charged/in-charged.module';
import { DocsController } from './docs/docs.controller';
import { DocsModule } from './docs/docs.module';
import { DocsAuthMiddleware } from './common/middleware/docs-auth.middleware';
import { RequestLoggerMiddleware } from './common/middleware/request-logger.middleware';
import { AppVersionMiddleware } from './common/middleware/app-version.middleware';
import { CommonModule } from './common/common.module';
import { FeedingModule } from './feeding/feeding.module';
import { InabilityModule } from './inability/inability.module';
import { PaginationModule } from './common/services/pagination/pagination.module';
import { ClientProgrammingModule } from './client-programming/client-programming.module';
import { SiteModule } from './site/site.module';
import { SubsiteModule } from './subsite/subsite.module';
import { SubtaskModule } from './subtask/subtask.module';
import { CostCenterModule } from './cost-center/cost-center.module';
import { UnitOfMeasureModule } from './unit-of-measure/unit-of-measure.module';
import { TariffHistoryModule } from './tariff-history/tariff-history.module';
import { TariffModule } from './tariff/tariff.module';
import { ConfigurationModule } from './configuration/configuration.module';
import { BillModule } from './bill/bill.module';
import { PermissionModule } from './permission/permission.module';
import { PrismaModule } from './prisma/prisma.module';
import { AppController } from './app.controller';
import { ClientEmailModule } from './client-email/client-email.module';
import { ZoneModule } from './zone/zone.module';
import { EpsModule } from './eps/eps.module';
import { ArlModule } from './arl/arl.module';
import { CompanyModule } from './company/company.module';
import { WorkerContractModule } from './worker-contract/worker-contract.module';
import { MinimumWageModule } from './minimum-wage/minimum-wage.module';
import { TransportAllowanceModule } from './transport-allowance/transport-allowance.module';
import { Cie10Module } from './cie10/cie10.module';
import { VesselModule } from './vessel/vessel.module';
import { NotificationModule } from './notification/notification.module';
import { MedicalAttentionModule } from './medical-attention/medical-attention.module';
import { AiUsageModule } from './ai-usage/ai-usage.module';
import { AppLogModule } from './app-log/app-log.module';

@Module({
  imports: [
    PrismaModule,
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    ScheduleModule.forRoot(),
    CronJobModule,
    UserModule,
    AreaModule,
    LoginModule,
    AuthModule,
    WorkerModule,
    TaskModule,
    OperationModule,
    CronJobModule,
    ClientModule,
    ValidationModule,
    CalledAttentionModule,
    OperationWorkerModule,
    OperationInChargeModule,
    DocsModule,
    CommonModule,
    FeedingModule,
    InabilityModule,
    PaginationModule,
    ClientProgrammingModule,
    SiteModule,
    SubsiteModule,
    SubtaskModule,
    CostCenterModule,
    UnitOfMeasureModule,
    TariffModule,
    TariffHistoryModule,
    ConfigurationModule,
    BillModule,
    PermissionModule,
    ClientEmailModule,
    ZoneModule,
    EpsModule,
    ArlModule,
    CompanyModule,
    WorkerContractModule,
    MinimumWageModule,
    TransportAllowanceModule,
    Cie10Module,
    VesselModule,
    NotificationModule,
    MedicalAttentionModule,
    AiUsageModule,
    AppLogModule,
  ],
  providers: [
    DocsAuthMiddleware,
    RequestLoggerMiddleware,
    AppVersionMiddleware,
  ],
  controllers: [AppController, DocsController],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestLoggerMiddleware).forRoutes('*path');
    // Después del logger, para que los 426 también queden registrados
    consumer.apply(AppVersionMiddleware).forRoutes('*path');

    consumer
      .apply(DocsAuthMiddleware)
      .exclude(
        { path: 'login', method: RequestMethod.ALL },
        { path: 'login.html', method: RequestMethod.ALL },
      )
      .forRoutes('docs', 'docs/*path', 'api', 'api/*path');
  }
}
