import type { ClinicStatus, Prisma } from "@prisma/client";
import { clinicIsOpen } from "../clinic-status";
import {
  PENDING_WINDOW_MS,
  hasFreeSeat,
  ownerAutoSeatDue,
  ownerAutoSeatNote,
  scheduledReductionBlocks,
  isClerkUserId,
  isHoldId,
  seatCheckIsEmpty,
  seatCountWords,
  seatSummary,
  type HoldRow,
  type SeatCheckPlan,
  type SeatRow,
  type SeatSummary,
} from "../seats";
import { readClinicLocked } from "./clinic-lock";
import { prisma } from "./client";
import { readScheduledSeats, readSeatsLocked } from "./seat-lock";

/**
 * Every query on who holds a seat at a clinic: the SeatAllocation table (a
 * person's seat) and the SeatInvitation table (a seat held by an invitation
 * that has not been accepted yet). The rules are in lib/seats.ts; read the
 * top of that file first.
 *
 * THE ONE RULE HERE: a seat, for a person or an invitation, is only ever
 * taken inside a transaction that holds the clinic's row lock
 * (readSeatsLocked, which takes the same lock every change to a clinic's
 * plan takes). Inside it the taken seats are counted and compared with the
 * seats on the plan, and only then is the row written. Two requests for one
 * clinic therefore happen one after the other, and the second one counts the
 * seat the first one took. A plan being lowered takes the same lock, so it
 * and a seat being taken can never cross either.
 *
 * Nothing here talks to Clerk, and no transaction here is held open across a
 * call to Clerk: a lock held while waiting on another company's server would
 * make a surgeon's Send button wait too. lib/seat-changes.ts does the Clerk
 * half, in an order where every way it can stop halfway is harmless.
 *
 * Every function takes the clinic id first (rule 1), and that id always comes
 * from the server's own check of who is signed in, never from the browser.
 */

/** The longest list of seats ever read. A clinic is at most 20 people on Clerk's plan; this only bounds the query (rule 8). */
const MAX_ROWS = 1000;

/** Who the log says did it, when the app let seats go or gave them on its own. */
export const SEATS_AUTHOR = "seats";

/** An entry for the clinic's log. The sentence is built under the lock, so its "2 of 3 in use" is the count that was really there. */
export type SeatLog = {
  authorName: string;
  describe: (summary: SeatSummary) => string;
};

function checkUserId(clerkUserId: string) {
  if (!isClerkUserId(clerkUserId)) throw new Error("Seats: that is not a Clerk user id.");
}

function checkHoldId(holdId: string) {
  if (!isHoldId(holdId)) throw new Error("Seats: that is not a seat hold id.");
}

/** Count the seats taken at one clinic (people and open invitations), inside a transaction that already holds its lock. For the plan and billing writers. */
export async function countSeatsInUseIn(tx: Prisma.TransactionClient, clinicId: string): Promise<number> {
  return (await tx.seatAllocation.count({ where: { clinicId } })) + (await tx.seatInvitation.count({ where: { clinicId } }));
}

/** The summary, read inside a transaction, for a clinic whose seats the caller has already read under the lock. */
async function summaryIn(tx: Prisma.TransactionClient, clinicId: string, paid: number): Promise<SeatSummary> {
  const seated = await tx.seatAllocation.count({ where: { clinicId } });
  const invited = await tx.seatInvitation.count({ where: { clinicId } });
  return seatSummary(paid, seated, invited);
}

async function note(tx: Prisma.TransactionClient, clinicId: string, log: SeatLog | undefined, summary: SeatSummary) {
  if (!log) return;
  await tx.clinicNote.create({ data: { clinicId, kind: "STATUS", body: log.describe(summary), authorName: log.authorName }, select: { id: true } });
}

