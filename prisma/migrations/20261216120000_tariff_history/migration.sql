-- Histórico de tarifas y rangos de vigencia.
-- Cada tarifa existente queda con un rango de nómina y otro de facturación del
-- 2026-01-01 al 2026-12-31, y una versión inicial en el historial. Un rango
-- vencido sigue aplicando mientras no se registre otro.

-- ── Estructura ──────────────────────────────────────────────────────────────

CREATE TYPE "TariffHistoryAction" AS ENUM ('INITIAL', 'CREATE', 'UPDATE');
CREATE TYPE "TariffRateType" AS ENUM ('PAYSHEET', 'BILLING');

ALTER TABLE "Tariff"
    ADD COLUMN "facturation_end_date" DATE,
    ADD COLUMN "paysheet_end_date" DATE;

CREATE TABLE "TariffHistory" (
    "id" SERIAL NOT NULL,
    "id_tariff" INTEGER NOT NULL,
    "action" "TariffHistoryAction" NOT NULL,
    "valid_from" TIMESTAMP(3) NOT NULL,
    "valid_to" TIMESTAMP(3),
    "id_user" INTEGER,
    "id_subtask" INTEGER,
    "id_costCenter" INTEGER,
    "id_client" INTEGER,
    "id_subsite" INTEGER,
    "id_site" INTEGER,
    "code" TEXT,
    "subTaskName" TEXT,
    "costCenterCode" TEXT,
    "costCenterName" TEXT,
    "clientName" TEXT,
    "subSiteName" TEXT,
    "siteName" TEXT,
    "id_unidOfMeasure" INTEGER,
    "id_facturation_unit" INTEGER,
    "pending" BOOLEAN NOT NULL DEFAULT false,
    "unitOfMeasureName" TEXT,
    "facturationUnitName" TEXT,
    "paysheet_end_date" DATE,
    "facturation_end_date" DATE,
    "paysheet_tariff" DECIMAL(15,3) NOT NULL,
    "facturation_tariff" DECIMAL(15,3) NOT NULL,
    "full_tariff" "YES_NO" NOT NULL,
    "compensatory" "YES_NO" NOT NULL,
    "isSpecial" "YES_NO" NOT NULL,
    "alternative_paid_service" "YES_NO" NOT NULL,
    "group_tariff" "YES_NO" NOT NULL,
    "settle_payment" "YES_NO" NOT NULL,
    "holiday" "YES_NO" NOT NULL,
    "transport_allowance" "YES_NO" NOT NULL,
    "status" "StatusActivation" NOT NULL,
    "pay_units" DECIMAL(15,3),
    "agreed_hours" DECIMAL(15,3),
    "holiday_surcharge" DECIMAL(15,3),
    "OD" DECIMAL(15,3) NOT NULL,
    "ON" DECIMAL(15,3) NOT NULL,
    "ED" DECIMAL(15,3) NOT NULL,
    "EN" DECIMAL(15,3) NOT NULL,
    "FOD" DECIMAL(15,3) NOT NULL,
    "FON" DECIMAL(15,3) NOT NULL,
    "FED" DECIMAL(15,3) NOT NULL,
    "FEN" DECIMAL(15,3) NOT NULL,
    "FAC_OD" DECIMAL(15,3) NOT NULL,
    "FAC_ON" DECIMAL(15,3) NOT NULL,
    "FAC_ED" DECIMAL(15,3) NOT NULL,
    "FAC_EN" DECIMAL(15,3) NOT NULL,
    "FAC_FOD" DECIMAL(15,3) NOT NULL,
    "FAC_FON" DECIMAL(15,3) NOT NULL,
    "FAC_FED" DECIMAL(15,3) NOT NULL,
    "FAC_FEN" DECIMAL(15,3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TariffHistory_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "TariffRate" (
    "id" SERIAL NOT NULL,
    "id_tariff" INTEGER NOT NULL,
    "type" "TariffRateType" NOT NULL,
    "rate" DECIMAL(15,3) NOT NULL,
    "OD" DECIMAL(15,3) NOT NULL,
    "ON" DECIMAL(15,3) NOT NULL,
    "ED" DECIMAL(15,3) NOT NULL,
    "EN" DECIMAL(15,3) NOT NULL,
    "FOD" DECIMAL(15,3) NOT NULL,
    "FON" DECIMAL(15,3) NOT NULL,
    "FED" DECIMAL(15,3) NOT NULL,
    "FEN" DECIMAL(15,3) NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "id_user" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TariffRate_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "TariffHistory_id_tariff_valid_to_idx" ON "TariffHistory"("id_tariff", "valid_to");
CREATE INDEX "TariffHistory_id_site_valid_from_idx" ON "TariffHistory"("id_site", "valid_from");
CREATE INDEX "TariffHistory_id_client_idx" ON "TariffHistory"("id_client");
CREATE INDEX "TariffHistory_id_costCenter_idx" ON "TariffHistory"("id_costCenter");
CREATE INDEX "TariffHistory_pending_valid_from_idx" ON "TariffHistory"("pending", "valid_from");
CREATE INDEX "TariffRate_id_tariff_type_idx" ON "TariffRate"("id_tariff", "type");

ALTER TABLE "TariffRate" ADD CONSTRAINT "TariffRate_id_tariff_fkey"
    FOREIGN KEY ("id_tariff") REFERENCES "Tariff"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── Carga inicial ───────────────────────────────────────────────────────────

UPDATE "Tariff"
SET "paysheet_end_date" = DATE '2026-12-31',
    "facturation_end_date" = DATE '2026-12-31';

INSERT INTO "TariffRate" (
    "id_tariff", "type", "rate", "OD", "ON", "ED", "EN", "FOD", "FON", "FED", "FEN",
    "start_date", "end_date", "id_user"
)
SELECT "id", 'PAYSHEET'::"TariffRateType", "paysheet_tariff",
    "OD", "ON", "ED", "EN", "FOD", "FON", "FED", "FEN",
    DATE '2026-01-01', DATE '2026-12-31', "id_user"
FROM "Tariff"
ORDER BY "id";

INSERT INTO "TariffRate" (
    "id_tariff", "type", "rate", "OD", "ON", "ED", "EN", "FOD", "FON", "FED", "FEN",
    "start_date", "end_date", "id_user"
)
SELECT "id", 'BILLING'::"TariffRateType", "facturation_tariff",
    "FAC_OD", "FAC_ON", "FAC_ED", "FAC_EN", "FAC_FOD", "FAC_FON", "FAC_FED", "FAC_FEN",
    DATE '2026-01-01', DATE '2026-12-31', "id_user"
FROM "Tariff"
ORDER BY "id";

-- valid_from = 2026-01-01 00:00 de Colombia, guardado en UTC.
-- Las tarifas inactivas quedan con su versión inicial cerrada.
INSERT INTO "TariffHistory" (
    "id_tariff", "action", "valid_from", "valid_to", "id_user",
    "id_subtask", "id_costCenter", "id_client", "id_subsite", "id_site",
    "code", "subTaskName", "costCenterCode", "costCenterName",
    "clientName", "subSiteName", "siteName",
    "id_unidOfMeasure", "id_facturation_unit",
    "unitOfMeasureName", "facturationUnitName",
    "paysheet_end_date", "facturation_end_date",
    "paysheet_tariff", "facturation_tariff",
    "full_tariff", "compensatory", "isSpecial", "alternative_paid_service",
    "group_tariff", "settle_payment", "holiday", "transport_allowance", "status",
    "pay_units", "agreed_hours", "holiday_surcharge",
    "OD", "ON", "ED", "EN", "FOD", "FON", "FED", "FEN",
    "FAC_OD", "FAC_ON", "FAC_ED", "FAC_EN", "FAC_FOD", "FAC_FON", "FAC_FED", "FAC_FEN"
)
SELECT
    t."id", 'INITIAL',
    TIMESTAMP '2026-01-01 05:00:00',
    CASE WHEN t."status" = 'INACTIVE' THEN TIMESTAMP '2026-01-01 05:00:00' END,
    t."id_user",
    t."id_subtask", t."id_costCenter", cc."id_client", cc."id_subsite", ss."id_site",
    t."code", st."name", cc."code", cc."name",
    c."name", ss."name", si."name",
    t."id_unidOfMeasure", t."id_facturation_unit",
    u."name", f."name",
    t."paysheet_end_date", t."facturation_end_date",
    t."paysheet_tariff", t."facturation_tariff",
    t."full_tariff", t."compensatory", t."isSpecial", t."alternative_paid_service",
    t."group_tariff", t."settle_payment", t."holiday", t."transport_allowance", t."status",
    t."pay_units", t."agreed_hours", t."holiday_surcharge",
    t."OD", t."ON", t."ED", t."EN", t."FOD", t."FON", t."FED", t."FEN",
    t."FAC_OD", t."FAC_ON", t."FAC_ED", t."FAC_EN", t."FAC_FOD", t."FAC_FON", t."FAC_FED", t."FAC_FEN"
FROM "Tariff" t
JOIN "SubTask" st ON st."id" = t."id_subtask"
JOIN "CostCenter" cc ON cc."id" = t."id_costCenter"
JOIN "Client" c ON c."id" = cc."id_client"
JOIN "SubSite" ss ON ss."id" = cc."id_subsite"
JOIN "Site" si ON si."id" = ss."id_site"
JOIN "UnitOfMeasure" u ON u."id" = t."id_unidOfMeasure"
LEFT JOIN "UnitOfMeasure" f ON f."id" = t."id_facturation_unit"
ORDER BY t."id";
