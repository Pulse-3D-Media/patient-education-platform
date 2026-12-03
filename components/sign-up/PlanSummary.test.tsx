import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PlanSummary } from "./PlanSummary";

/** The sign-up steps' "Your plan" card: the total, and under it the price in the words every screen uses. */
describe("PlanSummary", () => {
  it("on the seat price shape, says the first seat and each extra seat apart under the total", () => {
    const html = renderToStaticMarkup(
      <PlanSummary names="Knee, Hip" seats={3} interval="MONTH" totalCents={12900} amounts={{ perSeatCents: 8900, extraSeatCents: 2000, seats: 3 }} />,
    );
    expect(html).toContain("$129.00");
    expect(html).toContain("$89.00 for the first seat and $20.00 for each extra seat, per month, for 3 seats");
  });

  it("on the old shape, says the per-seat price times the seats; with no amounts, no words", () => {
    expect(renderToStaticMarkup(<PlanSummary names="Knee" seats={2} interval="YEAR" totalCents={118000} amounts={{ perSeatCents: 59000, extraSeatCents: null, seats: 2 }} />)).toContain(
      "$590.00 per surgeon seat per year, times 2 seats",
    );
    expect(renderToStaticMarkup(<PlanSummary names="Knee" seats={2} interval="MONTH" totalCents={11800} />)).not.toContain("data-price-words");
  });
});
