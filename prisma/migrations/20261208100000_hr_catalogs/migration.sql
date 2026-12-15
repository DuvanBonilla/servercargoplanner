-- Gestión Humana: catálogos de EPS, ARL y empresas empleadoras (estado final, consolidado).
-- Reemplaza: 20261021120000_add_eps_arl, 20261021150000_add_company, 20261023120000_add_company_arl,
--            20261126120000_seed_eps_uraba_santa_marta

CREATE TABLE "Eps" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "nit" TEXT NOT NULL,
    "status" "StatusActivation" NOT NULL DEFAULT 'ACTIVE',
    "id_user" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Eps_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Arl" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "nit" TEXT NOT NULL,
    "status" "StatusActivation" NOT NULL DEFAULT 'ACTIVE',
    "id_user" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Arl_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Company" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "nit" TEXT NOT NULL,
    "status" "StatusActivation" NOT NULL DEFAULT 'ACTIVE',
    "id_user" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "id_arl" INTEGER,
    CONSTRAINT "Company_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Eps_name_key" ON "Eps"("name");
CREATE UNIQUE INDEX "Eps_nit_key" ON "Eps"("nit");
CREATE INDEX "Eps_id_user_idx" ON "Eps"("id_user");
CREATE UNIQUE INDEX "Arl_name_key" ON "Arl"("name");
CREATE UNIQUE INDEX "Arl_nit_key" ON "Arl"("nit");
CREATE INDEX "Arl_id_user_idx" ON "Arl"("id_user");
CREATE UNIQUE INDEX "Company_name_key" ON "Company"("name");
CREATE UNIQUE INDEX "Company_nit_key" ON "Company"("nit");
CREATE INDEX "Company_id_user_idx" ON "Company"("id_user");
CREATE INDEX "Company_id_arl_idx" ON "Company"("id_arl");

ALTER TABLE "Eps" ADD CONSTRAINT "Eps_id_user_fkey" FOREIGN KEY ("id_user") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Arl" ADD CONSTRAINT "Arl_id_user_fkey" FOREIGN KEY ("id_user") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Company" ADD CONSTRAINT "Company_id_user_fkey" FOREIGN KEY ("id_user") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Company" ADD CONSTRAINT "Company_id_arl_fkey" FOREIGN KEY ("id_arl") REFERENCES "Arl"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- EPS del régimen contributivo que operan en Urabá y Santa Marta (NIT sin dígito de verificación).
-- Se registran a nombre del primer SUPERADMIN. ARL y empresas se crean desde Gestión Humana.
INSERT INTO "Eps" ("name", "nit", "status", "id_user", "updatedAt")
SELECT v.name, v.nit, 'ACTIVE', u.id, NOW()
FROM (VALUES
  ('NUEVA EPS SAS', '900156264'),
  ('EPS SURAMERICANA S.A', '800088702'),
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
WHERE u.id IS NOT NULL;
