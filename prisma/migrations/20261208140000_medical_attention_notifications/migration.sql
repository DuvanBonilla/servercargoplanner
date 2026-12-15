-- Gestión de atención médica, notificaciones en BD, rol NOMINA, estado MEDICAL_ATTENTION y correo
-- del usuario (estado final, consolidado).
-- Reemplaza: 20261127180000_medical_attention_notifications, 20261130120000_medical_attention_supervisor_fault,
--            20261130150000_medical_attention_many_supervisors, 20261201210000_notification_inability_returned,
--            20261207120000_medical_attention_close_concept y el valor CONTRACT_NOTICE_DUE de
--            20261202120000_contract_renewable_periods

ALTER TYPE "Role" ADD VALUE 'NOMINA';
ALTER TYPE "Status" ADD VALUE 'MEDICAL_ATTENTION';

CREATE TYPE "MedicalAttentionStatus" AS ENUM ('OPEN', 'CLOSED');
-- RETURNED_TO_WORK se conserva por compatibilidad con el esquema (ya no se ofrece al cerrar)
CREATE TYPE "MedicalAttentionCloseReason" AS ENUM ('INABILITY_REGISTERED', 'RETURNED_TO_WORK', 'OTHER', 'WITHOUT_TRIAGE', 'WITH_TRIAGE', 'RETURNED_WITH_INABILITY');
CREATE TYPE "MedicalAttentionProcessType" AS ENUM ('DISCIPLINARY', 'NON_DISCIPLINARY');
CREATE TYPE "NotificationType" AS ENUM ('MEDICAL_ATTENTION_OPENED', 'MEDICAL_ATTENTION_CLOSED', 'MEDICAL_ATTENTION_REMINDER', 'INABILITY_RECEIVED', 'INABILITY_RETURNED', 'CONTRACT_NOTICE_DUE');

ALTER TABLE "User" ADD COLUMN "email" TEXT;

CREATE TABLE "MedicalAttention" (
    "id" SERIAL NOT NULL,
    "id_worker" INTEGER NOT NULL,
    "id_site" INTEGER NOT NULL,
    "reportDate" DATE NOT NULL,
    "observation" TEXT NOT NULL,
    "previousStatus" "Status" NOT NULL,
    "status" "MedicalAttentionStatus" NOT NULL DEFAULT 'OPEN',
    "id_reported_by" INTEGER NOT NULL,
    "closedAt" TIMESTAMP(3),
    "id_closed_by" INTEGER,
    "closeReason" "MedicalAttentionCloseReason",
    "closeObservation" TEXT,
    "id_inability" INTEGER,
    "reminderSentAt" TIMESTAMP(3),
    "createAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updateAt" TIMESTAMP(3) NOT NULL,
    "id_called_attention" INTEGER,
    "processType" "MedicalAttentionProcessType",
    "closeReasonOther" TEXT,
    CONSTRAINT "MedicalAttention_pkey" PRIMARY KEY ("id")
);

-- Supervisores a cargo de cada caso (varios)
CREATE TABLE "_MedicalAttentionSupervisors" (
    "A" INTEGER NOT NULL,
    "B" INTEGER NOT NULL,
    CONSTRAINT "_MedicalAttentionSupervisors_AB_pkey" PRIMARY KEY ("A","B")
);

CREATE TABLE "Notification" (
    "id" SERIAL NOT NULL,
    "type" "NotificationType" NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "roles" "Role"[],
    "id_site" INTEGER,
    "entityType" TEXT,
    "entityId" INTEGER,
    "id_created_by" INTEGER,
    "createAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userIds" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "NotificationRead" (
    "id_notification" INTEGER NOT NULL,
    "id_user" INTEGER NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "NotificationRead_pkey" PRIMARY KEY ("id_notification","id_user")
);

CREATE INDEX "MedicalAttention_id_worker_idx" ON "MedicalAttention"("id_worker");
CREATE INDEX "MedicalAttention_id_site_status_idx" ON "MedicalAttention"("id_site", "status");
CREATE INDEX "MedicalAttention_id_inability_idx" ON "MedicalAttention"("id_inability");
CREATE UNIQUE INDEX "MedicalAttention_id_called_attention_key" ON "MedicalAttention"("id_called_attention");
CREATE INDEX "_MedicalAttentionSupervisors_B_index" ON "_MedicalAttentionSupervisors"("B");
CREATE INDEX "Notification_id_site_createAt_idx" ON "Notification"("id_site", "createAt");
CREATE INDEX "Notification_entityType_entityId_idx" ON "Notification"("entityType", "entityId");
CREATE INDEX "NotificationRead_id_user_idx" ON "NotificationRead"("id_user");

ALTER TABLE "MedicalAttention" ADD CONSTRAINT "MedicalAttention_id_worker_fkey" FOREIGN KEY ("id_worker") REFERENCES "Worker"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MedicalAttention" ADD CONSTRAINT "MedicalAttention_id_site_fkey" FOREIGN KEY ("id_site") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MedicalAttention" ADD CONSTRAINT "MedicalAttention_id_reported_by_fkey" FOREIGN KEY ("id_reported_by") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MedicalAttention" ADD CONSTRAINT "MedicalAttention_id_closed_by_fkey" FOREIGN KEY ("id_closed_by") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "MedicalAttention" ADD CONSTRAINT "MedicalAttention_id_inability_fkey" FOREIGN KEY ("id_inability") REFERENCES "Inability"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "MedicalAttention" ADD CONSTRAINT "MedicalAttention_id_called_attention_fkey" FOREIGN KEY ("id_called_attention") REFERENCES "CalledAttention"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "_MedicalAttentionSupervisors" ADD CONSTRAINT "_MedicalAttentionSupervisors_A_fkey" FOREIGN KEY ("A") REFERENCES "MedicalAttention"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "_MedicalAttentionSupervisors" ADD CONSTRAINT "_MedicalAttentionSupervisors_B_fkey" FOREIGN KEY ("B") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_id_site_fkey" FOREIGN KEY ("id_site") REFERENCES "Site"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_id_created_by_fkey" FOREIGN KEY ("id_created_by") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "NotificationRead" ADD CONSTRAINT "NotificationRead_id_notification_fkey" FOREIGN KEY ("id_notification") REFERENCES "Notification"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "NotificationRead" ADD CONSTRAINT "NotificationRead_id_user_fkey" FOREIGN KEY ("id_user") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
