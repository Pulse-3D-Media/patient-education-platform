import { describe, expect, it } from "vitest";
import {
  CATEGORY_VALUES,
  DEFAULT_PRICING_CONFIG,
  bandFor,
  chargeLines,
  chargeTotalCents,
  priceBreakdown,
  priceBreakdownWords,
  extraSeatWords,
  bpToPercentText,
  centsToDollarsText,
  formatBp,
  formatCents,
  fullLibraryBlockers,
  fullLibraryOffSaleWords,
  fullLibraryOffered,
  parseDollarsToCents,
  parsePercentToBp,
  quote,
  validatePricingConfig,
  type PricingConfig,
  type QuoteInput,
} from "./pricing";

/**
 * THE PRICING DECISION, recorded here beside the fixtures as prompt 6 asks.
 *
 * The question (Codex revision, 2026-09-11): is the product the exact
 * ladder of $59 / $89 / $109 / $125 / $139 per seat by number of
 * categories, or is it category prices with percentage discounts, with the
 * totals allowed to differ from that ladder?
 *
 * Decided by Evan on 2026-09-11: the rounded ladder. (He first said the
 * percentage model with exact cents, then reversed it the same evening:
 * "nope sorry rounded ladder".) So the config is the ladder itself, one
 * editable whole-cent price per number of categories, and the fixtures
 * below are those amounts to the cent. There are no per-category prices:
 * a count-based price makes the identity of the categories irrelevant, and
 * a category price of its own would be a second pricing mode to decide on
 * before it is built. The numbers themselves are placeholders to edit on
 * /pulse/pricing.
 *
 * A second decision, by Evan on 2026-09-12, when asked rather than assumed:
 * the ladder never goes down. Each rung is at least the rung before it, so
 * more categories can never cost less per seat; equal rungs are allowed. A
 * $0 rung is still allowed. The validator enforces this (see below).
 *
 * A third decision, by Evan and Van at the huddle of 2026-11-23: the seat price
 * shape. The ladder price for the number of categories now covers the FIRST
 * seat, and each extra seat adds one flat amount, $20 to start (editable on
 * /pulse/pricing as extraSeatCents), flat all the way to 20 seats with no
 * tiers. Example: 2 categories and 10 seats was $890 a month and is
 * $89 + 9 x $20 = $269. The self-serve limit goes from 10 to 20. A seat is a
 * seat. Yearly is ten months for both parts. A version saved before that date
 * has no extraSeatCents and prices exactly as before, to the cent: most
 * fixtures below use such a version (OLD_SHAPE) on purpose, and the new shape
 * has its own block at the end.
 */

/**
 * The ladder as every version saved before 2026-11-23 has it: no extra-seat price, so every seat is charged the
 * ladder price, and the self-serve limit at 10. Most fixtures below use it, which is also the proof that an old
 * version prices exactly as it always did. The seat price shape has its own block at the end.
 */
const OLD_SHAPE: PricingConfig = { currency: "usd", perSeatByCountCents: [5900, 8900, 10900, 12500, 13900, 13900], fullLibraryFrom: 5, yearlyMonths: 10, foundingDiscountBp: 0, seats: { soloMax: 1, clinicMax: 10 } };

/** All six categories are for sale unless a test says otherwise. */
const ALL_SELLABLE = [...CATEGORY_VALUES];

/** One seat, monthly, a clinic, no founding offer: the plainest input. */
function input(overrides: Partial<QuoteInput>): QuoteInput {
  return {
    seats: 1,
    categories: ["KNEE"],
    interval: "month",
    founding: false,
    practiceType: "clinic",
    sellable: ALL_SELLABLE,
    ...overrides,
  };
}

/** The first N categories in library order. */
function firstCategories(count: number) {
  return CATEGORY_VALUES.slice(0, count);
}

/** A quote that must succeed and must have amounts, or the test fails on the spot. */
function amountsFor(config: PricingConfig, overrides: Partial<QuoteInput>) {
  const result = quote(config, input(overrides));
  if (!result.ok) throw new Error(result.error);
  if (!result.quote.amounts) throw new Error(`Expected amounts, got band ${result.quote.band}`);
  return { quote: result.quote, amounts: result.quote.amounts };
}

describe("the defaults", () => {
  it("are a valid config", () => {
    const checked = validatePricingConfig(DEFAULT_PRICING_CONFIG);
    expect(checked.ok).toBe(true);
    if (checked.ok) expect(checked.config).toEqual(DEFAULT_PRICING_CONFIG);
  });

  it("survive a trip through JSON, which is how a version is stored", () => {
    const checked = validatePricingConfig(JSON.parse(JSON.stringify(DEFAULT_PRICING_CONFIG)));
    expect(checked.ok).toBe(true);
  });
});

