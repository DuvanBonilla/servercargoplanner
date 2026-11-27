-- Lo que paga la empresa al trabajador por sus días de incapacidad (IBC diario x días
-- a cargo de la empresa). Si la empresa asume todos los días, la incapacidad queda Pagada.
-- AlterTable
ALTER TABLE "Inability" ADD COLUMN "companyAmount" DECIMAL(14,2);

UPDATE "Inability" SET "companyAmount" = ROUND("ibc" * "companyDays" / 30.0, 2)
WHERE "ibc" IS NOT NULL AND "companyDays" IS NOT NULL;

UPDATE "Inability" i SET "recoveryStatus" = 'PAID'
WHERE i."recoveryStatus" = 'NOT_APPLICABLE'
  AND i."companyDays" IS NOT NULL AND i."entityDays" = 0 AND i."pensionFundDays" = 0
  AND NOT EXISTS (
    SELECT 1 FROM "InabilityFollowUp" f WHERE f."id_inability" = i.id AND f."type" <> 'DATA_CHANGE'
  );
