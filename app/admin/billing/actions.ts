"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@clerk/nextjs/server";
import { headers } from "next/headers";
import { errorKind } from "@/lib/error-kind";
import { freeSeatsNote } from "@/lib/seat-changes";
import { ALREADY_SUBSCRIBED, checkPayment, startCheckout, type CheckPaymentResult } from "@/lib/checkout";
import { CheckBrake } from "@/lib/check-brake";
import { readPlanSelection } from "@/lib/checkout-rules";
import { getCategoryList } from "@/lib/db/category-config";
import { ADMIN_CHECK_UNREACHABLE, confirmAdminWithClerk, getBillingClinicId } from "@/lib/clinic";
import { getCheckoutFacts } from "@/lib/db/billing";
import { readAddSeatConfirm, readChangeConfirm, readChangeRequest } from "@/lib/plan-change";
import { priceBreakdown } from "@/lib/pricing";
import { labelsInOrder } from "@/lib/categories";
import {
  cancelWaitingChange,
  confirmAddSeat,
  confirmPlanChange,
  findInvoiceToPay,
  openBillingPortal,
  reviewAddSeat,
  reviewPlanChange,
  type ChangeSummary,
  type PlanChangeDeps,
} from "@/lib/plan-changes";
import { checkoutIsOpen, fetchSubscriptionSnapshot, stripeGateway, stripePlanGateway, type CheckoutFlow } from "@/lib/stripe";
import { pickTrustedOrigin } from "@/lib/trusted-origin";

/**
 * What a clinic can do on its Billing page: choose a plan and pay for it,
 * check on a payment, and, once it is paying, change the plan, cancel a
 * change, and open Stripe's billing page. Any office admin may do all of it,
 * the account owner included (decided by Evan on 2026-10-05). All of it works for a clinic that is NOT open,
 * because Billing is the page a closed clinic comes to, and all of it finds
 * the clinic from the session, never from the form.
 *
 * There is no longer a "clinic or hospital?" question here. Only Pulse
 * staff mark a clinic a hospital, on its /pulse page, and a form field
 * named practiceType is never read by anything in this file.
 */

// ---------------------------------------------------------------------------
// Checkout
// ---------------------------------------------------------------------------

/**
 * "Continue to payment" on the plan picker.
 *
 * What the form may say is what was picked (categories, seats, month or
 * year) and which total the admin was looking at. That is all that is read
 * (readPlanSelection). A clinic id, an amount, a price, a discount, a
 * founding flag or a practice type added to the request is never looked
 * at: the clinic is the signed-in admin's own, and the price is worked out
 * on the server (startCheckout in lib/checkout.ts).
 *
 * This works for a clinic that is NOT open, because paying is how a closed
 * clinic opens.
 *
 * What comes back:
 *   redirectTo   the address of Stripe's payment page; the browser goes there
 *   changed      the total differs from the one on screen; nothing was made
 *   error        a plain sentence; nothing was made, and the picks stay as they are
 */
export type CheckoutFormState = {
  redirectTo?: string;
  /** The sign-up card form only: the one-time value Stripe's script needs to draw the form on our page. Never logged. */
  clientSecret?: string;
  changed?: string;
  error?: string;
  /** The sign-in has ended: the sign-up payment step offers a way to sign in again. */
  signIn?: boolean;
} | null;

export async function startCheckoutAction(_previous: CheckoutFormState, formData: FormData): Promise<CheckoutFormState> {
  return checkoutFor(formData, "billing");
}

/**
 * "Pay and start" on the sign-up steps' payment page (app/onboarding/payment).
 * Exactly the same checkout as Billing's (checkoutFor below: the same checks,
 * the same server pricing, the same gate, checkoutIsOpen()), with only two
 * differences: Stripe sends the person back to the sign-up steps instead of
 * Billing, and a sign-in that has ended gets its own sentence.
 */
export async function startSignUpCheckoutAction(_previous: CheckoutFormState, formData: FormData): Promise<CheckoutFormState> {
  // Signed out since the page was drawn (the sign-in ran out mid-flow): say so plainly, nothing was made.
  const { userId } = await auth();
  if (!userId) return { error: SIGNED_OUT, signIn: true };
  return checkoutFor(formData, "signup");
}

/**
 * The card form on the sign-up payment step (components/sign-up/CardForm.tsx), when the page opens.
 * The very same checkout again (checkoutFor below), asking for Stripe's card form inside our page
 * ("signup-card") instead of the address of Stripe's hosted page. The answer is the one-time value
 * Stripe's script needs to draw the form; the card itself is typed into Stripe's own frame and never
 * reaches this server. Opening the page twice, or in two tabs, gets the same payment page back (the
 * same attempt, the same idempotency key), so this is safe to repeat.
 */
