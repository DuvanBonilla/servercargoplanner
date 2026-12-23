-- Snapshots de facturación: foto de la tarifa (BillTariffSnapshot) y de cada trabajador
-- (BillDetailSnapshot). Las llaves foráneas van en CASCADE: al borrar una Bill o un
-- BillDetail, su snapshot se elimina con ella.

-- CreateTable
CREATE TABLE "BillTariffSnapshot" (
    "id" SERIAL NOT NULL,
    "id_bill" INTEGER NOT NULL,
    "id_tariff" INTEGER,
    "code" TEXT,
    "id_subtask" INTEGER,
    "subTaskName" TEXT,
    "id_costCenter" INTEGER,
    "costCenterName" TEXT,
    "costCenterCode" TEXT,
    "id_unidOfMeasure" INTEGER,
    "unitOfMeasureName" TEXT,
    "id_facturation_unit" INTEGER,
    "facturationUnitName" TEXT,
    "paysheet_tariff" DECIMAL(15,3) NOT NULL,
    "facturation_tariff" DECIMAL(15,3) NOT NULL,
    "full_tariff" "YES_NO" NOT NULL,
    "compensatory" "YES_NO" NOT NULL,
    "isSpecial" "YES_NO",
    "alternative_paid_service" "YES_NO" NOT NULL,
    "group_tariff" "YES_NO" NOT NULL,
    "settle_payment" "YES_NO" NOT NULL,
    "status" "StatusActivation",
    "agreed_hours" DECIMAL(15,3),
    "holiday" "YES_NO",
    "holiday_surcharge" DECIMAL(15,3),
    "transport_allowance" "YES_NO" NOT NULL DEFAULT 'NO',
    "OD" DECIMAL(15,3) NOT NULL,
    "ON" DECIMAL(15,3) NOT NULL,
    "ED" DECIMAL(15,3) NOT NULL,
    "EN" DECIMAL(15,3) NOT NULL,
    "FOD" DECIMAL(15,3) NOT NULL,
    "FON" DECIMAL(15,3) NOT NULL,
    "FED" DECIMAL(15,3) NOT NULL,
    "FEN" DECIMAL(15,3) NOT NULL,
    "FAC_OD" DECIMAL(15,3) NOT NULL,
    "FAC_ON" DECIMAL(15,3) NOT NULL,
    "FAC_ED" DECIMAL(15,3) NOT NULL,
    "FAC_EN" DECIMAL(15,3) NOT NULL,
    "FAC_FOD" DECIMAL(15,3) NOT NULL,
    "FAC_FON" DECIMAL(15,3) NOT NULL,
    "FAC_FED" DECIMAL(15,3) NOT NULL,
    "FAC_FEN" DECIMAL(15,3) NOT NULL,
    "worked_HOD" DECIMAL(15,3),
    "worked_HON" DECIMAL(15,3),
    "worked_HED" DECIMAL(15,3),
    "worked_HEN" DECIMAL(15,3),
    "worked_HFOD" DECIMAL(15,3),
    "worked_HFON" DECIMAL(15,3),
    "worked_HFED" DECIMAL(15,3),
    "worked_HFEN" DECIMAL(15,3),
    "worked_FAC_HOD" DECIMAL(15,3),
    "worked_FAC_HON" DECIMAL(15,3),
    "worked_FAC_HED" DECIMAL(15,3),
    "worked_FAC_HEN" DECIMAL(15,3),
    "worked_FAC_HFOD" DECIMAL(15,3),
    "worked_FAC_HFON" DECIMAL(15,3),
    "worked_FAC_HFED" DECIMAL(15,3),
    "worked_FAC_HFEN" DECIMAL(15,3),
    "amount_bill" DECIMAL(15,3),
    "is_backfilled" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BillTariffSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillDetailSnapshot" (
    "id" SERIAL NOT NULL,
    "id_bill_detail" INTEGER NOT NULL,
    "id_bill" INTEGER NOT NULL,
    "id_operation_worker" INTEGER NOT NULL,
    "workerName" TEXT,
    "workerDni" TEXT,
    "pay_unit" DECIMAL(15,3),
    "pay_rate" DECIMAL(15,3),
    "total_bill" DECIMAL(15,3),
    "total_paysheet" DECIMAL(15,3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillDetailSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BillTariffSnapshot_id_bill_key" ON "BillTariffSnapshot"("id_bill");

-- CreateIndex
CREATE INDEX "BillTariffSnapshot_id_tariff_idx" ON "BillTariffSnapshot"("id_tariff");

-- CreateIndex
CREATE UNIQUE INDEX "BillDetailSnapshot_id_bill_detail_key" ON "BillDetailSnapshot"("id_bill_detail");

-- CreateIndex
CREATE INDEX "BillDetailSnapshot_id_bill_idx" ON "BillDetailSnapshot"("id_bill");

-- CreateIndex
CREATE INDEX "BillDetailSnapshot_id_operation_worker_idx" ON "BillDetailSnapshot"("id_operation_worker");

-- AddForeignKey
ALTER TABLE "BillTariffSnapshot" ADD CONSTRAINT "BillTariffSnapshot_id_bill_fkey" FOREIGN KEY ("id_bill") REFERENCES "Bill"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillDetailSnapshot" ADD CONSTRAINT "BillDetailSnapshot_id_bill_detail_fkey" FOREIGN KEY ("id_bill_detail") REFERENCES "BillDetail"("id") ON DELETE CASCADE ON UPDATE CASCADE;
