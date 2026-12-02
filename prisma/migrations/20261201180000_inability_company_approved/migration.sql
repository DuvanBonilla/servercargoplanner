-- Valor que la empresa realmente pagó al trabajador por sus días (puede diferir del calculado).

-- AlterTable
ALTER TABLE "Inability" ADD COLUMN "companyApprovedAmount" DECIMAL(14,2);

-- Las que la empresa asume completas no tienen valor aprobado por la EPS/ARL
UPDATE "Inability" SET "approvedAmount" = NULL WHERE "approvedAmount" IS NOT NULL AND COALESCE("entityDays", 0) + COALESCE("pensionFundDays", 0) = 0 AND "entityDays" IS NOT NULL;
