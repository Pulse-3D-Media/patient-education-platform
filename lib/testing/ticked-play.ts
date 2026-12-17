import { prisma } from "@/lib/db/client";
import { acceptShareDisclaimer, recordSharePlay } from "@/lib/db/shares";
import { DISCLAIMER } from "@/lib/education-note";

/**
 * For tests only: what a real patient's player does before a play start.
 *
 * The real player only gets the video after a recorded tick of the "for
 * education only" box, so tests that are about plays, deadlines and pausing
 * rather than about the box call this instead of recordSharePlay: it ticks
 * the box at the same moment (which does nothing on a link that is not
 * working, as on the real page), then records the play.
 *
 * Since 2026-12-17 (audit item 3) the TICK starts a first-play link's days,
 * so recordSharePlay itself answers firstPlay: false after it. What these
 * tests mean by "first play" is "this visit started the link's clock", so
 * that is what `firstPlay` says here: true when the link's clock was not
 * started before this tick and play, and is now. Nothing in the app imports it.
 */
export async function playAfterTick(code: string, now: Date = new Date()) {
  const before = await prisma.share.findUnique({ where: { code }, select: { firstPlayedAt: true } });
  await acceptShareDisclaimer(code, DISCLAIMER.version, now);
  const played = await recordSharePlay(code, now);
  if (!played.recorded) return played;
  const after = await prisma.share.findUnique({ where: { code }, select: { firstPlayedAt: true } });
  const started = before?.firstPlayedAt === null && after?.firstPlayedAt?.getTime() === now.getTime();
  return { recorded: true as const, firstPlay: started };
}
