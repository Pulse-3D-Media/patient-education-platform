import { OwnerChangeRefusedError, setClinicOwner } from "./db/clinics";
import { withAdminChangeLock } from "./db/admin-change-lock";
import { addClinicNote } from "./db/notes";
import {
  applySeatCheck,
  getSeatClinic,
  getSeatHoldForInvitation,
  getSeatSummary,
  holdSeatForInvitation,
  linkSeatHold,
  listSeatHolds,
  listSeatNames,
  listSeatRows,
  releaseSeat,
  releaseSeatHold,
  reserveSeat,
  restartSeatHold,
  setSeatDisplayName,
  SEATS_AUTHOR,
  type SeatLog,
} from "./db/seats";
import {
  getMember,
  invitationIsOpen,
  isClerkTimeout,
  listOpenInvitations,
  listPeople,
  parseEmail,
  removeFromClerk,
  revokeInvitationInClerk,
  sendInvitationFromClerk,
  setRoleInClerk,
  organizationExists,
  clearOwnerInviteMark,
  type OpenInvitation,
  type Person,
} from "./people";
import { ROLE_WORDS, parseRole, type Role } from "./role-names";
import {
  hasFreeSeat,
  isClerkUserId,
  planSeatCheck,
  seatCheckIsEmpty,
  seatCountWords,
  seatStateOf,
  seatSummary,
  scheduledSeatsMessage,
  seatsFullMessage,
  type InvitationFacts,
  type SeatState,
  type SeatSummary,
} from "./seats";
import { effectiveSenderName, parseNameChoice } from "./sender-name";
import { invitationAcceptUrl } from "./invitation-name";
import { sendOwnerEmails, sendOwnerEmailsLater } from "./owner-email";

/**
 * THE ONLY WAY ANYONE'S SEAT, ROLE, INVITATION OR OWNERSHIP IS CHANGED.
 * SERVER ONLY.
 *
 * Read the top of lib/seats.ts first. In short: everyone in a clinic except
 * the account owner holds one of the seats the clinic pays for, an open
 * invitation holds one too, and our own tables are the authority on who
 * holds what. Membership, roles and invitations live in Clerk. The writes to
 * Clerk (lib/people.ts) may only be called from here; a test checks that.
 *
 * A database transaction cannot make a call to Clerk part of itself, and this
 * file does not pretend it can. Instead every change is ordered so that each
 * way it can fail halfway leaves something harmless, which checkSeats() then
 * puts right:
 *
 *   Inviting        1. hold a seat in our table, under the clinic's lock
 *                      (refused here if none is free);
 *                   2. ask Clerk to send the invitation, carrying the hold's
 *                      id, with no lock held;
 *                   3. record Clerk's invitation id on the hold.
 *                   If 2 fails the hold is let go. If that fails too, or the
 *                   server dies, the hold lets itself go after a few minutes.
 *                   If 3 fails, the check finds the invitation by the hold id
 *                   it carries and records it then.
 *   Revoking        1. revoke in Clerk; 2. let the hold go. If 2 fails, the
 *                   check sees Clerk says revoked and lets it go.
 *   Removing        1. remove in Clerk; 2. let the seat go. If 2 fails, the
 *                   check sees they have left and lets it go.
 *   Admin on/off    one write to Clerk. Seats are not touched.
 *                   Removing and admin on/off take turns per clinic: their
 *                   checks (is the asker still an admin? would this leave no
 *                   admin?) and their Clerk write run under the clinic's
 *                   admin-change lock (lib/db/admin-change-lock.ts), so two
 *                   admins acting on each other at once cannot leave the
 *                   clinic with none. It is the one lock held across a call
 *                   to Clerk, and only other admin changes wait for it.
 *                   Every owner change (handing over, owner by staff) takes
 *                   the same turn, and the admin changes read the owner
 *                   again under it, so the owner is never left a plain
 *                   member or someone who has left (audit 2026-12-16, H1).
 *   Owner by staff  1. admin on in Clerk if needed; 2. the owner here. If 2
 *                   fails after 1, the answer says admin was switched on.
 *   Giving a seat   one write here, under the lock. Clerk is not touched.
 *   Name patients   one write here (on the seat), under the lock, after Clerk
 *   see             has confirmed the person is in the clinic. An admin sets
 *                   anyone's; a surgeon sets only their own.
 *   Handing over    one write here (the owner), under the lock, after Clerk
 *   the owner       has confirmed the new owner is an admin of the clinic.
 *                   Then, after it has committed and only if it was logged,
 *                   the owner email (lib/owner-email.ts), which never fails
 *                   or undoes the change. Owner by staff sends it the same way.
 *
 * In no order of events can more seats be taken than the plan pays for,
 * because the only things that take one (a hold, a seat given, a waiting
 * person seated by the check) count under the lock first.
 *
 * The clinic id is always the server's own (the signed-in person's clinic, or
 * a clinic Pulse staff opened). The organization is read from that clinic's
 * row here, so the two can never be a mismatched pair, and every person is
 * checked to be a member of THAT organization before anything is written.
 */

/** Who is asking: a clinic admin (or, for setOwnPatientName, the signed-in surgeon), already checked on the server by the action. */
export type Actor = { userId: string; name: string };

export type Outcome = { ok: true; message?: string } | { ok: false; message: string };

const NOT_SAVED = "That could not be saved just now. Nothing was changed. Try again in a moment.";
/**
 * When a write to Clerk timed out (lib/clerk-timeout.ts), it may still land after we stopped
 * waiting, so "nothing was changed" would not be honest. The page is reloaded to show where it stands.
 */
const MAYBE_SAVED = "Sign-in took too long to answer, so we cannot be sure that went through. Reload this page in a moment to see where things stand.";
/** The sentence for a failed write to Clerk: NOT_SAVED when Clerk refused, MAYBE_SAVED when it did not answer in time. */
const failedWrite = (error: unknown) => (isClerkTimeout(error) ? MAYBE_SAVED : NOT_SAVED);
const NOT_IN_CLINIC = "That person is not in your clinic.";

/** Only the kind of error goes to the server log: never a message, which could carry an id or an address. */
function logFailure(what: string, error: unknown) {
  console.error(`Seats: ${what}`, error instanceof Error ? error.name : "unknown error");
}

const byAdmin = (actor: Actor) => `${actor.name} (clinic admin)`;

/** Said, in place of "try again", when the clinic's organization no longer exists in Clerk: it will never come back. */
export const ORGANIZATION_GONE = "This clinic's organization no longer exists in Clerk, so nobody can be invited or made owner.";

/** ORGANIZATION_GONE when Clerk says the organization is gone, otherwise the sentence given. Asked only after a failed read. */
async function goneOr(orgId: string, otherwise: string): Promise<string> {
  return (await organizationExists(orgId)) === false ? ORGANIZATION_GONE : otherwise;
}

/** The clinic and its organization, or a refusal. */
async function clinicFor(clinicId: string) {
  const clinic = await getSeatClinic(clinicId);
  return clinic?.clerkOrgId ? { ...clinic, orgId: clinic.clerkOrgId } : null;
}

