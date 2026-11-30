"use server";

import { revalidatePath } from "next/cache";
import { ADMIN_CHECK_UNREACHABLE, confirmAdminWithClerk, getCurrentClinicId } from "@/lib/clinic";
import { createQrCode, getLiveQrCodeSender, renameQrCode, replaceQrCode, retireQrCode } from "@/lib/db/qr-codes";
import { readQrLabel } from "@/lib/qr-label";
import { createShare, SenderRefusedError, ShareRefusedError } from "@/lib/db/shares";
import { errorKind } from "@/lib/error-kind";
import { ShareTermsError } from "@/lib/expiry";
import { isClinicAdmin } from "@/lib/roles";
import { resolveSender } from "@/lib/senders";
import type { ActionResult } from "../people/actions";

/**
 * The Server Action behind the Create link button on the Shared links page
 * (/admin/links).
 *
 * A Server Action is a function that runs on the server but can be called
 * from a button in the browser, so the database work stays on the server
 * (rule 1) while the page stays simple.
 *
 * For admins only (org:admin, see lib/roles.ts) and only for a clinic that
 * is open. Both are checked on the server, first thing: a member who somehow
 * presses the button gets a message, not a link.
 *
 * The browser sends two things: which video, and which surgeon the link is
 * from. Neither is taken on trust. The clinic comes from the signed-in
 * admin's organization, never from the browser. The surgeon is checked with
 * Clerk to be in THIS clinic (resolveSender), and createShare() then checks,
 * in the same transaction that writes the link, that they hold a seat here
 * right now and that the video is one this clinic may share.
 *
 * WHEN SOMETHING GOES WRONG the admin gets a plain sentence and can press
 * again. Refusals that are already written for a person (not on the plan,
 * not published, no seat, a link setting out of range) are shown as they
 * are; anything else goes to the server log, never to the screen.
 */

/** Shown when the request came from someone who is not an admin of an open clinic. */
const NOT_ALLOWED_MESSAGE = "Only your clinic's office admins can do this, and only while the clinic is on a plan.";

/** Shown when the link could not be made for a reason the admin cannot do anything about. */
const COULD_NOT_MAKE_LINK = "The link could not be made just now. Nothing was sent to anyone. Try again in a moment.";

/** What the Create link button gets back: the new link's code and who it is from, or a sentence to show. */
export type CreateLinkResult = { ok: true; code: string; senderName: string | null } | { ok: false; error: string };

/**
 * Make one new link for one video, from one surgeon. Pressing the button
 * again makes another link: every press is a new link, and closing the menu
 * that shows it does not delete it (an unused link stops on its own).
 */
export async function createLinkAction(videoId: unknown, senderUserId: unknown): Promise<CreateLinkResult> {
  try {
    if (!(await isClinicAdmin())) return { ok: false, error: NOT_ALLOWED_MESSAGE };
    // Null means signed out or a clinic that is not open.
    const clinicId = await getCurrentClinicId();
    if (!clinicId) return { ok: false, error: NOT_ALLOWED_MESSAGE };

    if (typeof videoId !== "string" || !videoId.trim()) return { ok: false, error: "No video was selected." };

    const sender = await resolveSender(clinicId, senderUserId);
    if (!sender.ok) return { ok: false, error: sender.message };

    const share = await createShare(clinicId, videoId.trim(), { sender: sender.sender });
    // The overview counts links and lists the newest ones.
    revalidatePath("/admin");
    return { ok: true, code: share.code, senderName: share.senderName };
  } catch (error) {
    // createShare said no: the video is not on the clinic's plan, is a
    // placeholder this clinic is not shown, is unpublished or gone, or the
    // surgeon holds no seat here right now. Each message is written for the
    // person at the desk, so it is shown as it is.
    if (error instanceof ShareRefusedError || error instanceof SenderRefusedError || error instanceof ShareTermsError) {
      return { ok: false, error: error.message };
    }
    // Anything else is ours to read. Only the kind of error is logged: no link, no id.
    console.error("Making a share link from Shared links failed", error instanceof Error ? error.name : "unknown error");
    return { ok: false, error: COULD_NOT_MAKE_LINK };
  }
}

