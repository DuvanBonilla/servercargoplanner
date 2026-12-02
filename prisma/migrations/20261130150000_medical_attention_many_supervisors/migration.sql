-- Gestión de atención médica: se pueden notificar varios supervisores a cargo (antes uno solo).

-- CreateTable
CREATE TABLE "_MedicalAttentionSupervisors" (
    "A" INTEGER NOT NULL,
    "B" INTEGER NOT NULL,
    CONSTRAINT "_MedicalAttentionSupervisors_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateIndex
CREATE INDEX "_MedicalAttentionSupervisors_B_index" ON "_MedicalAttentionSupervisors"("B");

-- AddForeignKey
ALTER TABLE "_MedicalAttentionSupervisors" ADD CONSTRAINT "_MedicalAttentionSupervisors_A_fkey" FOREIGN KEY ("A") REFERENCES "MedicalAttention"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_MedicalAttentionSupervisors" ADD CONSTRAINT "_MedicalAttentionSupervisors_B_fkey" FOREIGN KEY ("B") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Se conserva el supervisor que ya tenía cada caso
INSERT INTO "_MedicalAttentionSupervisors" ("A", "B")
SELECT "id", "id_supervisor" FROM "MedicalAttention" WHERE "id_supervisor" IS NOT NULL;

-- DropForeignKey
ALTER TABLE "MedicalAttention" DROP CONSTRAINT "MedicalAttention_id_supervisor_fkey";

-- AlterTable
ALTER TABLE "MedicalAttention" DROP COLUMN "id_supervisor";
