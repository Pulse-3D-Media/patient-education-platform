import { describe, expect, it } from "vitest";
import { nothingLeftToChoose } from "./WelcomeDialog";

/**
 * When the welcome dialog is not opened at all (Evan, 2026-11-30): after setup, with nothing left undone, and the
 * tour already started in this browser. That the dialog really stays shut in a browser is a browser check.
 */
describe("the welcome dialog with nothing left to choose", () => {
  it("is not opened after setup when nothing is undone and the tour was started", () => {
    expect(nothingLeftToChoose({ afterSetup: true, setupDone: { left: [] }, tourSeen: true })).toBe(true);
  });

  it("is opened when something is left, the tour was not started (or cannot be known), or it follows the first payment", () => {
    expect(nothingLeftToChoose({ afterSetup: true, setupDone: { left: ["your team"] }, tourSeen: true })).toBe(false);
    expect(nothingLeftToChoose({ afterSetup: true, setupDone: { left: [] }, tourSeen: false })).toBe(false);
    expect(nothingLeftToChoose({ afterSetup: true, setupDone: { left: [] }, tourSeen: null })).toBe(false);
    expect(nothingLeftToChoose({ afterSetup: false, setupDone: null, tourSeen: true })).toBe(false);
  });
});