/** The seats taken at one clinic, for a page to show. A plain read: never decide anything from it, decide under the lock. */
export async function getSeatSummary(clinicId: string): Promise<SeatSummary | null> {
  const clinic = await prisma.clinic.findUnique({
    where: { id: clinicId },
    select: { surgeonSeats: true, _count: { select: { seatAllocations: true, seatInvitations: true } } },
  });
  return clinic ? seatSummary(clinic.surgeonSeats, clinic._count.seatAllocations, clinic._count.seatInvitations) : null;
}

/** What lib/seat-changes.ts needs to know about a clinic before it talks to Clerk. Null for an unknown id. */
export async function getSeatClinic(clinicId: string) {
  return prisma.clinic.findUnique({
    where: { id: clinicId },
    // The name only goes into an invitation's accept address, as words for the sign-up page's heading (lib/invitation-name.ts).
    select: { id: true, name: true, clerkOrgId: true, surgeonSeats: true, ownerClerkUserId: true },
  });
}

/** One clinic's seats, as the rules read them. */
export async function listSeatRows(clinicId: string): Promise<SeatRow[]> {
  return prisma.seatAllocation.findMany({
    where: { clinicId },
    select: { clerkUserId: true, syncState: true, reservedAt: true },
    orderBy: { createdAt: "asc" },
    take: MAX_ROWS,
  });
}

/** One clinic's seats held by invitations, as the rules read them. */
export async function listSeatHolds(clinicId: string): Promise<HoldRow[]> {
  return prisma.seatInvitation.findMany({
    where: { clinicId },
    select: { id: true, clerkInvitationId: true, reservedAt: true },
    orderBy: { createdAt: "asc" },
    take: MAX_ROWS,
  });
}

/** Whether one person holds a seat at this clinic, with the name typed for them for patients. Null when they hold none. A plain read, for a page deciding what to show. */
export async function getSeatFor(clinicId: string, clerkUserId: string): Promise<{ displayName: string | null; reservedAt: Date } | null> {
  if (!isClerkUserId(clerkUserId)) return null;
  return prisma.seatAllocation.findUnique({ where: { clinicId_clerkUserId: { clinicId, clerkUserId } }, select: { displayName: true, reservedAt: true } });
}

/**
 * Is an invitation from this clinic out there that someone may have just
 * accepted (a seat held for an invitation Clerk has made)? The join screen
 * asks before it checks the seats against Clerk, so that check runs only
 * when it could turn a held seat into the person's own.
 */
export async function hasInvitationWaiting(clinicId: string): Promise<boolean> {
  const hold = await prisma.seatInvitation.findFirst({ where: { clinicId, clerkInvitationId: { not: null } }, select: { id: true } });
  return hold !== null;
}

/** Everyone holding a seat at one clinic, with the name typed for them for patients (null means the default). */
export async function listSeatNames(clinicId: string): Promise<{ clerkUserId: string; displayName: string | null }[]> {
  return prisma.seatAllocation.findMany({
    where: { clinicId },
    select: { clerkUserId: true, displayName: true },
    orderBy: { createdAt: "asc" },
    take: MAX_ROWS,
  });
}

export type DisplayNameResult = { found: false } | { found: true; changed: boolean };

/**
 * Set how one seated person's name appears to patients (null goes back to
 * "First Last" from Clerk), and log it in the same transaction. The clinic's row is
 * locked first, like every other seat write, so this and a link being made
 * for the same person happen one after the other: the link carries the name
 * as it was before or after, never half of each. Links already made keep the
 * name they were made with. Saving the name it already has writes nothing.
 * `found: false` when the person holds no seat here: the name belongs to
 * the seat, so there is nothing to set.
 */
