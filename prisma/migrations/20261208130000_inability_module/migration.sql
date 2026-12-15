-- Incapacidades: registro con certificado, liquidación de días y valores, seguimiento del recobro,
-- catálogo CIE-10 y recepción (estado final, consolidado). Las incapacidades existentes quedan con
-- los campos nuevos vacíos y el recobro en PENDING.
-- Reemplaza: 20261029120000_inability_registration, la parte de incapacidades de
--            20261030120000_contract_relocated_inability_external_chain, 20261030180000_inability_follow_up,
--            20261103120000_inability_related_diagnoses, 20261124120000_inability_company_paid,
--            20261125120000_add_cie10, 20261127120000_inability_payment_percentages,
--            20261130180000_follow_up_payer, 20261201120000_follow_up_void, 20261201150000_inability_filing_date,
--            20261201180000_inability_company_approved, 20261201200000_inability_reception

CREATE TYPE "InabilityOrigin" AS ENUM ('GENERAL', 'LABOR', 'MATERNITY', 'PATERNITY');
CREATE TYPE "InabilityRecoveryStatus" AS ENUM ('PENDING', 'FILED', 'IN_RECOVERY', 'PARTIALLY_PAID', 'PAID', 'REJECTED', 'NOT_APPLICABLE');
CREATE TYPE "InabilityFollowUpType" AS ENUM ('FILING', 'PQR', 'PAYMENT', 'REJECTION', 'NOTE', 'DATA_CHANGE');
CREATE TYPE "RecoveryPayer" AS ENUM ('ENTITY', 'PENSION_FUND');
CREATE TYPE "ReceptionChannel" AS ENUM ('PHYSICAL', 'WHATSAPP', 'EMAIL', 'OTHER');
CREATE TYPE "ReceptionStatus" AS ENUM ('PENDING', 'REGISTERED', 'RETURNED');

-- Datos del certificado, cadena de prórrogas, copia de contrato/empresa/EPS/ARL/IBC y liquidación
ALTER TABLE "Inability"
ADD COLUMN "authorizationNumber" TEXT,
ADD COLUMN "certificateNumber" TEXT,
ADD COLUMN "certificateType" "TypeDisability",
ADD COLUMN "chainDaysBefore" INTEGER,
ADD COLUMN "companyDays" INTEGER,
ADD COLUMN "contractDays" INTEGER,
ADD COLUMN "days" INTEGER,
ADD COLUMN "diagnosisPrincipal" TEXT,
ADD COLUMN "diagnosesRelated" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "documentCheck" TEXT,
ADD COLUMN "documentName" TEXT,
ADD COLUMN "documentPath" TEXT,
ADD COLUMN "entityDays" INTEGER,
ADD COLUMN "entityFilingNumber" TEXT,
ADD COLUMN "entityFilingDate" DATE,
ADD COLUMN "extractedData" JSONB,
ADD COLUMN "filingDeadline" DATE,
ADD COLUMN "ibc" INTEGER,
ADD COLUMN "id_arl" INTEGER,
ADD COLUMN "id_company" INTEGER,
ADD COLUMN "id_contract" INTEGER,
ADD COLUMN "id_eps" INTEGER,
ADD COLUMN "id_extension_of" INTEGER,
ADD COLUMN "ipsCode" TEXT,
ADD COLUMN "ipsInNetwork" BOOLEAN,
ADD COLUMN "ipsName" TEXT,
ADD COLUMN "issueDate" DATE,
ADD COLUMN "nail" TEXT,
ADD COLUMN "observation" TEXT,
ADD COLUMN "origin" "InabilityOrigin",
ADD COLUMN "pensionFundDays" INTEGER,
ADD COLUMN "professionalName" TEXT,
ADD COLUMN "externalChainDays" INTEGER,
ADD COLUMN "externalChainStart" DATE,
ADD COLUMN "approvedAmount" DECIMAL(14,2),
ADD COLUMN "recoveryStatus" "InabilityRecoveryStatus" NOT NULL DEFAULT 'PENDING',
ADD COLUMN "companyAmount" DECIMAL(14,2),
ADD COLUMN "entityAmount" DECIMAL(14,2),
ADD COLUMN "companyApprovedAmount" DECIMAL(14,2);

-- El IBC nunca es cero ni negativo; los días tampoco son negativos
ALTER TABLE "Inability" ADD CONSTRAINT "Inability_ibc_check" CHECK ("ibc" IS NULL OR "ibc" > 0);
ALTER TABLE "Inability" ADD CONSTRAINT "Inability_days_check" CHECK (
  ("days" IS NULL OR "days" > 0) AND
  ("companyDays" IS NULL OR "companyDays" >= 0) AND
  ("entityDays" IS NULL OR "entityDays" >= 0) AND
  ("pensionFundDays" IS NULL OR "pensionFundDays" >= 0)
);
-- Prórroga cuya incapacidad anterior está fuera del sistema
ALTER TABLE "Inability" ADD CONSTRAINT "Inability_externalChain_check" CHECK (
  ("externalChainStart" IS NULL AND "externalChainDays" IS NULL)
  OR ("externalChainStart" IS NOT NULL AND "externalChainDays" >= 1)
);

