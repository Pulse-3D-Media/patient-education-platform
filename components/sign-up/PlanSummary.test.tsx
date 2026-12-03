import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { priceBreakdown } from "@/lib/pricing";
import { PlanSummary } from "./PlanSummary";

/** The sign-up steps' "Your plan" card: the total, and under it the price in the words every screen uses. */
describe("PlanSummary", () => {
  it("on the seat price shape, names the categories with the first seat and the extra seats on their own line", () => {
    const html = renderToStaticMarkup(
      <PlanSummary names="Knee, Hip" seats={3} interval="MONTH" totalCents={12900} breakdown={priceBreakdown({ perSeatCents: 8900, extraSeatCents: 2000, seats: 3 }, "MONTH", { fullLibrary: false, names: ["Knee", "Hip"] })} />,
    );
    expect(html).toContain("$129.00");
    expect(html).toContain("<li>Knee, Hip, first seat: $89.00 a month</li>");
    expect(html).toContain("<li>2 extra seats at $20.00 each: $40.00 a month</li>");
  });

  it("on the old shape, says the per-seat price times the seats; with no amounts, no words", () => {
    expect(renderToStaticMarkup(<PlanSummary names="Knee" seats={2} interval="YEAR" totalCents={118000} breakdown={priceBreakdown({ perSeatCents: 59000, extraSeatCents: null, seats: 2 }, "YEAR", { fullLibrary: false, names: ["Knee"] })} />)).toContain(
      "Knee: $590.00 per seat a year, times 2 seats",
    );
    expect(renderToStaticMarkup(<PlanSummary names="Knee" seats={2} interval="MONTH" totalCents={11800} />)).not.toContain("data-price-words");
  });
});
