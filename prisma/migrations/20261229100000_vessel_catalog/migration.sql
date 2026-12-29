-- Catálogo de buques (DIMAR) para el autocompletado de la embarcación en operaciones
CREATE TABLE "Vessel" (
    "omi" VARCHAR(30) NOT NULL,
    "name" TEXT NOT NULL,
    "searchText" TEXT NOT NULL,
    "vesselType" TEXT,
    "flag" TEXT,
    "lastEta" DATE NOT NULL,
    "updateAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Vessel_pkey" PRIMARY KEY ("omi")
);