/**
 * Who owns the clinic right now, read again under the admin-change lock. The clinic read at the top of an
 * admin change is from before the lock, and a handover or Pulse staff's "Make account owner" may have
 * committed while this change waited for its turn; deciding "is this the owner?" on the old read could
 * switch admin off for, or remove, someone who has just become the owner (audit, 2026-12-16, Codex H1).
 * Throws on a failed read, which the lock's caller answers with "nothing was changed".
 */
async function ownerNow(clinicId: string): Promise<string | null> {
  return (await getSeatClinic(clinicId))?.ownerClerkUserId ?? null;
}

/** Is this person in the clinic's organization? Asked of Clerk about the clinic's own organization. Null on a failed call. */
async function memberOf(orgId: string, userId: string): Promise<Person | "not-a-member" | null> {
  if (!isClerkUserId(userId)) return "not-a-member";
  try {
    return (await getMember(orgId, userId)) ?? "not-a-member";
  } catch (error) {
    logFailure("could not read the person from Clerk", error);
    return null;
  }
}

type Refusal = { ok: false; message: string };

/**
 * Asked again under the admin-change lock, right before the write: is the person asking STILL an admin here?
 * The action asked Clerk too (confirmAdminWithClerk), but before waiting for the lock; another admin may have
 * switched their admin off or removed them in the meantime. Null means yes.
 */
async function actorStillAdmin(orgId: string, actor: Actor): Promise<Refusal | null> {
  const me = await memberOf(orgId, actor.userId);
  if (me === null) return { ok: false, message: NOT_SAVED };
  if (me === "not-a-member" || me.role !== "admin") {
    return { ok: false, message: "You are no longer an admin of this clinic, so nothing was changed. Another admin may have just changed that." };
  }
  return null;
}

/**
 * Run an admin change's checks and its Clerk write under the clinic's admin-change lock
 * (lib/db/admin-change-lock.ts). `work` calls startWrite() right before it writes to Clerk, so that if
 * the lock itself fails afterwards (the database dropped, or its time ran out) the answer is honest:
 * "we cannot be sure" once a write was under way, "nothing was changed" before.
 */
async function underAdminLock<T extends { ok: true }>(clinicId: string, work: (startWrite: () => void) => Promise<T | Refusal>): Promise<T | Refusal> {
  let writing = false;
  try {
    return await withAdminChangeLock(clinicId, () =>
      work(() => {
        writing = true;
      }),
    );
  } catch (error) {
    logFailure("an admin change could not be finished under its lock", error);
    return { ok: false, message: writing ? MAYBE_SAVED : NOT_SAVED };
  }
}

// ---------------------------------------------------------------------------
// Inviting and revoking
// ---------------------------------------------------------------------------

/**
 * Invite someone by email, as a Member or a Member with admin. Holds a seat
 * first; refused, with nothing sent, when none is free.
 */
export async function inviteSomeone(args: { clinicId: string; email: unknown; role: unknown; actor: Actor; acceptUrl?: string | null }): Promise<Outcome> {
  return invite(args, { userId: args.actor.userId, authorName: byAdmin(args.actor) });
}

/**
 * Pulse staff invite a clinic's account owner from the guided set-up on
 * /pulse: always with admin, holding a seat like any invitation. The staff
 * member is not in the clinic, so Clerk is not told who invited, and the log
 * says "(Pulse 3D staff)". The invitation carries OWNER_INVITE_KEY, so whoever
 * accepts it becomes the account owner by themselves if the clinic has none
 * (adoptInvitedOwner, below). One owner invitation at a time: a second is
 * refused while the first is open. Safe to press twice.
 */
export async function inviteOwnerByStaff(args: { clinicId: string; email: unknown; staffName: string; acceptUrl?: string | null }): Promise<Outcome> {
  // "One owner invitation at a time" is a check (is one open?) and then a send, with Clerk in between. Two staff
  // presses at the same moment, to two addresses, could both pass the check before either invitation existed, and
  // both be sent (audit, 2026-12-16, Codex M4). So owner invitations take turns per clinic under the admin-change
  // lock: the second waits, then sees the first one open, and is refused.
  return underAdminLock(args.clinicId, (startWrite) =>
    invite({ ...args, role: "admin" }, { userId: null, authorName: `${args.staffName} (Pulse 3D staff)`, ownerInvitedBy: args.staffName }, startWrite),
  );
}

/**
 * Whether the clinic's organization has an open OWNER invitation (sent from
 * the guided set-up): the owner step when nobody is owner yet. Asked of Clerk,
 * which is where invitations live. Null when Clerk cannot be asked.
 */
export async function ownerInvitationOpen(clinicId: string): Promise<boolean | null> {
  const clinic = await clinicFor(clinicId);
  if (!clinic) return false;
  try {
    return (await listOpenInvitations(clinic.orgId)).some((invitation) => invitation.ownerInvitedBy !== null);
  } catch (error) {
    logFailure("could not read the clinic's open invitations", error);
    return null;
  }
}

/** The one way an invitation is sent: by a clinic admin, or by Pulse staff (inviter.userId null). */
async function invite(
  args: { clinicId: string; email: unknown; role: unknown; acceptUrl?: string | null },
  inviter: { userId: string | null; authorName: string; ownerInvitedBy?: string },
  /** Under the admin-change lock (an owner invitation), called right before the invitation goes to Clerk: see underAdminLock. */
  startWrite: () => void = () => {},
): Promise<Outcome> {
  const email = parseEmail(args.email);
  if (!email) return { ok: false, message: "Enter an email address, like name@clinic.com." };
  const role = parseRole(args.role);
  if (!role) return { ok: false, message: "Choose Member or Member with admin." };

  const clinic = await clinicFor(args.clinicId);
  if (!clinic) return { ok: false, message: "Your clinic could not be found. Sign in again and try once more." };

  // Already here, or already invited? A sentence is kinder than Clerk's refusal.
  try {
    const [people, invitations] = await Promise.all([listPeople(clinic.orgId), listOpenInvitations(clinic.orgId)]);
    if (people.some((person) => person.email.toLowerCase() === email)) return { ok: false, message: `${email} is already in your clinic.` };
    if (invitations.some((invitation) => invitation.email.toLowerCase() === email)) {
      return { ok: false, message: `${email} already has an open invitation. Revoke it first to send a new one.` };
    }
    // One owner invitation at a time: a second, to anyone, is refused while the first is open.
    const openOwnerInvite = invitations.find((invitation) => invitation.ownerInvitedBy !== null);
    if (inviter.ownerInvitedBy && openOwnerInvite) {
      return { ok: false, message: `${openOwnerInvite.email} already has the owner invitation. Revoke it first to send one to someone else.` };
    }
  } catch (error) {
    logFailure("could not read the clinic's people before inviting", error);
    return { ok: false, message: await goneOr(clinic.orgId, NOT_SAVED) };
  }

  let hold = await holdSeatForInvitation(args.clinicId);
  if (!hold.held) {
    // Before saying no: a seat may be held by someone who has left, or by an
    // invitation that was revoked in Clerk. Check once, and try once more.
    const board = await checkSeats(args.clinicId).catch((error) => {
      logFailure("the seats could not be checked against Clerk", error);
      return null;
    });
    if (board && board.released > 0) hold = await holdSeatForInvitation(args.clinicId);
  }
  if (!hold.held) {
    // Pulse staff on the guided set-up set the plan themselves, so they are told where, not to go to Billing.
    if (inviter.ownerInvitedBy) return { ok: false, message: "This clinic has no free seat. Raise the seats in the Plan step first." };
    return { ok: false, message: hold.scheduledSeats !== undefined ? scheduledSeatsMessage(hold.scheduledSeats) : seatsFullMessage(hold.summary) };
  }

  let invitationId: string;
  startWrite();
  try {
    invitationId = await sendInvitationFromClerk(clinic.orgId, { email, role, inviterUserId: inviter.userId, seatHoldId: hold.holdId, ownerInvitedBy: inviter.ownerInvitedBy ?? null,
      // The clinic's name rides in the accept address, as words for the invited person's heading only (lib/invitation-name.ts).
      acceptUrl: args.acceptUrl ? invitationAcceptUrl(args.acceptUrl, clinic.name) : null,
    });
  } catch (error) {
    logFailure("Clerk did not send the invitation", error);
    if (isClerkTimeout(error)) {
      // Clerk may still send it. So the hold is kept: if the invitation went out, the next check records
      // it on the hold; if it did not, a hold no invitation was made for lets itself go after a few minutes.
      return { ok: false, message: "Sign-in took too long to answer, so we cannot be sure the invitation went out. Reload this page in a minute: if it is not listed, send it again." };
    }
    await releaseSeatHold(args.clinicId, hold.holdId).catch((releaseError) => logFailure("a hold could not be let go; it lets itself go in a few minutes", releaseError));
    return { ok: false, message: "The invitation could not be sent. Check the address and try again. No seat was used." };
  }

  const log: SeatLog = {
    authorName: inviter.authorName,
    describe: (summary) => `Invitation sent as ${ROLE_WORDS[role]}, holding a seat until it is accepted, revoked or expires. Now ${seatCountWords(summary)}.`,
  };
  await linkSeatHold(args.clinicId, hold.holdId, invitationId, log).catch((error) =>
    // The invitation is out and carries the hold's id: the next check records it.
    logFailure("the invitation id could not be recorded on its hold", error),
  );
  return { ok: true, message: `Invitation sent to ${email}. It holds a seat until it is accepted, revoked or expires.` };
}