export async function startSignUpCardAction(formData: FormData): Promise<CheckoutFormState> {
  const { userId } = await auth();
  if (!userId) return { error: SIGNED_OUT, signIn: true };
  return checkoutFor(formData, "signup-card");
}

/** What the payment step says when the sign-in has run out since the page was drawn. */
const SIGNED_OUT = "Your sign-in has ended, so nothing was started. Sign in again and your plan will be here.";

/** The one checkout, for both forms. The clinic is the signed-in admin's own; the form only says what was picked. */
async function checkoutFor(formData: FormData, flow: CheckoutFlow): Promise<CheckoutFormState> {
  const clinicId = await getBillingClinicId();
  if (!clinicId) return { error: "Only your clinic's office admins can choose a plan." };

  const read = readPlanSelection(formData, await knownCategories());
  if (!read.ok) return { error: read.error };

  try {
    const origin = pickTrustedOrigin((await headers()).get("host"), process.env);
    if (!origin) return { error: "Checkout cannot be started from this address. Get in touch with Pulse 3D." };

    // Still an admin, asked of Clerk itself (the session token can be a minute old). Its answer carries the name.
    const live = await confirmAdminWithClerk(clinicId);
    if (!live.ok) return { error: liveRefusal(live.reason, "Only your clinic's office admins can choose a plan.") };
    const result = await startCheckout({
      clinicId,
      selection: read.selection,
      actor: { id: live.userId, name: live.name },
      origin,
      flow,
      deps: { gateway: stripeGateway, fetchSubscription: fetchSubscriptionSnapshot, isOpen: checkoutIsOpen() },
    });

    const signUp = flow === "signup" || flow === "signup-card";
    if (result.kind === "redirect") return { redirectTo: result.url };
    if (result.kind === "embedded") return { clientSecret: result.clientSecret };
    if (result.kind === "confirming") return { redirectTo: signUp ? "/onboarding/done" : "/admin/billing/return" };
    // Sign-up only: the clinic already has its subscription (Back after paying, say). The confirming page reads the
    // record and moves the person on (to the library once open), so go there rather than offer a Try again that
    // can only be refused. Billing keeps the sentence. Nothing is granted by going there.
    if (signUp && result.kind === "refused" && result.message === ALREADY_SUBSCRIBED) return { redirectTo: "/onboarding/done" };
    if (result.kind === "changed") {
      revalidatePath(signUp ? "/onboarding/payment" : "/admin/billing");
      return { changed: result.message };
    }
    return { error: result.message };
  } catch (error) {
    // The kind of failure only: a Stripe or database message can carry an id.
    console.error(`Starting checkout failed: ${errorKind(error)}`);
    return { error: "Checkout could not be started just now. Nothing was charged. Try again in a moment." };
  }
}

/**
 * "Check again" on the return page: ask Stripe where the clinic's payment
 * stands instead of waiting to be told (checkPayment in lib/checkout.ts).
 * It cannot open anything by itself; it runs the same rules the webhook
 * runs, on what Stripe says. Safe to press any number of times.
 */

/**
 * One look at Stripe per clinic per ten seconds, shared by Check again and
 * Check with Stripe (lib/check-brake.ts). A press inside the window gets the
 * answer of the look that already ran, so it never shows a failure the
 * brake caused. It lives in this server instance's memory: each running
 * instance brakes on its own, so it is a brake, not a guarantee.
 */
const stripeCheckBrake = new CheckBrake<CheckPaymentResult>();

/** Ask Stripe for this clinic, unless it was asked in the last ten seconds. Called only after the admin and clinic check. */
function checkPaymentBraked(clinicId: string) {
  return stripeCheckBrake.run(clinicId, () => checkPayment({ clinicId, gateway: stripeGateway, fetchSubscription: fetchSubscriptionSnapshot }));
}

/** confirmed: the record now says the payment went through (the confirming screen's quick checks stop on it). */
export type CheckPaymentState = { message?: string; error?: string; confirmed?: boolean } | null;

export async function checkPaymentAction(): Promise<CheckPaymentState> {
  const clinicId = await getBillingClinicId();
  if (!clinicId) return { error: "Only your clinic's office admins can do this." };

  try {
    const { answer: result } = await checkPaymentBraked(clinicId);
    revalidatePath("/admin/billing");
    revalidatePath("/admin/billing/return");
    return { message: result.message, confirmed: result.status === "ACTIVE" };
  } catch (error) {
    console.error(`Checking a payment failed: ${errorKind(error)}`);
    return { error: "We could not reach Stripe just now. Nothing has changed. Try again in a moment." };
  }
}

