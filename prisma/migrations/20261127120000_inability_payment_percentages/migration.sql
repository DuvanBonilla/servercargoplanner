-- Valores de la incapacidad según la tabla de pagos (origen común): días 1-90 al 66,67 % del
-- IBC diario, 91 en adelante al 50 %; laboral y licencias al 100 %. En origen común el valor
-- diario nunca es menor al SMMLV diario del año de inicio. companyAmount = días de la empresa;
-- entityAmount = lo que debe pagar la EPS/ARL y el fondo de pensiones (lo que se recobra).
-- AlterTable
ALTER TABLE "Inability" ADD COLUMN "entityAmount" DECIMAL(14,2);

-- Recalcula los valores de las incapacidades que ya tienen días e IBC, día por día:
-- la empresa paga los primeros companyDays; el fondo, los días 181-540 de la cadena (común);
-- la EPS/ARL, el resto.
WITH days AS (
  SELECT i.id, i.origin, i.ibc, i."companyDays",
         d AS day_of_inability,
         COALESCE(i."chainDaysBefore", 0) + d AS chain_day,
         COALESCE(mw.value, 0) AS smmlv
  FROM "Inability" i
  LEFT JOIN "MinimumWage" mw ON mw.year = EXTRACT(YEAR FROM i."dateDisableStart")::int
  CROSS JOIN LATERAL generate_series(1, COALESCE(i."companyDays", 0) + COALESCE(i."entityDays", 0) + COALESCE(i."pensionFundDays", 0)) AS d
  WHERE i.ibc IS NOT NULL AND i."companyDays" IS NOT NULL AND i.origin IS NOT NULL
),
valued AS (
  SELECT id, day_of_inability <= "companyDays" AS company,
         CASE
           WHEN origin = 'GENERAL' THEN GREATEST(ibc / 30.0 * (CASE WHEN chain_day <= 90 THEN 66.67 ELSE 50 END) / 100.0, smmlv / 30.0)
           ELSE ibc / 30.0
         END AS daily
  FROM days
)
UPDATE "Inability" i SET
  "companyAmount" = t.company_amount,
  "entityAmount" = t.entity_amount
FROM (
  SELECT id,
         ROUND(COALESCE(SUM(daily) FILTER (WHERE company), 0), 2) AS company_amount,
         ROUND(COALESCE(SUM(daily) FILTER (WHERE NOT company), 0), 2) AS entity_amount
  FROM valued GROUP BY id
) t
WHERE i.id = t.id;