// ---------------------------------------------------------------------------
// Printed QR codes (see the top of lib/qr-code.ts). The same gate as Create
// link: an office admin of an open clinic, checked here on the server. The
// clinic comes from the signed-in admin, never from the browser; a code's id
// sent by the browser is looked up within that clinic only, so another
// clinic's code is never found. The admin's name for the clinic log comes
// from Clerk.
// ---------------------------------------------------------------------------

/**
 * What the "Make printed code" button gets back: the live code for that
 * procedure and surgeon (made now, or already there) with its name as it now
 * stands, or a sentence to show.
 */
export type QrCodeResult = { ok: true; id: string; created: boolean; label: string | null } | { ok: false; error: string };

/** Shown when a printed-code change failed for a reason the admin cannot do anything about. */
const COULD_NOT_CHANGE_CODE = "That could not be done just now. Nothing was changed. Try again in a moment.";

/**
 * Make the printed code for one procedure from one surgeon, or hand back the
 * one that is already live for them (one per procedure per surgeon). Pressing
 * twice, or two admins at once, ends with one code.
 *
 * `label` is the optional name for where the code goes (lib/qr-label.ts),
 * checked here on the server before anything else is asked; empty means no
 * name. If the pair already has a code, a typed name is given to it, and an
 * empty box leaves its name as it was.
 */
export async function createQrCodeAction(videoId: unknown, senderUserId: unknown, label?: unknown): Promise<QrCodeResult> {
  try {
    if (!(await isClinicAdmin())) return { ok: false, error: NOT_ALLOWED_MESSAGE };
    const clinicId = await getCurrentClinicId();
    if (!clinicId) return { ok: false, error: NOT_ALLOWED_MESSAGE };
    if (typeof videoId !== "string" || !videoId.trim()) return { ok: false, error: "No video was selected." };
    const name = readQrLabel(label);
    if ("error" in name) return { ok: false, error: name.error };

    // A printed code never runs out, so ask Clerk itself that this person is still an admin here
    // (the session token can be a minute old), as Retire and Replace do. Its answer carries the
    // name for the log. Create link does NOT ask: a link runs out on its own, and it stays quick.
    const live = await confirmAdminWithClerk(clinicId);
    if (!live.ok) return { ok: false, error: live.reason === "unreachable" ? ADMIN_CHECK_UNREACHABLE : NOT_ALLOWED_MESSAGE };

    const sender = await resolveSender(clinicId, senderUserId);
    if (!sender.ok) return { ok: false, error: sender.message };

    const made = await createQrCode(clinicId, videoId.trim(), sender.sender, live.name, { label: name.label });
    revalidatePath("/admin/links");
    revalidatePath("/admin");
    return { ok: true, id: made.id, created: made.created, label: made.label };
  } catch (error) {
    if (error instanceof ShareRefusedError || error instanceof SenderRefusedError) return { ok: false, error: error.message };
    console.error("Making a printed QR code failed", errorKind(error));
    return { ok: false, error: COULD_NOT_CHANGE_CODE };
  }
}

/**
 * Change or clear the office's name for one of this clinic's live printed
 * codes, from the code's detail on Shared links. The name is checked here
 * (lib/qr-label.ts); the code is looked up within the signed-in admin's
 * clinic only, and a retired code keeps its name. The same name twice
 * changes nothing. Clerk is asked live that this person is still an admin,
 * as for the other printed-code actions, and its answer carries the name for
 * the clinic log.
 */
