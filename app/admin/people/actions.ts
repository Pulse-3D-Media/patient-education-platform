"use server";

import { auth } from "@clerk/nextjs/server";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { ADMIN_CHECK_UNREACHABLE, confirmAdminWithClerk, getClinicIdForRemoval, getCurrentClinicId } from "@/lib/clinic";
import { isClinicAdmin } from "@/lib/roles";
import { pickTrustedOrigin } from "@/lib/trusted-origin";
import {
  giveSeat,
  takeSeatAway,
  handOffOwner,
  inviteSomeone,
  removePerson,
  resendInvitation,
  revokeInvitation,
  setAdmin,
  setPatientName,
  type Actor,
  type Outcome,
} from "@/lib/seat-changes";

/**
 * The Server Actions behind the People page: invite, revoke, admin on or off,
 * remove, give a seat (or take one yourself), the name patients see
 * for a seated person, hand the account over.
 *
 * Every one is for office admins only, checked on the server first thing,
 * and only while the clinic is open: nobody is invited, and nothing here is
 * changed, before the clinic has paid. The one exception is Remove, which
 * also works while the clinic is closed (paused, unpaid, ended), so an admin
 * who has left can still be taken out: removing only takes access away. The clinic is the signed-in admin's
 * own, found on the server; who is asking comes from the session. The only
 * things the browser sends are which person or invitation, and what to do.
 * lib/seat-changes.ts then checks with Clerk that the person really is in
 * THAT clinic before anything is written, holds every change to the seat
 * limit, and keeps the account owner an admin who cannot be removed.
 *
 * Each is safe to send twice: a seat or a hold is never counted twice, and
 * asking for what is already so changes nothing.
 */

/** What every action answers: a plain sentence on failure, and sometimes one on success. */
export type ActionResult = { error?: string; message?: string };

const NOT_ADMIN = "Only your clinic's office admins can change this.";
const NOT_OPEN = "Your clinic is not open yet. Choose a plan on the Billing page first.";
const FAILED = "That could not be saved just now. Nothing was changed. Try again in a moment.";

/** Who is asking and which clinic, or the sentence that says why not. */
async function asAdmin(options: { evenIfClosed?: boolean } = {}): Promise<{ clinicId: string; actor: Actor } | { error: string }> {
  if (!(await isClinicAdmin())) return { error: NOT_ADMIN };
  const { userId } = await auth();
  if (!userId) return { error: NOT_ADMIN };
  // Null for a clinic that is not open: the People page offers nothing then either, except Remove
  // (evenIfClosed, removePersonAction only), which getClinicIdForRemoval() in lib/clinic.ts allows while closed.
  const clinicId = options.evenIfClosed ? await getClinicIdForRemoval() : await getCurrentClinicId();
  if (!clinicId) return { error: NOT_OPEN };
  // The session token can be up to a minute old: ask Clerk itself that this person is still an admin
  // here (confirmAdminWithClerk in lib/clinic.ts). Its answer carries their name for the log, which
  // used to be a separate call to Clerk, so this check costs nothing extra.
  const live = await confirmAdminWithClerk(clinicId);
  if (!live.ok) return { error: live.reason === "unreachable" ? ADMIN_CHECK_UNREACHABLE : NOT_ADMIN };
  return { clinicId, actor: { userId, name: live.name } };
}

/** Run one change, turn its outcome into what the page shows, and refresh the page on success. */
async function run(change: (who: { clinicId: string; actor: Actor }) => Promise<Outcome>, options: { evenIfClosed?: boolean } = {}): Promise<ActionResult> {
  try {
    const who = await asAdmin(options);
    if ("error" in who) return { error: who.error };
    const outcome = await change(who);
    if (!outcome.ok) return { error: outcome.message };
    revalidatePath("/admin/people");
    return outcome.message ? { message: outcome.message } : {};
  } catch (error) {
    console.error("People: a change could not be saved", error instanceof Error ? error.name : "unknown error");
    return { error: FAILED };
  }
}

export async function inviteAction(email: unknown, role: unknown): Promise<ActionResult> {
  return run(async ({ clinicId, actor }) => {
    // Where the email's link lands after Clerk has checked it: our own sign-up
    // page on this deployment, chosen only from addresses the deployment knows
    // are its own (never from what the browser sent), as checkout does for Stripe.
    const origin = pickTrustedOrigin((await headers()).get("host"), process.env);
    return inviteSomeone({ clinicId, email, role, actor, acceptUrl: origin ? `${origin}/sign-up` : null });
  });
}

/** Send an open invitation again, keeping its seat (resendInvitation() in lib/seat-changes.ts). Admins of open clinics only, like every action here. */
export async function resendInvitationAction(invitationId: unknown): Promise<ActionResult> {
  return run(async ({ clinicId, actor }) => {
    // The same landing as a first invitation: our own sign-up page, from addresses the deployment knows are its own.
    const origin = pickTrustedOrigin((await headers()).get("host"), process.env);
    return resendInvitation({ clinicId, invitationId, actor, acceptUrl: origin ? `${origin}/sign-up` : null });
  });
}

export async function revokeInvitationAction(invitationId: unknown): Promise<ActionResult> {
  return run(({ clinicId, actor }) => revokeInvitation({ clinicId, invitationId, actor }));
}

export async function setAdminAction(userId: unknown, on: unknown): Promise<ActionResult> {
  if (on !== true && on !== false) return { error: "Choose Member or Member with admin." };
  return run(({ clinicId, actor }) => setAdmin({ clinicId, targetUserId: userId, admin: on, actor }));
}

export async function removePersonAction(userId: unknown): Promise<ActionResult> {
  // The one People action that works while the clinic is closed (see the top of this file).
  return run(({ clinicId, actor }) => removePerson({ clinicId, targetUserId: userId, actor }), { evenIfClosed: true });
}

/** An admin takes someone's seat away; they stay in the clinic (takeSeatAway() in lib/seat-changes.ts). */
export async function takeSeatAwayAction(userId: unknown): Promise<ActionResult> {
  const result = await run(({ clinicId, actor }) => takeSeatAway({ clinicId, targetUserId: userId, actor }));
  // The library pages check the seat on every request; this only makes sure no cached page is shown.
  if (!result.error) revalidatePath("/library", "layout");
  return result;
}

export async function giveSeatAction(userId: unknown): Promise<ActionResult> {
  return run(({ clinicId, actor }) => giveSeat({ clinicId, targetUserId: userId, actor }));
}

/**
 * "Take a seat" for the signed-in admin themselves, from the library's
 * no-seat page (an account owner who holds none sees it there when a seat is
 * free). Nothing comes from the browser: the person is the signed-in admin,
 * and giveSeat() does the same checks as Give a seat on People (a seat only
 * when one is free, under the clinic's lock, logged).
 */
export async function takeMySeatAction(): Promise<ActionResult> {
  const result = await run(({ clinicId, actor }) => giveSeat({ clinicId, targetUserId: actor.userId, actor }));
  // The library pages draw Send from the seat, so they are redrawn too.
  if (!result.error) revalidatePath("/library", "layout");
  return result;
}

/** `choice` is the editor's name, credential and typed credential. The server checks it and builds the words (lib/sender-name.ts). */
export async function setPatientNameAction(userId: unknown, choice: unknown): Promise<ActionResult> {
  return run(({ clinicId, actor }) => setPatientName({ clinicId, targetUserId: userId, choice, actor }));
}

export async function handOffOwnerAction(userId: unknown): Promise<ActionResult> {
  return run(({ clinicId, actor }) => handOffOwner({ clinicId, toUserId: userId, actor }));
}
