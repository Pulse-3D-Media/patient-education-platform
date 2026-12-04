import { prisma } from "./client";
import { NEEDS_LOOK } from "./billing";

/**
 * "Needs attention" on /pulse: the things Pulse staff must act on, gathered
 * in one place (audit finding D5, 2026-12-03). Pulse staff only: every
 * caller has already called requirePulseStaff().
 *
 * Nothing here changes what a state means. Each group is read from what the
 * app already records:
 *
 *   pastDue    clinics whose status is PAST_DUE (a renewal payment failed),
 *              the same effective status the clinic's own Billing page
 *              reads. No call to Stripe.
 *   noOwner    clinics with a Clerk organization and no account owner on
 *              record (the same rule as the "No account owner" flag).
 *   uploads    videos whose Mux upload looks stuck: "waiting" for longer
 *              than the upload address lasts (two hours, so nothing can
 *              arrive any more), "preparing" for longer than an hour (Mux
 *              usually takes a minute or two), or "failed".
 *   billing    notifications on /pulse/billing marked "Needs a look" that
 *              staff have not yet marked dealt with.
 *
 * Every group is a count in the database and at most ATTENTION_LIMIT rows.
 */

/** The most rows any one group shows; the count says how many there are. */
export const ATTENTION_LIMIT = 10;

/** A "waiting" upload older than this can no longer receive its file (UPLOAD_TIMEOUT_SECONDS in lib/mux.ts is two hours). */
export const STUCK_WAITING_MS = 2 * 60 * 60 * 1000;
/** A "preparing" upload older than this is well past Mux's usual minute or two. */
export const STUCK_PREPARING_MS = 60 * 60 * 1000;

/**
 * Which uploads count as stuck. The video row records no start time for an
 * upload, so its updatedAt is used: starting an upload and each change of
 * state write the row. An edit to the video's other fields moves it too, so
 * a stuck upload can show up to that much later; never earlier.
 */
function stuckUploadWhere(now: Date) {
  return {
    OR: [
      { muxUploadState: "waiting", updatedAt: { lt: new Date(now.getTime() - STUCK_WAITING_MS) } },
      { muxUploadState: "preparing", updatedAt: { lt: new Date(now.getTime() - STUCK_PREPARING_MS) } },
      { muxUploadState: "failed" },
    ],
  };
}

const PAST_DUE_WHERE = { status: "PAST_DUE" as const };
const NO_OWNER_WHERE = { clerkOrgId: { not: null }, ownerClerkUserId: null, deletedAt: null }; // a deleted clinic has no owner on purpose
const BILLING_LOOK_WHERE = { outcome: { startsWith: NEEDS_LOOK }, lookedAt: null };
// A clinic deleted on /pulse whose Stripe or Clerk step is not done yet (lib/clinic-deletion.ts).
const DELETION_LEFT_WHERE = { OR: [{ stripeDoneAt: null }, { clerkDoneAt: null }] };

/**
 * How many things need attention, in total. Four COUNTs sent in one
 * transaction (one round trip's worth of work, each on a small table). Read
 * by the /pulse layout for the badge on the rail.
 */
export async function countNeedingAttention(now: Date = new Date()): Promise<number> {
  const counts = await prisma.$transaction([
    prisma.clinic.count({ where: PAST_DUE_WHERE }),
    prisma.clinic.count({ where: NO_OWNER_WHERE }),
    prisma.video.count({ where: stuckUploadWhere(now) }),
    prisma.billingEvent.count({ where: BILLING_LOOK_WHERE }),
    prisma.clinicDeletion.count({ where: DELETION_LEFT_WHERE }),
  ]);
  return counts.reduce((sum, n) => sum + n, 0);
}

/** Everything the Needs attention page shows: each group's count and its first rows. */
export async function listNeedingAttention(now: Date = new Date()) {
  const [pastDueTotal, pastDue, noOwnerTotal, noOwner, uploadsTotal, uploads, billingTotal, billing, deletionsTotal, deletions] = await prisma.$transaction([
    prisma.clinic.count({ where: PAST_DUE_WHERE }),
    prisma.clinic.findMany({
      where: PAST_DUE_WHERE,
      // Most urgent first: the grace period that ends soonest (an ended one first of all).
      orderBy: [{ graceEndsAt: { sort: "asc", nulls: "first" } }, { id: "asc" }],
      take: ATTENTION_LIMIT,
      select: { id: true, name: true, graceEndsAt: true, billing: { select: { paymentFailedAt: true } } },
    }),
    prisma.clinic.count({ where: NO_OWNER_WHERE }),
    prisma.clinic.findMany({
      where: NO_OWNER_WHERE,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: ATTENTION_LIMIT,
      select: { id: true, name: true, createdAt: true },
    }),
    prisma.video.count({ where: stuckUploadWhere(now) }),
    prisma.video.findMany({
      where: stuckUploadWhere(now),
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: ATTENTION_LIMIT,
      select: { id: true, title: true, muxUploadState: true, updatedAt: true },
    }),
    prisma.billingEvent.count({ where: BILLING_LOOK_WHERE }),
    prisma.billingEvent.findMany({
      where: BILLING_LOOK_WHERE,
      orderBy: [{ receivedAt: "desc" }, { id: "asc" }],
      take: ATTENTION_LIMIT,
      select: { id: true, type: true, clinicId: true, outcome: true, receivedAt: true },
    }),
    prisma.clinicDeletion.count({ where: DELETION_LEFT_WHERE }),
    prisma.clinicDeletion.findMany({
      where: DELETION_LEFT_WHERE,
      orderBy: [{ deletedAt: "asc" }, { id: "asc" }],
      take: ATTENTION_LIMIT,
      select: { clinicId: true, deletedAt: true, stripeDoneAt: true, clerkDoneAt: true },
    }),
  ]);

  return {
    total: pastDueTotal + noOwnerTotal + uploadsTotal + billingTotal + deletionsTotal,
    pastDue: {
      total: pastDueTotal,
      rows: pastDue.map((c) => ({ id: c.id, name: c.name, failedAt: c.billing?.paymentFailedAt ?? null, graceEndsAt: c.graceEndsAt })),
    },
    noOwner: { total: noOwnerTotal, rows: noOwner },
    deletions: { total: deletionsTotal, rows: deletions },
    uploads: { total: uploadsTotal, rows: uploads },
    billing: {
      total: billingTotal,
      // The outcome without its "Needs a look: " start, which the group's heading already says.
      rows: billing.map((e) => ({ ...e, outcome: (e.outcome ?? "").slice(NEEDS_LOOK.length) })),
    },
  };
}

/**
 * Mark one "Needs a look" notification as dealt with, under the staff
 * member's name. Safe to repeat and to press from two tabs at once: the
 * write only touches a row that is still not dealt with, so the first press
 * wins and records who and when, and every later press changes nothing.
 * The notification itself, its status and its outcome are kept as they
 * were; nothing is deleted. Answers whether this press was the one that
 * marked it.
 */
export async function markBillingEventLooked(eventId: string, staffName: string, now: Date = new Date()): Promise<boolean> {
  const result = await prisma.billingEvent.updateMany({
    where: { id: eventId, ...BILLING_LOOK_WHERE },
    data: { lookedAt: now, lookedByName: staffName.slice(0, 200) },
  });
  return result.count === 1;
}
