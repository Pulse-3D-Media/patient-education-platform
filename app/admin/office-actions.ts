"use server";

import { revalidatePath } from "next/cache";
import { ADMIN_CHECK_UNREACHABLE, confirmAdminWithClerk, getCurrentClinicId } from "@/lib/clinic";
import { dismissOfficeRequest, getOpenOfficeRequester, makeLinkFromOfficeRequest } from "@/lib/db/office-requests";
import { SenderRefusedError, ShareRefusedError } from "@/lib/db/shares";
import { errorKind } from "@/lib/error-kind";
import { ShareTermsError } from "@/lib/expiry";
import { isClinicAdmin } from "@/lib/roles";
import { resolveSender } from "@/lib/senders";

/**
 * The two Server Actions behind a surgeon's "please send this" request on
 * the overview (/admin): Make the link, and Dismiss.
 *
 * The same gate as Create link on Shared links: an office admin
 * (isClinicAdmin) of an open clinic (getCurrentClinicId is null for a
 * closed one), both checked here on the server. The clinic comes from the
 * session; the browser sends only the request's id, which is looked up
 * within that clinic only, so another clinic's request is never found.
 *
 * The link is FROM THE SURGEON WHO ASKED, never someone the browser names:
 * the request's own requester, checked with Clerk to still be in this
 * clinic (resolveSender), and by createShare to hold a seat right now. When
 * they no longer do, or the video is no longer on the plan, nothing is made,
 * the admin reads why, and the request stays so it can be dismissed.
 */

const NOT_ALLOWED = "Only your clinic's office admins can do this, and only while the clinic is on a plan.";
const GONE = "This request is no longer waiting. Someone in your office may have just made the link or dismissed it.";
const COULD_NOT = "That could not be done just now. Nothing was changed. Try again in a moment.";

export type MakeOfficeLinkResult =
  | { ok: true; code: string; senderName: string | null; title: string; isPlaceholder: boolean }
  | { ok: false; error: string };

/** Make the patient link a surgeon asked for, and close the request with it. */
export async function makeOfficeLinkAction(requestId: unknown): Promise<MakeOfficeLinkResult> {
  try {
    if (!(await isClinicAdmin())) return { ok: false, error: NOT_ALLOWED };
    const clinicId = await getCurrentClinicId();
    if (!clinicId) return { ok: false, error: NOT_ALLOWED };
    if (typeof requestId !== "string" || !requestId || requestId.length > 64) return { ok: false, error: GONE };

    const requester = await getOpenOfficeRequester(clinicId, requestId);
    if (!requester) return { ok: false, error: GONE };
    const sender = await resolveSender(clinicId, requester);
    if (!sender.ok) return { ok: false, error: `${sender.message} You can dismiss this request.` };

    const made = await makeLinkFromOfficeRequest(clinicId, requestId, sender.sender);
    if (!made.ok) return { ok: false, error: GONE };
    revalidatePath("/admin");
    return { ok: true, code: made.code, senderName: made.senderName, title: made.videoTitle, isPlaceholder: made.isPlaceholder };
  } catch (error) {
    if (error instanceof ShareRefusedError || error instanceof SenderRefusedError || error instanceof ShareTermsError) {
      return { ok: false, error: `${error.message} You can dismiss this request.` };
    }
    console.error("Making a link from an office request failed", errorKind(error));
    return { ok: false, error: COULD_NOT };
  }
}

export type DismissOfficeResult = { ok: true } | { ok: false; error: string };

/** Close a request without a link. One already closed is answered with the same sentence as Make the link. */
export async function dismissOfficeRequestAction(requestId: unknown): Promise<DismissOfficeResult> {
  try {
    if (!(await isClinicAdmin())) return { ok: false, error: NOT_ALLOWED };
    const clinicId = await getCurrentClinicId();
    if (!clinicId) return { ok: false, error: NOT_ALLOWED };
    if (typeof requestId !== "string" || !requestId || requestId.length > 64) return { ok: false, error: GONE };
    // Clerk is asked live (Van, 2026-12-17, audit item 10): a request dismissed is a surgeon's ask that nobody acts
    // on, so an admin demoted or removed within the session token's minute must not be able to do it.
    const live = await confirmAdminWithClerk(clinicId);
    if (!live.ok) return { ok: false, error: live.reason === "unreachable" ? ADMIN_CHECK_UNREACHABLE : NOT_ALLOWED };
    const closed = await dismissOfficeRequest(clinicId, requestId);
    revalidatePath("/admin");
    // Already closed (another admin made the link or dismissed it a moment ago): nothing changed here, so say so.
    return closed ? { ok: true } : { ok: false, error: GONE };
  } catch (error) {
    console.error("Dismissing an office request failed", errorKind(error));
    return { ok: false, error: COULD_NOT };
  }
}