describe("the price fixtures at the defaults (per seat, per month, exact cents)", () => {
  // The ladder as approved: whole dollars, to the cent.
  const expected: Record<number, number> = { 1: 5900, 2: 8900, 3: 10900, 4: 12500, 5: 13900 };

  for (const count of [1, 2, 3, 4, 5]) {
    it(`${count} ${count === 1 ? "category" : "categories"} is ${formatCents(expected[count])}`, () => {
      const { quote: q, amounts } = amountsFor(OLD_SHAPE, { categories: firstCategories(count) });
      expect(q.chargedCount).toBe(count);
      expect(amounts.perSeatCents).toBe(expected[count]);
      expect(amounts.totalCents).toBe(expected[count]);
      expect(amounts.currency).toBe("usd");
      expect(amounts.interval).toBe("month");
    });
  }

  it("five categories buys the full library: charged as five, entitled to all six", () => {
    const { quote: q, amounts } = amountsFor(OLD_SHAPE, { categories: firstCategories(5) });
    expect(q.fullLibrary).toBe(true);
    expect(q.chargedCount).toBe(5);
    expect(q.chargedCategories).toEqual([]);
    expect(q.entitledCategories).toEqual(CATEGORY_VALUES);
    expect(amounts.lines).toEqual([{ label: "Full library (5 categories)", cents: 13900 }]);
    expect(amounts.perSeatCents).toBe(13900);
  });

  it("all six categories is the full library too, at the five-category price, never a sixth charge", () => {
    const { quote: q, amounts } = amountsFor(OLD_SHAPE, { categories: CATEGORY_VALUES });
    expect(q.fullLibrary).toBe(true);
    expect(q.selectedCategories).toEqual(CATEGORY_VALUES);
    expect(q.chargedCount).toBe(5);
    expect(q.entitledCategories).toEqual(CATEGORY_VALUES);
    expect(amounts.perSeatCents).toBe(13900);
  });

  it("multiplies the per-seat amount by the seats, never rounds a total", () => {
    const three = amountsFor(OLD_SHAPE, { seats: 3, categories: firstCategories(2) }).amounts;
    expect(three.perSeatCents).toBe(8900);
    expect(three.totalCents).toBe(3 * 8900);
    expect(three.savingsCents).toBe(0);

    const ten = amountsFor(OLD_SHAPE, { seats: 10, categories: firstCategories(5) }).amounts;
    expect(ten.totalCents).toBe(139000);
  });

  it("puts the categories taken on one exact receipt line at the ladder price", () => {
    const { amounts } = amountsFor(OLD_SHAPE, { categories: ["HIP", "KNEE"] });
    expect(amounts.lines).toEqual([{ label: "2 categories: Knee, Hip", cents: 8900 }]);
    expect(amounts.perSeatListCents).toBe(8900);
    expect(amounts.foundingDiscountBp).toBe(0);
    expect(amounts.monthlyEquivalentCents).toBeNull();
  });

  it("charges the same for any two categories: which ones they are does not change the price", () => {
    const a = amountsFor(OLD_SHAPE, { categories: ["SPINE", "KNEE"] }).amounts;
    const b = amountsFor(OLD_SHAPE, { categories: ["HIP", "FOOT_ANKLE"] }).amounts;
    expect(a.perSeatCents).toBe(b.perSeatCents);
    expect(a.perSeatCents).toBe(8900);
  });
});

describe("yearly billing", () => {
  it("charges the configured number of months, per seat", () => {
    const one = amountsFor(OLD_SHAPE, { interval: "year" }).amounts;
    expect(one.lines).toEqual([{ label: "1 category: Knee", cents: 59000 }]);
    expect(one.perSeatCents).toBe(59000);

    const two = amountsFor(OLD_SHAPE, { interval: "year", categories: firstCategories(2) }).amounts;
    expect(two.perSeatCents).toBe(89000);

    const twoThreeSeats = amountsFor(OLD_SHAPE, { interval: "year", seats: 3, categories: firstCategories(2) }).amounts;
    expect(twoThreeSeats.totalCents).toBe(3 * 89000);
  });

  it("gives a monthly equivalent for display only, and it is not the charged amount", () => {
    const { amounts } = amountsFor(OLD_SHAPE, { interval: "year", categories: firstCategories(2) });
    expect(amounts.monthlyEquivalentCents).toBe(7417); // 89000 / 12 = 7416.67
    expect(amounts.totalCents).toBe(89000);
  });
});

describe("the founding offer", () => {
  const withFounding: PricingConfig = { ...OLD_SHAPE, foundingDiscountBp: 1000 };

  it("is zero by default, so asking for it changes nothing", () => {
    const without = amountsFor(OLD_SHAPE, { categories: firstCategories(2) }).amounts;
    const asked = amountsFor(OLD_SHAPE, { categories: firstCategories(2), founding: true }).amounts;
    expect(asked.foundingDiscountBp).toBe(0);
    expect(asked.perSeatCents).toBe(without.perSeatCents);
  });

  it("is applied exactly once, with one rounding, on the ladder price", () => {
    const monthly = amountsFor(withFounding, { categories: firstCategories(2), founding: true }).amounts;
    // 8900 * 0.9 = 8010.
    expect(monthly.foundingDiscountBp).toBe(1000);
    expect(monthly.perSeatCents).toBe(8010);
    expect(monthly.savingsCents).toBe(890);

    const yearly = amountsFor(withFounding, { categories: firstCategories(2), founding: true, interval: "year" }).amounts;
    // 89000 * 0.9 = 80100: the year is charged once and the offer is taken once.
    expect(yearly.perSeatCents).toBe(80100);

    // A rounding case: three categories for a year is 109000 cents; 12.55% off is 95320.5, rounded half up to 95321.
    const odd: PricingConfig = { ...OLD_SHAPE, foundingDiscountBp: 1255 };
    expect(amountsFor(odd, { categories: firstCategories(3), founding: true, interval: "year" }).amounts.perSeatCents).toBe(95321);
  });

  it("is not applied when the quote does not ask for it", () => {
    const { amounts } = amountsFor(withFounding, { categories: firstCategories(2), founding: false });
    expect(amounts.foundingDiscountBp).toBe(0);
    expect(amounts.perSeatCents).toBe(8900);
  });
});

