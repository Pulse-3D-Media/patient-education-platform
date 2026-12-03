-- The seat price shape (pricing part 2): what each seat after the first costs on a plan, charged by Stripe as a second line.
-- Optional, with no default: every existing plan reads null, which means every seat costs perSeatCents, exactly as before.
ALTER TABLE "BillingPlan" ADD COLUMN     "extraSeatCents" INTEGER;
