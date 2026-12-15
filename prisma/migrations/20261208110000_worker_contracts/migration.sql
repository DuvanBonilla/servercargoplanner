-- Contratos del trabajador: tipos de contrato, reubicados, periodos del contrato prorrogable
-- y SMMLV por año (estado final, consolidado).
-- Reemplaza: 20261023150000_add_worker_contract, 20261026120000_add_contract_type,
--            20261027120000_add_minimum_wage, 20261028120000_add_contract_type_fixed_1_year,
--            la parte de contratos de 20261030120000_contract_relocated_inability_external_chain,
--            20261202120000_contract_renewable_periods (la notificación CONTRACT_NOTICE_DUE va en
--            20261208140000_medical_attention_notifications)

CREATE TYPE "WorkerType" AS ENUM ('OPERATIVE', 'ADMINISTRATIVE');
CREATE TYPE "ContractType" AS ENUM ('OBRA_LABOR', 'FIXED_13_WEEKS', 'FIXED_3_MONTHS_RENEWABLE', 'FIXED_1_YEAR', 'INDEFINITE', 'APPRENTICESHIP');

CREATE TABLE "WorkerContract" (
    "id" SERIAL NOT NULL,
    "id_worker" INTEGER NOT NULL,
    "id_company" INTEGER,
    "startDate" DATE,
    "endDate" DATE,
    "workerType" "WorkerType",
    "isLegacy" BOOLEAN NOT NULL DEFAULT false,
    "id_user" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "contractType" "ContractType",
    "isRelocated" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "WorkerContract_pkey" PRIMARY KEY ("id"),
    -- Contrato normal: empresa, inicio, tipo de trabajador y modalidad; terminación obligatoria
    -- salvo indefinido o reubicado. Solo el histórico legacy puede quedar incompleto.
    CONSTRAINT "WorkerContract_complete_chk" CHECK (
        "isLegacy" OR (
            "id_company" IS NOT NULL AND "startDate" IS NOT NULL AND "workerType" IS NOT NULL
            AND "contractType" IS NOT NULL
            AND ("endDate" IS NOT NULL OR "contractType" = 'INDEFINITE' OR "isRelocated")
        )
    ),
    CONSTRAINT "WorkerContract_dates_chk" CHECK (
        "startDate" IS NULL OR "endDate" IS NULL OR "startDate" <= "endDate"
    )
);

CREATE INDEX "WorkerContract_id_worker_idx" ON "WorkerContract"("id_worker");
CREATE INDEX "WorkerContract_id_company_idx" ON "WorkerContract"("id_company");
CREATE INDEX "WorkerContract_id_user_idx" ON "WorkerContract"("id_user");
CREATE INDEX "WorkerContract_endDate_idx" ON "WorkerContract"("endDate");

ALTER TABLE "WorkerContract" ADD CONSTRAINT "WorkerContract_id_worker_fkey" FOREIGN KEY ("id_worker") REFERENCES "Worker"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WorkerContract" ADD CONSTRAINT "WorkerContract_id_company_fkey" FOREIGN KEY ("id_company") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WorkerContract" ADD CONSTRAINT "WorkerContract_id_user_fkey" FOREIGN KEY ("id_user") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Periodos de 3 meses del contrato "3 meses prorrogable (1 año)"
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

-- SMMLV por año (fija el IBC mínimo de las incapacidades)
CREATE TABLE "MinimumWage" (
    "id" SERIAL NOT NULL,
    "year" INTEGER NOT NULL,
    "value" INTEGER NOT NULL,
    "id_user" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MinimumWage_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MinimumWage_value_chk" CHECK ("value" > 0)
);

CREATE UNIQUE INDEX "MinimumWage_year_key" ON "MinimumWage"("year");
CREATE INDEX "MinimumWage_id_user_idx" ON "MinimumWage"("id_user");

ALTER TABLE "MinimumWage" ADD CONSTRAINT "MinimumWage_id_user_fkey" FOREIGN KEY ("id_user") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- SMMLV 2025 y 2026 (a nombre del primer SUPERADMIN)
INSERT INTO "MinimumWage" ("year", "value", "id_user", "updatedAt")
SELECT v.year, v.value, u.id, NOW()
FROM (VALUES (2025, 1423500), (2026, 1750905)) AS v(year, value)
CROSS JOIN (SELECT MIN(id) AS id FROM "User" WHERE role = 'SUPERADMIN') u
WHERE u.id IS NOT NULL;