/** Revoke one of the clinic's open invitations, and free the seat it held. */
export async function revokeInvitation(args: { clinicId: string; invitationId: unknown; actor: Actor }): Promise<Outcome> {
  return revoke(args, { userId: args.actor.userId, authorName: byAdmin(args.actor) });
}

/**
 * Pulse staff revoke an open invitation of a clinic from the guided set-up on /pulse: the owner invitation sent
 * to the wrong address, before anyone is in the clinic to revoke it. Frees the seat it held, exactly as a
 * clinic admin's revoke does; a revoked owner invitation never becomes a membership, so nobody becomes owner from it.
 */
export async function revokeInvitationByStaff(args: { clinicId: string; invitationId: unknown; staffName: string }): Promise<Outcome> {
  return revoke(args, { userId: null, authorName: `${args.staffName} (Pulse 3D staff)` });
}

/** The one way an invitation is revoked: by a clinic admin, or by Pulse staff (who.userId null). */
async function revoke(args: { clinicId: string; invitationId: unknown }, who: { userId: string | null; authorName: string }): Promise<Outcome> {
  const invitationId = typeof args.invitationId === "string" ? args.invitationId.trim() : "";
  if (!/^[A-Za-z0-9_]{1,100}$/.test(invitationId)) return { ok: false, message: "That invitation could not be found." };

  const clinic = await clinicFor(args.clinicId);
  if (!clinic) return { ok: false, message: "Your clinic could not be found. Sign in again and try once more." };

  try {
    // Asked about THIS clinic's organization: another clinic's invitation id is "not open" here.
    if (!(await invitationIsOpen(clinic.orgId, invitationId))) {
      // Already gone (revoked, expired or accepted). Free its seat if it still holds one: the check would too.
      await checkSeats(args.clinicId).catch((error) => logFailure("the seats could not be checked against Clerk", error));
      return { ok: true, message: "That invitation is no longer open." };
    }
    await revokeInvitationInClerk(clinic.orgId, invitationId, who.userId);
  } catch (error) {
    logFailure("Clerk did not revoke the invitation", error);
    return { ok: false, message: failedWrite(error) };
  }

  const hold = await getSeatHoldForInvitation(args.clinicId, invitationId).catch(() => null);
  if (hold) {
    await releaseSeatHold(args.clinicId, hold.id, {
      authorName: who.authorName,
      describe: (summary) => `An invitation was revoked, so the seat it held is free. Now ${seatCountWords(summary)}.`,
    }).catch((error) => logFailure("a revoked invitation's hold could not be let go; the next check does it", error));
  }
  return { ok: true, message: "Invitation revoked." };
}

/**
 * Send one of the clinic's open invitations again (Evan, 2026-11-30), to the
 * same address with the same role, keeping the seat it holds.
 *
 * Clerk has no "resend" for an organization invitation, so this revokes the
 * old one and makes a new one. THE SEAT IS NEVER FREED IN BETWEEN: our hold
 * row (the thing that counts against the plan) stays where it is the whole
 * time, and the new invitation carries the same hold id, so accepting it
 * turns the same hold into the person's seat. In order:
 *
 *   1. Under the admin-change lock (one admin change at a time per clinic),
 *      check the asker is still an admin and the invitation is still open
 *      in THIS clinic's organization and holds one of our seats.
 *   2. Unlink the hold from the old invitation and restart its clock
 *      (restartSeatHold()), so a seat check running while the old one is
 *      revoked does not let the seat go.
 *   3. Revoke the old invitation in Clerk.
 *   4. Make the new one, carrying the same hold id, and record it on the hold.
 *
 * Every way it can stop halfway is harmless: before step 3 the old invitation
 * is still out and the next check links it back; after step 3 with no new
 * invitation, the hold lets itself go after a few minutes, as a hold for an
 * invitation that was never made does; if Clerk made the new one but we did
 * not record it, the next check links it by the hold id it carries.
 *
 * SAFE TO PRESS TWICE: the second press waits for the lock, then finds the
 * old invitation no longer open and changes nothing, so the person gets one
 * new email, not two. There is no daily limit on invitations in the app
 * (Clerk applies its own); each press replaces one invitation with one.
 */
