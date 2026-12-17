"use server";

import { PracticeType, type StaffAccess } from "@prisma/client";
import type { Category } from "@/lib/categories";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { retryBillingEvent } from "@/lib/billing-events";
import { MAX_GRACE_DAYS, MIN_GRACE_DAYS } from "@/lib/billing-state";
import { chaptersKey, checkChapters, parseChapterLines, readStoredChapters, type Chapter } from "@/lib/chapters";
import { isKnownCategory, readCategoryDetails, readNewCategory, unknownCategories, type CategoryDetails } from "@/lib/categories";
import { CategoryDetailsError, addCategory, deleteUnusedCategory, getCategoryList, saveCategoryConfig } from "@/lib/db/category-config";
import { readBrandingForm, readLogoField } from "@/lib/branding-form";
import {
  PlanSeatsRefusedError,
  getClinicForPulse,
  setClinicManagedByPulse,
  includeInFullLibraries,
  SetupIncompleteError,
  openClinicAfterSetup,
  setClinicPlan,
  setClinicPracticeType,
  setClinicStatusByStaff,
  updateClinicBranding,
  updateClinicDetails,
} from "@/lib/db/clinics";
import { resetVanishedStripeRecord } from "@/lib/db/billing";
import { addClinicNote } from "@/lib/db/notes";
import { PricingError, activatePricingVersion, createPricingVersion } from "@/lib/db/pricing";
import { saveSettingsAndCompare, type Settings } from "@/lib/db/settings";
import { VideoSaveRefusedError, countWorkingLinksForVideo, createVideo, getVideoForPulse, updateVideoKeepingOthers, type KeepAsItIs, type VideoInput } from "@/lib/db/videos";
import { settingsChangeWords } from "@/lib/settings-warnings";
import { readShownVideoValues } from "@/lib/video-form-guard";
import { errorKind } from "@/lib/error-kind";
import { isValidRenewalCount, MAX_LINK_DAYS, MAX_RENEWALS, MIN_LINK_DAYS, MIN_RENEWALS } from "@/lib/expiry";
import { parseDuration } from "@/lib/format";
import { MuxApiError, checkPlaybackId } from "@/lib/mux";
import { cancelUpload, checkUpload, dismissFailure, startUpload, type ReconcileOutcome, type StartUploadResult } from "@/lib/mux-uploads";
import { requestCaptions } from "@/lib/mux-captions";
import { NOTE_MAX_LENGTH, cleanNote } from "@/lib/note-form";
import { renameClerkOrganization } from "@/lib/organization";
import { isPlaybackIdShape } from "@/lib/playback-source";
import { validatePricingConfig, type FieldError } from "@/lib/pricing";
import { requirePulseStaff } from "@/lib/pulse";
import { startClinicFromPulse } from "@/lib/new-clinic";
import { checkStripeIds } from "@/lib/stripe";
import { qrDailyProblem } from "@/lib/qr-code";
import { inviteOwnerByStaff, ownerInvitationOpen, revokeInvitationByStaff, setOwnerByStaff } from "@/lib/seat-changes";
import { pickTrustedOrigin } from "@/lib/trusted-origin";
import { MAX_VIDEO_SECONDS, hasPlayableSource } from "@/lib/video";
import { isAllowedPictureUrl, pictureHostRefusal } from "@/lib/picture-hosts";
import { parseLogoUrl } from "@/lib/branding";

/**
 * Server Actions for the Pulse 3D master dashboard.
 *
 * Every action starts with requirePulseStaff(): anyone who is not Pulse
 * staff gets not-found, exactly as the pages do, before a single value is
 * read. The check is on the server; nothing sent from the browser is
 * trusted, including the clinic id, which is looked up before it is used.
 *
 * Each form action returns a small state object: { ok } with a line to show
 * on success, or { error } with what to fix. The forms show it under the
 * button.
 */

/** What a form gets back after it is submitted. `videoId` comes back only from the add-video form when a file is waiting to be uploaded (see saveVideoAction). */
export type FormState = { ok?: string; error?: string; videoId?: string } | null;

/**
 * What staff may set by hand, as the Status form sends it. OPEN, PAUSED and
 * CANCELED are hand settings that win over billing; FOLLOW removes the hand
 * setting so the clinic's access follows its billing again. Pending and
 * Past due are never set by hand: they are what the rules work out.
 */
const STAFF_CHOICES: Record<string, StaffAccess | null> = { OPEN: "OPEN", PAUSED: "PAUSED", CANCELED: "CANCELED", FOLLOW: null };

/** Said wherever staff close or take over a clinic whose card may still be charged. Hiding billing stops nothing in Stripe. */
const STILL_CHARGING =
  " This clinic has a card subscription in Stripe, and this did not cancel it: the card keeps being charged until the subscription is cancelled in Stripe.";


/** The longest a notice or reason may be. Keeps the admin banner one line or two. */
const SHORT_TEXT_LIMIT = 300;

/** The longest a clinic's name may be. It goes on every staff screen, the patient page and the video's mark. */
const CLINIC_NAME_LIMIT = 120;

/** The clinic id from a form, checked to exist. Null means the form was tampered with or the clinic is gone. */
async function clinicFromForm(formData: FormData) {
  const clinicId = String(formData.get("clinicId") ?? "").trim();
  if (!clinicId) return null;
  const clinic = await getClinicForPulse(clinicId);
  // A deleted clinic counts as gone for every form here (lib/clinic-deletion.ts): nothing can change it or add to its Notes.
  return clinic && !clinic.deletedAt ? clinic : null;
}

/** Tell Next.js this clinic's page and the clinics table have changed. */
function refreshClinic(clinicId: string) {
  revalidatePath(`/pulse/clinics/${clinicId}`);
  revalidatePath("/pulse");
}

/**
 * Tell Next.js that what a clinic's own screens look like has changed. The
 * library's frame is a layout, which the browser otherwise keeps between
 * pages, so it is named as one. The patient page is always drawn fresh and
 * needs no telling.
 */
function refreshClinicScreens() {
  revalidatePath("/library", "layout");
  revalidatePath("/admin", "layout");
}

/** A whole number from a form field, or null when it is not one. */
function wholeNumber(value: FormDataEntryValue | null): number | null {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) return null;
  return Number(text);
}