describe("what is selected, charged and entitled", () => {
  it("counts a category ticked twice once, so duplicates cannot alter a price", () => {
    const once = amountsFor(OLD_SHAPE, { categories: ["KNEE", "HIP"] });
    const twice = amountsFor(OLD_SHAPE, { categories: ["HIP", "KNEE", "KNEE", "HIP", "KNEE"] });
    expect(twice.quote.selectedCategories).toEqual(["KNEE", "HIP"]);
    expect(twice.quote.chargedCount).toBe(2);
    expect(twice.quote.chargedCategories).toEqual(["KNEE", "HIP"]);
    expect(twice.amounts.perSeatCents).toBe(once.amounts.perSeatCents);
    expect(twice.amounts.perSeatCents).toBe(8900);
  });

  it("does not offer the full library while any category is not for sale", () => {
    const fiveForSale = CATEGORY_VALUES.filter((category) => category !== "FOOT_ANKLE");
    expect(fullLibraryOffered(OLD_SHAPE, fiveForSale)).toBe(false);

    const { quote: q, amounts } = amountsFor(OLD_SHAPE, { categories: fiveForSale, sellable: fiveForSale });
    expect(q.fullLibrary).toBe(false);
    expect(q.chargedCount).toBe(5);
    expect(q.chargedCategories).toEqual(fiveForSale);
    expect(q.entitledCategories).toEqual(fiveForSale);
    expect(q.notes.join(" ")).toContain("not offered until every category is for sale");
    expect(amounts.lines[0].label).toMatch(/^5 categories: /);
    expect(amounts.perSeatCents).toBe(13900);
  });

  it("refuses a category that is not for sale, by name", () => {
    const fiveForSale = CATEGORY_VALUES.filter((category) => category !== "FOOT_ANKLE");
    const result = quote(OLD_SHAPE, input({ categories: ["FOOT_ANKLE"], sellable: fiveForSale }));
    expect(result).toEqual({ ok: false, error: "Not for sale right now: Foot & Ankle." });
  });

  it("charges the six-category price when there is no full-library offer", () => {
    const noBundle: PricingConfig = { ...OLD_SHAPE, fullLibraryFrom: null, perSeatByCountCents: [5900, 8900, 10900, 12500, 13900, 15900] };
    const { quote: q, amounts } = amountsFor(noBundle, { categories: CATEGORY_VALUES });
    expect(q.fullLibrary).toBe(false);
    expect(q.chargedCount).toBe(6);
    expect(q.chargedCategories).toEqual(CATEGORY_VALUES);
    expect(amounts.perSeatCents).toBe(15900);
  });

  it("uses the edited ladder, not fixed numbers", () => {
    const dearer: PricingConfig = { ...OLD_SHAPE, perSeatByCountCents: [6500, 9500, 11500, 13000, 14500, 14500] };
    expect(amountsFor(dearer, { categories: firstCategories(1) }).amounts.perSeatCents).toBe(6500);
    expect(amountsFor(dearer, { categories: firstCategories(3) }).amounts.perSeatCents).toBe(11500);
    expect(amountsFor(dearer, { categories: CATEGORY_VALUES }).amounts.perSeatCents).toBe(14500);
  });
});

