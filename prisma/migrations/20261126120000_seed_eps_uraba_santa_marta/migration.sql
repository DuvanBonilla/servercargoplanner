-- EPS que operan en Santa Marta y Urabá (Apartadó, Turbo, Carepa, Chigorodó, Necoclí) según la
-- asignación por municipio del Decreto 0182 de 2026. NIT sin dígito de verificación, tomados del
-- listado "EPS vigentes del régimen contributivo y subsidiado" del Ministerio de Salud (05/06/2025).
-- Solo se insertan las que no existan por NIT o por nombre: no se consumen ids de la secuencia.
INSERT INTO "Eps" ("name", "nit", "status", "id_user", "updatedAt")
SELECT v.name, v.nit, 'ACTIVE', u.id, NOW()
FROM (VALUES
  ('COOSALUD EPS', '900226715'),
  ('SALUD TOTAL EPS S.A.', '800130907'),
  ('MUTUAL SER EPS', '806008394'),
  ('SAVIA SALUD EPS', '900604350'),
  ('DUSAKAWI EPSI', '824001398'),
  ('EPS SANITAS', '800251440'),
  ('FAMISANAR EPS', '830003564'),
  ('ALIANSALUD EPS', '830113831'),
  ('CAJACOPI EPS', '890102044')
) AS v(name, nit)
CROSS JOIN (SELECT MIN(id) AS id FROM "User" WHERE role = 'SUPERADMIN') u
WHERE u.id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "Eps" e
    WHERE LEFT(REGEXP_REPLACE(e.nit, '\D', '', 'g'), 9) = v.nit OR UPPER(e.name) = UPPER(v.name)
  );
