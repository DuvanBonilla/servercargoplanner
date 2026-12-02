-- Gestión de atención médica: supervisor a cargo (se notifica), falta de inasistencia creada al
-- cerrar y destinatarios directos de las notificaciones (además de los roles).

-- AlterTable
ALTER TABLE "MedicalAttention" ADD COLUMN "id_called_attention" INTEGER,
ADD COLUMN "id_supervisor" INTEGER;

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN "userIds" INTEGER[] DEFAULT ARRAY[]::INTEGER[];

-- CreateIndex
CREATE UNIQUE INDEX "MedicalAttention_id_called_attention_key" ON "MedicalAttention"("id_called_attention");

-- AddForeignKey
ALTER TABLE "MedicalAttention" ADD CONSTRAINT "MedicalAttention_id_supervisor_fkey" FOREIGN KEY ("id_supervisor") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MedicalAttention" ADD CONSTRAINT "MedicalAttention_id_called_attention_fkey" FOREIGN KEY ("id_called_attention") REFERENCES "CalledAttention"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Casos ya registrados por un supervisor: él es el supervisor a cargo
UPDATE "MedicalAttention" m SET "id_supervisor" = m."id_reported_by"
FROM "User" u
WHERE u.id = m."id_reported_by" AND u.role = 'SUPERVISOR' AND m."id_supervisor" IS NULL;
