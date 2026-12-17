import "server-only";
import { claimSetupReminder, listClinicsDueSetupReminder } from "./db/setup-reminders";
import { emailIsConfigured, sendEmail, type EmailEnv } from "./email";
import { errorKind } from "./error-kind";
import { getMember, type Person } from "./people";
import { setupReminderEmail, setupReminderKey, usableReplyAddress } from "./setup-reminders";
import { pickTrustedOrigin, type OriginEnv } from "./trusted-origin";

/**
 * One run of the daily setup reminder job (app/api/cron/setup-reminders calls
 * it once a day). Server only: it reads the database, asks Clerk for each
 * owner's address and sends through lib/email.ts.
 *
 * FOR EACH CLINIC THE LIST SAYS IS DUE, IN THIS ORDER:
 *
 *   1. Ask Clerk for the account owner (getMember, five-second limit). They
 *      must still be in the clinic and an admin; if not, or if Clerk does not
 *      answer, nothing is recorded and tomorrow's run looks again.
 *   2. Claim the reminder (claimSetupReminder): decide and record, under the
 *      clinic's row lock, in one transaction. Null means another run got
 *      there first, or nothing is due after all: nothing is sent.
 *   3. Send, only after the record has committed.
 *
 * WHY RECORD FIRST, THEN SEND. If the send then fails (Resend down, the
 * function stopped), that one reminder is lost, and is counted as failed in
 * the run's answer and the log. The other order, send then record, would
 * send it again the next day whenever the record failed, and two runs at once
 * could both send. A missed reminder is better than a duplicate. Resend is
 * also given an idempotency key per clinic and reminder, so even a repeat
 * that reached it within a day would be dropped.
 *
 * A REFUSAL THAT WOULD HIT EVERY MESSAGE STOPS THE RUN. Because the record
 * comes first, a send that fails uses that reminder up. A refusal about the
 * one address (Resend's 422, a message it could not accept as written) loses
 * only that one, so the run goes on. Anything else (a revoked key, a domain
 * not verified, too many requests, Resend down or not answering) would be
 * the same for every clinic after it, so the run stops there and the rest
 * wait, unrecorded, for the next run: at most one reminder is lost. The reply
 * address, the one setting that is part of every message, is checked before
 * anything is sent (usableReplyAddress in lib/setup-reminders.ts); one that
 * Resend would refuse is left out, with one line in the log.
 *
 * HOW A FAILURE IS NOTICED. The answer and the log line carry counts: sent,
 * skipped, failed, and whether more were left for tomorrow. Vercel keeps each
 * run's log (Project, Cron Jobs, View Logs). Nothing else is logged: never an
 * address, a clinic name, a clinic id or an error message (only errorKind()).
 *
 * WHERE THE BUTTON POINTS. The setup page on the app's own address, picked
 * from the deployment's own settings (APP_ORIGINS first, then the addresses
 * Vercel sets) with no request header at all. With none known, nothing is sent.
 */

/**
 * At most this many clinics are acted on (a reminder sent, or tried and failed) in one run. The rest wait for the
 * next day, inside their window. A clinic that is skipped (no owner to send to, or nothing due after all) does not
 * count: the run reads on past it, a page at a time, so a skipped clinic can never stand in front of the others.
 */
export const REMINDERS_PER_RUN = 25;

/** However many are skipped, one run looks at no more than this many clinics (a bounded read; rule 8). */
export const MAX_LOOKED_AT_PER_RUN = 200;

/** A run stops starting new clinics after this long, well inside Vercel's 300-second limit on the Hobby plan. */
export const RUN_BUDGET_MS = 200_000;

/** What one run did. Counts only. */
export type ReminderRunResult = {
  /** False when email or the app's address is not set up here: nothing was read or sent. */
  configured: boolean;
  /** Clinics the list handed over. */
  checked: number;
  sent: number;
  /** Nothing due after all (another run sent it, setup finished), or no owner to send to. */
  skipped: number;
  /** Clerk did not answer, the record could not be written, or the send failed. */
  failed: number;
  /** True when the list was full, time ran out, or a refusal stopped the run: some may be left for the next run. */
  more: boolean;
  /** True when a refusal that would apply to every message (a revoked key, Resend down) stopped the run. */
  stopped: boolean;
};

/**
 * Whether a run's answer means the job is broken, rather than that it simply had little to do (audit, 2026-12-16:
 * the route used to answer 200 "ok" whatever happened). Broken: email or the app's address is not set up, so
 * nothing could be sent; the email service refused in a way that would hit every message; or something failed and
 * nothing at all was sent (Clerk or the database down for every clinic looked at). The route answers these with
 * ok: false and a 500, so the run shows as failed in Vercel's cron log.
 */