export async function setSeatDisplayName(
  clinicId: string,
  clerkUserId: string,
  displayName: string | null,
  log: { authorName: string; describe: (before: string | null, after: string | null) => string },
): Promise<DisplayNameResult> {
  checkUserId(clerkUserId);
  return prisma.$transaction(async (tx) => {
    const clinic = await readClinicLocked(tx, clinicId, { id: true });
    if (!clinic) throw new Error(`No clinic has the id "${clinicId}".`);
    const key = { clinicId_clerkUserId: { clinicId, clerkUserId } };
    const seat = await tx.seatAllocation.findUnique({ where: key, select: { displayName: true } });
    if (!seat) return { found: false };
    if (seat.displayName === displayName) return { found: true, changed: false };
    await tx.seatAllocation.update({ where: key, data: { displayName }, select: { id: true } });
    await tx.clinicNote.create({ data: { clinicId, kind: "STATUS", body: log.describe(seat.displayName, displayName), authorName: log.authorName }, select: { id: true } });
    return { found: true, changed: true };
  });
}

// ---------------------------------------------------------------------------
// A person's seat
// ---------------------------------------------------------------------------

export type ReserveResult =
  /** The person holds a seat. `fresh` is true when THIS call gave it, false when they already had one (a repeat, a second tab, a retry). */
  | { held: true; fresh: boolean; summary: SeatSummary }
  /** No seat was free. Nothing was written. `scheduledSeats` is set when a seat reduction scheduled for the next renewal is the reason. */
  | { held: false; summary: SeatSummary; scheduledSeats?: number };

/**
 * Give one person a seat, if the clinic has one free, and write the log
 * entry in the same transaction.
 *
 * Safe to repeat: a person who already holds a seat is simply told so, is
 * not counted twice (the table allows one row per person per clinic), and
 * nothing is logged again. Throws if the clinic does not exist.
 *
 * `onlyIfOwner`: give it only when this person is the clinic's account owner
 * as read under the lock (the owner's own seat on opening the library,
 * seatOwnerOnArrival in lib/seat-changes.ts), so an owner who was replaced a
 * moment ago is not given one on the strength of an old page.
 */
export async function reserveSeat(
  clinicId: string,
  clerkUserId: string,
  log?: SeatLog,
  now: Date = new Date(),
  options: { onlyIfOwner?: boolean } = {},
): Promise<ReserveResult> {
  checkUserId(clerkUserId);
  return prisma.$transaction(async (tx) => {
    // The lock, then the count, in one step (see seat-lock.ts). Everything
    // below trusts the count, and may: nobody else can take a seat until this
    // transaction ends.
    const clinic = await readSeatsLocked(tx, clinicId);
    if (!clinic) throw new Error(`No clinic has the id "${clinicId}".`);
    const before = seatSummary(clinic.surgeonSeats, clinic.seated, clinic.invited);

    const key = { clinicId_clerkUserId: { clinicId, clerkUserId } };
    const existing = await tx.seatAllocation.findUnique({ where: key, select: { id: true } });
    if (existing) return { held: true, fresh: false, summary: before };

    if (options.onlyIfOwner && clinic.ownerClerkUserId !== clerkUserId) return { held: false, summary: before };
    if (!hasFreeSeat(before)) return { held: false, summary: before };
    if (scheduledReductionBlocks(before, clinic.scheduledSeats)) return { held: false, summary: before, scheduledSeats: clinic.scheduledSeats as number };

    await tx.seatAllocation.create({ data: { clinicId, clerkUserId, syncState: "SYNCED", reservedAt: now }, select: { id: true } });
    const after = seatSummary(clinic.surgeonSeats, clinic.seated + 1, clinic.invited);
    await note(tx, clinicId, log, after);
    return { held: true, fresh: true, summary: after };
  });
}

/**
 * Let one person's seat go, and log it in the same transaction. Safe to
 * repeat: letting go of a seat that is not there changes nothing and logs
 * nothing.
 */
export async function releaseSeat(clinicId: string, clerkUserId: string, log?: SeatLog) {
  checkUserId(clerkUserId);
  return prisma.$transaction(async (tx) => {
    const clinic = await readClinicLocked(tx, clinicId, { id: true, surgeonSeats: true });
    if (!clinic) throw new Error(`No clinic has the id "${clinicId}".`);

    const removed = await tx.seatAllocation.deleteMany({ where: { clinicId, clerkUserId } });
    const summary = await summaryIn(tx, clinicId, clinic.surgeonSeats);
    if (removed.count > 0) await note(tx, clinicId, log, summary);
    return { released: removed.count > 0, summary };
  });
}

