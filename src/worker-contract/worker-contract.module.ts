import { Module } from '@nestjs/common';
import { AuthModule } from 'src/auth/auth.module';
import { NotificationModule } from 'src/notification/notification.module';
import { CertificateStorageService } from 'src/inability/service/certificate-storage.service';
import { WorkerContractService } from './worker-contract.service';
import { ContractTrackingService } from './contract-tracking.service';
import { ContractController } from './contract.controller';

// Lógica de contratos; el registro se expone en WorkerController (/worker/:id/contracts)
// y la lista de Gestión Humana, el Excel y las cartas de terminación en /contracts
@Module({
  imports: [AuthModule, NotificationModule],
  controllers: [ContractController],
  providers: [WorkerContractService, ContractTrackingService, CertificateStorageService],
  exports: [WorkerContractService],
})
export class WorkerContractModule {}
