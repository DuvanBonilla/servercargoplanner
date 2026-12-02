-- Pagos del recobro: quién pagó (EPS/ARL o fondo de pensiones). Los pagos anteriores eran de la entidad.

-- CreateEnum
CREATE TYPE "RecoveryPayer" AS ENUM ('ENTITY', 'PENSION_FUND');

-- AlterTable
ALTER TABLE "InabilityFollowUp" ADD COLUMN "payer" "RecoveryPayer";

UPDATE "InabilityFollowUp" SET "payer" = 'ENTITY' WHERE "type" = 'PAYMENT' AND "payer" IS NULL;
