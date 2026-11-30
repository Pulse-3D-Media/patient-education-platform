import { describe, expect, it } from "vitest";
import { QR_LABEL_MAX, readQrLabel } from "./qr-label";

/**
 * The rule for a printed code's name (lib/qr-label.ts), with plain values:
 * tidied, empty means none, and anything too long, on two lines, hidden or
 * not text refused with a plain sentence.
 */
describe("a printed code's name", () => {
  it("keeps a name as typed, with the spaces at the ends trimmed and runs of spaces made one", () => {
    expect(readQrLabel("Front desk pamphlet")).toEqual({ label: "Front desk pamphlet" });
    expect(readQrLabel("   Waiting   room  wall  ")).toEqual({ label: "Waiting room wall" });
  });

  it("reads nothing typed, only spaces, or no value at all as no name", () => {
    expect(readQrLabel("")).toEqual({ label: null });
    expect(readQrLabel("     ")).toEqual({ label: null });
    expect(readQrLabel(undefined)).toEqual({ label: null });
    expect(readQrLabel(null)).toEqual({ label: null });
  });

  it("takes 60 characters and refuses 61", () => {
    expect(QR_LABEL_MAX).toBe(60);
    expect(readQrLabel("a".repeat(60))).toEqual({ label: "a".repeat(60) });
    expect(readQrLabel("a".repeat(61))).toEqual({ error: "Keep the name to 60 characters or fewer." });
    // Counted after tidying: spaces at the ends do not count.
    expect(readQrLabel(`  ${"a".repeat(60)}  `)).toEqual({ label: "a".repeat(60) });
  });

  it("refuses a line break, a tab or another control character", () => {
    for (const text of ["Front\ndesk", "Front\tdesk", "Front\rdesk", "Front\u0000desk", "Front\u007fdesk"]) {
      expect(readQrLabel(text)).toEqual({ error: "Keep the name on one line." });
    }
  });

  it("refuses a hidden character from copying and pasting, including a name made of nothing else", () => {
    for (const text of ["Front​desk", "‮Front desk", "﻿", "Front­desk"]) {
      expect(readQrLabel(text)).toMatchObject({ error: expect.stringContaining("hidden character") });
    }
  });

  it("refuses anything that is not text", () => {
    for (const value of [42, {}, ["Front desk"], true]) {
      expect(readQrLabel(value)).toEqual({ error: "That name could not be read. Type it again." });
    }
  });
});
