import { getSeatFor, getSeatSummary } from "@/lib/db/seats";
import { seatOwnerOnArrival } from "@/lib/seat-changes";
import { hasFreeSeat, noSeatHelp, type NoSeatHelp } from "@/lib/seats";

type Seat = Awaited<ReturnType<typeof getSeatFor>>;

/**
 * The seat a library page goes on with, given the seat it already read
 * (each page reads it in the same Promise.all as its videos, so someone
 * holding a seat pays nothing extra here: this returns at once).
 *
 * Only when there is no seat: the account owner is given a free one, under
 * the clinic's lock (seatOwnerOnArrival in lib/seat-changes.ts), and the seat
 * is read again. Anyone else, or an owner with no seat free, gets null, and
 * the page draws the no-seat page instead of the library (2026-12-02:
 * "Everyone needs a seat"; without one, "Shut out"). Server only.
 */
export async function librarySeat(clinic: { id: string; isOwner: boolean }, userId: string | null, seat: Seat): Promise<Seat> {
  if (seat || !userId) return seat;
  if (!clinic.isOwner) return null;
  const seated = await seatOwnerOnArrival(clinic.id, userId);
  return seated ? getSeatFor(clinic.id, userId) : null;
}

/**
 * Which words the no-seat page shows (noSeatHelp() in lib/seats.ts has the
 * rule). Only reached by someone without a seat. A member costs nothing;
 * an admin or the owner has the seats counted, a plain read for the words,
 * never a decision (Take a seat is decided again on the server, under the
 * lock), so the page never says every seat is taken when one is free.
 */
export async function seatHelpFor(clinic: { id: string; isOwner: boolean; isAdmin: boolean }): Promise<NoSeatHelp> {
  if (!(clinic.isAdmin || clinic.isOwner)) return "ask";
  const summary = await getSeatSummary(clinic.id);
  return noSeatHelp({ isOwner: clinic.isOwner, isAdmin: clinic.isAdmin, seatFree: summary !== null && hasFreeSeat(summary) });
}