// ---------------------------------------------------------------------------
// Changing a plan that is being paid for, and Stripe's own billing page
// ---------------------------------------------------------------------------

/**
 * Everything below is for the clinic's OFFICE ADMINS (the account owner is
 * one). Each action starts with getBillingClinicId(), which is null for
 * anyone else. The clinic is the admin's own, found from the session; a
 * clinic id, a Stripe customer id, an amount or a price in a form is never read.
 */
const ADMINS_ONLY = "Only your clinic's office admins can change billing.";

/**
 * The actions that change billing (checkout, confirming a change, cancelling one, Stripe's billing
 * page, paying an invoice) also ask Clerk itself that the person is still an admin here, because the
 * session token getBillingClinicId() reads can be a minute old (confirmAdminWithClerk in lib/clinic.ts).
 * Review and the two "check" buttons change nothing, so they skip it. This is the sentence for a no.
 */
function liveRefusal(reason: "not-admin" | "unreachable", notAdmin: string) {
  return reason === "unreachable" ? ADMIN_CHECK_UNREACHABLE : notAdmin;
}

function planDeps(): PlanChangeDeps {
  return { gateway: stripePlanGateway, fetchSubscription: fetchSubscriptionSnapshot, isOpen: checkoutIsOpen() };
}

/** What the review step shows. Plain values only, so it can cross to the browser. */
export type ChangeReview = {
  summary: ChangeSummary;
  /** Starts now: what Stripe will charge today, and the moment (in whole seconds) that amount is for. */
  now: { dueNowCents: number; atSeconds: number; renewsAt: Date | null } | null;
  /** Starts at the next renewal. `waiting` says which change was already waiting, and goes back with Confirm (audit M11). */
  renewal: { at: Date | null; words: string; replaces: boolean; waiting: string } | null;
};

export type ReviewState = { review?: ChangeReview; message?: string; error?: string } | null;

/**
 * "Review change": work out what the picked plan would do and cost. Changes
 * nothing, in the database or at Stripe.
 */
export async function reviewPlanChangeAction(formData: FormData): Promise<ReviewState> {
  const clinicId = await getBillingClinicId();
  if (!clinicId) return { error: ADMINS_ONLY };

  const read = readChangeRequest(formData, await knownCategories());
  if (!read.ok) return { error: read.error };

  try {
    const result = await reviewPlanChange({ clinicId, request: read.request, deps: planDeps() });
    if (result.kind === "review") {
      return {
        review: {
          summary: result.summary,
          now: result.now ? { dueNowCents: result.now.dueNowCents, atSeconds: Math.floor(result.now.at.getTime() / 1000), renewsAt: result.now.renewsAt } : null,
          renewal: result.renewal ? { at: result.renewal.at, words: result.renewal.words, replaces: result.renewal.replaces, waiting: result.renewal.waiting } : null,
        },
      };
    }
    if (result.kind === "same") return { message: result.message };
    if (result.kind === "stale") revalidatePath("/admin/billing");
    return { error: result.message };
  } catch (error) {
    console.error(`Reviewing a plan change failed: ${errorKind(error)}`);
    return { error: "We could not work that out just now. Nothing has changed. Try again in a moment." };
  }
}

export type ConfirmState = { done?: string; payUrl?: string | null; unpaid?: string; stale?: string; error?: string } | null;

/**
 * "Confirm": make the change that was reviewed. The form sends the picks
 * again and what was on the review step; the server works everything out
 * again and compares (confirmPlanChange in lib/plan-changes.ts).
 */
export async function confirmPlanChangeAction(formData: FormData): Promise<ConfirmState> {
  const clinicId = await getBillingClinicId();
  if (!clinicId) return { error: ADMINS_ONLY };

  const read = readChangeConfirm(formData, await knownCategories());
  if (!read.ok) return { stale: read.error };

  try {
    const live = await confirmAdminWithClerk(clinicId);
    if (!live.ok) return { error: liveRefusal(live.reason, ADMINS_ONLY) };
    const result = await confirmPlanChange({ clinicId, request: read.request, seen: read.seen, actor: { id: live.userId, name: live.name }, deps: planDeps() });
    revalidatePath("/admin/billing");
    if (result.kind === "changed") return { done: result.message + (await seatsNoteOrNothing(clinicId)) };
    if (result.kind === "scheduled") return { done: result.message };
    if (result.kind === "payment-needed") return { unpaid: result.message, payUrl: result.payUrl };
    if (result.kind === "stale") return { stale: result.message };
    return { error: result.message };
  } catch (error) {
    console.error(`Changing a plan failed: ${errorKind(error)}`);
    revalidatePath("/admin/billing");
    // Stripe may or may not have been reached, so this does not say "nothing was charged".
    return { error: "We could not confirm that change just now. Press Check with Stripe below to see where your plan stands before trying again." };
  }
}

