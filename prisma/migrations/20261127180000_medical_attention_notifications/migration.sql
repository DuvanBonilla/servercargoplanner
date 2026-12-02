-- Gestión de atención médica (trabajador reporta que está enfermo antes de traer certificado),
-- notificaciones guardadas en BD por rol y sede, rol NOMINA y correo del usuario.

-- CreateEnum
CREATE TYPE "MedicalAttentionStatus" AS ENUM ('OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "MedicalAttentionCloseReason" AS ENUM ('INABILITY_REGISTERED', 'RETURNED_TO_WORK', 'OTHER');

-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('MEDICAL_ATTENTION_OPENED', 'MEDICAL_ATTENTION_CLOSED', 'MEDICAL_ATTENTION_REMINDER', 'INABILITY_RECEIVED');

-- AlterEnum
ALTER TYPE "Role" ADD VALUE 'NOMINA';

-- AlterEnum
ALTER TYPE "Status" ADD VALUE 'MEDICAL_ATTENTION';

-- AlterTable
ALTER TABLE "User" ADD COLUMN "email" TEXT;

-- CreateTable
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

    CONSTRAINT "MedicalAttention_pkey" PRIMARY KEY ("id")
);

-- CreateTable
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

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NotificationRead" (
    "id_notification" INTEGER NOT NULL,
    "id_user" INTEGER NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NotificationRead_pkey" PRIMARY KEY ("id_notification","id_user")
);

-- CreateIndex
CREATE INDEX "MedicalAttention_id_worker_idx" ON "MedicalAttention"("id_worker");

-- CreateIndex
CREATE INDEX "MedicalAttention_id_site_status_idx" ON "MedicalAttention"("id_site", "status");

-- CreateIndex
CREATE INDEX "MedicalAttention_id_inability_idx" ON "MedicalAttention"("id_inability");

-- CreateIndex
CREATE INDEX "Notification_id_site_createAt_idx" ON "Notification"("id_site", "createAt");

-- CreateIndex
CREATE INDEX "Notification_entityType_entityId_idx" ON "Notification"("entityType", "entityId");

-- CreateIndex
CREATE INDEX "NotificationRead_id_user_idx" ON "NotificationRead"("id_user");

-- AddForeignKey
ALTER TABLE "MedicalAttention" ADD CONSTRAINT "MedicalAttention_id_worker_fkey" FOREIGN KEY ("id_worker") REFERENCES "Worker"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MedicalAttention" ADD CONSTRAINT "MedicalAttention_id_site_fkey" FOREIGN KEY ("id_site") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MedicalAttention" ADD CONSTRAINT "MedicalAttention_id_reported_by_fkey" FOREIGN KEY ("id_reported_by") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MedicalAttention" ADD CONSTRAINT "MedicalAttention_id_closed_by_fkey" FOREIGN KEY ("id_closed_by") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MedicalAttention" ADD CONSTRAINT "MedicalAttention_id_inability_fkey" FOREIGN KEY ("id_inability") REFERENCES "Inability"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_id_site_fkey" FOREIGN KEY ("id_site") REFERENCES "Site"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_id_created_by_fkey" FOREIGN KEY ("id_created_by") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotificationRead" ADD CONSTRAINT "NotificationRead_id_notification_fkey" FOREIGN KEY ("id_notification") REFERENCES "Notification"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotificationRead" ADD CONSTRAINT "NotificationRead_id_user_fkey" FOREIGN KEY ("id_user") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