// ---------------------------------------------------------------------------
// The account owner, seated when the clinic opens
// ---------------------------------------------------------------------------

/** What a clinic looked like a moment before a change, for openedWithSeats(). */
export type OpeningFacts = { status: ClinicStatus; graceEndsAt: Date | null; surgeonSeats: number };

/** Is the clinic open, with at least one seat on its plan? */
function openWithSeats(facts: OpeningFacts, now: Date): boolean {
  return clinicIsOpen(facts, now) && seatSummary(facts.surgeonSeats, 0).seats > 0;
}

/**
 * Give the account owner a seat if the clinic has just become open with
 * seats, a seat is free, and the rule says so (the person who signs up takes
 * a seat; the rule and its reasons are ownerAutoSeatDue() in lib/seats.ts).
 * Never takes a seat someone holds or was invited to: when every seat is
 * taken it does nothing. Returns true when a seat was given.
 *
 * Called at the end of every write that can open a clinic or give it seats:
 * reconcileSubscription() in billing.ts (a first confirmed payment, or a
 * recovery) and changeClinicWithLog() in clinics.ts (Pulse staff opening a
 * clinic, setting its plan, or turning managed on). Those callers already
 * hold the clinic's row lock inside `tx`, the same lock every seat is taken
 * under, so the counts read here cannot change before the seat is written,
 * and two openings at once give the owner one seat. The seat and its log
 * entry are written in the caller's transaction, so both commit or neither.
 *
 * `before` is the clinic as the caller read it under the lock, before its
 * change. The clinic as it is now is read here, after the change.
 */
export async function seatOwnerIfDue(tx: Prisma.TransactionClient, clinicId: string, before: OpeningFacts, now: Date = new Date()): Promise<boolean> {
  const after = await tx.clinic.findUnique({
    where: { id: clinicId },
    select: { status: true, graceEndsAt: true, surgeonSeats: true, ownerClerkUserId: true },
  });
  if (!after) return false;
  const wasOpenWithSeats = openWithSeats(before, now);
  const isOpenWithSeats = openWithSeats(after, now);
  // Most changes are not an opening the rule could apply to; skip the counting for them.
  if (wasOpenWithSeats || !isOpenWithSeats || !after.ownerClerkUserId) return false;

  const seated = await tx.seatAllocation.count({ where: { clinicId } });
  const invited = await tx.seatInvitation.count({ where: { clinicId } });
  const ownerSeated =
    (await tx.seatAllocation.findUnique({ where: { clinicId_clerkUserId: { clinicId, clerkUserId: after.ownerClerkUserId } }, select: { id: true } })) !== null;
  const due = ownerAutoSeatDue({
    wasOpenWithSeats,
    isOpenWithSeats,
    planSeats: after.surgeonSeats,
    ownerClerkUserId: after.ownerClerkUserId,
    ownerSeated,
    seated,
    invited,
  });
  if (!due) return false;

  await tx.seatAllocation.create({ data: { clinicId, clerkUserId: after.ownerClerkUserId, syncState: "SYNCED", reservedAt: now }, select: { id: true } });
  const body = ownerAutoSeatNote(seatSummary(after.surgeonSeats, seated + 1, invited));
  await tx.clinicNote.create({ data: { clinicId, kind: "STATUS", body, authorName: SEATS_AUTHOR }, select: { id: true } });
  return true;
}

// ---------------------------------------------------------------------------
// A seat held by an invitation
// ---------------------------------------------------------------------------

export type HoldResult = { held: true; holdId: string; summary: SeatSummary } | { held: false; summary: SeatSummary; scheduledSeats?: number };