/** Set a clinic's status by hand, with a required reason. */
export async function setStatusAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const clinic = await clinicFromForm(formData);
  if (!clinic) return { error: "That clinic no longer exists." };

  const choice = String(formData.get("status") ?? "");
  if (!Object.hasOwn(STAFF_CHOICES, choice)) return { error: "Choose Open, Paused, Canceled or Follow billing." };
  const staffAccess = STAFF_CHOICES[choice];

  const reason = String(formData.get("reason") ?? "").trim();
  if (!reason) return { error: "Say why, in a few words. It is kept with the change." };
  if (reason.length > SHORT_TEXT_LIMIT) return { error: `Keep the reason under ${SHORT_TEXT_LIMIT} characters.` };

  const change = await setClinicStatusByStaff(clinic.id, staffAccess, reason, staff.name);
  refreshClinic(clinic.id);
  refreshClinicScreens();
  const now = change.clinic.status.toLowerCase().replace("_", " ");
  const said = staffAccess ? `Set by hand. The clinic's status is now ${now}.` : `Hand setting removed. The clinic follows billing; its status is now ${now}.`;
  return { ok: said + (change.stillCharging ? STILL_CHARGING : "") };
}

/** Record what kind of practice a clinic is. A hospital is always Enterprise and is never offered card checkout. */
export async function setPracticeTypeAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const clinic = await clinicFromForm(formData);
  if (!clinic) return { error: "That clinic no longer exists." };

  const value = String(formData.get("practiceType") ?? "");
  if (!(Object.values(PracticeType) as string[]).includes(value)) return { error: "Choose one of the three." };

  const { logged } = await setClinicPracticeType(clinic.id, value as PracticeType, staff.name);
  if (!logged) return { ok: NOTHING_CHANGED };
  refreshClinic(clinic.id);
  return { ok: "Practice type saved." };
}

/**
 * Try a billing notification again, from /pulse/billing. It asks Stripe
 * where the subscription stands now and applies that, exactly as a fresh
 * delivery from Stripe would. Safe to press twice: a notification that is
 * already finished is left alone.
 */
export async function retryBillingEventAction(_previous: FormState, formData: FormData): Promise<FormState> {
  await requirePulseStaff();

  const id = String(formData.get("eventId") ?? "").trim();
  if (!id) return { error: "That notification no longer exists." };

  try {
    const result = await retryBillingEvent(id);
    revalidatePath("/pulse/billing");
    if (!result) return { error: "That notification no longer exists." };
    if (result.status === "duplicate") return { ok: "Already finished. Nothing more to do." };
    return { ok: result.outcome || "Done." };
  } catch {
    // The kind of failure is on the row and in the server log (lib/billing-events.ts).
    revalidatePath("/pulse/billing");
    return { error: "It failed again. The kind of error is shown on the row. Stripe or the database may be unreachable; try later." };
  }
}

/**
 * Reset billing on a clinic whose subscription Stripe no longer has (audit
 * finding E3): clears the Stripe ids so the clinic can choose a plan again.
 * Pulse staff only. Refused while Stripe still knows a live subscription for
 * the clinic, and unless the staff member ticked that they checked Stripe.
 * Changes nothing in Stripe. See resetVanishedStripeRecord in lib/db/billing.ts.
 */
export async function resetBillingAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const clinic = await clinicFromForm(formData);
  if (!clinic) return { error: "That clinic no longer exists." };
  if (formData.get("checkedStripe") !== "yes") return { error: "Tick the box to say you have checked Stripe first." };

  try {
    const result = await resetVanishedStripeRecord(clinic.id, { staffName: staff.name, checkStripe: (ids) => checkStripeIds(ids) });
    if (!result.ok) return { error: result.message };
    refreshClinic(clinic.id);
    revalidatePath("/pulse/billing");
    return { ok: result.message };
  } catch (error) {
    console.error(`Pulse: billing reset failed (${errorKind(error)}).`);
    return { error: "Stripe could not be asked just now, so nothing was reset. Try again in a minute." };
  }
}

/** What a form hears when it was saved with the same values it already had. */
const NOTHING_CHANGED = "Nothing changed, so nothing was saved.";

/** Set which categories a clinic has and how many seats it pays for. */
export async function setPlanAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const clinic = await clinicFromForm(formData);
  if (!clinic) return { error: "That clinic no longer exists." };

  const chosen = formData.getAll("categories").map(String);
  const unknown = unknownCategories(await getCategoryList(), chosen);
  if (unknown.length > 0) return { error: "One of the categories is not one we have." };

  const seats = wholeNumber(formData.get("surgeonSeats"));
  if (seats === null) return { error: "Seats must be a whole number, 0 or more." };

  // Fewer seats than are in use is refused unless this box was ticked. It is
  // an explicit, logged override, never a default: nobody is relabelled and
  // no charge is changed, but the clinic is then over its plan.
  const allowFewerSeatsThanInUse = formData.get("allowFewerSeats") === "on";

  let logged: string | null;
  try {
    ({ logged } = await setClinicPlan(clinic.id, chosen as Category[], seats, staff.name, { allowFewerSeatsThanInUse }));
  } catch (error) {
    if (error instanceof PlanSeatsRefusedError) return { error: error.message };
    throw error;
  }
  if (!logged) return { ok: NOTHING_CHANGED };
  refreshClinic(clinic.id);
  const saved = `Plan saved: ${chosen.length} ${chosen.length === 1 ? "category" : "categories"}, ${seats} ${seats === 1 ? "seat" : "seats"}.`;
  return { ok: logged.includes("more than the") ? `${saved} This clinic now has more surgeons holding a seat than its plan pays for; see the People tab.` : saved };
}

/** Turn "managed by Pulse" on or off for a clinic. */
export async function setManagedAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const clinic = await clinicFromForm(formData);
  if (!clinic) return { error: "That clinic no longer exists." };

  // An unticked checkbox sends nothing; a ticked one sends "on".
  const managed = formData.get("managedByPulse") === "on";
  const { logged, stillCharging } = await setClinicManagedByPulse(clinic.id, managed, staff.name);
  if (!logged) return { ok: NOTHING_CHANGED };
  refreshClinic(clinic.id);
  refreshClinicScreens();
  return { ok: (managed ? "This clinic is now managed by Pulse." : "This clinic now manages itself.") + (stillCharging ? STILL_CHARGING : "") };
}

