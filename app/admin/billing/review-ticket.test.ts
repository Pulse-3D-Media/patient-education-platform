import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { confirmFormData, reviewTracker } from "./review-ticket";

/**
 * Audit item 15 (Codex M12): a review answer that arrives after a pick has
 * changed is not shown, and Confirm sends the picks that were reviewed.
 * These are pure tests of the rule; the last one checks PlanChanger is wired
 * to it (shape only). The real click-through is in the PR's walkthrough.
 */

function picks(categories: string[], seats: string, interval: string) {
  const form = new FormData();
  for (const category of categories) form.append("categories", category);
  form.set("seats", seats);
  form.set("interval", interval);
  form.set("seenTotalCents", "26700");
  return form;
}

describe("a plan review stays tied to the picks it was made from", () => {
  it("an answer for picks that have since changed is dropped", () => {
    const tracker = reviewTracker();
    const ticket = tracker.start(picks(["KNEE", "HIP"], "3", "MONTH"));
    expect(tracker.stillCurrent(ticket)).toBe(true);
    tracker.picksChanged(); // the admin ticks another box while the answer is on its way
    expect(tracker.stillCurrent(ticket)).toBe(false);
    // A new review after the change is current again.
    expect(tracker.stillCurrent(tracker.start(picks(["KNEE"], "3", "MONTH")))).toBe(true);
  });

  it("Confirm sends the reviewed picks, not what the boxes say later", () => {
    const tracker = reviewTracker();
    const form = picks(["KNEE", "HIP"], "3", "MONTH");
    const ticket = tracker.start(form);
    form.set("seats", "5"); // the boxes change after Review was pressed
    form.delete("categories");

    const sent = confirmFormData(ticket, { now: null, renewal: { waiting: "" } });
    expect(sent.getAll("categories")).toEqual(["KNEE", "HIP"]);
    expect(sent.get("seats")).toBe("3");
    expect(sent.get("seenTotalCents")).toBe("26700");
    expect(sent.get("seenTiming")).toBe("renewal");
    expect(sent.get("seenWaiting")).toBe("");
    expect(sent.has("seenAt")).toBe(false);
  });

  it("a change that starts now sends the moment and the amount it was shown", () => {
    const ticket = reviewTracker().start(picks(["KNEE"], "4", "YEAR"));
    const sent = confirmFormData(ticket, { now: { atSeconds: 1_791_720_000, dueNowCents: 7866 }, renewal: null });
    expect(sent.get("seenTiming")).toBe("now");
    expect(sent.get("seenAt")).toBe("1791720000");
    expect(sent.get("seenDueNowCents")).toBe("7866");
    expect(sent.has("seenWaiting")).toBe(false);
  });

  it("PlanChanger uses it: drops stale answers and confirms with the reviewed picks (shape only)", () => {
    const source = readFileSync(join(__dirname, "PlanChanger.tsx"), "utf8");
    expect(source).toContain("tracker.stillCurrent(ticket)");
    expect(source).toContain("confirmFormData(reviewed.ticket");
    expect(source).toContain("tracker.picksChanged()");
  });
});