export async function resendInvitation(args: { clinicId: string; invitationId: unknown; actor: Actor; acceptUrl?: string | null }): Promise<Outcome> {
  const invitationId = typeof args.invitationId === "string" ? args.invitationId.trim() : "";
  if (!/^[A-Za-z0-9_]{1,100}$/.test(invitationId)) return { ok: false, message: "That invitation could not be found." };

  const clinic = await clinicFor(args.clinicId);
  if (!clinic) return { ok: false, message: "Your clinic could not be found. Sign in again and try once more." };

  return underAdminLock(args.clinicId, async (startWrite) => {
    const refusal = await actorStillAdmin(clinic.orgId, args.actor);
    if (refusal) return refusal;

    // Read from THIS clinic's organization: another clinic's invitation id is simply not in the list.
    let invitation: OpenInvitation | undefined;
    try {
      invitation = (await listOpenInvitations(clinic.orgId)).find((open) => open.id === invitationId);
    } catch (error) {
      logFailure("could not read the clinic's invitations before sending one again", error);
      return { ok: false, message: NOT_SAVED };
    }
    // Already revoked, expired, accepted, or sent again by a press a moment ago.
    if (!invitation) return { ok: false, message: "That invitation is no longer open. Reload this page to see where it stands." };
    if (!invitation.seatHoldId) {
      return { ok: false, message: "This invitation was not sent from this page, so it holds no seat. Revoke it and invite the person again." };
    }

    // Step 2: the hold keeps its seat and forgets the old invitation, under the clinic's lock.
    const restarted = await restartSeatHold(args.clinicId, invitation.seatHoldId, invitation.id).catch((error) => {
      logFailure("an invitation's hold could not be readied for sending again", error);
      return null;
    });
    if (restarted === null) return { ok: false, message: NOT_SAVED };
    if (!restarted) return { ok: false, message: "That invitation's seat could not be found. Reload this page and try again." };

    // Step 3: revoke the old invitation.
    startWrite();
    try {
      await revokeInvitationInClerk(clinic.orgId, invitation.id, args.actor.userId);
    } catch (error) {
      logFailure("Clerk did not revoke the invitation being sent again", error);
      if (isClerkTimeout(error)) return { ok: false, message: MAYBE_SAVED };
      // The old invitation is still out and still carries the hold's id: link them back now (the next check would too).
      await linkSeatHold(args.clinicId, invitation.seatHoldId, invitation.id).catch((linkError) =>
        logFailure("a hold could not be linked back to its invitation; the next check does it", linkError),
      );
      return { ok: false, message: NOT_SAVED };
    }

    // Step 4: the new invitation, carrying the same hold.
    let newId: string;
    try {
      newId = await sendInvitationFromClerk(clinic.orgId, {
        email: invitation.email,
        role: invitation.role,
        inviterUserId: args.actor.userId,
        seatHoldId: invitation.seatHoldId,
        acceptUrl: args.acceptUrl ? invitationAcceptUrl(args.acceptUrl, clinic.name) : null,
      });
    } catch (error) {
      logFailure("Clerk did not send the invitation again", error);
      if (isClerkTimeout(error)) {
        // It may still go out: the hold is kept, and is linked by the next check, or lets itself go in a few minutes.
        return { ok: false, message: "Sign-in took too long to answer, so we cannot be sure the invitation went out. Reload this page in a minute: if it is not listed, invite the person again." };
      }
      // The old one is revoked and no new one was made: let the seat go now, with a log line, rather than in a few minutes.
      await releaseSeatHold(args.clinicId, invitation.seatHoldId, {
        authorName: byAdmin(args.actor),
        describe: (summary) => `An invitation could not be sent again, so the seat it held is free. Now ${seatCountWords(summary)}.`,
      }).catch((releaseError) => logFailure("a hold could not be let go; it lets itself go in a few minutes", releaseError));
      return { ok: false, message: `The old invitation was cancelled, but a new one could not be sent. Invite ${invitation.email} again.` };
    }

    await linkSeatHold(args.clinicId, invitation.seatHoldId, newId, {
      authorName: byAdmin(args.actor),
      describe: (summary) => `Invitation sent again as ${ROLE_WORDS[invitation.role]}, still holding the same seat. Now ${seatCountWords(summary)}.`,
    }).catch((error) => logFailure("the new invitation id could not be recorded on its hold; the next check does it", error));
    return { ok: true as const, message: "Invitation sent again." };
  });
}

// ---------------------------------------------------------------------------
// People already in the clinic
// ---------------------------------------------------------------------------

/**
 * Switch admin on or off for one person. Never touches seats. The account
 * owner cannot have admin switched off (they hand the account over first),
 * and the last admin cannot be made a plain member.
 */
export async function setAdmin(args: { clinicId: string; targetUserId: unknown; admin: boolean; actor: Actor }): Promise<Outcome> {
  const clinic = await clinicFor(args.clinicId);
  if (!clinic) return { ok: false, message: "Your clinic could not be found. Sign in again and try once more." };
  const targetUserId = typeof args.targetUserId === "string" ? args.targetUserId : "";
  const role: Role = args.admin ? "admin" : "member";

  // Checked and written one admin change at a time per clinic (lib/db/admin-change-lock.ts), so two admins
  // switching each other off at the same moment cannot both pass the checks and leave the clinic with none.
  const result = await underAdminLock<{ ok: true; changed: Person | null }>(args.clinicId, async (startWrite) => {
    const refusal = await actorStillAdmin(clinic.orgId, args.actor);
    if (refusal) return refusal;

    const member = await memberOf(clinic.orgId, targetUserId);
    if (member === null) return { ok: false, message: NOT_SAVED };
    if (member === "not-a-member") return { ok: false, message: NOT_IN_CLINIC };
    if (member.role === role) return { ok: true, changed: null };

    if (!args.admin) {
      if (member.userId === (await ownerNow(args.clinicId))) {
        return { ok: false, message: "The account owner always has admin. To switch it off, make someone else the account owner first." };
      }
      try {
        const admins = (await listPeople(clinic.orgId)).filter((person) => person.role === "admin");
        if (admins.length <= 1) return { ok: false, message: "Your clinic needs at least one admin. Switch admin on for someone else first." };
      } catch (error) {
        logFailure("could not count the clinic's admins", error);
        return { ok: false, message: NOT_SAVED };
      }
    }

    startWrite();
    try {
      await setRoleInClerk(clinic.orgId, member.userId, role);
    } catch (error) {
      logFailure("Clerk did not change the role", error);
      return { ok: false, message: failedWrite(error) };
    }
    return { ok: true, changed: member };
  });
  if (!result.ok) return result;
  const member = result.changed;
  if (!member) return { ok: true };

  await addClinicNote(args.clinicId, {
    kind: "STATUS",
    authorName: byAdmin(args.actor),
    body: `Admin switched ${args.admin ? "on" : "off"} for ${member.name}. Seats were not changed.`,
  }).catch((error) => logFailure("a role change could not be written to the log", error));
  return { ok: true };
}

/** Take one person out of the clinic and free their seat. Not the account owner, and not yourself. */
export async function removePerson(args: { clinicId: string; targetUserId: unknown; actor: Actor }): Promise<Outcome> {
  const clinic = await clinicFor(args.clinicId);
  if (!clinic) return { ok: false, message: "Your clinic could not be found. Sign in again and try once more." };
  const targetUserId = typeof args.targetUserId === "string" ? args.targetUserId : "";

  // One admin change at a time per clinic, like setAdmin: two admins removing each other at the same moment
  // cannot both get through. The second waits, then finds it is no longer in the clinic and is refused.
  const result = await underAdminLock(args.clinicId, async (startWrite) => {
    const refusal = await actorStillAdmin(clinic.orgId, args.actor);
    if (refusal) return refusal;

    const member = await memberOf(clinic.orgId, targetUserId);
    if (member === null) return { ok: false, message: NOT_SAVED };
    if (member === "not-a-member") return { ok: false, message: NOT_IN_CLINIC };
    if (member.userId === (await ownerNow(args.clinicId))) {
      return { ok: false, message: "The account owner cannot be removed. Make someone else the account owner first." };
    }
    if (member.userId === args.actor.userId) return { ok: false, message: "You cannot remove yourself here. Ask another admin to do it." };

    startWrite();
    try {
      await removeFromClerk(clinic.orgId, member.userId);
    } catch (error) {
      logFailure("Clerk did not remove the person", error);
      return { ok: false, message: failedWrite(error) };
    }
    return { ok: true, member };
  });
  if (!result.ok) return result;
  const { member } = result;

  const authorName = byAdmin(args.actor);
  try {
    const { released } = await releaseSeat(args.clinicId, member.userId, {
      authorName,
      describe: (summary) => `${member.name} was removed from the clinic, so their seat is free. Now ${seatCountWords(summary)}.`,
    });
    if (!released) await addClinicNote(args.clinicId, { kind: "STATUS", authorName, body: `${member.name} was removed from the clinic. They held no seat.` });
  } catch (error) {
    // They are out of the clinic; the next check lets their seat go.
    logFailure("a removed person's seat could not be let go; the next check does it", error);
  }
  return { ok: true, message: `${member.name} was removed from your clinic, so their seat is free. They can no longer open the library.` };
}