// ---------------------------------------------------------------------------
// One more seat, from setup's team step ("Add another")
// ---------------------------------------------------------------------------

/**
 * After a change that went through, the sentence saying which seats are free
 * (freeSeatsNote in lib/seat-changes.ts). The change has already happened, so
 * a failed read only drops the sentence, never the confirmation.
 */
async function seatsNoteOrNothing(clinicId: string): Promise<string> {
  try {
    return await freeSeatsNote(clinicId);
  } catch (error) {
    console.error(`Billing: the free seats could not be read after a change: ${errorKind(error)}`);
    return "";
  }
}

/** What the "Add a seat?" confirmation shows: the seats now and after, the new total, and what Stripe charges today. Plain values only. */
export type AddSeatReview = {
  seatsNow: number;
  seatsAfter: number;
  interval: "MONTH" | "YEAR";
  totalCents: number;
  /** The plan with the seat, one line per amount, in the words every screen uses for a price (priceBreakdown in lib/pricing.ts). */
  priceLines: string[];
  /** The total before the seat, for "(was $X)". */
  wasCents: number | null;
  versionId: string;
  /** Starts now (an added seat always does): the amount due today and the moment it was worked out for. */
  now: { dueNowCents: number; atSeconds: number } | null;
};

export type AddSeatReviewState = { review?: AddSeatReview; error?: string } | null;

/**
 * "Add another": what one more seat would cost. Changes nothing. The plan is
 * the clinic's own plan plus one seat, built on the server
 * (reviewAddSeat in lib/plan-changes.ts); nothing about it comes from the
 * browser. Offered only where plan changes are (test mode, never the
 * production deployment): the same gate refuses here too.
 */
export async function reviewAddSeatAction(): Promise<AddSeatReviewState> {
  const clinicId = await getBillingClinicId();
  if (!clinicId) return { error: ADMINS_ONLY };
  try {
    const result = await reviewAddSeat({ clinicId, deps: planDeps() });
    if (result.kind !== "review") return { error: result.message };
    const { summary } = result;
    const was = (await getCheckoutFacts(clinicId))?.currentPlan?.totalCents ?? null;
    return {
      review: {
        seatsNow: summary.seats - 1,
        seatsAfter: summary.seats,
        interval: summary.interval,
        totalCents: summary.totalCents,
        priceLines: priceBreakdown(summary, summary.interval, { fullLibrary: summary.fullLibrary, names: labelsInOrder(await getCategoryList(), summary.included) }),
        wasCents: was,
        versionId: summary.versionId,
        now: result.now ? { dueNowCents: result.now.dueNowCents, atSeconds: Math.floor(result.now.at.getTime() / 1000) } : null,
      },
    };
  } catch (error) {
    console.error(`Reviewing an added seat failed: ${errorKind(error)}`);
    return { error: "We could not work that out just now. Nothing has changed. Try again in a moment." };
  }
}

export type AddSeatState = { done?: string; payUrl?: string | null; unpaid?: string; stale?: string; error?: string } | null;

/**
 * "Add a seat": buy the seat that was reviewed. The form sends back only what
 * was on the confirmation (readAddSeatConfirm); the server builds the plan
 * again and compares, so a repeated press finds the total moved and buys
 * nothing more. The same live admin check as every billing change.
 */
export async function confirmAddSeatAction(formData: FormData): Promise<AddSeatState> {
  const clinicId = await getBillingClinicId();
  if (!clinicId) return { error: ADMINS_ONLY };
  const read = readAddSeatConfirm(formData);
  if (!read.ok) return { stale: read.error };
  try {
    const live = await confirmAdminWithClerk(clinicId);
    if (!live.ok) return { error: liveRefusal(live.reason, ADMINS_ONLY) };
    const result = await confirmAddSeat({ clinicId, seen: read.seen, actor: { id: live.userId, name: live.name }, deps: planDeps() });
    revalidatePath("/admin/billing");
    revalidatePath("/onboarding/setup/team");
    if (result.kind === "changed") return { done: result.message + (await seatsNoteOrNothing(clinicId)) };
    if (result.kind === "scheduled") return { done: result.message };
    if (result.kind === "payment-needed") return { unpaid: result.message, payUrl: result.payUrl };
    if (result.kind === "stale") return { stale: result.message };
    return { error: result.message };
  } catch (error) {
    console.error(`Adding a seat failed: ${errorKind(error)}`);
    revalidatePath("/onboarding/setup/team");
    return { error: "We could not confirm that just now. Open Billing and press Check with Stripe to see where your plan stands before trying again." };
  }
}