export async function renameQrCodeAction(qrCodeId: unknown, label: unknown): Promise<ActionResult> {
  try {
    if (!(await isClinicAdmin())) return { error: NOT_ALLOWED_MESSAGE };
    const clinicId = await getCurrentClinicId();
    if (!clinicId) return { error: NOT_ALLOWED_MESSAGE };
    if (typeof qrCodeId !== "string" || !qrCodeId) return { error: "We couldn't find that printed code for your clinic." };
    const name = readQrLabel(label);
    if ("error" in name) return { error: name.error };

    const live = await confirmAdminWithClerk(clinicId);
    if (!live.ok) return { error: live.reason === "unreachable" ? ADMIN_CHECK_UNREACHABLE : NOT_ALLOWED_MESSAGE };
    const outcome = await renameQrCode(clinicId, qrCodeId, name.label, live.name);
    if (outcome.ok) {
      revalidatePath("/admin/links");
      revalidatePath("/admin");
    }
    return outcome.ok ? { message: outcome.message } : { error: outcome.message };
  } catch (error) {
    console.error("Renaming a printed QR code failed", errorKind(error));
    return { error: COULD_NOT_CHANGE_CODE };
  }
}

/** Retire one of this clinic's printed codes: every printed copy stops handing out links. Links it already handed out keep working. */
export async function retireQrCodeAction(qrCodeId: unknown): Promise<ActionResult> {
  try {
    if (!(await isClinicAdmin())) return { error: NOT_ALLOWED_MESSAGE };
    const clinicId = await getCurrentClinicId();
    if (!clinicId) return { error: NOT_ALLOWED_MESSAGE };
    if (typeof qrCodeId !== "string" || !qrCodeId) return { error: "We couldn't find that printed code for your clinic." };

    // Retiring cannot be undone, so ask Clerk itself that this person is still an admin here (the
    // session token can be a minute old). Its answer carries the name for the log.
    const live = await confirmAdminWithClerk(clinicId);
    if (!live.ok) return { error: live.reason === "unreachable" ? ADMIN_CHECK_UNREACHABLE : NOT_ALLOWED_MESSAGE };
    const outcome = await retireQrCode(clinicId, qrCodeId, live.name);
    if (outcome.ok) revalidatePath("/admin/links");
    return outcome.ok ? { message: outcome.message } : { error: outcome.message };
  } catch (error) {
    console.error("Retiring a printed QR code failed", errorKind(error));
    return { error: COULD_NOT_CHANGE_CODE };
  }
}

/**
 * Replace one of this clinic's printed codes with a new one for the same
 * procedure and the same surgeon, in one step: the old code stops, the new
 * one has to be printed. The surgeon is the old code's, never one sent by the
 * browser, and must still be in the clinic and hold a seat; otherwise nothing
 * changes and the admin is told to retire it and make a new one from someone
 * who does.
 */
export async function replaceQrCodeAction(qrCodeId: unknown): Promise<ActionResult> {
  try {
    if (!(await isClinicAdmin())) return { error: NOT_ALLOWED_MESSAGE };
    const clinicId = await getCurrentClinicId();
    if (!clinicId) return { error: NOT_ALLOWED_MESSAGE };
    const notFound = { error: "We couldn't find that printed code for your clinic, or it was already retired." };
    if (typeof qrCodeId !== "string" || !qrCodeId) return notFound;
    // As for Retire: a live check with Clerk first. Its answer carries the name for the log.
    const live = await confirmAdminWithClerk(clinicId);
    if (!live.ok) return { error: live.reason === "unreachable" ? ADMIN_CHECK_UNREACHABLE : NOT_ALLOWED_MESSAGE };

    const senderUserId = await getLiveQrCodeSender(clinicId, qrCodeId);
    if (!senderUserId) return notFound;
    const sender = await resolveSender(clinicId, senderUserId);
    if (!sender.ok) return { error: `${sender.message} The old code was left as it was.` };

    const outcome = await replaceQrCode(clinicId, qrCodeId, sender.sender, live.name);
    if (outcome.ok) revalidatePath("/admin/links");
    return outcome.ok ? { message: outcome.message } : { error: outcome.message };
  } catch (error) {
    console.error("Replacing a printed QR code failed", errorKind(error));
    return { error: COULD_NOT_CHANGE_CODE };
  }
}