export function reminderRunBroken(result: ReminderRunResult): boolean {
  return !result.configured || result.stopped || (result.failed > 0 && result.sent === 0);
}

/** A refusal Resend gives about the message itself (its addresses or contents). Every other status applies to every message. */
const REFUSED_FOR_THIS_MESSAGE = 422;

export type ReminderRunOptions = {
  now?: Date;
  env?: EmailEnv & OriginEnv;
  fetch?: typeof fetch;
  /** A stand-in for Clerk's member lookup, for the tests. */
  member?: (clerkOrgId: string, userId: string) => Promise<Person | null>;
  limit?: number;
  /** The clock the time budget is measured on, for the tests. */
  clock?: () => number;
};

export async function runSetupReminders(options: ReminderRunOptions = {}): Promise<ReminderRunResult> {
  const env = options.env ?? (process.env as EmailEnv & OriginEnv);
  const now = options.now ?? new Date();
  const clock = options.clock ?? Date.now;
  const member = options.member ?? getMember;
  const limit = options.limit ?? REMINDERS_PER_RUN;
  const result: ReminderRunResult = { configured: false, checked: 0, sent: 0, skipped: 0, failed: 0, more: false, stopped: false };

  if (!emailIsConfigured(env)) return result;
  const origin = pickTrustedOrigin(null, env);
  if (!origin) return result;
  result.configured = true;

  const typedReplyTo = env.EMAIL_REPLY_TO?.trim() || undefined;
  const replyTo = usableReplyAddress(typedReplyTo) ?? undefined;
  // Words only: never the value itself.
  if (typedReplyTo && !replyTo) console.error("Setup reminders: EMAIL_REPLY_TO is not a plain email address, so the reminders go without a reply line");

  // Watch the status of each answer from Resend, to tell a refusal about one message from one about every message.
  const baseFetch = options.fetch ?? fetch;
  let lastStatus: number | null = null;
  const watchedFetch: typeof fetch = async (input, init) => {
    lastStatus = null;
    const response = await baseFetch(input, init);
    lastStatus = response.status;
    return response;
  };
  const started = clock();
  // The list is read a page at a time, and the run reads on past the clinics it skips (see REMINDERS_PER_RUN).
  let page = await listClinicsDueSetupReminder(now, limit);
  let index = 0;
  for (;;) {
    if (index >= page.length) {
      // This page is done. A short page was the end of the list; a full one may have more behind it.
      if (page.length < limit) break;
      if (result.checked >= MAX_LOOKED_AT_PER_RUN) {
        result.more = true;
        break;
      }
      const last = page[page.length - 1];
      page = await listClinicsDueSetupReminder(now, limit, { createdAt: last.createdAt, id: last.id });
      index = 0;
      continue;
    }
    if (result.sent + result.failed >= limit) {
      result.more = true;
      break;
    }
    if (clock() - started > RUN_BUDGET_MS) {
      result.more = true;
      break;
    }
    const clinic = page[index];
    index += 1;
    result.checked += 1;

    let owner: Person | null;
    try {
      owner = await member(clinic.clerkOrgId, clinic.ownerClerkUserId);
    } catch (error) {
      console.error("Setup reminders: the owner could not be read from Clerk", errorKind(error));
      result.failed += 1;
      continue;
    }
    if (!owner || owner.role !== "admin" || !owner.email.trim()) {
      result.skipped += 1;
      continue;
    }

    let claim: Awaited<ReturnType<typeof claimSetupReminder>>;
    try {
      claim = await claimSetupReminder(clinic.id, now);
    } catch (error) {
      console.error("Setup reminders: the record could not be written", errorKind(error));
      result.failed += 1;
      continue;
    }
    if (!claim) {
      result.skipped += 1;
      continue;
    }

    const message = setupReminderEmail(claim.progress, origin, Boolean(replyTo));
    const outcome = await sendEmail(
      { to: [owner.email], ...message, replyTo, idempotencyKey: setupReminderKey(clinic.id, claim.reminder) },
      { env, fetch: watchedFetch },
    );
    if (outcome.sent) {
      result.sent += 1;
    } else {
      // The reason is one word (refused, unreachable, ...). The reminder stays recorded, so it is not sent again.
      console.error("Setup reminders: a reminder was recorded but not sent", outcome.reason);
      result.failed += 1;
      if (!(outcome.reason === "refused" && lastStatus === REFUSED_FOR_THIS_MESSAGE)) {
        // It would be the same for every clinic after this one: stop, and leave them for the next run.
        console.error("Setup reminders: the run stopped, because the email service would refuse the rest too", outcome.reason);
        result.more = true;
        result.stopped = true;
        break;
      }
    }
  }
  return result;
}