/**
 * Hold a seat for an invitation that is about to be sent, if the clinic has
 * one free. Step one of inviting someone (lib/seat-changes.ts): the hold is
 * written here, under the lock, BEFORE Clerk is asked to send anything, so
 * no invitation ever goes out without a seat behind it.
 *
 * The hold has no Clerk invitation id yet; linkSeatHold() records it once
 * Clerk has made the invitation. A hold that never gets one is let go by the
 * seat check after a few minutes. Nothing is logged here: the invitation is
 * logged when it has really been sent.
 */
export async function holdSeatForInvitation(clinicId: string, now: Date = new Date()): Promise<HoldResult> {
  return prisma.$transaction(async (tx) => {
    const clinic = await readSeatsLocked(tx, clinicId);
    if (!clinic) throw new Error(`No clinic has the id "${clinicId}".`);
    const before = seatSummary(clinic.surgeonSeats, clinic.seated, clinic.invited);
    if (!hasFreeSeat(before)) return { held: false, summary: before };
    if (scheduledReductionBlocks(before, clinic.scheduledSeats)) return { held: false, summary: before, scheduledSeats: clinic.scheduledSeats as number };

    const hold = await tx.seatInvitation.create({ data: { clinicId, reservedAt: now }, select: { id: true } });
    return { held: true, holdId: hold.id, summary: seatSummary(clinic.surgeonSeats, clinic.seated, clinic.invited + 1) };
  });
}

/**
 * Record the Clerk invitation a hold belongs to, and log the invitation.
 * Returns false (and logs nothing) when the hold is not there any more: it
 * was let go in the meantime, which only happens minutes later.
 */
export async function linkSeatHold(clinicId: string, holdId: string, clerkInvitationId: string, log?: SeatLog): Promise<boolean> {
  checkHoldId(holdId);
  return prisma.$transaction(async (tx) => {
    const clinic = await readClinicLocked(tx, clinicId, { id: true, surgeonSeats: true });
    if (!clinic) throw new Error(`No clinic has the id "${clinicId}".`);
    const changed = await tx.seatInvitation.updateMany({ where: { id: holdId, clinicId, clerkInvitationId: null }, data: { clerkInvitationId } });
    if (changed.count === 1) await note(tx, clinicId, log, await summaryIn(tx, clinicId, clinic.surgeonSeats));
    return changed.count === 1;
  });
}

/**
 * Step one of sending an invitation again (resendInvitation() in
 * lib/seat-changes.ts): the hold KEEPS its seat, and is only unlinked from
 * the old Clerk invitation and given a fresh start time, under the clinic's
 * lock. Nothing is freed, so nobody else can take the seat in between. From
 * here the hold behaves exactly like one for an invitation about to be sent:
 * linkSeatHold() records the new invitation, or, if the server dies before
 * that, the seat check links it by the hold id the new invitation carries, or
 * lets the hold go after a few minutes if no invitation was made.
 *
 * Returns false, changing nothing, when this clinic has no such hold, or it
 * belongs to a different invitation than the one being sent again (another
 * press got there first).
 */
export async function restartSeatHold(clinicId: string, holdId: string, oldClerkInvitationId: string, now: Date = new Date()): Promise<boolean> {
  checkHoldId(holdId);
  return prisma.$transaction(async (tx) => {
    const clinic = await readClinicLocked(tx, clinicId, { id: true });
    if (!clinic) throw new Error(`No clinic has the id "${clinicId}".`);
    // Linked to the old invitation, or not linked yet (the id was never recorded): either way it is this invitation's hold.
    const changed = await tx.seatInvitation.updateMany({
      where: { id: holdId, clinicId, OR: [{ clerkInvitationId: oldClerkInvitationId }, { clerkInvitationId: null }] },
      data: { clerkInvitationId: null, reservedAt: now },
    });
    return changed.count === 1;
  });
}

