-- Recepción de incapacidades: Recepción recibe el certificado (se lee una sola vez) y Nómina lo registra.

-- CreateEnum
CREATE TYPE "ReceptionChannel" AS ENUM ('PHYSICAL', 'WHATSAPP', 'EMAIL', 'OTHER');

-- CreateEnum
CREATE TYPE "ReceptionStatus" AS ENUM ('PENDING', 'REGISTERED', 'RETURNED');

-- CreateTable
CREATE TABLE "InabilityReception" (
    "id" SERIAL NOT NULL,
    "id_worker" INTEGER NOT NULL,
    "id_site" INTEGER NOT NULL,
    "channel" "ReceptionChannel" NOT NULL,
    "originalReceived" BOOLEAN NOT NULL DEFAULT false,
    "observation" TEXT,
    "fileHash" TEXT NOT NULL,
    "documentPath" TEXT NOT NULL,
    "documentName" TEXT NOT NULL,
    "mimetype" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "extractedData" JSONB,
    "status" "ReceptionStatus" NOT NULL DEFAULT 'PENDING',
    "id_received_by" INTEGER NOT NULL,
    "createAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "id_reviewed_by" INTEGER,
    "reviewedAt" TIMESTAMP(3),
    "returnReason" TEXT,
    "id_inability" INTEGER,
    "id_notification" INTEGER,

    CONSTRAINT "InabilityReception_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "InabilityReception_id_site_status_idx" ON "InabilityReception"("id_site", "status");

-- CreateIndex
CREATE INDEX "InabilityReception_fileHash_idx" ON "InabilityReception"("fileHash");

-- CreateIndex
CREATE INDEX "InabilityReception_id_worker_idx" ON "InabilityReception"("id_worker");

-- AddForeignKey
ALTER TABLE "InabilityReception" ADD CONSTRAINT "InabilityReception_id_worker_fkey" FOREIGN KEY ("id_worker") REFERENCES "Worker"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InabilityReception" ADD CONSTRAINT "InabilityReception_id_site_fkey" FOREIGN KEY ("id_site") REFERENCES "Site"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InabilityReception" ADD CONSTRAINT "InabilityReception_id_received_by_fkey" FOREIGN KEY ("id_received_by") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InabilityReception" ADD CONSTRAINT "InabilityReception_id_reviewed_by_fkey" FOREIGN KEY ("id_reviewed_by") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InabilityReception" ADD CONSTRAINT "InabilityReception_id_inability_fkey" FOREIGN KEY ("id_inability") REFERENCES "Inability"("id") ON DELETE SET NULL ON UPDATE CASCADE;

