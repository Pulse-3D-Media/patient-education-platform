import { describe, expect, it } from "vitest";
import { RETURN_CHECK_GAP_MS, shouldCheckOnReturn } from "./return-check";

describe("looking again when an admin comes back to a past-due page", () => {
  it("looks on the first return", () => {
    expect(shouldCheckOnReturn({ now: 1_000, lastCheck: null, hidden: false, busy: false })).toBe(true);
  });

  it("never looks while the page is hidden or a look is already running", () => {
    expect(shouldCheckOnReturn({ now: 1_000, lastCheck: null, hidden: true, busy: false })).toBe(false);
    expect(shouldCheckOnReturn({ now: 1_000, lastCheck: null, hidden: false, busy: true })).toBe(false);
  });

  it("looks at most once every ten seconds, however often the tab is flicked", () => {
    expect(RETURN_CHECK_GAP_MS).toBe(10_000);
    expect(shouldCheckOnReturn({ now: 5_000, lastCheck: 1_000, hidden: false, busy: false })).toBe(false);
    expect(shouldCheckOnReturn({ now: 10_999, lastCheck: 1_000, hidden: false, busy: false })).toBe(false);
    expect(shouldCheckOnReturn({ now: 11_000, lastCheck: 1_000, hidden: false, busy: false })).toBe(true);
  });
});