/** The hold behind one of this clinic's Clerk invitations, or null. Scoped by clinic, so another clinic's invitation id finds nothing. */
export async function getSeatHoldForInvitation(clinicId: string, clerkInvitationId: string) {
  return prisma.seatInvitation.findFirst({ where: { clinicId, clerkInvitationId }, select: { id: true } });
}

/** Let a held seat go, and log it in the same transaction. Safe to repeat: a hold that is not there changes nothing and logs nothing. */
export async function releaseSeatHold(clinicId: string, holdId: string, log?: SeatLog) {
  checkHoldId(holdId);
  return prisma.$transaction(async (tx) => {
    const clinic = await readClinicLocked(tx, clinicId, { id: true, surgeonSeats: true });
    if (!clinic) throw new Error(`No clinic has the id "${clinicId}".`);
    const removed = await tx.seatInvitation.deleteMany({ where: { id: holdId, clinicId } });
    const summary = await summaryIn(tx, clinicId, clinic.surgeonSeats);
    if (removed.count > 0) await note(tx, clinicId, log, summary);
    return { released: removed.count > 0, summary };
  });
}

// ---------------------------------------------------------------------------
// Bringing the tables back into line with Clerk
// ---------------------------------------------------------------------------

export type SeatCheckResult = {
  released: number;
  converted: number;
  adopted: number;
  ownerCleared: boolean;
  summary: SeatSummary;
};

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * Apply a plan from planSeatCheck() (lib/seats.ts), in one transaction under
 * the clinic's lock, with one log entry when anything real changed.
 *
 * The plan was worked out from a snapshot taken a moment ago, so every step
 * is guarded against what may have happened since:
 *
 *   - a hold is only turned into a seat, or let go, if it is still there;
 *   - a hold that was "never made" is only let go if it still has no
 *     invitation id and is still older than the window;
 *   - a seat is only given while the count, read again here under the lock,
 *     is below the seats on the plan. So this can never put a clinic over;
 *   - the owner is only cleared if the owner is still the person the plan saw.
 *
 * Safe to run twice: the second run finds nothing to do.
 */
