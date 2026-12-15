-- Auxilio de transporte por tarifa (SI/NO). Se paga 1 sola vez al día al trabajador y se reparte
-- entre los servicios del día. El valor por año vive en la tabla TransportAllowance.
ALTER TABLE "Tariff" ADD COLUMN "transport_allowance" "YES_NO" NOT NULL DEFAULT 'NO';

-- Todas las tarifas de la sede Santa Marta quedan en SI por defecto
UPDATE "Tariff" t
SET "transport_allowance" = 'YES'
FROM "CostCenter" cc
JOIN "SubSite" ss ON ss."id" = cc."id_subsite"
JOIN "Site" s ON s."id" = ss."id_site"
WHERE t."id_costCenter" = cc."id"
  AND UPPER(TRIM(s."name")) = 'SANTA MARTA';

-- Auxilio de transporte legal por año (valor mensual; diario = valor / 30)
CREATE TABLE "TransportAllowance" (
    "id" SERIAL NOT NULL,
    "year" INTEGER NOT NULL,
    "value" INTEGER NOT NULL,
    "id_user" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "TransportAllowance_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TransportAllowance_value_chk" CHECK ("value" > 0)
);

CREATE UNIQUE INDEX "TransportAllowance_year_key" ON "TransportAllowance"("year");
CREATE INDEX "TransportAllowance_id_user_idx" ON "TransportAllowance"("id_user");

ALTER TABLE "TransportAllowance" ADD CONSTRAINT "TransportAllowance_id_user_fkey" FOREIGN KEY ("id_user") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Auxilio de transporte 2025 y 2026 (a nombre del primer SUPERADMIN)
INSERT INTO "TransportAllowance" ("year", "value", "id_user", "updatedAt")
SELECT v.year, v.value, u.id, NOW()
FROM (VALUES (2025, 200000), (2026, 249095)) AS v(year, value)
CROSS JOIN (SELECT MIN(id) AS id FROM "User" WHERE role = 'SUPERADMIN') u
WHERE u.id IS NOT NULL;