CREATE INDEX "Inability_id_extension_of_idx" ON "Inability"("id_extension_of");
CREATE INDEX "Inability_id_contract_idx" ON "Inability"("id_contract");
CREATE INDEX "Inability_id_company_idx" ON "Inability"("id_company");
CREATE INDEX "Inability_id_eps_idx" ON "Inability"("id_eps");
CREATE INDEX "Inability_id_arl_idx" ON "Inability"("id_arl");
CREATE INDEX "Inability_recoveryStatus_idx" ON "Inability"("recoveryStatus");

ALTER TABLE "Inability" ADD CONSTRAINT "Inability_id_extension_of_fkey" FOREIGN KEY ("id_extension_of") REFERENCES "Inability"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Inability" ADD CONSTRAINT "Inability_id_contract_fkey" FOREIGN KEY ("id_contract") REFERENCES "WorkerContract"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Inability" ADD CONSTRAINT "Inability_id_company_fkey" FOREIGN KEY ("id_company") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Inability" ADD CONSTRAINT "Inability_id_eps_fkey" FOREIGN KEY ("id_eps") REFERENCES "Eps"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Inability" ADD CONSTRAINT "Inability_id_arl_fkey" FOREIGN KEY ("id_arl") REFERENCES "Arl"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Historial del recobro: radicaciones, PQR, pagos, rechazos y notas (se anula, nunca se borra)
CREATE TABLE "InabilityFollowUp" (
    "id" SERIAL NOT NULL,
    "id_inability" INTEGER NOT NULL,
    "type" "InabilityFollowUpType" NOT NULL,
    "eventDate" DATE NOT NULL,
    "recoveryStatus" "InabilityRecoveryStatus" NOT NULL,
    "filingNumber" TEXT,
    "nail" TEXT,
    "pqrNumber" TEXT,
    "amount" DECIMAL(14,2),
    "days" INTEGER,
    "description" TEXT,
    "id_user" INTEGER NOT NULL,
    "createAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "payer" "RecoveryPayer",
    "id_voided_by" INTEGER,
    "voidReason" TEXT,
    "voidedAt" TIMESTAMP(3),
    CONSTRAINT "InabilityFollowUp_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "InabilityFollowUp_id_inability_idx" ON "InabilityFollowUp"("id_inability");
CREATE INDEX "InabilityFollowUp_id_user_idx" ON "InabilityFollowUp"("id_user");

ALTER TABLE "InabilityFollowUp" ADD CONSTRAINT "InabilityFollowUp_id_inability_fkey" FOREIGN KEY ("id_inability") REFERENCES "Inability"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InabilityFollowUp" ADD CONSTRAINT "InabilityFollowUp_id_user_fkey" FOREIGN KEY ("id_user") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InabilityFollowUp" ADD CONSTRAINT "InabilityFollowUp_id_voided_by_fkey" FOREIGN KEY ("id_voided_by") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Catálogo CIE-10 (se llena solo al arrancar Nest desde SISPRO, o con POST /cie10/import)
CREATE TABLE "Cie10" (
    "code" VARCHAR(10) NOT NULL,
    "description" TEXT NOT NULL,
    "searchText" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "updateAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Cie10_pkey" PRIMARY KEY ("code")
);

-- Recepción: Recepción recibe el certificado (se lee una sola vez) y Nómina lo registra
CREATE TABLE "InabilityReception" (
    "id" SERIAL NOT NULL,
    "id_worker" INTEGER NOT NULL,
    "id_site" INTEGER NOT NULL,
    "channel" "ReceptionChannel" NOT NULL,
    "originalReceived" BOOLEAN NOT NULL DEFAULT false,
    "observation" TEXT,
    "fileHash" TEXT NOT NULL,
    "documentPath" TEXT NOT NULL,
    "documentName" TEXT NOT NULL,
    "mimetype" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "extractedData" JSONB,
    "status" "ReceptionStatus" NOT NULL DEFAULT 'PENDING',
    "id_received_by" INTEGER NOT NULL,
    "createAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "id_reviewed_by" INTEGER,
    "reviewedAt" TIMESTAMP(3),
    "returnReason" TEXT,
    "id_inability" INTEGER,
    "id_notification" INTEGER,
    CONSTRAINT "InabilityReception_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "InabilityReception_id_site_status_idx" ON "InabilityReception"("id_site", "status");
CREATE INDEX "InabilityReception_fileHash_idx" ON "InabilityReception"("fileHash");
CREATE INDEX "InabilityReception_id_worker_idx" ON "InabilityReception"("id_worker");

ALTER TABLE "InabilityReception" ADD CONSTRAINT "InabilityReception_id_worker_fkey" FOREIGN KEY ("id_worker") REFERENCES "Worker"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InabilityReception" ADD CONSTRAINT "InabilityReception_id_site_fkey" FOREIGN KEY ("id_site") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InabilityReception" ADD CONSTRAINT "InabilityReception_id_received_by_fkey" FOREIGN KEY ("id_received_by") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InabilityReception" ADD CONSTRAINT "InabilityReception_id_reviewed_by_fkey" FOREIGN KEY ("id_reviewed_by") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "InabilityReception" ADD CONSTRAINT "InabilityReception_id_inability_fkey" FOREIGN KEY ("id_inability") REFERENCES "Inability"("id") ON DELETE SET NULL ON UPDATE CASCADE;