/**
 * Make one current member of a clinic its account owner: the backup for an
 * owner who left without handing over, or a clinic made before owners
 * existed. lib/seat-changes.ts checks with Clerk that the person is in THIS
 * clinic, makes them an admin if they are not one, and logs it under the
 * staff member's name. Seats are not changed.
 */
export async function setOwnerAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const clinic = await clinicFromForm(formData);
  if (!clinic) return { error: "That clinic no longer exists." };

  const userId = String(formData.get("ownerUserId") ?? "").trim();
  if (!userId) return { error: "Choose a person." };

  try {
    const outcome = await setOwnerByStaff({ clinicId: clinic.id, toUserId: userId, staffName: staff.name });
    if (!outcome.ok) return { error: outcome.message };
    refreshClinic(clinic.id);
    return { ok: outcome.message ?? "Saved." };
  } catch (error) {
    console.error("Pulse: the account owner could not be set", error instanceof Error ? error.name : "unknown error");
    return { error: "That could not be saved just now. Nothing was changed. Try again in a moment." };
  }
}

/**
 * The guided set-up's owner step: invite the person who will run the clinic's
 * account, with admin, holding a seat. lib/seat-changes.ts holds the seat
 * first and is refused, with nothing sent, when the plan has no free seat (so
 * the plan comes first). Pressed twice, the second finds the open invitation
 * and sends nothing. Whoever accepts it becomes the account owner by themselves (adoptInvitedOwner in lib/seat-changes.ts).
 */
export async function inviteOwnerAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const clinic = await clinicFromForm(formData);
  if (!clinic) return { error: "That clinic no longer exists." };
  if (!clinic.clerkOrgId) return { error: "This clinic has no Clerk organization yet, so nobody can be invited to it." };

  try {
    const origin = pickTrustedOrigin((await headers()).get("host"), process.env);
    const outcome = await inviteOwnerByStaff({ clinicId: clinic.id, email: formData.get("email"), staffName: staff.name, acceptUrl: origin ? `${origin}/sign-up` : null });
    refreshClinic(clinic.id);
    return outcome.ok ? { ok: `${outcome.message ?? "Invitation sent."} They become the account owner when they accept, if the clinic still has none.` } : { error: outcome.message };
  } catch (error) {
    console.error(`Pulse: the owner invitation failed (${errorKind(error)}).`);
    return { error: "We could not confirm the invitation went out. Reload this page: if it is not listed, send it again." };
  }
}

/** The guided set-up's owner step: revoke the open owner invitation (sent to the wrong address, say), freeing its seat. */
export async function revokeOwnerInvitationAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const clinic = await clinicFromForm(formData);
  if (!clinic) return { error: "That clinic no longer exists." };

  const outcome = await revokeInvitationByStaff({ clinicId: clinic.id, invitationId: formData.get("invitationId"), staffName: staff.name });
  refreshClinic(clinic.id);
  return outcome.ok ? { ok: outcome.message ?? "Invitation revoked." } : { error: outcome.message };
}

/**
 * The guided set-up's last step: open the clinic. The plan, managed by Pulse
 * and an account owner (or an invitation with admin) are checked again on the
 * server, under the clinic's lock (openClinicAfterSetup), whatever the page
 * showed. Pressed twice, the second writes nothing.
 */
export async function openAfterSetupAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const clinic = await clinicFromForm(formData);
  if (!clinic) return { error: "That clinic no longer exists." };

  // Clerk is asked only when there is no owner on record, and before the lock: a call to Clerk cannot be part of a transaction.
  const ownerInvited = clinic.ownerClerkUserId ? null : await ownerInvitationOpen(clinic.id);
  try {
    const change = await openClinicAfterSetup(clinic.id, ownerInvited, staff.name);
    refreshClinic(clinic.id);
    refreshClinicScreens();
    if (!change.logged) return { ok: "Already open. Nothing more to do." };
    return { ok: "The clinic is open. Its people can use the library once they hold a seat." };
  } catch (error) {
    if (error instanceof SetupIncompleteError) {
      return { error: ownerInvited === null && !clinic.ownerClerkUserId ? `${error.message} Clerk could not be asked about invitations just now; try again in a moment.` : error.message };
    }
    throw error;
  }
}

/** Save a clinic's name, notice, placeholder setting and view-days override. (Its logo and phone are branding: see saveBrandingAction.) */
export async function saveDetailsAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const clinic = await clinicFromForm(formData);
  if (!clinic) return { error: "That clinic no longer exists." };

  const name = String(formData.get("name") ?? "").trim();
  if (!name) return { error: "The clinic needs a name." };
  if (name.length > CLINIC_NAME_LIMIT) return { error: `Keep the clinic's name under ${CLINIC_NAME_LIMIT} characters.` };

  const notice = String(formData.get("noticeText") ?? "").trim();
  if (notice.length > SHORT_TEXT_LIMIT) return { error: `Keep the notice under ${SHORT_TEXT_LIMIT} characters.` };

  const overrideText = String(formData.get("viewDaysOverride") ?? "").trim();
  let viewDaysOverride: number | null = null;
  if (overrideText) {
    viewDaysOverride = wholeNumber(overrideText);
    if (viewDaysOverride === null || viewDaysOverride < MIN_LINK_DAYS || viewDaysOverride > MAX_LINK_DAYS) {
      return { error: `View days must be a whole number from ${MIN_LINK_DAYS} to ${MAX_LINK_DAYS}, or left empty to use the platform setting.` };
    }
  }

  // The name is copied from the Clerk organization on every sign-in, so a
  // renamed clinic has to be renamed there too or it would change back.
  if (clinic.clerkOrgId && name !== clinic.name) {
    try {
      await renameClerkOrganization(clinic.clerkOrgId, name);
    } catch {
      return { error: "Could not rename the clinic in Clerk, so nothing was saved. Try again in a moment." };
    }
  }

  const { logged } = await updateClinicDetails(
    clinic.id,
    {
      name,
      noticeText: notice || null,
      showPlaceholders: formData.get("showPlaceholders") === "on",
      viewDaysOverride,
    },
    staff.name,
  );
  if (!logged) return { ok: NOTHING_CHANGED };
  refreshClinic(clinic.id);
  return { ok: "Details saved." };
}