/**
 * An office admin takes a seat away from someone, who stays in the clinic
 * (2026-12-02: with everyone needing a seat, removing someone was the only
 * way to free one). From their next request they cannot open the library or
 * send anything; the seat is free for someone else.
 *
 * Not the account owner's seat (the owner is given any free seat the moment
 * they open the library, so taking it would only hand it straight back), and
 * not your own (nobody but the owner could ever give up their own seat).
 *
 * Links the person already sent keep working: a link carries the clinic and
 * the name it was made with, never a live seat. A printed QR code in their
 * name keeps working too, and its new links name only the clinic (the rule
 * for a surgeon who loses their seat; see "Printed QR codes").
 *
 * The admin check and the clinic come from the server (the action), and are
 * asked again under the admin-change lock, like removePerson. The seat is
 * let go under the clinic's row lock with its log entry in the same
 * transaction (releaseSeat). Safe to repeat: a second press finds no seat,
 * changes nothing, logs nothing, and says so. Clerk is only read.
 */
export async function takeSeatAway(args: { clinicId: string; targetUserId: unknown; actor: Actor }): Promise<Outcome> {
  const clinic = await clinicFor(args.clinicId);
  if (!clinic) return { ok: false, message: "Your clinic could not be found. Sign in again and try once more." };
  const targetUserId = typeof args.targetUserId === "string" ? args.targetUserId : "";

  return underAdminLock(args.clinicId, async () => {
    const refusal = await actorStillAdmin(clinic.orgId, args.actor);
    if (refusal) return refusal;

    const member = await memberOf(clinic.orgId, targetUserId);
    if (member === null) return { ok: false, message: NOT_SAVED };
    if (member === "not-a-member") return { ok: false, message: NOT_IN_CLINIC };
    if (member.userId === (await ownerNow(args.clinicId))) {
      return { ok: false, message: "The account owner's seat cannot be taken away. Make someone else the account owner first." };
    }
    if (member.userId === args.actor.userId) return { ok: false, message: "You cannot take away your own seat. Ask another admin to do it." };

    const { released } = await releaseSeat(args.clinicId, member.userId, {
      authorName: byAdmin(args.actor),
      describe: (summary) => `Seat taken away from ${member.name}, who stays in the clinic. Now ${seatCountWords(summary)}.`,
    });
    if (!released) return { ok: true, message: `${member.name} holds no seat, so nothing was changed.` };
    return { ok: true, message: `${member.name} no longer holds a seat, so they can no longer open the library. They stay in your clinic, and their seat is free.` };
  });
}

/**
 * The clinic's open invitations, newest first, for the overview's
 * "Invitation not accepted yet". A read only: nothing is checked, changed or
 * let go here (the People page's seat check does that). Empty for a clinic
 * with no organization; null when Clerk could not be read.
 */
export async function listOpenInvitationsForClinic(clinicId: string): Promise<OpenInvitation[] | null> {
  const clinic = await clinicFor(clinicId);
  if (!clinic) return [];
  try {
    return await listOpenInvitations(clinic.orgId);
  } catch (error) {
    logFailure("could not read the open invitations", error);
    return null;
  }
}

/**
 * Who could be removed from a clinic that is NOT open, for the People page's closed view: everyone in the
 * clinic's organization but the account owner and the person looking. Only read from Clerk; no seat is
 * checked or changed here (the full People page and its seat check come back once the clinic is open).
 * Null when Clerk could not be read.
 */
export async function listRemovablePeople(clinicId: string, viewerUserId: string | null): Promise<Person[] | null> {
  const clinic = await clinicFor(clinicId);
  if (!clinic) return [];
  try {
    return (await listPeople(clinic.orgId)).filter((person) => person.userId !== clinic.ownerClerkUserId && person.userId !== viewerUserId);
  } catch (error) {
    logFailure("could not read the clinic's people for the closed People page", error);
    return null;
  }
}

/**
 * Give a seat to someone who is waiting for one, if a seat is free. Anyone
 * without a seat, the account owner included (since 2026-12-02 the owner
 * needs one like everyone else, so any admin may give them one).
 */
export async function giveSeat(args: { clinicId: string; targetUserId: unknown; actor: Actor }): Promise<Outcome> {
  const clinic = await clinicFor(args.clinicId);
  if (!clinic) return { ok: false, message: "Your clinic could not be found. Sign in again and try once more." };
  const targetUserId = typeof args.targetUserId === "string" ? args.targetUserId : "";

  const member = await memberOf(clinic.orgId, targetUserId);
  if (member === null) return { ok: false, message: NOT_SAVED };
  if (member === "not-a-member") return { ok: false, message: NOT_IN_CLINIC };

  const self = member.userId === args.actor.userId;
  const log: SeatLog = {
    authorName: byAdmin(args.actor),
    describe: (summary) => `${self ? `${member.name} took a seat` : `Seat given to ${member.name}`}. Now ${seatCountWords(summary)}.`,
  };
  let result = await reserveSeat(args.clinicId, member.userId, log);
  if (!result.held) {
    const board = await checkSeats(args.clinicId).catch((error) => {
      logFailure("the seats could not be checked against Clerk", error);
      return null;
    });
    if (board && board.released > 0) result = await reserveSeat(args.clinicId, member.userId, log);
  }
  if (!result.held) return { ok: false, message: result.scheduledSeats !== undefined ? scheduledSeatsMessage(result.scheduledSeats) : seatsFullMessage(result.summary) };
  return { ok: true };
}

/**
 * The sentence Billing adds after a plan change has gone through, when seats
 * are free: seats never fill themselves (Evan, 2026-12-02), so someone
 * waiting is not seated until an admin gives them one on People (the People
 * page names who is waiting). Empty when no seat is free. A plain read of
 * our own seat table: no lock, no Clerk.
 */
export async function freeSeatsNote(clinicId: string): Promise<string> {
  const summary = await getSeatSummary(clinicId);
  if (!summary || summary.free <= 0) return "";
  const seats = summary.free === 1 ? "1 seat is free" : `${summary.free} seats are free`;
  return ` ${seats}. Nobody is given one by themselves: give each to someone on the People page, where you can see who is waiting.`;
}