export async function applySeatCheck(
  clinicId: string,
  plan: SeatCheckPlan,
  expectedOwner: string | null,
  now: Date = new Date(),
): Promise<SeatCheckResult> {
  for (const userId of [...plan.confirm, ...plan.release, ...plan.adopt, ...plan.convert.map((entry) => entry.userId)]) checkUserId(userId);
  for (const holdId of [...plan.dropHolds.map((entry) => entry.holdId), ...plan.convert.map((entry) => entry.holdId), ...plan.link.map((entry) => entry.holdId)]) {
    checkHoldId(holdId);
  }

  return prisma.$transaction(async (tx) => {
    const clinic = await readClinicLocked(tx, clinicId, { id: true, surgeonSeats: true, ownerClerkUserId: true });
    if (!clinic) throw new Error(`No clinic has the id "${clinicId}".`);

    let released = 0;
    let converted = 0;
    let adopted = 0;
    let ownerCleared = false;
    const because: string[] = [];

    if (!seatCheckIsEmpty(plan)) {
      if (plan.confirm.length > 0) {
        await tx.seatAllocation.updateMany({ where: { clinicId, clerkUserId: { in: plan.confirm }, syncState: "PENDING" }, data: { syncState: "SYNCED" } });
      }

      if (plan.release.length > 0) {
        released = (await tx.seatAllocation.deleteMany({ where: { clinicId, clerkUserId: { in: plan.release } } })).count;
        if (released > 0) because.push(`${plural(released, "seat", "seats")} let go because the person is no longer in the clinic`);
      }

      for (const { holdId, invitationId } of plan.link) {
        // Two holds cannot share one invitation (the column is unique); a clash means it is already recorded.
        const taken = await tx.seatInvitation.findUnique({ where: { clerkInvitationId: invitationId }, select: { id: true } });
        if (!taken) await tx.seatInvitation.updateMany({ where: { id: holdId, clinicId, clerkInvitationId: null }, data: { clerkInvitationId: invitationId } });
      }

      // An accepted invitation: the hold goes and the person's seat comes, in
      // one step, so the count does not change and nobody can slip in between.
      for (const { holdId, userId } of plan.convert) {
        const gone = (await tx.seatInvitation.deleteMany({ where: { id: holdId, clinicId } })).count;
        if (gone === 0) continue;
        const already = await tx.seatAllocation.findUnique({ where: { clinicId_clerkUserId: { clinicId, clerkUserId: userId } }, select: { id: true } });
        if (!already) {
          await tx.seatAllocation.create({ data: { clinicId, clerkUserId: userId, syncState: "SYNCED", reservedAt: now }, select: { id: true } });
          converted += 1;
        }
      }
      if (converted > 0) because.push(`${plural(converted, "invitation was", "invitations were")} accepted and turned into ${converted === 1 ? "a seat" : "seats"}`);

      const cutoff = new Date(now.getTime() - PENDING_WINDOW_MS);
      let closedHolds = 0;
      for (const { holdId, reason } of plan.dropHolds) {
        const where =
          reason === "never-made" ? { id: holdId, clinicId, clerkInvitationId: null, reservedAt: { lt: cutoff } } : { id: holdId, clinicId };
        const gone = (await tx.seatInvitation.deleteMany({ where })).count;
        if (gone > 0 && reason === "closed") closedHolds += 1;
        released += gone;
      }
      // A hold whose invitation was never made was never really anyone's seat, so it is counted but not written up.
      if (closedHolds > 0) because.push(`${plural(closedHolds, "seat", "seats")} let go because ${closedHolds === 1 ? "its invitation was" : "their invitations were"} revoked or expired`);

      // Someone in the plan may have been given a seat by another request since
      // the snapshot. Every writer holds this lock, so reading who has one now
      // is enough: nobody can be added between this read and the inserts below.
      // (Inserting and catching the duplicate would not do: in Postgres a
      // failed insert spoils the rest of its transaction.)
      const alreadySeated = new Set(
        plan.adopt.length > 0
          ? (await tx.seatAllocation.findMany({ where: { clinicId, clerkUserId: { in: plan.adopt } }, select: { clerkUserId: true } })).map((row) => row.clerkUserId)
          : [],
      );
      // A seat reduction scheduled for the next renewal limits these too.
      const scheduledSeats = plan.adopt.length > 0 ? await readScheduledSeats(tx, clinicId) : null;
      for (const userId of plan.adopt) {
        if (alreadySeated.has(userId) || userId === clinic.ownerClerkUserId) continue;
        const summary = await summaryIn(tx, clinicId, clinic.surgeonSeats);
        if (!hasFreeSeat(summary) || scheduledReductionBlocks(summary, scheduledSeats)) break;
        await tx.seatAllocation.create({ data: { clinicId, clerkUserId: userId, syncState: "SYNCED", reservedAt: now }, select: { id: true } });
        adopted += 1;
      }
      if (adopted > 0) because.push(`${plural(adopted, "person who was waiting was", "people who were waiting were")} given a seat`);

      if (plan.ownerLeft && expectedOwner !== null && clinic.ownerClerkUserId === expectedOwner) {
        await tx.clinic.update({ where: { id: clinicId }, data: { ownerClerkUserId: null }, select: { id: true } });
        ownerCleared = true;
        because.push("the account owner is no longer in the clinic, so it has no account owner until Pulse 3D sets one");
      }
    }

    const summary = await summaryIn(tx, clinicId, clinic.surgeonSeats);
    if (because.length > 0) {
      const body = `Seats checked against the clinic's people: ${because.join("; ")}. Now ${seatCountWords(summary)}.`;
      await tx.clinicNote.create({ data: { clinicId, kind: "STATUS", body, authorName: SEATS_AUTHOR }, select: { id: true } });
    }
    return { released, converted, adopted, ownerCleared, summary };
  });
}