/**
 * Save a clinic's branding from the Branding tab: its logo address, phone,
 * brand colour and font. The clinic's own admin can change the last three
 * too (app/admin/branding); both saves go through updateClinicBranding, so
 * both are logged and the last one wins. Only this one can set a logo
 * address, because a Pulse-set logo is an address Pulse staff have looked at
 * and approved; a clinic's own logo is the one its admin uploads on the
 * clinic's Branding page, which goes to its Clerk organization.
 */
export async function saveBrandingAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const clinic = await clinicFromForm(formData);
  if (!clinic) return { error: "That clinic no longer exists." };

  const checked = readBrandingForm(formData);
  if ("error" in checked) return checked;
  const logo = readLogoField(formData, parseLogoUrl(clinic.logoUrl));
  if ("error" in logo) return logo;

  const { logged } = await updateClinicBranding(clinic.id, { ...checked.values, logoUrl: logo.logoUrl }, staff.name);
  if (!logged) return { ok: NOTHING_CHANGED };
  refreshClinic(clinic.id);
  refreshClinicScreens();
  return { ok: "Branding saved. The clinic and its patients see it from their next page load." };
}

/** Add one entry to a clinic's log, under the signed-in staff member's name. */
export async function addNoteAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const clinic = await clinicFromForm(formData);
  if (!clinic) return { error: "That clinic no longer exists." };

  // Measured the way the box counts it: a line break is one character (see cleanNote).
  const body = cleanNote(String(formData.get("body") ?? ""));
  if (!body) return { error: "Type the note first." };
  if (body.length > NOTE_MAX_LENGTH) return { error: `Keep a note to ${NOTE_MAX_LENGTH} characters or fewer.` };

  await addClinicNote(clinic.id, { kind: "STAFF", body, authorName: staff.name });
  revalidatePath(`/pulse/clinics/${clinic.id}`);
  return { ok: "Note added." };
}

/** The two settings that become link deadlines. They may not exceed a year (MAX_LINK_DAYS), the limit the clinic override already has. */
const DAY_LIMITED: (keyof Settings)[] = ["unclaimedDays", "viewDays"];

/**
 * Save the six platform settings. Each must be a whole number: at least 1,
 * the two day counts no more than a year, the renewal count from 0 to 10,
 * the printed-code limit and flag from 1 to 10,000 with the flag below the
 * limit (qrDailyProblem in lib/qr-code.ts).
 */
export async function saveSettingsAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const fields: (keyof Settings)[] = ["unclaimedDays", "viewDays", "graceDays", "qrDailyFlag", "qrDailyCap", "maxRenewals"];
  const values: Partial<Settings> = {};
  for (const field of fields) {
    const value = wholeNumber(formData.get(field));
    // The renewal count is the one setting that may be zero (no link can ever be turned back on); the rule refuses anything past ten.
    if (field === "maxRenewals") {
      if (value === null || !isValidRenewalCount(value)) {
        return { error: `${LABELS[field]} must be a whole number from ${MIN_RENEWALS} to ${MAX_RENEWALS}.` };
      }
      values[field] = value;
      continue;
    }
    if (value === null || value < 1) return { error: `${LABELS[field]} must be a whole number, at least 1.` };
    if (DAY_LIMITED.includes(field) && value > MAX_LINK_DAYS) {
      return { error: `${LABELS[field]} must be a whole number of days from ${MIN_LINK_DAYS} to ${MAX_LINK_DAYS}.` };
    }
    // The grace period becomes a deadline too (lib/billing-state.ts refuses anything outside these limits).
    if (field === "graceDays" && value > MAX_GRACE_DAYS) {
      return { error: `${LABELS[field]} must be a whole number of days from ${MIN_GRACE_DAYS} to ${MAX_GRACE_DAYS}.` };
    }
    values[field] = value;
  }

  // The printed-code numbers: each within its limits, and the flag below the limit, or the flag would never show before a code is stopped.
  const qrProblem = qrDailyProblem(values.qrDailyFlag as number, values.qrDailyCap as number);
  if (qrProblem) return { error: qrProblem };

  // The form asked for a yes first when the save reaches links or clinics (lib/settings-warnings.ts). That is a courtesy;
  // the protection is the staff check above and the limits just checked.
  const { before, after } = await saveSettingsAndCompare(values as Settings);
  // Who changed what, in the server log: setting names and numbers only. Settings belong to no clinic, so there is no clinic log for it.
  const changed = settingsChangeWords(before, after);
  if (changed) console.info(`Settings changed: ${changed} by ${staff.name}`);
  revalidatePath("/pulse/settings");
  return { ok: "Settings saved." };
}

/** The names the settings form uses, for its error messages. */
const LABELS: Record<keyof Settings, string> = {
  unclaimedDays: "Unclaimed link days",
  viewDays: "Days after first play",
  graceDays: "Grace days",
  qrDailyFlag: "Printed-code links per day to flag",
  qrDailyCap: "Printed-code links per day",
  maxRenewals: "Maximum renewals",
};

// ---------------------------------------------------------------------------
// The catalogue (/pulse/videos): videos and the categories panel.
// ---------------------------------------------------------------------------

/** The longest a title may be. */
const TITLE_LIMIT = 120;

/** The longest the internal notes on a video may be. */
const VIDEO_NOTES_LIMIT = 2000;