describe("bands", () => {
  it("is Solo up to the Solo limit, Clinic up to the Clinic limit, then Enterprise", () => {
    expect(bandFor(OLD_SHAPE, 1, "clinic")).toBe("solo");
    expect(bandFor(OLD_SHAPE, 2, "clinic")).toBe("clinic");
    expect(bandFor(OLD_SHAPE, 10, "clinic")).toBe("clinic");
    expect(bandFor(OLD_SHAPE, 11, "clinic")).toBe("enterprise");
  });

  it("gives a hospital with one surgeon Enterprise, with no amount", () => {
    const result = quote(OLD_SHAPE, input({ practiceType: "hospital" }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.band).toBe("enterprise");
    expect(result.quote.amounts).toBeNull();
    expect(result.quote.chargedCount).toBe(0);
    expect(result.quote.chargedCategories).toEqual([]);
    expect(result.quote.entitledCategories).toEqual([]);
    expect(result.quote.notes[0]).toContain("Hospitals");
  });

  it("gives a clinic past the self-serve seat limit Enterprise, with no amount", () => {
    const result = quote(OLD_SHAPE, input({ seats: 11, categories: firstCategories(3) }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.band).toBe("enterprise");
    expect(result.quote.amounts).toBeNull();
  });

  it("uses the edited limits, not fixed ones", () => {
    const wider: PricingConfig = { ...OLD_SHAPE, seats: { soloMax: 2, clinicMax: 25 } };
    expect(bandFor(wider, 2, "clinic")).toBe("solo");
    expect(bandFor(wider, 25, "clinic")).toBe("clinic");
    expect(bandFor(wider, 26, "clinic")).toBe("enterprise");
  });
});

describe("input that cannot be quoted", () => {
  it("needs at least one category", () => {
    expect(quote(OLD_SHAPE, input({ categories: [] }))).toEqual({ ok: false, error: "Choose at least one category." });
  });

  it("refuses a category that is not ours", () => {
    const result = quote(OLD_SHAPE, input({ categories: ["HAND" as never] }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("HAND");
  });

  it("needs seats to be a whole number, at least one", () => {
    for (const seats of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 10_001]) {
      const result = quote(OLD_SHAPE, input({ seats }));
      expect(result.ok, `seats ${seats}`).toBe(false);
    }
  });

  it("refuses an interval or practice type it does not know", () => {
    expect(quote(OLD_SHAPE, input({ interval: "week" as never })).ok).toBe(false);
    expect(quote(OLD_SHAPE, input({ practiceType: "school" as never })).ok).toBe(false);
  });
});

describe("validatePricingConfig", () => {
  /** A copy of the defaults with one thing wrong, as plain data. */
  function broken(change: (config: Record<string, unknown> & { perSeatByCountCents: unknown[]; seats: Record<string, unknown> }) => void) {
    const config = JSON.parse(JSON.stringify(OLD_SHAPE));
    change(config);
    return validatePricingConfig(config);
  }

  function fieldsOf(result: ReturnType<typeof validatePricingConfig>) {
    return result.ok ? [] : result.errors.map((error) => error.field);
  }

  it("refuses anything that is not an object", () => {
    expect(validatePricingConfig(null).ok).toBe(false);
    expect(validatePricingConfig("59").ok).toBe(false);
    expect(validatePricingConfig([]).ok).toBe(false);
  });

  it("needs one ladder price per number of categories", () => {
    expect(fieldsOf(broken((c) => (c.perSeatByCountCents = [5900, 8900])))).toEqual(["perSeatByCountCents"]);
    expect(fieldsOf(broken((c) => delete (c as Record<string, unknown>).perSeatByCountCents))).toEqual(["perSeatByCountCents"]);
  });

  it("needs each ladder price to be finite whole cents from zero up to the bound", () => {
    expect(fieldsOf(broken((c) => (c.perSeatByCountCents[1] = -1)))).toEqual(["perSeatByCountCents.1"]);
    expect(fieldsOf(broken((c) => (c.perSeatByCountCents[1] = 89.5)))).toEqual(["perSeatByCountCents.1"]);
    expect(fieldsOf(broken((c) => (c.perSeatByCountCents[1] = "8900")))).toEqual(["perSeatByCountCents.1"]);
    expect(fieldsOf(broken((c) => (c.perSeatByCountCents[1] = Number.POSITIVE_INFINITY)))).toEqual(["perSeatByCountCents.1"]);
    expect(fieldsOf(broken((c) => (c.perSeatByCountCents[1] = 5_000_001)))).toEqual(["perSeatByCountCents.1"]);
    expect(broken((c) => (c.perSeatByCountCents[0] = 0)).ok).toBe(true);
  });

  it("refuses a ladder that goes down: each rung is at least the rung before it (decided 2026-09-12)", () => {
    // Two categories priced below one category: the two-category rung is the one at fault.
    const down = broken((c) => (c.perSeatByCountCents[1] = 5800));
    expect(fieldsOf(down)).toEqual(["perSeatByCountCents.1"]);
    if (!down.ok) expect(down.errors[0].message).toContain("1 category");
    // A dip in the middle is reported on the rung that dips, and only there.
    expect(fieldsOf(broken((c) => (c.perSeatByCountCents[3] = 10899)))).toEqual(["perSeatByCountCents.3"]);
    // The sixth rung below the fifth is refused too: the full library is never dearer than the rung after it.
    expect(fieldsOf(broken((c) => (c.perSeatByCountCents[5] = 13899)))).toEqual(["perSeatByCountCents.5"]);
    // A ladder that falls twice reports both rungs.
    expect(fieldsOf(broken((c) => ((c.perSeatByCountCents[1] = 5000), (c.perSeatByCountCents[4] = 12000))))).toEqual([
      "perSeatByCountCents.1",
      "perSeatByCountCents.4",
    ]);
  });

  it("allows equal rungs, a flat ladder and a rise straight after a dip is fixed", () => {
    expect(broken((c) => (c.perSeatByCountCents[1] = 5900)).ok).toBe(true);
    expect(broken((c) => (c.perSeatByCountCents = [5900, 5900, 5900, 5900, 5900, 5900])).ok).toBe(true);
    expect(broken((c) => (c.perSeatByCountCents = [0, 0, 100, 100, 200, 200])).ok).toBe(true);
  });

  it("does not add a second message to a rung that is not a price, and skips comparing across it", () => {
    // Rung 2 is unreadable; rung 3 is compared with nothing, so only rung 2 is reported.
    expect(fieldsOf(broken((c) => (c.perSeatByCountCents[1] = "eighty-nine")))).toEqual(["perSeatByCountCents.1"]);
    // The rung after a bad one is compared with nothing, so a dip there waits
    // until the bad rung is fixed: one thing at a time, on the field at fault.
    expect(fieldsOf(broken((c) => ((c.perSeatByCountCents[1] = -1), (c.perSeatByCountCents[2] = 5000))))).toEqual(["perSeatByCountCents.1"]);
    // Once it is fixed, the dip is reported where it is.
    expect(fieldsOf(broken((c) => ((c.perSeatByCountCents[1] = 8900), (c.perSeatByCountCents[2] = 5000))))).toEqual(["perSeatByCountCents.2"]);
  });

  it("needs the full-library count to be from 2 to 6, or none", () => {
    expect(fieldsOf(broken((c) => (c.fullLibraryFrom = 1)))).toEqual(["fullLibraryFrom"]);
    expect(fieldsOf(broken((c) => (c.fullLibraryFrom = 7)))).toEqual(["fullLibraryFrom"]);
    expect(fieldsOf(broken((c) => (c.fullLibraryFrom = "5")))).toEqual(["fullLibraryFrom"]);
    expect(broken((c) => (c.fullLibraryFrom = null)).ok).toBe(true);
    expect(broken((c) => (c.fullLibraryFrom = 6)).ok).toBe(true);
  });

  it("bounds the yearly months and the founding offer", () => {
    expect(fieldsOf(broken((c) => (c.yearlyMonths = 0)))).toEqual(["yearlyMonths"]);
    expect(fieldsOf(broken((c) => (c.yearlyMonths = 13)))).toEqual(["yearlyMonths"]);
    expect(fieldsOf(broken((c) => (c.foundingDiscountBp = 10_001)))).toEqual(["foundingDiscountBp"]);
    expect(fieldsOf(broken((c) => (c.foundingDiscountBp = -1)))).toEqual(["foundingDiscountBp"]);
  });

  it("needs the seat limits to be whole numbers, Clinic at or above Solo", () => {
    expect(fieldsOf(broken((c) => (c.seats.soloMax = 0)))).toEqual(["seats.soloMax"]);
    expect(fieldsOf(broken((c) => (c.seats.clinicMax = 1001)))).toEqual(["seats.clinicMax"]);
    expect(fieldsOf(broken((c) => ((c.seats.soloMax = 5), (c.seats.clinicMax = 4))))).toEqual(["seats.clinicMax"]);
    expect(fieldsOf(broken((c) => delete c.seats.clinicMax))).toEqual(["seats.clinicMax"]);
  });

  it("only takes USD", () => {
    expect(fieldsOf(broken((c) => (c.currency = "eur")))).toEqual(["currency"]);
  });

  it("reports every problem at once", () => {
    const result = broken((c) => {
      c.currency = "gbp";
      c.yearlyMonths = 20;
      c.perSeatByCountCents[0] = -5;
    });
    expect(fieldsOf(result).sort()).toEqual(["currency", "perSeatByCountCents.0", "yearlyMonths"]);
  });
});

describe("reading and writing the numbers", () => {
  it("formats cents as dollars", () => {
    expect(formatCents(5900)).toBe("$59.00");
    expect(formatCents(8010)).toBe("$80.10");
    expect(formatCents(139000)).toBe("$1,390.00");
    expect(formatCents(5)).toBe("$0.05");
    expect(formatCents(-2903)).toBe("-$29.03");
  });

  it("formats basis points as a percentage without trailing zeros", () => {
    expect(formatBp(0)).toBe("0%");
    expect(formatBp(1250)).toBe("12.5%");
    expect(formatBp(1000)).toBe("10%");
    expect(formatBp(4703)).toBe("47.03%");
    expect(formatBp(10_000)).toBe("100%");
  });

  it("turns a config's numbers into the text an input box shows, and back, exactly", () => {
    expect(centsToDollarsText(5900)).toBe("59.00");
    expect(centsToDollarsText(29)).toBe("0.29");
    expect(parseDollarsToCents(centsToDollarsText(123456))).toBe(123456);
    expect(bpToPercentText(1250)).toBe("12.5");
    expect(parsePercentToBp(bpToPercentText(4703))).toBe(4703);
  });

  it("reads dollar amounts as typed, with no floating point", () => {
    expect(parseDollarsToCents("59")).toBe(5900);
    expect(parseDollarsToCents("59.5")).toBe(5950);
    expect(parseDollarsToCents("0.29")).toBe(29);
    expect(parseDollarsToCents("$1,234.56")).toBe(123456);
    expect(parseDollarsToCents(" 59.00 ")).toBe(5900);
    expect(parseDollarsToCents("59.999")).toBeNull();
    expect(parseDollarsToCents("-5")).toBeNull();
    expect(parseDollarsToCents("abc")).toBeNull();
    expect(parseDollarsToCents("")).toBeNull();
  });

  it("reads percentages as typed, to two decimals", () => {
    expect(parsePercentToBp("12.5")).toBe(1250);
    expect(parsePercentToBp("12.50")).toBe(1250);
    expect(parsePercentToBp("0")).toBe(0);
    expect(parsePercentToBp("100%")).toBe(10_000);
    expect(parsePercentToBp("12.505")).toBeNull();
    expect(parsePercentToBp("twelve")).toBeNull();
  });
});

/**
 * OPTION A for categories added on /pulse/videos, decided by Evan on
 * 2026-10-26: the full library grows to include every category, the
 * threshold stays at 5; a Coming soon category does not hold the full
 * library back, but one switched off sale on purpose still does; a count past
 * the end of the ladder is charged the top price.
 */
describe("a library with a category added (Option A)", () => {
  const all = [...CATEGORY_VALUES, "ELBOW"];
  const library = { all, comingSoon: [] as string[] };

  it("sells the full library from 5 categories at the 5-category price, and it includes the added one", () => {
    const { quote: q, amounts } = amountsFor(OLD_SHAPE, { seats: 3, categories: firstCategories(5), sellable: all, library });
    expect(q.fullLibrary).toBe(true);
    expect(q.entitledCategories).toEqual(all);
    expect(amounts.totalCents).toBe(3 * 13_900);
  });

  it("lets the added category be bought on its own like any other, counted on the ladder", () => {
    const { quote: q, amounts } = amountsFor(OLD_SHAPE, { seats: 3, categories: ["KNEE", "HIP", "ELBOW"], sellable: all, library });
    expect(q.fullLibrary).toBe(false);
    expect(q.entitledCategories).toEqual(["KNEE", "HIP", "ELBOW"]);
    expect(amounts.totalCents).toBe(3 * 10_900);
  });

  it("keeps the full library on sale while the added category is Coming soon, and includes it", () => {
    const comingSoon = { all, comingSoon: ["ELBOW"] };
    expect(fullLibraryOffered(OLD_SHAPE, CATEGORY_VALUES, comingSoon)).toBe(true);
    const { quote: q } = amountsFor(OLD_SHAPE, { categories: firstCategories(5), sellable: CATEGORY_VALUES, library: comingSoon });
    expect(q.fullLibrary).toBe(true);
    expect(q.entitledCategories).toContain("ELBOW");
    // It cannot be picked on its own while nothing is in it.
    expect(quote(OLD_SHAPE, input({ categories: ["ELBOW"], sellable: CATEGORY_VALUES, library: comingSoon }))).toMatchObject({ ok: false });
  });

  it("does not sell the full library while a category is switched off sale on purpose", () => {
    expect(fullLibraryOffered(OLD_SHAPE, CATEGORY_VALUES, library)).toBe(false);
    const { quote: q } = amountsFor(OLD_SHAPE, { categories: firstCategories(5), sellable: CATEGORY_VALUES, library });
    expect(q.fullLibrary).toBe(false);
    expect(q.entitledCategories).toEqual(firstCategories(5));
  });

  it("charges a count past the end of the ladder the top price when no full-library count is set", () => {
    const noFull: PricingConfig = { ...OLD_SHAPE, fullLibraryFrom: null };
    const { amounts } = amountsFor(noFull, { categories: all, sellable: all, library });
    expect(amounts.perSeatCents).toBe(noFull.perSeatByCountCents[noFull.perSeatByCountCents.length - 1]);
  });

  it("refuses the added category when the engine is not told about it, as before", () => {
    expect(quote(OLD_SHAPE, input({ categories: ["ELBOW"], sellable: all }))).toMatchObject({ ok: false, error: expect.stringContaining("Not one of our categories") });
  });
});

describe("fullLibraryBlockers: what keeps the full library off sale (audit finding E4)", () => {
  const list = [
    { value: "KNEE", label: "Knee" },
    { value: "HIP", label: "Hip" },
    { value: "HAND", label: "Hand & Wrist" },
    { value: "ELBOW", label: "Elbow" },
  ];

  it("names a category that is not for sale, and none that is for sale or Coming soon", () => {
    const blockers = fullLibraryBlockers(OLD_SHAPE, { KNEE: "sellable", HIP: "coming-soon", HAND: "not-for-sale", ELBOW: "sellable" }, list);
    expect(blockers).toEqual(["Hand & Wrist"]);
    expect(fullLibraryOffSaleWords(blockers)).toBe(
      "The full library is off sale because Hand & Wrist is not for sale. New buyers cannot pick the full library until it is switched For sale in the Categories panel on Videos. Plans already bought are not affected.",
    );
  });

  it("names two together, and says nothing when every category is for sale or there is no full library", () => {
    expect(fullLibraryOffSaleWords(fullLibraryBlockers(OLD_SHAPE, { KNEE: "sellable", HIP: "sellable" }, list))).toContain("because Hand & Wrist and Elbow are not for sale");
    expect(fullLibraryBlockers(OLD_SHAPE, { KNEE: "sellable", HIP: "sellable", HAND: "sellable", ELBOW: "coming-soon" }, list)).toEqual([]);
    expect(fullLibraryOffSaleWords([])).toBeNull();
    expect(fullLibraryBlockers({ ...OLD_SHAPE, fullLibraryFrom: null }, { KNEE: "not-for-sale" }, list)).toEqual([]);
  });

  it("agrees with fullLibraryOffered: blocked exactly when it is not offered", () => {
    const availability = { KNEE: "sellable", HIP: "coming-soon", HAND: "not-for-sale", ELBOW: "sellable" };
    const all = list.map((entry) => entry.value);
    const sellable = all.filter((category) => availability[category as keyof typeof availability] === "sellable");
    const comingSoon = all.filter((category) => availability[category as keyof typeof availability] === "coming-soon");
    expect(fullLibraryOffered(OLD_SHAPE, sellable, { all, comingSoon })).toBe(false);
    expect(fullLibraryBlockers(OLD_SHAPE, availability, list).length > 0).toBe(true);
  });
});

describe("the seat price shape (decided 2026-11-23)", () => {
  /** The ladder as it is today, with the extra-seat price on: the first seat at the ladder price, each extra seat $20. */
  const NEW: PricingConfig = { ...OLD_SHAPE, extraSeatCents: 2000, seats: { soloMax: 1, clinicMax: 20 } };
  /** The same ladder saved before that date: no extra-seat field at all, so every seat is the ladder price. */
  const OLD: PricingConfig = { currency: "usd", perSeatByCountCents: [5900, 8900, 10900, 12500, 13900, 13900], fullLibraryFrom: 5, yearlyMonths: 10, foundingDiscountBp: 0, seats: { soloMax: 1, clinicMax: 10 } };

  it("is the shape of the built-in defaults: $20 an extra seat, self-serve to 20 seats", () => {
    expect(DEFAULT_PRICING_CONFIG.extraSeatCents).toBe(2000);
    expect(DEFAULT_PRICING_CONFIG.seats.clinicMax).toBe(20);
    expect(amountsFor(DEFAULT_PRICING_CONFIG, { seats: 10, categories: firstCategories(2) }).amounts.totalCents).toBe(26900);
  });

  it("prices the worked example: 2 categories and 10 seats is $89 + 9 x $20 = $269 a month", () => {
    const { amounts } = amountsFor(NEW, { seats: 10, categories: firstCategories(2) });
    expect(amounts.perSeatCents).toBe(8900);
    expect(amounts.extraSeatCents).toBe(2000);
    expect(amounts.totalCents).toBe(26900);
  });

  it("charges one seat the ladder price alone", () => {
    const { amounts } = amountsFor(NEW, { seats: 1, categories: firstCategories(2) });
    expect(amounts.totalCents).toBe(8900);
    expect(chargeLines({ ...amounts, extraSeatCents: amounts.extraSeatCents })).toEqual([{ kind: "plan", unitCents: 8900, quantity: 1 }]);
  });

  it("prices 20 seats self-serve and makes 21 a conversation with Pulse", () => {
    expect(amountsFor(NEW, { seats: 20, categories: firstCategories(2) }).amounts.totalCents).toBe(8900 + 19 * 2000);
    const over = quote(NEW, input({ seats: 21, categories: firstCategories(2) }));
    expect(over.ok && over.quote.band).toBe("enterprise");
    expect(over.ok && over.quote.amounts).toBeNull();
  });

  it("charges a year as ten months for both parts", () => {
    const { amounts } = amountsFor(NEW, { seats: 10, categories: firstCategories(2), interval: "year" });
    expect(amounts.perSeatCents).toBe(89000);
    expect(amounts.extraSeatCents).toBe(20000);
    expect(amounts.totalCents).toBe(269000);
  });

  it("leaves an old version exactly as it was, to the cent", () => {
    const { amounts } = amountsFor(OLD, { seats: 10, categories: firstCategories(2) });
    expect(amounts.extraSeatCents).toBeNull();
    expect(amounts.totalCents).toBe(89000);
    expect(amountsFor(OLD, { seats: 7, categories: firstCategories(5), interval: "year" }).amounts.totalCents).toBe(13900 * 10 * 7);
    // An old stored config reads back without the new field, so nothing about it changes.
    const checked = validatePricingConfig(OLD);
    expect(checked.ok && checked.config).toEqual(OLD);
    expect(checked.ok && "extraSeatCents" in checked.config).toBe(false);
  });

  it("refuses a bad extra-seat price at the edge", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 12.5, "20"]) {
      const checked = validatePricingConfig({ ...NEW, extraSeatCents: bad });
      expect(checked.ok).toBe(false);
      if (!checked.ok) expect(checked.errors.map((e) => e.field)).toContain("extraSeatCents");
    }
    expect(validatePricingConfig({ ...NEW, extraSeatCents: null }).ok).toBe(true);
  });

  it("is charged as the lines Stripe is given, which add up to the engine's total to the cent", () => {
    for (const seats of [1, 2, 3, 10, 20]) {
      for (const interval of ["month", "year"] as const) {
        const { amounts } = amountsFor(NEW, { seats, categories: firstCategories(2), interval });
        const charge = { perSeatCents: amounts.perSeatCents, extraSeatCents: amounts.extraSeatCents, seats };
        expect(chargeTotalCents(charge)).toBe(amounts.totalCents);
        const old = amountsFor({ ...OLD, seats: { soloMax: 1, clinicMax: 20 } }, { seats, categories: firstCategories(2), interval }).amounts;
        expect(chargeTotalCents({ perSeatCents: old.perSeatCents, extraSeatCents: old.extraSeatCents, seats })).toBe(old.totalCents);
      }
    }
    expect(chargeLines({ perSeatCents: 8900, extraSeatCents: 2000, seats: 10 })).toEqual([
      { kind: "plan", unitCents: 8900, quantity: 1 },
      { kind: "extra", unitCents: 2000, quantity: 9 },
    ]);
    expect(chargeLines({ perSeatCents: 8900, extraSeatCents: null, seats: 10 })).toEqual([{ kind: "plan", unitCents: 8900, quantity: 10 }]);
    // An extra-seat price of 0 still lists the seats, at $0.00.
    expect(chargeLines({ perSeatCents: 8900, extraSeatCents: 0, seats: 3 })).toEqual([
      { kind: "plan", unitCents: 8900, quantity: 1 },
      { kind: "extra", unitCents: 0, quantity: 2 },
    ]);
  });

  it("the founding offer on the seat price shape takes the same share off both parts, each rounded once", () => {
    const founding: PricingConfig = { ...NEW, foundingDiscountBp: 1250 };
    const q = quote(founding, input({ seats: 3, categories: firstCategories(1), founding: true }));
    if (!q.ok || !q.quote.amounts) throw new Error("no quote");
    const amounts = q.quote.amounts;
    // 12.5% off $59 is $51.625, rounded half up once to $51.63; 12.5% off $20 is $17.50.
    expect(amounts.perSeatCents).toBe(5163);
    expect(amounts.extraSeatCents).toBe(1750);
    expect(amounts.totalCents).toBe(5163 + 2 * 1750);
    expect(chargeTotalCents({ perSeatCents: amounts.perSeatCents, extraSeatCents: amounts.extraSeatCents, seats: 3 })).toBe(amounts.totalCents);
    expect(amounts.savingsCents).toBe(5900 - 5163 + 2 * (2000 - 1750));
  });

  describe("extraSeatWords", () => {
    it("says what each seat after the first costs, from the version, monthly and yearly", () => {
      expect(extraSeatWords({ extraSeatCents: 2000, yearlyMonths: 10, foundingDiscountBp: 0 }, "MONTH")).toBe("Each seat after the first is $20.00 a month.");
      expect(extraSeatWords({ extraSeatCents: 2000, yearlyMonths: 10, foundingDiscountBp: 0 }, "year")).toBe("Each seat after the first is $200.00 a year.");
      expect(extraSeatWords({ extraSeatCents: 3500, yearlyMonths: 12, foundingDiscountBp: 0 }, "YEAR")).toBe("Each seat after the first is $420.00 a year.");
    });
    it("with the founding offer, names the same discounted amount the quote charges", () => {
      const config = { ...DEFAULT_PRICING_CONFIG, extraSeatCents: 2000, foundingDiscountBp: 1250 };
      for (const interval of ["month", "year"] as const) {
        const result = quote(config, { seats: 3, categories: ["KNEE"], interval, founding: true, practiceType: "clinic", sellable: ["KNEE"] });
        if (!result.ok || !result.quote.amounts) throw new Error("should quote");
        const charged = result.quote.amounts.extraSeatCents as number;
        expect(extraSeatWords(config, interval, true)).toBe(`Each seat after the first is ${formatCents(charged)} ${interval === "year" ? "a year" : "a month"}.`);
      }
      expect(extraSeatWords(config, "month", true)).toBe("Each seat after the first is $17.50 a month.");
      expect(extraSeatWords(config, "month")).toBe("Each seat after the first is $20.00 a month.");
    });
    it("says nothing on a version with no extra-seat price, either interval", () => {
      expect(extraSeatWords({ extraSeatCents: null, yearlyMonths: 10, foundingDiscountBp: 0 }, "MONTH")).toBe("");
      expect(extraSeatWords({ yearlyMonths: 10, foundingDiscountBp: 0 }, "YEAR")).toBe("");
    });
  });

  describe("priceBreakdown", () => {
    const knee = { fullLibrary: false, names: ["Knee"] };
    it("one seat, one category, monthly: the first seat line only", () => {
      expect(priceBreakdown({ perSeatCents: 5900, extraSeatCents: 2000, seats: 1 }, "month", knee)).toEqual(["Knee, first seat: $59.00 a month"]);
    });
    it("several seats: the extra seats line with the count, the price each and the line total", () => {
      expect(priceBreakdown({ perSeatCents: 5900, extraSeatCents: 2000, seats: 3 }, "MONTH", knee)).toEqual([
        "Knee, first seat: $59.00 a month",
        "2 extra seats at $20.00 each: $40.00 a month",
      ]);
      expect(priceBreakdown({ perSeatCents: 5900, extraSeatCents: 2000, seats: 2 }, "month", knee)[1]).toBe("1 extra seat at $20.00 each: $20.00 a month");
    });
    it("several categories are named with the one ladder price", () => {
      expect(priceBreakdown({ perSeatCents: 8900, extraSeatCents: 2000, seats: 1 }, "month", { fullLibrary: false, names: ["Knee", "Hip"] })).toEqual([
        "Knee, Hip, first seat: $89.00 a month",
      ]);
    });
    it("the full library is called that", () => {
      expect(priceBreakdown({ perSeatCents: 12900, extraSeatCents: 2000, seats: 2 }, "month", { fullLibrary: true, names: ["Knee", "Hip"] })[0]).toBe(
        "Full library (every category), first seat: $129.00 a month",
      );
    });
    it("yearly shows the yearly amounts", () => {
      expect(priceBreakdown({ perSeatCents: 59000, extraSeatCents: 20000, seats: 3 }, "YEAR", knee)).toEqual([
        "Knee, first seat: $590.00 a year",
        "2 extra seats at $200.00 each: $400.00 a year",
      ]);
    });
    it("follows whatever extra-seat price the version sets", () => {
      expect(priceBreakdown({ perSeatCents: 5900, extraSeatCents: 3500, seats: 4 }, "month", knee)[1]).toBe("3 extra seats at $35.00 each: $105.00 a month");
    });
    it("a version without an extra-seat price keeps price per seat times seats", () => {
      expect(priceBreakdown({ perSeatCents: 5900, extraSeatCents: null, seats: 3 }, "MONTH", knee)).toEqual(["Knee: $59.00 per seat a month, times 3 seats"]);
      expect(priceBreakdown({ perSeatCents: 5900, seats: 1 }, "year", knee)).toEqual(["Knee: $59.00 per seat a year, times 1 seat"]);
    });
    it("runs the lines together as one sentence", () => {
      expect(priceBreakdownWords({ perSeatCents: 5900, extraSeatCents: 2000, seats: 3 }, "month", knee)).toBe(
        "Knee, first seat: $59.00 a month. 2 extra seats at $20.00 each: $40.00 a month",
      );
    });
  });
});