/** The first words of the log entry when the account owner is given a free seat on opening the library. */
export const OWNER_ARRIVAL_SEAT_WORDS = "The account owner was given a free seat on opening the library";

/**
 * The account owner opens the library without a seat (2026-12-02: everyone
 * needs a seat, the owner included). If one is free, it is theirs, now:
 * under the clinic's row lock, owner and free seat both checked under that
 * lock, logged in the same transaction. Safe to repeat: two tabs at once
 * give one seat and one log entry (reserveSeat waits on the lock, then finds
 * the seat already there). If none is free, nothing is taken from anyone and
 * nothing is charged: the owner sees the no-seat page, which links to People
 * and Billing.
 *
 * Only our database is touched, never Clerk, and only on the no-seat path,
 * so someone holding a seat never pays for it. Returns true when the person
 * holds a seat afterwards.
 */
export async function seatOwnerOnArrival(clinicId: string, userId: string): Promise<boolean> {
  if (!isClerkUserId(userId)) return false;
  // The common case, an owner with every seat taken, must not take the
  // clinic's row lock on every library page (billing and webhook writes wait
  // on it). So look first, without a lock; only when a seat looks free do we
  // go in under the lock, where reserveSeat counts again and decides.
  const look = await getSeatSummary(clinicId);
  if (!look || !hasFreeSeat(look)) return false;
  const result = await reserveSeat(
    clinicId,
    userId,
    { authorName: SEATS_AUTHOR, describe: (summary) => `${OWNER_ARRIVAL_SEAT_WORDS}, because everyone needs a seat. Now ${seatCountWords(summary)}.` },
    new Date(),
    { onlyIfOwner: true },
  );
  return result.held;
}

/** What a name change answers: on success, the sentence to show and the finished name patients will now see. */
export type NameOutcome = { ok: true; message: string; name: string } | { ok: false; message: string };

/**
 * An office admin sets how a seated person's name appears to patients on the
 * links they send: a name and a credential from the list ("Dr. Jane Smith,
 * DO", "Jane Smith, PA-C"; the rule is lib/sender-name.ts). Only for someone
 * holding a seat, since only they send links. Links already sent keep the
 * name they were made with. Clerk is only read (is this person in the
 * clinic?), never written.
 */
export async function setPatientName(args: { clinicId: string; targetUserId: unknown; choice: unknown; actor: Actor }): Promise<NameOutcome> {
  return saveName({
    clinicId: args.clinicId,
    targetUserId: typeof args.targetUserId === "string" ? args.targetUserId : "",
    choice: args.choice,
    authorName: byAdmin(args.actor),
    noSeat: (member) => `${member.name} does not hold a seat, and only people with a seat send links. Give them a seat first.`,
    saved: (member, name) => `Patients will see "${name}" on links from ${member.name} from now on.`,
  });
}

/**
 * A person holding a seat sets their OWN name for patients, from the
 * library's Send panel. There is no "whose name" in what the browser sends:
 * it is always the signed-in person (`actor`, from the session), so a
 * surgeon can never change anyone else's. Someone without a seat has nothing
 * to change and is refused. Logged under "<name> (surgeon)", in the same
 * transaction as the change, like an admin's.
 */
export async function setOwnPatientName(args: { clinicId: string; choice: unknown; actor: Actor }): Promise<NameOutcome> {
  return saveName({
    clinicId: args.clinicId,
    targetUserId: args.actor.userId,
    choice: args.choice,
    authorName: `${args.actor.name} (surgeon)`,
    noSeat: () => "Only people holding a seat send links, and you do not hold one right now. Ask your clinic's office admin.",
    saved: (_member, name) => `Saved. Links you send from now on show "${name}".`,
  });
}

/** The one way a name for patients is saved: checked, the person checked with Clerk, then written and logged under the clinic's lock. */
async function saveName(args: {
  clinicId: string;
  targetUserId: string;
  choice: unknown;
  authorName: string;
  noSeat: (member: Person) => string;
  saved: (member: Person, name: string) => string;
}): Promise<NameOutcome> {
  const parsed = parseNameChoice(args.choice);
  if (!parsed.ok) return { ok: false, message: parsed.message };

  const clinic = await clinicFor(args.clinicId);
  if (!clinic) return { ok: false, message: "Your clinic could not be found. Sign in again and try once more." };
  const member = await memberOf(clinic.orgId, args.targetUserId);
  if (member === null) return { ok: false, message: NOT_SAVED };
  if (member === "not-a-member") return { ok: false, message: NOT_IN_CLINIC };

  const fallback = member.defaultPatientName ?? null;
  const shown = (name: string | null) => (name ? `"${name}"` : fallback ? `the default, "${fallback}"` : "no name");
  const result = await setSeatDisplayName(args.clinicId, member.userId, parsed.words, {
    authorName: args.authorName,
    describe: (before, after) => `Name patients see for ${member.name} changed from ${shown(before)} to ${shown(after)}. Links already sent keep the old name.`,
  });
  if (!result.found) return { ok: false, message: args.noSeat(member) };
  return { ok: true, message: args.saved(member, parsed.words), name: parsed.words };
}

// ---------------------------------------------------------------------------
// The account owner
// ---------------------------------------------------------------------------

/**
 * The owner hands the account to another admin. Seats do not move
 * (2026-12-02: everyone needs a seat, so being the owner says nothing about
 * seats): each keeps the seat they hold, and the count stays as it was.
 */
export async function handOffOwner(args: { clinicId: string; toUserId: unknown; actor: Actor }): Promise<Outcome> {
  const clinic = await clinicFor(args.clinicId);
  if (!clinic) return { ok: false, message: "Your clinic could not be found. Sign in again and try once more." };
  if (clinic.ownerClerkUserId !== args.actor.userId) return { ok: false, message: "Only the account owner can hand the account over." };

  const toUserId = typeof args.toUserId === "string" ? args.toUserId : "";
  if (toUserId === args.actor.userId) return { ok: false, message: "You are already the account owner." };

  // Checked and written under the clinic's admin-change lock, like switching admin off and removing someone, so
  // "the new owner is an admin" is still true when the owner is written: an admin switched off, or removed, a
  // moment ago is seen here, and one being switched off right now waits for the handover and then finds them the
  // owner (audit, 2026-12-16, Codex H1). The write itself is unchanged: setClinicOwner, which refuses unless the
  // actor is still the owner. No Clerk write happens here, so the lock's answer on failure is "nothing was changed".
  const result = await underAdminLock<{ ok: true; member: Person }>(args.clinicId, async () => {
    const member = await memberOf(clinic.orgId, toUserId);
    if (member === null) return { ok: false, message: NOT_SAVED };
    if (member === "not-a-member") return { ok: false, message: NOT_IN_CLINIC };
    if (member.role !== "admin") return { ok: false, message: `Switch admin on for ${member.name} first. The account owner is always an admin.` };

    try {
      const saved = await setClinicOwner(
        args.clinicId,
        member.userId,
        { newOwnerName: member.name, oldOwnerName: args.actor.name, how: `handed over by ${args.actor.name}` },
        byAdmin(args.actor),
        { expectedOwner: args.actor.userId },
      );
      // The change has committed. Tell the new owner, without waiting for it. Only a change that was
      // logged sends, once, keyed by its log entry. The old owner handed it over themselves, so is not emailed.
      if (saved.noteId) {
        sendOwnerEmailsLater({ clinicId: args.clinicId, changeId: saved.noteId, newOwnerId: member.userId, changedBy: { handedOverBy: args.actor.name } }, sendOwnerEmails);
      }
    } catch (error) {
      if (error instanceof OwnerChangeRefusedError) return { ok: false, message: error.message };
      logFailure("the account owner could not be changed", error);
      return { ok: false, message: NOT_SAVED };
    }
    return { ok: true, member };
  });
  if (!result.ok) return result;
  const { member } = result;

  const board = await checkSeats(args.clinicId).catch((error) => {
    logFailure("the seats could not be checked after a handoff", error);
    return null;
  });
  const next = board?.people.find((person) => person.userId === member.userId);
  const waiting = next?.seat === "waiting" ? ` ${member.name} holds no seat, so cannot open the library until they are given one.` : "";
  return { ok: true, message: `${member.name} is now the account owner. Seats were not changed.${waiting}` };
}

