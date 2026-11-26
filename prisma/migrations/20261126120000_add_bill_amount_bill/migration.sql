-- Separate billing quantity for alternative paid service tariffs.
-- NULL means "same as amount" (existing bills keep their current values).
ALTER TABLE "Bill" ADD COLUMN "amount_bill" DECIMAL(15,3);
