import { describe, expect, it, vi } from "vitest";
import type { PlaybackSource } from "@/lib/playback-source";
import { beforeVisitLink, freshGrant } from "./fresh-grant";

/**
 * Where the player's fresh signed address comes from (audit fix list item 2,
 * 2026-12-16). The rule being protected: on a printed code's page only the
 * Play tap makes the visit's link. A patient who ticks and leaves the page
 * open past the token's hour must get a fresh address WITHOUT a link being
 * made; once Play has been tapped, the link's own refresh is used as before.
 *
 * The calls are stand-ins that count what was asked, the way the player hands
 * in the real ones (acceptDisclaimer, ensureCode, refreshPlayback).
 */

const fresh: PlaybackSource = { kind: "stream", src: "https://stream.example/fresh.m3u8", poster: "https://image.example/p.jpg", expiresAt: 2_000_000 };

function calls(printedBeforePlay: boolean, overrides: Partial<Parameters<typeof freshGrant>[0]> = {}) {
  return {
    printedBeforePlay,
    acceptPrinted: vi.fn(async () => ({ kind: "ready" as const, source: fresh })),
    ensureCode: vi.fn(async () => "visitlink0000000"),
    refreshLink: vi.fn(async () => ({ ok: true as const, source: fresh })),
    ...overrides,
  };
}

describe("freshGrant", () => {
  it("before Play on a printed code's page: asks the code's tick route again, and never asks for (so never makes) the visit's link", async () => {
    const c = calls(true);
    expect(await freshGrant(c)).toEqual(fresh);
    expect(c.acceptPrinted).toHaveBeenCalledTimes(1);
    expect(c.ensureCode).not.toHaveBeenCalled();
    expect(c.refreshLink).not.toHaveBeenCalled();
  });

  it("before Play, a code that cannot hand out the video now (retired, clinic closed, day used up) or no answer is 'not now', never the end", async () => {
    for (const kind of ["not-working", "failed", "stale"] as const) {
      const c = calls(true, { acceptPrinted: vi.fn(async () => ({ kind })) });
      expect(await freshGrant(c)).toEqual({ kind: "unavailable" });
      expect(c.ensureCode).not.toHaveBeenCalled();
    }
  });

  it("after Play (or on a patient link's page): the link's own refresh, through the link", async () => {
    const c = calls(false);
    expect(await freshGrant(c)).toEqual(fresh);
    expect(c.acceptPrinted).not.toHaveBeenCalled();
    expect(c.ensureCode).toHaveBeenCalledTimes(1);
    expect(c.refreshLink).toHaveBeenCalledWith("visitlink0000000");
  });

  it("after Play: no link yet is 'not now', a link that is over is null, any other refusal is 'not now'", async () => {
    expect(await freshGrant(calls(false, { ensureCode: vi.fn(async () => null) }))).toEqual({ kind: "unavailable" });
    expect(await freshGrant(calls(false, { refreshLink: vi.fn(async () => ({ ok: false as const, reason: "ended" as const })) }))).toBeNull();
    expect(await freshGrant(calls(false, { refreshLink: vi.fn(async () => ({ ok: false as const, reason: "unavailable" as const })) }))).toEqual({ kind: "unavailable" });
  });
});

describe("the player's wiring", () => {
  it("WatchPlayer gets its fresh address through freshGrant, and marks Play as tapped only in its Play handler", async () => {
    // A source read, as lib/seat-changes.test.ts does for the Clerk writes: there is no browser in these tests to tap
    // Play, so this checks the two lines that decide whether a refresh before Play may make a link.
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(new URL("./WatchPlayer.tsx", import.meta.url), "utf8");
    expect(source).toContain("printedBeforePlay: beforeVisitLink({ qrCode: qrCode ?? null, playTapped: playTapped.current, linkCode: shareCode.current })");
    expect(source.match(/playTapped\.current = true/g)).toHaveLength(1);
    const play = source.slice(source.indexOf("function play()"), source.indexOf("function fail()"));
    expect(play).toContain("playTapped.current = true");
    // The refresh hook no longer asks for the visit's link itself.
    const refresh = source.slice(source.indexOf("refresh: async () => {"), source.indexOf("onEnded:"));
    expect(refresh).not.toContain("await ensureCode()");
  });
});

describe("beforeVisitLink: which route the player asks (Codex review, #164)", () => {
  it("a printed code's page before Play, with no link yet: the printed code's tick route", () => {
    expect(beforeVisitLink({ qrCode: "printed0000", playTapped: false, linkCode: null })).toBe(true);
  });

  it("a printed code's page where Try again started the video and its first frames made the visit's link, Play never tapped: the link's own refresh", () => {
    expect(beforeVisitLink({ qrCode: "printed0000", playTapped: false, linkCode: "visitlink0000000" })).toBe(false);
  });

  it("a printed code's page after Play: the link's own refresh", () => {
    expect(beforeVisitLink({ qrCode: "printed0000", playTapped: true, linkCode: null })).toBe(false);
    expect(beforeVisitLink({ qrCode: "printed0000", playTapped: true, linkCode: "visitlink0000000" })).toBe(false);
  });

  it("a patient link's own page: always the link's own refresh", () => {
    expect(beforeVisitLink({ qrCode: null, playTapped: false, linkCode: "patientlink00000" })).toBe(false);
  });

  it("the retry case end to end: once the link exists, a refresh goes through it and the printed code is never asked again", async () => {
    const c = calls(beforeVisitLink({ qrCode: "printed0000", playTapped: false, linkCode: "visitlink0000000" }));
    await freshGrant(c);
    expect(c.acceptPrinted).not.toHaveBeenCalled();
    expect(c.refreshLink).toHaveBeenCalledWith("visitlink0000000");
  });
});

