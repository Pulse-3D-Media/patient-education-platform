import type { PricingConfig } from "./pricing";

/**
 * FOR TESTS ONLY. The built-in ladder as every pricing version saved before 2026-11-23 has it: no extra-seat price,
 * so every seat is charged the ladder price, and the self-serve limit at 10 seats.
 *
 * The billing tests were written against that shape (Stripe today charges one price times a quantity of seats), and
 * they keep using it. That is also the evidence that a clinic on an old version is charged exactly as before. The
 * seat price shape (DEFAULT_PRICING_CONFIG since 2026-11-23) has its own tests, including that checkout and plan
 * changes refuse it for more than one seat until pricing part 2.
 */
export const OLD_SHAPE_PRICING: PricingConfig = {
  currency: "usd",
  perSeatByCountCents: [5900, 8900, 10900, 12500, 13900, 13900],
  fullLibraryFrom: 5,
  yearlyMonths: 10,
  foundingDiscountBp: 0,
  seats: { soloMax: 1, clinicMax: 10 },
};
