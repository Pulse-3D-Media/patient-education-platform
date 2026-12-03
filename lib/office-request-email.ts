import { createHash } from "node:crypto";
import type { OfficeRequestFacts } from "./db/office-requests";
import { emailIsConfigured, sendEmail, type EmailEnv } from "./email";
import { listPeople, type Person } from "./people";

/**
 * The email a clinic's office admins get when a surgeon taps "Ask the
 * office to send it" in the library. It follows the paused-link email
 * (lib/renewal-email.ts) exactly: every office admin, each a copy of their
 * own; an address built from a trusted origin; an idempotency key that is a
 * fingerprint, never an id in the clear; and every failure answered with a
 * one-word reason, never thrown, because the request was already written
 * and the overview lists it whatever happens here.
 *
 * It names the surgeon and the procedure and links to the overview. Nothing
 * about the patient, because nothing exists (rule 2), and no link code,
 * because no link has been made yet.
 */

/** The idempotency key for one request's email: a SHA-256 fingerprint of the request's row id. */
export function officeRequestKey(requestId: string): string {
  return `office-request-${createHash("sha256").update(requestId).digest("hex")}`;
}

/** The overview, with this request chosen. */
export function officeRequestLink(origin: string, requestId: string): string {
  return `${origin}/admin?item=office-${requestId}`;
}

/** The five characters that mean something in HTML, made harmless. */
function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** The subject and both bodies. */
export function officeRequestEmail(facts: OfficeRequestFacts, overviewUrl: string): { subject: string; text: string; html: string } {
  const who = facts.requesterName ?? "A surgeon";
  const subject = `${who} asked for a link to ${facts.videoTitle}`;
  const text = [
    `${who} asked the office at ${facts.clinic.name} to send a patient a link to ${facts.videoTitle}.`,
    "",
    "Nothing about the patient is stored or sent. Use your own schedule to see who it is for.",
    "",
    "To make the link, open the overview and sign in:",
    overviewUrl,
    "",
    "Pulse 3D",
  ].join("\n");
  const html = [
    `<p><strong>${escapeHtml(who)}</strong> asked the office at ${escapeHtml(facts.clinic.name)} to send a patient a link to <strong>${escapeHtml(facts.videoTitle)}</strong>.</p>`,
    "<p>Nothing about the patient is stored or sent. Use your own schedule to see who it is for.</p>",
    `<p><a href="${escapeHtml(overviewUrl)}" style="display:inline-block;background:#1e5668;color:#ffffff;padding:14px 22px;border-radius:8px;text-decoration:none;font-weight:600">Open the overview</a></p>`,
    "<p>Pulse 3D</p>",
  ].join("\n");
  return { subject, text, html };
}

export type OfficeNotifyOutcome =
  | { told: true; recipients: number }
  | { told: false; reason: "not-configured" | "no-origin" | "no-organization" | "no-admins" | "people-unreadable" | "refused" | "unreachable" };

/** Email every office admin of the clinic. Never throws. `options` are for the tests. */
export async function notifyOfficeOfRequest(
  facts: OfficeRequestFacts,
  origin: string | null,
  options: { env?: EmailEnv; fetch?: typeof fetch; people?: (clerkOrgId: string) => Promise<Person[]> } = {},
): Promise<OfficeNotifyOutcome> {
  if (!emailIsConfigured(options.env ?? process.env)) return { told: false, reason: "not-configured" };
  if (!origin) return { told: false, reason: "no-origin" };
  if (!facts.clinic.clerkOrgId) return { told: false, reason: "no-organization" };

  let people: Person[];
  try {
    people = await (options.people ?? listPeople)(facts.clinic.clerkOrgId);
  } catch (error) {
    console.error("Office request: the clinic's people could not be read", error instanceof Error ? error.name : "unknown error");
    return { told: false, reason: "people-unreadable" };
  }
  const admins = people.filter((person) => person.role === "admin").map((person) => person.email);
  if (admins.length === 0) return { told: false, reason: "no-admins" };

  const outcome = await sendEmail(
    { to: admins, separately: true, ...officeRequestEmail(facts, officeRequestLink(origin, facts.requestId)), idempotencyKey: officeRequestKey(facts.requestId) },
    { env: options.env, fetch: options.fetch },
  );
  if (!outcome.sent) return { told: false, reason: outcome.reason === "no-recipients" ? "no-admins" : outcome.reason };
  return { told: true, recipients: admins.length };
}
