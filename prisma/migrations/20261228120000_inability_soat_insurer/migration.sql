-- Accidente de tránsito atendido por el SOAT: aseguradora que figura en el certificado.
-- NULL = no es SOAT (la incapacidad tiene EPS o ARL). No cambia las incapacidades existentes.
ALTER TABLE "Inability" ADD COLUMN "soatInsurer" TEXT;