/** A web address a browser can load without a warning: https and nothing else. */
function isHttpsUrl(text: string) {
  try {
    return new URL(text).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * What videoFromForm needs of the row as it is now, when editing: the three
 * boxes an upload fills in on its own, and the chapters (as the database
 * holds them), which another staff member may have saved since the form
 * was drawn.
 */
type RowNow = Pick<VideoInput, "muxPlaybackId" | "muxAssetId" | "durationSeconds" | "posterUrl"> & { chapters: unknown };

/** The most chapter lines a form may send; more is not a form this app drew. */
const CHAPTER_LINES_LIMIT = 100;

/**
 * Read a video's fields out of the form and check them. Returns the values
 * to save, or the sentence to show the staff member.
 *
 * When editing, `existing` is the row as it is now. Three boxes (the Mux
 * playback id, the asset id and the length) are also written by an upload
 * finishing in the background, so a form drawn before that moment shows
 * them empty. For each of those, if the staff member did not change the
 * box (what was sent equals what the form was showing, in the hidden
 * `shown...` fields), the row's current value is kept; a value the staff
 * member typed or cleared on purpose still wins. Without this a stale form
 * would wipe what the upload wrote.
 *
 * The chapters work the same way: the form sends what it was showing
 * (`shownChapters`, chaptersKey() of the row when the page was drawn), and
 * when the lines sent say exactly that, the row's chapters as they are NOW
 * are kept, so a form drawn before another staff member's save cannot wipe
 * chapters it did not change. Lines that were changed, or every line
 * removed (which clears them), win.
 */
function videoFromForm(formData: FormData, existing: RowNow | null, known: CategoryDetails[]): { input: VideoInput; keep: KeepAsItIs } | { error: string } {
  const title = String(formData.get("title") ?? "").trim();
  if (!title) return { error: "The video needs a title: the procedure name a surgeon would look for." };
  if (title.length > TITLE_LIMIT) return { error: `Keep the title under ${TITLE_LIMIT} characters.` };

  const category = String(formData.get("category") ?? "") as Category;
  if (!isKnownCategory(known, category)) return { error: "Choose one of our categories." };

  // The CDN address is optional since October 2026: a video uploaded to Mux from the app has none.
  const videoUrl = String(formData.get("videoUrl") ?? "").trim();
  if (videoUrl && !isHttpsUrl(videoUrl)) return { error: "The video address must be a full https:// address, or empty for a video that lives in Mux." };

  const durationSeconds = parseDuration(String(formData.get("durationSeconds") ?? ""));
  if (durationSeconds === undefined) return { error: "Type the length as minutes and seconds, like 4:12, or leave it empty." };
  if (durationSeconds !== null && durationSeconds > MAX_VIDEO_SECONDS) {
    return { error: `That length is over ${MAX_VIDEO_SECONDS / 3600} hours. Type it as minutes and seconds, like 4:12, or leave it empty.` };
  }

  const posterText = String(formData.get("posterUrl") ?? "").trim();
  if (posterText && !isHttpsUrl(posterText)) return { error: "The poster address must be a full https:// address, or empty." };
  // Only the sites pictures may come from (lib/picture-hosts.ts): the poster is shown on patients' phones.
  // The poster the video has now is let through unchanged, so a video saved before the list existed can still be edited.
  if (posterText && posterText !== existing?.posterUrl && !isAllowedPictureUrl(posterText)) return { error: pictureHostRefusal("poster") };

  const notes = String(formData.get("notes") ?? "").trim();
  if (notes.length > VIDEO_NOTES_LIMIT) return { error: `Keep the notes under ${VIDEO_NOTES_LIMIT} characters.` };

  // The Mux fields. The id's shape is checked here; whether Mux knows it, and
  // whether its policy is signed, is checked against Mux in saveVideoAction.
  const muxPlaybackId = String(formData.get("muxPlaybackId") ?? "").trim();
  if (muxPlaybackId && !isPlaybackIdShape(muxPlaybackId)) {
    return { error: "That does not look like a Mux playback id. Copy it from the asset's page in the Mux dashboard, or leave the box empty." };
  }
  const muxAssetId = String(formData.get("muxAssetId") ?? "").trim();
  if (muxAssetId && !isPlaybackIdShape(muxAssetId)) return { error: "That does not look like a Mux asset id. Copy it from the Mux dashboard, or leave the box empty." };
  if (muxAssetId && !muxPlaybackId) return { error: "An asset id on its own plays nothing. Add the signed playback id too, or leave both empty." };

  const input: VideoInput = {
    title,
    category,
    videoUrl: videoUrl || null,
    durationSeconds,
    posterUrl: posterText || null,
    // An unticked checkbox sends nothing; a ticked one sends "on".
    isPlaceholder: formData.get("isPlaceholder") === "on",
    isPublished: formData.get("isPublished") === "on",
    notes: notes || null,
    muxPlaybackId: muxPlaybackId || null,
    muxAssetId: muxAssetId || null,
  };

  // Keep what an upload wrote where the staff member left the box as the form showed it. The values are taken from
  // the row read a moment ago, for the checks below; the save itself takes them again from the row as it is under
  // its lock (`keep`, updateVideoKeepingOthers), so an upload finishing in between is not undone (audit 2026-12-16, H2).
  const keep: KeepAsItIs = {};
  if (existing) {
    const unchanged = (name: string, sent: string) => String(formData.get(name) ?? "").trim() === sent;
    if (unchanged("shownMuxPlaybackId", muxPlaybackId)) {
      input.muxPlaybackId = existing.muxPlaybackId;
      keep.muxPlaybackId = true;
      // The asset id belongs with the playback id: keep both together unless the asset box itself was changed.
      if (unchanged("shownMuxAssetId", muxAssetId)) {
        input.muxAssetId = existing.muxAssetId;
        keep.muxAssetId = true;
      }
    }
    if (unchanged("shownDurationSeconds", String(formData.get("durationSeconds") ?? "").trim())) {
      keep.durationSeconds = true;
      if (existing.durationSeconds !== null) input.durationSeconds = existing.durationSeconds;
    }
  }

  // The chapters, checked against the length the video will have once saved.
  const chapters = chaptersFromForm(formData, input.durationSeconds, existing);
  if ("error" in chapters) return chapters;
  input.chapters = chapters.chapters;
  if (chapters.kept) keep.chapters = true;

  // A video must have something to play before it is published: a CDN
  // address or a Mux playback id. One with neither may be saved (its file is
  // on its way to Mux, or its id was just cleared) but stays unpublished.
  if (input.isPublished && !hasPlayableSource(input)) {
    return { error: "A video with no file cannot be published. Give it a CDN address or upload a file to Mux first, or untick Published." };
  }
  return { input, keep };
}

/**
 * The chapter lines of the form (one `chapterStart` and one `chapterTitle`
 * per line, in the order they were typed), checked by the same parser the
 * form uses (lib/chapters.ts). See videoFromForm for when the row's own
 * chapters are kept instead. A form that has no chapter section at all (the
 * add form, or a page drawn before chapters existed) keeps the row's.
 */
function chaptersFromForm(formData: FormData, durationSeconds: number | null, existing: RowNow | null): { chapters: Chapter[]; kept?: boolean } | { error: string } {
  const starts = formData.getAll("chapterStart");
  const titles = formData.getAll("chapterTitle");
  if (starts.length !== titles.length || starts.length > CHAPTER_LINES_LIMIT || [...starts, ...titles].some((value) => typeof value !== "string")) {
    return { error: "The chapters could not be read. Reload the page and type them again." };
  }
  const lines = starts.map((start, i) => ({ start: String(start), title: String(titles[i]) }));
  const parsed = parseChapterLines(lines, durationSeconds);
  if ("error" in parsed) return parsed;
  if (!existing) return parsed;

  const shown = formData.get("shownChapters");
  if (shown === null || chaptersKey(parsed.chapters) === String(shown)) {
    // Left as the form showed them: keep the row's chapters as they are now, still checked against the length being saved.
    // `kept` tells the save to take them again under the row lock (updateVideoKeepingOthers).
    const kept = checkChapters(readStoredChapters(existing.chapters), durationSeconds);
    return "error" in kept ? kept : { ...kept, kept: true };
  }
  return parsed;
}

/**
 * A playback id is saved only once Mux has been asked about it (lib/mux.ts):
 * it must have the signed policy, and the key on this deployment must open
 * it. Asked when an id is first put on a video or changed; a save that
 * leaves the id as it was does not ask again, so a slow Mux never stops a
 * title from being corrected. Without Mux configured here the id is refused:
 * a video marked as moved would then play for nobody.
 */
async function checkMuxBeforeSave(input: VideoInput, existing: { muxPlaybackId: string | null } | null): Promise<string | null> {
  if (!input.muxPlaybackId || input.muxPlaybackId === existing?.muxPlaybackId) return null;
  const check = await checkPlaybackId(input.muxPlaybackId);
  return check.ok ? null : check.message;
}

/** Tell Next.js the catalogue changed, wherever it is shown. */
function refreshCatalogue(videoId?: string) {
  revalidatePath("/pulse/videos");
  if (videoId) revalidatePath(`/pulse/videos/${videoId}`);
  revalidatePath("/library");
  revalidatePath("/admin");
}

/**
 * Add a video, or change one in place. The form carries the video's id in a
 * hidden field when it is editing; an empty id means "add". Editing keeps
 * the same row, so every share link and QR code already pointing at it
 * keeps working. A new video is sent on to its own page once saved.
 *
 * The one exception to that redirect: the add form with a file chosen for
 * upload sends `uploadPending`, and gets the new row's id back instead, so
 * the browser can start the upload for that row (the file never passes
 * through the server) and then go to the video's page itself. A video added
 * with no address, no playback id and no file to upload is refused: there
 * would be nothing to ever play.
 */
export async function saveVideoAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const id = String(formData.get("id") ?? "").trim();
  const uploadPending = formData.get("uploadPending") === "1";
  try {
    if (id) {
      // The row as it is now is read first, so the form's boxes can be compared with what an upload may have written since the page was drawn.
      const existing = await getVideoForPulse(id);
      if (!existing) return { error: "That video no longer exists." };
      const checked = videoFromForm(formData, existing, await getCategoryList());
      if ("error" in checked) return checked;
      const refused = await checkMuxBeforeSave(checked.input, existing);
      if (refused) return { error: refused };
      // Title, category, poster, notes, Published and Placeholder: a field the staff member left as their page showed it
      // keeps what the row says NOW, so a page left open cannot undo a colleague's save (lib/video-form-guard.ts).
      // Decided and written under a row lock, in one transaction (updateVideoKeepingOthers).
      const saved = await updateVideoKeepingOthers(id, checked.input, readShownVideoValues(formData), checked.keep);
      if (!saved) return { error: "That video no longer exists." };
      if (saved.before.isPublished !== saved.after.isPublished) logPublishChange(saved.after, staff.name);
      refreshCatalogue(id);
      if (saved.before.isPublished && !saved.after.isPublished) {
        return { ok: "Saved and unpublished. Every link to this video stops working until it is published again." };
      }
      return { ok: "Saved. Every link that points at this video plays the new version." };
    }

    const checked = videoFromForm(formData, null, await getCategoryList());
    if ("error" in checked) return checked;
    if (!hasPlayableSource(checked.input) && !uploadPending) {
      return { error: "Give the video a CDN address, a Mux playback id, or a file to upload. With none of the three there would be nothing to play." };
    }
    const refused = await checkMuxBeforeSave(checked.input, null);
    if (refused) return { error: refused };
    const video = await createVideo(checked.input);
    if (video.isPublished) logPublishChange(video, staff.name);
    refreshCatalogue(video.id);
    if (uploadPending) return { ok: "Added. Sending the file to Mux...", videoId: video.id };
    redirect(`/pulse/videos/${video.id}?added=1`);
  } catch (error) {
    if (error instanceof VideoSaveRefusedError) return { error: error.message };
    // One playback id belongs to one video: the unique column refuses a second row with it (Prisma P2002).
    if (errorKind(error) === "Prisma P2002") return { error: "That playback id is already on another video. Each Mux playback id belongs to one video." };
    throw error;
  }
}

/**
 * A video was published or unpublished: one line in the server log under the
 * staff member's name, with the video's title and row id and nothing else.
 * Videos belong to Pulse, not to a clinic, so there is no clinic log to
 * write it in (a table for this would be a schema change; the catalogue's
 * other changes are logged the same way, see addCategoryAction).
 */
function logPublishChange(video: { id: string; title: string; isPublished: boolean }, staffName: string) {
  console.info(`Video ${video.isPublished ? "published" : "unpublished"}: "${video.title}" (${video.id}) by ${staffName}`);
}

/**
 * How many links to one video work right now, asked by the video form just
 * before it unpublishes the video, so the yes it asks for can say how many
 * links that stops. A number only: never a list, never a code. Pulse staff
 * only, like every action here.
 */
export async function countWorkingLinksAction(videoId: unknown): Promise<{ count: number } | { error: string }> {
  await requirePulseStaff();
  const id = readVideoId(videoId);
  if (!id) return { error: "That video no longer exists." };
  try {
    return { count: await countWorkingLinksForVideo(id) };
  } catch (error) {
    console.error(`Counting a video's working links failed: ${errorKind(error)}`);
    return { error: "The links could not be counted just now." };
  }
}

// ---------------------------------------------------------------------------
// Uploading a video to Mux from a video's page (lib/mux-uploads.ts). Not
// form actions: the upload control calls them directly. Each one checks for
// Pulse staff first, reads nothing from the browser but a video id (looked
// up before it is used), and answers in plain words. The file itself never
// comes here: the browser sends it straight to the one-time address Mux
// gives, which the server hands out once and never logs.
// ---------------------------------------------------------------------------

/** A video id as the browser sends it, or null for anything that is not one. */
function readVideoId(value: unknown): string | null {
  return typeof value === "string" && /^[a-z0-9]{10,40}$/i.test(value) ? value : null;
}

/** Turn what the flow said into the line the page shows. A failure is logged by kind and answered in words. */
function uploadOutcome(work: () => Promise<ReconcileOutcome>): Promise<FormState> {
  return work()
    .then((outcome) => (outcome.kind === "failed" || outcome.kind === "unknown" || outcome.kind === "not-confirmed" ? { error: outcome.message } : { ok: outcome.message }))
    .catch((error: unknown) => {
      console.error(`Mux upload: ${errorKind(error)}`);
      return { error: muxFailureWords(error) };
    });
}

/** What to say when a call to Mux failed: a refused token is a settings problem, anything else is "try again". The status only, never a body. */
function muxFailureWords(error: unknown): string {
  if (error instanceof MuxApiError && (error.status === 401 || error.status === 403)) {
    return `Mux refused this deployment's access token (status ${error.status}). Nothing was changed. Check MUX_TOKEN_ID and MUX_TOKEN_SECRET in the settings.`;
  }
  return "Mux could not be reached just now. Nothing was changed. Try again in a moment.";
}

/**
 * Begin an upload: ask Mux for a one-time address for this video's new file
 * and hand it to the browser. The address Mux lets the file come from is
 * this deployment's own (pickTrustedOrigin), never the Host header as sent.
 */
export async function startMuxUploadAction(videoId: unknown): Promise<StartUploadResult> {
  await requirePulseStaff();
  const id = readVideoId(videoId);
  if (!id) return { ok: false, error: "That video no longer exists." };
  try {
    const origin = pickTrustedOrigin((await headers()).get("host"), process.env);
    if (!origin) return { ok: false, error: "Uploads cannot be started from this address." };
    const result = await startUpload(id, origin);
    if (result.ok) refreshCatalogue(id);
    return result;
  } catch (error) {
    console.error(`Mux upload: could not start: ${errorKind(error)}`);
    return { ok: false, error: muxFailureWords(error) };
  }
}

/** "Check with Mux", and what the browser calls once it has sent the file: ask Mux where the upload stands and apply it. */
export async function checkMuxUploadAction(videoId: unknown): Promise<FormState> {
  await requirePulseStaff();
  const id = readVideoId(videoId);
  if (!id) return { error: "That video no longer exists." };
  const outcome = await uploadOutcome(() => checkUpload(id));
  refreshCatalogue(id);
  return outcome;
}

/** "Cancel upload": an upload whose file has not arrived is cancelled at Mux and forgotten; the video is as it was. */
export async function cancelMuxUploadAction(videoId: unknown): Promise<FormState> {
  await requirePulseStaff();
  const id = readVideoId(videoId);
  if (!id) return { error: "That video no longer exists." };
  const outcome = await uploadOutcome(() => cancelUpload(id));
  refreshCatalogue(id);
  return outcome;
}

/**
 * "Add captions" on a video's page: ask Mux to make English captions for a
 * video already in Mux (lib/mux-captions.ts). Safe to press twice: the
 * second press hears that captions are already being made. A failure is
 * answered in words, never thrown to the page.
 */
export async function addCaptionsAction(videoId: unknown): Promise<FormState> {
  await requirePulseStaff();
  const id = readVideoId(videoId);
  if (!id) return { error: "That video no longer exists." };
  try {
    const result = await requestCaptions(id);
    refreshCatalogue(id);
    return "ok" in result ? { ok: result.ok } : { error: result.error };
  } catch (error) {
    console.error(`Mux captions: could not ask: ${errorKind(error)}`);
    return { error: muxFailureWords(error) };
  }
}

/** "Dismiss" on the line about a failed upload. */
export async function dismissUploadFailureAction(videoId: unknown): Promise<FormState> {
  await requirePulseStaff();
  const id = readVideoId(videoId);
  if (!id) return { error: "That video no longer exists." };
  await dismissFailure(id);
  refreshCatalogue(id);
  return { ok: "Dismissed." };
}

/**
 * Save one category's row from the Categories panel: its "for sale" switch,
 * its coming-soon sentence, and its details (the name people read, the web
 * address, the tile picture and the place in the list). An empty detail box
 * means the default. A form with no detail boxes (an older page) leaves the
 * details as they are. A new web address keeps the old one working: the
 * library page redirects it.
 */
export async function saveCategoryConfigAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const category = String(formData.get("category") ?? "") as Category;
  const list = await getCategoryList();
  if (!isKnownCategory(list, category)) return { error: "That is not one of our categories." };

  const text = String(formData.get("comingSoonText") ?? "").trim();
  if (text.length > SHORT_TEXT_LIMIT) return { error: `Keep the sentence under ${SHORT_TEXT_LIMIT} characters.` };

  let details;
  if (["label", "slug", "imageUrl", "sortOrder"].some((name) => formData.has(name))) {
    const read = readCategoryDetails(category, {
      label: formData.get("label"),
      slug: formData.get("slug"),
      imageUrl: formData.get("imageUrl"),
      sortOrder: formData.get("sortOrder"),
    }, list);
    if (!read.ok) return { error: read.error };
    details = read.details;
  }

  let saved;
  try {
    saved = await saveCategoryConfig(category, { sellable: formData.get("sellable") === "on", comingSoonText: text || null }, details);
  } catch (error) {
    if (error instanceof CategoryDetailsError) return { error: error.message };
    throw error;
  }
  // Who changed what, in the server log, like adding and deleting a category: the switch and the details, in words.
  if (saved.changes) console.info(`Category changed: ${category} (${saved.changes}) by ${staff.name}`);
  // A category's name and address show on nearly every page, so everything is drawn again.
  revalidatePath("/", "layout");
  return { ok: saved.sellable ? "Saved. This category is for sale." : "Saved. This category is not for sale." };
}

