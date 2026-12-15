-- AlterTable: festivo por tarifa. Las tarifas existentes quedan en YES y no se
-- modifica ninguno de sus recargos festivos.
ALTER TABLE "Tariff" ADD COLUMN "holiday" "YES_NO" NOT NULL DEFAULT 'YES';
ALTER TABLE "Tariff" ADD COLUMN "holiday_surcharge" DECIMAL(15,3);
