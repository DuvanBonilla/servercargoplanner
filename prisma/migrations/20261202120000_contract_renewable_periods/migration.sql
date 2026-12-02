-- Modalidad "3 meses prorrogable (1 año)" reemplaza a "3 meses"
ALTER TYPE "ContractType" RENAME VALUE 'FIXED_3_MONTHS' TO 'FIXED_3_MONTHS_RENEWABLE';

-- Aviso a GH de la carta de terminación de un periodo
ALTER TYPE "NotificationType" ADD VALUE 'CONTRACT_NOTICE_DUE';

-- Periodos de 3 meses del contrato prorrogable
CREATE TABLE "ContractPeriod" (
    "id" SERIAL NOT NULL,
    "id_contract" INTEGER NOT NULL,
    "number" INTEGER NOT NULL,
    "startDate" DATE NOT NULL,
    "endDate" DATE NOT NULL,
    "noticeDate" DATE NOT NULL,
    "alertedAt" TIMESTAMP(3),
    "deliveredDate" DATE,
    "documentPath" TEXT,
    "documentName" TEXT,
    "id_notice_user" INTEGER,
    "noticeRegisteredAt" TIMESTAMP(3),
    "archiveNotifiedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ContractPeriod_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ContractPeriod_id_contract_number_key" ON "ContractPeriod"("id_contract", "number");
CREATE INDEX "ContractPeriod_noticeDate_idx" ON "ContractPeriod"("noticeDate");
CREATE INDEX "ContractPeriod_id_notice_user_idx" ON "ContractPeriod"("id_notice_user");

ALTER TABLE "ContractPeriod" ADD CONSTRAINT "ContractPeriod_id_contract_fkey" FOREIGN KEY ("id_contract") REFERENCES "WorkerContract"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ContractPeriod" ADD CONSTRAINT "ContractPeriod_id_notice_user_fkey" FOREIGN KEY ("id_notice_user") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