/**
 * Add a category: the "+" in the Categories panel. Pulse staff only. The key
 * is made from the name and never changes; the category starts not for sale
 * and shows as Coming soon until a video in it is published. Refused in one
 * plain sentence, with every box kept as typed (useKeptForm in the form). The
 * addition goes in the server log under the staff member's name (categories
 * belong to Pulse, not to a clinic, so there is no clinic log to write it in).
 */
export async function addCategoryAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();
  const read = readNewCategory(
    { label: formData.get("label"), slug: formData.get("slug"), imageUrl: formData.get("imageUrl"), sortOrder: formData.get("sortOrder") },
    await getCategoryList(),
  );
  if (!read.ok) return { error: read.error };

  let added;
  try {
    added = await addCategory(read.category);
  } catch (error) {
    if (error instanceof CategoryDetailsError) return { error: error.message };
    throw error;
  }
  console.info(`Category added: ${added.value} ("${added.label}", /library/${added.slug}) by ${staff.name}`);
  // Clinics on the full library get it straight away (Option A). If this fails, the category is still added, and
  // billing gives it to them at their next look at Stripe; staff are told.
  let note = "";
  try {
    const given = await includeInFullLibraries(added.value, added.label);
    if (given > 0) note = ` Added to ${given} ${given === 1 ? "clinic" : "clinics"} on the full library.`;
  } catch (error) {
    console.error("Giving a new category to full-library clinics failed", errorKind(error));
    note = " Clinics on the full library could not all be given it just now; billing will catch up.";
  }
  revalidatePath("/", "layout");
  return { ok: `Added ${added.label}. It starts not for sale and shows as Coming soon until a video in it is published.${note}` };
}