/**
 * Pulse staff make any current member the account owner: the backup for an
 * owner who left without handing over. A member who is not an admin is made
 * one first, because the owner is always an admin.
 */
export async function setOwnerByStaff(args: { clinicId: string; toUserId: unknown; staffName: string }): Promise<Outcome> {
  const clinic = await clinicFor(args.clinicId);
  if (!clinic) return { ok: false, message: "This clinic has no Clerk organization, so it has no people to choose from." };

  // The whole change runs under the clinic's admin-change lock, like a handover on People and every admin switch-off
  // or removal, so an admin switching this person's admin off at the same moment either finishes first (and the
  // check below sees a plain member and switches admin back on) or waits and then finds them the owner. Without
  // it, the owner could end up a plain member (audit, 2026-12-16, Codex H1).
  const result = await underAdminLock<{ ok: true; member: Person; logged: boolean }>(args.clinicId, async (startWrite) => {
    const member = await memberOf(clinic.orgId, typeof args.toUserId === "string" ? args.toUserId : "");
    if (member === null) return { ok: false, message: await goneOr(clinic.orgId, "Could not reach Clerk to check that person. Nothing was changed. Try again in a moment.") };
    if (member === "not-a-member") return { ok: false, message: "That person is not a member of this clinic." };

    // Two steps: admin on in Clerk (when needed), then the owner on our row. If the second fails after the
    // first went through, the answer says so: "nothing was changed" would not be true.
    let madeAdmin = false;
    if (member.role !== "admin") {
      try {
        startWrite();
        await setRoleInClerk(clinic.orgId, member.userId, "admin");
      } catch (error) {
        logFailure("Clerk did not make the new owner an admin", error);
        // A timeout means Clerk may still switch it on after we stopped waiting (failedWrite's MAYBE_SAVED).
        if (isClerkTimeout(error)) return { ok: false, message: MAYBE_SAVED };
        return { ok: false, message: "Could not switch admin on for that person in Clerk. Nothing was changed. Try again in a moment." };
      }
      madeAdmin = true;
      await addClinicNote(args.clinicId, { kind: "STATUS", authorName: args.staffName, body: `Admin switched on for ${member.name}, to make them the account owner.` }).catch(
        (error) => logFailure("a role change could not be written to the log", error),
      );
    }

    let logged = false;
    try {
      // The old owner, if still in the clinic, gets the new owner's seat the same way as in a handoff.
      let oldOwnerName: string | null = null;
      if (clinic.ownerClerkUserId && clinic.ownerClerkUserId !== member.userId) {
        const old = await memberOf(clinic.orgId, clinic.ownerClerkUserId);
        oldOwnerName = typeof old === "object" && old !== null ? old.name : null;
      }
      const saved = await setClinicOwner(
        args.clinicId,
        member.userId,
        { newOwnerName: member.name, oldOwnerName, how: "set by Pulse 3D staff" },
        args.staffName,
      );
      logged = Boolean(saved.logged);
      // The former owner to tell is the one found under the clinic's row lock (saved.previousOwner), not the one read
      // above: a handover on People in between would otherwise email someone who was no longer the owner. When it is
      // the one read above, they are told only if Clerk said they are still in the clinic; when it changed in between,
      // the owner email asks Clerk itself and sends nothing to someone no longer in the clinic.
      const underLock = saved.previousOwner;
      const tellFormerOwner =
        !underLock || underLock === member.userId ? null : underLock === clinic.ownerClerkUserId ? (oldOwnerName !== null ? underLock : null) : underLock;
      // The change has committed. Tell the new owner, and the old owner when they are still in the clinic
      // (someone else moved them out of the role), without waiting. Only a logged change sends, once.
      if (saved.noteId) {
        sendOwnerEmailsLater(
          {
            clinicId: args.clinicId,
            changeId: saved.noteId,
            newOwnerId: member.userId,
            changedBy: { pulse: true },
            tellFormerOwner,
          },
          sendOwnerEmails,
        );
      }
    } catch (error) {
      logFailure("the account owner could not be set", error);
      const why = error instanceof OwnerChangeRefusedError ? `${error.message} ` : "";
      return {
        ok: false,
        message: madeAdmin
          ? `Admin was switched on for ${member.name} in Clerk, but they could not be made the account owner just now. ${why}They stay an admin. Try again in a moment.`
          : `${why || "That could not be saved just now. "}Nothing was changed. Try again in a moment.`,
      };
    }
    return { ok: true, member, logged };
  });
  if (!result.ok) return result;
  const { member, logged } = result;
  await checkSeats(args.clinicId).catch((error) => logFailure("the seats could not be checked after an owner change", error));
  return { ok: true, message: logged ? `${member.name} is now the account owner.` : `${member.name} was already the account owner.` };
}

/**
 * The owner invitation, accepted (decided by Evan, 2026-12-03): the person who accepted the owner invitation
 * Pulse staff sent from the guided set-up becomes the account owner by themselves, but ONLY when the clinic has
 * no owner at that moment; an owner made in the meantime is never displaced, and they stay an admin with a seat.
 * Run by the seat check (so by every /pulse clinic page, /admin/people and the Clerk webhook). Each step is safe
 * to repeat, and the mark on their membership is cleared last, so a Clerk that fails part way is finished by the
 * next check:
 *   1. admin on in Clerk, if it is not (it was invited with admin, so usually nothing to do);
 *   2. the owner on our row, under the clinic's lock, refused if an owner appeared (expectedOwner: null), logged;
 *      or, when there already is an owner, one log entry saying they joined as an admin;
 *   3. the mark cleared from their membership.
 * The owner email is sent as for any owner change, only when step 2 wrote the change. Returns the owner now.
 */