export type BillingActionState = { message?: string; error?: string; redirectTo?: string } | null;

/** Cancel the change scheduled for the next renewal, or the upgrade waiting for its payment. The plan in force is not touched. */
export async function cancelWaitingChangeAction(which: "scheduled" | "payment", expected?: string): Promise<BillingActionState> {
  const clinicId = await getBillingClinicId();
  if (!clinicId) return { error: ADMINS_ONLY };
  if (which !== "scheduled" && which !== "payment") return { error: "That could not be done." };
  // A scheduled change is cancelled only if it is still the one on the admin's page (its plan's id), never whatever is waiting now (audit M11).
  if (which === "scheduled" && (typeof expected !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(expected))) {
    return { error: "This page is out of date. Reload Billing, then cancel the change again." };
  }
  const live = await confirmAdminWithClerk(clinicId);
  if (!live.ok) return { error: liveRefusal(live.reason, ADMINS_ONLY) };

  try {
    const result = await cancelWaitingChange({ clinicId, which, expected: which === "scheduled" ? expected : undefined, deps: planDeps() });
    revalidatePath("/admin/billing");
    return result.ok ? { message: result.message } : { error: result.message };
  } catch (error) {
    console.error(`Cancelling a waiting plan change failed: ${errorKind(error)}`);
    revalidatePath("/admin/billing");
    return { error: "We could not reach Stripe just now. Press Check with Stripe below to see where your plan stands, then try again." };
  }
}

/**
 * "Check with Stripe" on the Billing page: the same look at Stripe as Check
 * again on the return page (checkPayment), worded for a clinic that is
 * already paying. Any office admin may press it: it changes nothing by
 * itself, it only brings the page into line with what Stripe says.
 */
export async function checkWithStripeAction(): Promise<BillingActionState> {
  const clinicId = await getBillingClinicId();
  if (!clinicId) return { error: "Only your clinic's office admins can do this." };

  try {
    await checkPaymentBraked(clinicId);
    revalidatePath("/admin/billing");
    return { message: "Checked with Stripe. This page shows where things stand now." };
  } catch (error) {
    console.error(`Checking with Stripe failed: ${errorKind(error)}`);
    return { error: "We could not reach Stripe just now. Nothing has changed. Try again in a moment." };
  }
}

/** Open Stripe's own billing page for the admin's clinic: card, invoices, cancelling. Works for a clinic that is not open. */
export async function openBillingPortalAction(): Promise<BillingActionState> {
  const clinicId = await getBillingClinicId();
  if (!clinicId) return { error: ADMINS_ONLY };
  // Stripe's page can cancel the subscription, so this counts as a billing change.
  const live = await confirmAdminWithClerk(clinicId);
  if (!live.ok) return { error: liveRefusal(live.reason, ADMINS_ONLY) };

  try {
    const origin = pickTrustedOrigin((await headers()).get("host"), process.env);
    if (!origin) return { error: "Stripe's billing page cannot be opened from this address. Get in touch with Pulse 3D." };
    const result = await openBillingPortal({ clinicId, origin, deps: planDeps() });
    return result.ok ? { redirectTo: result.url } : { error: result.message };
  } catch (error) {
    console.error(`Opening Stripe's billing page failed: ${errorKind(error)}`);
    return { error: "We could not reach Stripe just now. Try again in a moment." };
  }
}

/** Go to Stripe's page for the clinic's unpaid invoice: a renewal that failed, or an upgrade waiting for its payment. */
export async function payInvoiceAction(): Promise<BillingActionState> {
  const clinicId = await getBillingClinicId();
  if (!clinicId) return { error: ADMINS_ONLY };
  const live = await confirmAdminWithClerk(clinicId);
  if (!live.ok) return { error: liveRefusal(live.reason, ADMINS_ONLY) };

  try {
    const result = await findInvoiceToPay({ clinicId, deps: planDeps() });
    return result.ok ? { redirectTo: result.url } : { error: result.message };
  } catch (error) {
    console.error(`Finding the invoice to pay failed: ${errorKind(error)}`);
    return { error: "We could not reach Stripe just now. Try again in a moment." };
  }
}

/** Every category that exists, in list order: what the plan forms may name (added ones included). */
async function knownCategories() {
  return (await getCategoryList()).map((entry) => entry.value);
}