/**
 * Delete a category Pulse staff added that nothing uses yet (no video, no
 * clinic's plan, no accepted plan): the Delete on its row in the Categories
 * panel, after a yes. Pulse staff only. Never one of the six starting
 * categories. deleteUnusedCategory() checks all of it again under a lock;
 * anything in use is refused in one plain sentence and nothing is deleted.
 * Written to the server log under the staff member's name.
 */
export async function deleteCategoryAction(category: unknown): Promise<FormState> {
  const staff = await requirePulseStaff();
  const list = await getCategoryList();
  if (!isKnownCategory(list, category)) return { error: "That category no longer exists." };
  const label = list.find((entry) => entry.value === category)?.label ?? category;
  try {
    await deleteUnusedCategory(category);
  } catch (error) {
    if (error instanceof CategoryDetailsError) return { error: error.message };
    throw error;
  }
  console.info(`Category deleted: ${category} ("${label}") by ${staff.name}`);
  revalidatePath("/", "layout");
  return { ok: `Deleted ${label}.` };
}

// ---------------------------------------------------------------------------
// Pricing (/pulse/pricing): saving a version and making one active.
// ---------------------------------------------------------------------------

/** The longest a version note may be. */
const VERSION_NOTE_LIMIT = 300;

/** What the pricing editor gets back after "Save as a new version". */
export type PricingSaveResult =
  | { ok: string; version: number }
  | { error: string; fieldErrors?: FieldError[] };

