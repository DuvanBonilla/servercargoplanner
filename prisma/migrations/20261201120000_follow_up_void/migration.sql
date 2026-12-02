-- El historial del recobro no se borra: un registro equivocado se anula (queda visible y deja de contar).

-- AlterTable
ALTER TABLE "InabilityFollowUp" ADD COLUMN "id_voided_by" INTEGER,
ADD COLUMN "voidReason" TEXT,
ADD COLUMN "voidedAt" TIMESTAMP(3);

-- AddForeignKey
ALTER TABLE "InabilityFollowUp" ADD CONSTRAINT "InabilityFollowUp_id_voided_by_fkey" FOREIGN KEY ("id_voided_by") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
