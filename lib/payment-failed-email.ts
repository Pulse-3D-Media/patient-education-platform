import "server-only";
import { createHash } from "node:crypto";
import type { PaymentFailure } from "./db/billing";
import { emailIsConfigured, sendEmail, type EmailEnv, type EmailMessage } from "./email";
import { errorKind } from "./error-kind";
import { listPeople, type Person } from "./people";
import { pickTrustedOrigin, type OriginEnv } from "./trusted-origin";

/**
 * The email a clinic's office admins get when a renewal card payment fails
 * (audit finding C7, 2026-12-03). Server only.
 *
 * WHEN. The look at Stripe that first records the failure (the record moving
 * into PAST_DUE) sets `paymentFailure` on its result (lib/db/billing.ts).
 * That move happens once per failed renewal, however many times Stripe
 * retries the invoice or repeats its notifications, so this goes once. A
 * failed FIRST payment is not a renewal (the clinic was never open) and
 * sends nothing; nor does a clinic Pulse manages, or one staff hold by hand.
 *
 * WHO. Every office admin of the clinic, the account owner included (the
 * owner is always an admin), read from Clerk (listPeople), each sent their
 * own copy. A clinic with no owner still has its admins told; one with no
 * admins tells nobody.
 *
 * LIMITS. One email per failed renewal per clinic, so it is bounded by the
 * number of clinics; the daily limits the app has are for emails a patient's
 * tap can start, and none of them applies here. Resend also gets an
 * idempotency key from the clinic and the moment of the failure.
 *
 * NEVER IN THE WAY. Sent after the billing change has committed. It never
 * throws, and a send that fails is one log line in words and a reason only.
 * The failure is then not told by email (the notice on the admin pages
 * still shows it).
 *
 * WHAT IT HOLDS. The clinic's name, that the payment did not go through,
 * whether the library still works, and the Billing page's address. No
 * amount, no card digits, no Stripe ids, nothing about any patient.
 */

/** The Billing page on the app's own address. */
export function billingLink(origin: string): string {
  return `${origin}/admin/billing`;
}

/** A SHA-256 fingerprint of the clinic and the moment, so no id sits in Resend's logs as it is. */
export function paymentFailedKey(clinicId: string, at: Date): string {
  return `payment-failed-${createHash("sha256").update(`${clinicId}:${at.getTime()}`).digest("hex")}`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** The words. Plain, in Van's voice, and only what the code makes true. */
export function paymentFailedEmail(failure: PaymentFailure, to: string[], origin: string): EmailMessage {
  const clinic = failure.clinicName.replace(/\s+/g, " ").trim();
  const url = billingLink(origin);
  const lines = [
    `The last card payment for ${clinic} did not go through.`,
    "",
    failure.inGrace
      ? "Your library and shared links keep working for now. To keep them open, update your card on your Billing page:"
      : "Your library and shared links are off until the payment goes through. To turn them back on, update your card on your Billing page:",
    url,
    "",
    "Links patients already have keep working until they expire.",
    "",
    "Pulse 3D",
  ];
  return {
    to,
    separately: true,
    subject: "Your Pulse 3D payment did not go through",
    text: lines.join("\n"),
    html: lines
      .filter((line) => line !== "")
      .map((line) => (line === url ? `<p><a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>` : `<p>${escapeHtml(line)}</p>`))
      .join("\n"),
    idempotencyKey: paymentFailedKey(failure.clinicId, failure.at),
  };
}

export type PaymentFailedOutcome =
  | { told: true; recipients: number }
  | { told: false; reason: "not-configured" | "no-origin" | "no-organization" | "no-admins" | "people-unreadable" | "refused" | "unreachable" };

/** Send the email for one failed renewal. Never throws. */
export async function notifyClinicOfFailedPayment(
  failure: PaymentFailure,
  deps: { env?: EmailEnv & OriginEnv; fetch?: typeof fetch; people?: (clerkOrgId: string) => Promise<Person[]> } = {},
): Promise<PaymentFailedOutcome> {
  try {
    const env = deps.env ?? (process.env as EmailEnv & OriginEnv);
    if (!emailIsConfigured(env)) return { told: false, reason: "not-configured" };
    const origin = pickTrustedOrigin(null, env);
    if (!origin) return { told: false, reason: "no-origin" };
    if (!failure.clerkOrgId) return { told: false, reason: "no-organization" };
    let people: Person[];
    try {
      people = await (deps.people ?? listPeople)(failure.clerkOrgId);
    } catch (error) {
      console.error("Billing: the failed-payment email could not read the clinic's people.", errorKind(error));
      return { told: false, reason: "people-unreadable" };
    }
    const admins = people.filter((person) => person.role === "admin" && person.email.trim()).map((person) => person.email);
    if (admins.length === 0) return { told: false, reason: "no-admins" };
    const outcome = await sendEmail(paymentFailedEmail(failure, admins, origin), { env, fetch: deps.fetch });
    if (outcome.sent) return { told: true, recipients: admins.length };
    console.error("Billing: the failed-payment email was not sent.", outcome.reason);
    return { told: false, reason: outcome.reason === "no-recipients" ? "no-admins" : outcome.reason };
  } catch (error) {
    console.error("Billing: the failed-payment email was not sent.", errorKind(error));
    return { told: false, reason: "unreachable" };
  }
}
