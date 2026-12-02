-- Fecha de radicación ante la EPS/ARL (antes solo quedaba en el evento del historial).

-- AlterTable
ALTER TABLE "Inability" ADD COLUMN "entityFilingDate" DATE;

-- Las ya radicadas toman la fecha de su última radicación vigente
UPDATE "Inability" i SET "entityFilingDate" = f."eventDate"
FROM (
  SELECT DISTINCT ON ("id_inability") "id_inability", "eventDate"
  FROM "InabilityFollowUp"
  WHERE "type" = 'FILING' AND "voidedAt" IS NULL
  ORDER BY "id_inability", "eventDate" DESC, "id" DESC
) f
WHERE f."id_inability" = i.id;