/**
 * Tell Next.js the prices changed. Only the pricing page shows them today;
 * when the clinic-facing billing page (/admin/billing, the admin-dashboard
 * work) quotes from them, add it here.
 */
function refreshPricing() {
  revalidatePath("/pulse/pricing");
}

/**
 * Save the editor's numbers as a new pricing version. The browser already
 * checked them; they are checked again here, and the errors go back beside
 * the fields. The draft in the editor is never cleared by this: a failed
 * save leaves the numbers exactly as typed. Saving does not make the new
 * version active; that is its own action below.
 */
export async function savePricingVersionAction(input: { config: unknown; note: unknown }): Promise<PricingSaveResult> {
  const staff = await requirePulseStaff();

  const note = String(input.note ?? "").trim();
  if (!note) return { error: "Say what changed and why. The note is kept with the version." };
  if (note.length > VERSION_NOTE_LIMIT) return { error: `Keep the note under ${VERSION_NOTE_LIMIT} characters.` };

  const checked = validatePricingConfig(input.config);
  if (!checked.ok) return { error: "Some of the numbers are not right. See the fields marked below.", fieldErrors: checked.errors };

  const version = await createPricingVersion(checked.config, note, staff);
  refreshPricing();
  return { ok: `Saved as version ${version.version}. It is not active until you make it active.`, version: version.version };
}

/** Make one saved version the active one. The version's id comes from the history list. */
export async function activatePricingVersionAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();

  const versionId = String(formData.get("versionId") ?? "").trim();
  if (!versionId) return { error: "Choose a version to make active." };

  try {
    const version = await activatePricingVersion(versionId);
    // Who did it, in the server log: the version's number and nothing else.
    console.info(`Pricing version ${version.version} made active by ${staff.name}`);
    refreshPricing();
    return { ok: `Version ${version.version} is now active.` };
  } catch (error) {
    if (error instanceof PricingError) return { error: error.message };
    throw error;
  }
}

/**
 * "New clinic" on /pulse: makes the clinic's Clerk organization (with nobody in it) and our clinic row, logs it under
 * the staff member's name, and lands on the clinic's "Set up by hand" page. Safe to press twice: see lib/new-clinic.ts.
 */
export async function createClinicAction(_previous: FormState, formData: FormData): Promise<FormState> {
  const staff = await requirePulseStaff();
  const outcome = await startClinicFromPulse({ name: formData.get("name"), staffUserId: staff.userId, staffName: staff.name });
  if ("error" in outcome) return { error: outcome.error };
  revalidatePath("/pulse");
  redirect(`/pulse/clinics/${outcome.clinicId}/setup`);
}
