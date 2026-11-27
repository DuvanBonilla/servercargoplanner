-- Catálogo CIE-10 para buscar diagnósticos por código o nombre al registrar incapacidades.
-- Se llena con POST /cie10/import (archivo de SISPRO o FHIR) o POST /cie10/import/remote.
-- CreateTable
CREATE TABLE "Cie10" (
    "code" VARCHAR(10) NOT NULL,
    "description" TEXT NOT NULL,
    "searchText" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "updateAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Cie10_pkey" PRIMARY KEY ("code")
);