async function adoptInvitedOwner(clinicId: string, orgId: string, people: Person[], owner: string | null): Promise<string | null> {
  for (const person of people) {
    const staffName = person.ownerInvitedBy;
    if (!staffName) continue;
    try {
      if (owner === null) {
        if (person.role !== "admin") await setRoleInClerk(orgId, person.userId, "admin");
        try {
          const saved = await setClinicOwner(
            clinicId,
            person.userId,
            { newOwnerName: person.name, oldOwnerName: null, how: `they accepted the owner invitation sent by ${staffName}` },
            `${staffName} (Pulse 3D staff), owner invitation`,
            { expectedOwner: null },
          );
          owner = person.userId;
          if (saved.noteId) {
            sendOwnerEmailsLater({ clinicId, changeId: saved.noteId, newOwnerId: person.userId, changedBy: { pulse: true }, tellFormerOwner: null }, sendOwnerEmails);
          }
        } catch (error) {
          if (!(error instanceof OwnerChangeRefusedError)) throw error;
          // Someone was made owner a moment ago: read who, and fall through to "joined as an admin".
          owner = (await getSeatClinic(clinicId))?.ownerClerkUserId ?? null;
          if (owner === null) throw error;
        }
      }
      if (owner !== person.userId) {
        await addClinicNote(clinicId, {
          kind: "STATUS",
          authorName: `${staffName} (Pulse 3D staff), owner invitation`,
          body: `${person.name} accepted the owner invitation sent by ${staffName}, but the clinic already had an account owner, so they joined as an admin with a seat and the owner was not changed.`,
        });
      }
      await clearOwnerInviteMark(orgId, person.userId);
    } catch (error) {
      logFailure("an accepted owner invitation could not be finished; the next seat check tries again", error);
    }
  }
  return owner;
}

// ---------------------------------------------------------------------------
// Checking the seats against the clinic's people
// ---------------------------------------------------------------------------

export type SeatedPerson = Person & {
  seat: SeatState;
  isOwner: boolean;
  /** For someone holding a seat: the name patients see on links they send (typed, else "First Last" from Clerk, else null). Null without a seat. */
  patientName: string | null;
  /** The name an admin typed for them, or null when they use the default. */
  typedPatientName: string | null;
};

/** An open invitation, as the People page shows it. */
export type InvitationView = OpenInvitation & {
  /** False for an invitation made outside our People page: it holds no seat, and its person arrives waiting for one. */
  holdsSeat: boolean;
};

/** Everyone in a clinic with where each stands, after the seats have been brought into line. */
export type SeatBoard = {
  people: SeatedPerson[];
  /** Open invitations, or null when Clerk could not list them this time. */
  invitations: InvitationView[] | null;
  summary: SeatSummary;
  /** People who need a seat and have none. */
  waiting: number;
  /** The account owner's user id, or null when the clinic has none. */
  ownerUserId: string | null;
  /** The owner on record is in the clinic but is not an admin (switched off in Clerk's own panel). */
  ownerNotAdmin: boolean;
  /** Seats and holds this check let go. */
  released: number;
};

/**
 * What Clerk says about the invitations behind our holds. Open ones come from
 * one list call; a held invitation missing from that list is asked about on
 * its own before it is called closed, so a hold is only ever let go on
 * Clerk's positive word. Null when the list itself could not be read.
 */
async function readInvitationFacts(orgId: string, heldInvitationIds: string[]): Promise<{ facts: InvitationFacts; open: OpenInvitation[] } | null> {
  let open: OpenInvitation[];
  try {
    open = await listOpenInvitations(orgId);
  } catch (error) {
    logFailure("the clinic's invitations could not be read from Clerk", error);
    return null;
  }
  const openIds = new Set(open.map((invitation) => invitation.id));
  const closed: string[] = [];
  for (const invitationId of heldInvitationIds) {
    if (openIds.has(invitationId)) continue;
    try {
      if (!(await invitationIsOpen(orgId, invitationId))) closed.push(invitationId);
    } catch (error) {
      logFailure("an invitation could not be looked up in Clerk; its hold is kept for now", error);
    }
  }
  return { facts: { pending: open.map((invitation) => ({ id: invitation.id, seatHoldId: invitation.seatHoldId })), closed }, open };
}

/**
 * Read a clinic's people and invitations from Clerk, bring its seats into
 * line with them (planSeatCheck in lib/seats.ts says how, applySeatCheck in
 * lib/db/seats.ts does it under the lock), and return everyone with where
 * they stand.
 *
 * This is what turns an accepted invitation into a seat, notices a person
 * removed or an invitation revoked in Clerk's own panel, seats people who
 * were waiting when a seat comes free, and notices that the account owner
 * has left. There are no background jobs, so it runs where it matters:
 * whenever the People page or a clinic's /pulse page is opened, and before
 * anyone is told a clinic is full.
 *
 * Safe to run at any time and any number of times: it only ever lets seats
 * go or fills free ones, never removes or relabels anyone, and never goes
 * over the plan. A check that finds nothing to do writes nothing.
 *
 * Throws when Clerk's member list cannot be read; nothing is changed then.
 */
export async function checkSeats(clinicId: string, now: Date = new Date()): Promise<SeatBoard> {
  const clinic = await getSeatClinic(clinicId);
  if (!clinic) throw new Error(`No clinic has the id "${clinicId}".`);

  const people = clinic.clerkOrgId ? await listPeople(clinic.clerkOrgId) : [];
  let rows = await listSeatRows(clinicId);
  let holds = await listSeatHolds(clinicId);
  const invitationRead = clinic.clerkOrgId
    ? await readInvitationFacts(
        clinic.clerkOrgId,
        holds.flatMap((hold) => (hold.clerkInvitationId ? [hold.clerkInvitationId] : [])),
      )
    : null;

  let released = 0;
  let owner = clinic.ownerClerkUserId;
  const plan = planSeatCheck({
    seats: clinic.surgeonSeats,
    ownerUserId: owner,
    members: people,
    rows,
    holds,
    invitations: invitationRead?.facts ?? null,
    now,
  });
  if (!seatCheckIsEmpty(plan)) {
    try {
      const result = await applySeatCheck(clinicId, plan, owner, now);
      released = result.released;
      if (result.ownerCleared) owner = null;
      rows = await listSeatRows(clinicId);
      holds = await listSeatHolds(clinicId);
    } catch (error) {
      // The page still shows where everyone stands; the check runs again next time.
      logFailure("the seat check could not be applied", error);
    }
  }

  // Someone who accepted the owner invitation is made the account owner, when the clinic has none.
  if (clinic.clerkOrgId && people.some((person) => person.ownerInvitedBy)) {
    owner = await adoptInvitedOwner(clinicId, clinic.clerkOrgId, people, owner);
  }

  const heldHoldIds = new Set(holds.map((hold) => hold.id));
  const typed = new Map((await listSeatNames(clinicId)).map((seat) => [seat.clerkUserId, seat.displayName]));
  const seated = people.map((person) => {
    const seat = seatStateOf(person.userId, rows);
    const typedPatientName = typed.get(person.userId) ?? null;
    return {
      ...person,
      seat,
      isOwner: person.userId === owner,
      patientName: seat === "held" ? effectiveSenderName(typedPatientName, person.defaultPatientName) : null,
      typedPatientName,
    };
  });
  return {
    people: seated,
    invitations: invitationRead
      ? invitationRead.open.map((invitation) => ({ ...invitation, holdsSeat: invitation.seatHoldId !== null && heldHoldIds.has(invitation.seatHoldId) }))
      : null,
    summary: (await getSeatSummary(clinicId)) ?? seatSummary(clinic.surgeonSeats, rows.length, holds.length),
    waiting: seated.filter((person) => person.seat === "waiting").length,
    ownerUserId: owner,
    ownerNotAdmin: seated.some((person) => person.isOwner && person.role !== "admin"),
    released,
  };
}
