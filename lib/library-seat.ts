import { auth } from "@clerk/nextjs/server";
import { getCurrentClinicId } from "./clinic";
import { getSeatFor } from "./db/seats";

/**
 * The check every library Server Action makes before it does anything
 * (2026-12-02: "Everyone needs a seat"; someone without one is "Shut out" of
 * the library, actions included, not only its pages). Hiding a button is a
 * courtesy; this is the check (hard rule 8).
 *
 * The clinic is the signed-in person's (getCurrentClinicId(): null when
 * signed out or the clinic is not open), the person is Clerk's session, and
 * the seat is our own SeatAllocation row at THAT clinic, read now: a seat
 * taken away a moment ago refuses the very next request. Nothing comes from
 * the browser. One indexed read; the actions run after a page was drawn,
 * never on the way to a video's first frame.
 *
 * Null means refuse.
 */
export async function requireLibrarySeat(): Promise<{ clinicId: string; userId: string } | null> {
  const clinicId = await getCurrentClinicId();
  const { userId } = await auth();
  if (!clinicId || !userId) return null;
  const seat = await getSeatFor(clinicId, userId);
  return seat ? { clinicId, userId } : null;
}
