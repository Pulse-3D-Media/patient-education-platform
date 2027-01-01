import type { PlaybackSource } from "@/lib/playback-source";
import type { AcceptAnswer } from "../accept-disclaimer";
import type { PlaybackRefresh } from "../patient-calls";

/**
 * Where the player gets a fresh signed address when the old one is about to
 * run out (or has, after the phone slept). Plain code with no React in it, so
 * the tests can drive it directly; the player (WatchPlayer.tsx) hands in its
 * own calls.
 *
 * ON A PRINTED QR CODE'S PAGE, BEFORE PLAY, there is no patient link, and only
 * the Play tap may make one (docs/areas/printed-qr-codes.md: "Opening the page
 * makes nothing"). A patient who ticks the box and leaves the page open for an
 * hour without pressing Play still needs a fresh address for when they do. So
 * the fresh address comes from the printed code's own tick route again
 * (POST /q/<code>/accept, which writes nothing and checks the code, the
 * clinic and the daily limit as it did the first time), never from the
 * visit's link. Until 2026-12-16 the player asked for the visit's link here
 * (ensureCode), which MADE the link without a Play tap and used up a place in
 * the code's daily limit (audit fix list item 2, Codex M8).
 *
 * Everywhere else (a patient link's page, or a printed code's page after the
 * Play tap) it is the link's own refresh, as before.
 *
 * What it hands back is what the loader's `refresh` hook expects: a source to
 * swap to, `{ kind: "unavailable" }` for "not now" (the loader tries again
 * shortly while the old token still works), or null when the link is over.
 */
export async function freshGrant(calls: {
  /** True on a printed code's page while Play has not been tapped yet. */
  printedBeforePlay: boolean;
  /** The printed code's tick route, asked again: POST /q/<code>/accept. */
  acceptPrinted: () => Promise<AcceptAnswer>;
  /** The patient link this page plays for, making it on a printed code's page if needed (only after Play). */
  ensureCode: () => Promise<string | null>;
  /** The link's own refresh: POST /watch/<code>/refresh. */
  refreshLink: (code: string) => Promise<PlaybackRefresh>;
}): Promise<PlaybackSource | null> {
  if (calls.printedBeforePlay) {
    const answer = await calls.acceptPrinted();
    // "not-working" is the code retired or the clinic unable to show it right now; the Play tap then gets the calm panel.
    return answer.kind === "ready" ? answer.source : { kind: "unavailable" };
  }
  const linkCode = await calls.ensureCode();
  if (!linkCode) return { kind: "unavailable" };
  const answer = await calls.refreshLink(linkCode);
  return answer.ok ? answer.source : answer.reason === "ended" ? null : { kind: "unavailable" };
}

/**
 * Whether the fresh address must come from the printed code's tick route
 * (freshGrant's `printedBeforePlay`): only on a printed code's page, and only
 * while this visit has no link of its own yet. Play not being tapped is not
 * enough on its own: a video that failed while loading and was started again
 * by Try again plays without the Play tap, and its first frames make the
 * visit's link (onPlaying). From then on the link's own refresh is used, so
 * the link keeps renewing its video address like any other link even if the
 * printed code is later retired (Codex review, #164).
 */
export function beforeVisitLink(page: { qrCode: string | null; playTapped: boolean; linkCode: string | null }): boolean {
  return !!page.qrCode && !page.playTapped && !page.linkCode;
}

