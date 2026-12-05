import { DELETED_CLINIC_NAME, deletableAccess, typedNameMatches } from "@/lib/clinic-deletion-rules";
import { prisma } from "./client";
import { readClinicLocked } from "./clinic-lock";

/**
 * Deleting a clinic at its own request: the database step and the record of
 * the two outside steps (Evan, 2026-12-04). lib/clinic-deletion.ts runs the
 * whole thing; this file only reads and writes our tables.
 *
 * "Delete" means blank, not remove (decision 1): the clinic's row and its
 * links stay, so the Pulse reports' counts for past months do not change,
 * but every detail that names the clinic or one of its people is
 * overwritten, its Notes log is emptied (the ClinicDeletion record replaces
 * it), its seats, invitations and library hearts are removed, and its links
 * and printed QR codes stop at once (decision 2).
 */

/** What the database step did. */
export type MarkDeletedOutcome =
  | { kind: "deleted" }
  | { kind: "refused"; reason: "not-found" | "already-deleted" | "not-closed" | "wrong-name" };

/** The sentence on a billing notification once its clinic is deleted. Does not begin "Needs a look", so it leaves Needs attention. */
export const DELETED_EVENT_OUTCOME = "Cleared when the clinic was deleted.";

/**
 * The database step, all in one transaction under the clinic's row lock, so
 * two staff pressing at once end in one deletion and one record: the second
 * waits for the lock, then finds the clinic already deleted.
 *
 * Every check is made here, on the server, after the lock: the clinic must
 * exist, not be deleted already, be paused or cancelled by hand, and the
 * typed name must match its name as it is now. The reason has been checked
 * by the caller (readDeletionReason).
 *
 * The Stripe subscription id is moved from the clinic's billing row onto
 * the record, so from this moment a Stripe notification about it finds no
 * clinic and is ignored. The Clerk organization id is copied onto the record
 * and stays on the clinic until the Clerk step has deleted the organization:
 * until then a former member who signs in still lands on this clinic, which
 * is closed, and is never offered a new one (upsertClinicForClerkOrg and the
 * Clerk webhook leave a deleted clinic alone). A clinic with no subscription
 * or no organization has that step marked done at once.
 */
export async function markClinicDeleted(
  clinicId: string,
  input: { typedName: string; reason: string; staffUserId: string; staffName: string },
  now: Date = new Date(),
): Promise<MarkDeletedOutcome> {
  return prisma.$transaction(
    async (tx) => {
      const clinic = await readClinicLocked(tx, clinicId, { name: true, staffAccess: true, deletedAt: true, clerkOrgId: true }, { includeDeleted: true });
      if (!clinic) return { kind: "refused", reason: "not-found" };
      if (clinic.deletedAt) return { kind: "refused", reason: "already-deleted" };
      if (!deletableAccess(clinic.staffAccess)) return { kind: "refused", reason: "not-closed" };
      if (!typedNameMatches(input.typedName, clinic.name)) return { kind: "refused", reason: "wrong-name" };

      const where = { clinicId };
      const billing = await tx.clinicBilling.findUnique({ where, select: { stripeSubscriptionId: true } });
      const subscriptionId = billing?.stripeSubscriptionId ?? null;

      // Our link to Stripe is removed (decision 3): the customer stays in Stripe.
      await tx.clinicBilling.updateMany({ where, data: { stripeCustomerId: null, stripeSubscriptionId: null } });

      // The clinic's own details, blanked. Plan, seats, categories, setup and
      // the dates stay: they name nobody, and the reports read them.
      await tx.clinic.update({
        where: { id: clinicId },
        data: {
          name: DELETED_CLINIC_NAME,
          phone: null,
          logoUrl: null,
          brandColor: null,
          brandFont: null,
          brandTheme: null,
          noticeText: null,
          notes: null,
          statusReason: null,
          statusChangedBy: "Pulse 3D staff",
          statusChangedAt: now,
          ownerClerkUserId: null,
          staffAccess: "CANCELED",
          status: "CANCELED",
          graceEndsAt: null,
          deletedAt: now,
        },
      });

      // People: seats, invitation holds and library hearts and plays go; the
      // names on links, printed codes and requests are blanked.
      await tx.seatAllocation.deleteMany({ where });
      await tx.seatInvitation.deleteMany({ where });
      await tx.personalVideo.deleteMany({ where });
      await tx.share.updateMany({ where, data: { senderName: null, senderUserId: null } });
      await tx.qrCode.updateMany({ where, data: { senderUserId: "", senderFallbackName: null, label: null } });
      await tx.officeSendRequest.updateMany({ where, data: { requesterUserId: "", requesterName: null } });
      await tx.billingPlan.updateMany({ where, data: { acceptedById: "", acceptedByName: "" } });

      // Links and printed codes stop now (decision 2). A link keeps its play
      // starts and its dates otherwise, for the reports; a code is retired,
      // the way an office retires one, and frees its one-live-code slot.
      await tx.share.updateMany({ where: { clinicId, expiresAt: { gt: now } }, data: { expiresAt: now } });
      await tx.qrCode.updateMany({ where: { clinicId, retiredAt: null }, data: { retiredAt: now } });
      await tx.qrCode.updateMany({ where, data: { liveKey: null } });
      await tx.officeSendRequest.updateMany({ where: { clinicId, linkMadeAt: null, dismissedAt: null }, data: { dismissedAt: now } });

      // Stripe notifications about this clinic: the free text and the Stripe
      // ids go, and one still waiting to be tried again is set aside (there is
      // nothing left to bring into line).
      await tx.billingEvent.updateMany({ where, data: { outcome: DELETED_EVENT_OUTCOME, stripeCustomerId: null, stripeSubscriptionId: null, lastErrorCode: null } });
      await tx.billingEvent.updateMany({ where: { clinicId, status: { in: ["RECEIVED", "FAILED"] } }, data: { status: "IGNORED" } });

      // The Notes log is emptied; the record below replaces it.
      await tx.clinicNote.deleteMany({ where });

      await tx.clinicDeletion.create({
        data: {
          clinicId,
          reason: input.reason,
          deletedById: input.staffUserId,
          deletedByName: input.staffName,
          deletedAt: now,
          stripeSubscriptionId: subscriptionId,
          stripeDoneAt: subscriptionId ? null : now,
          clerkOrgId: clinic.clerkOrgId,
          clerkDoneAt: clinic.clerkOrgId ? null : now,
        },
      });
      return { kind: "deleted" };
    },
    { timeout: 30_000 },
  );
}

const DELETION_FIELDS = {
  clinicId: true,
  reason: true,
  deletedByName: true,
  deletedAt: true,
  stripeSubscriptionId: true,
  stripeDoneAt: true,
  stripeErrorKind: true,
  clerkOrgId: true,
  clerkDoneAt: true,
  clerkErrorKind: true,
} as const;

/** One clinic's deletion record, or null when it has not been deleted. */
export async function getClinicDeletion(clinicId: string) {
  return prisma.clinicDeletion.findUnique({ where: { clinicId }, select: DELETION_FIELDS });
}

/** Record that the Stripe step finished: the subscription id is cleared, so nothing on our side points at it any more. */
export async function markStripeStepDone(clinicId: string, now: Date = new Date()) {
  await prisma.clinicDeletion.updateMany({ where: { clinicId, stripeDoneAt: null }, data: { stripeDoneAt: now, stripeSubscriptionId: null, stripeErrorKind: null } });
}

/** Record that the Stripe step failed this time, by the kind of failure only. The id stays, for the next try. */
export async function markStripeStepFailed(clinicId: string, errorKind: string) {
  await prisma.clinicDeletion.updateMany({ where: { clinicId, stripeDoneAt: null }, data: { stripeErrorKind: errorKind.slice(0, 100) } });
}

/** Record that the Clerk step finished: the organization id is cleared from the record and from the clinic, together. */
export async function markClerkStepDone(clinicId: string, now: Date = new Date()) {
  await prisma.$transaction([
    prisma.clinicDeletion.updateMany({ where: { clinicId, clerkDoneAt: null }, data: { clerkDoneAt: now, clerkOrgId: null, clerkErrorKind: null } }),
    prisma.clinic.updateMany({ where: { id: clinicId, deletedAt: { not: null } }, data: { clerkOrgId: null } }),
  ]);
}

/** Record that the Clerk step failed this time, by the kind of failure only. */
export async function markClerkStepFailed(clinicId: string, errorKind: string) {
  await prisma.clinicDeletion.updateMany({ where: { clinicId, clerkDoneAt: null }, data: { clerkErrorKind: errorKind.slice(0, 100) } });
}

/** How many deletions to show at most on Needs attention. */
export const UNFINISHED_DELETIONS_LIMIT = 10;

/** Deletions whose Stripe or Clerk step is not done yet, oldest first, at most `limit`, with the full count. */
export async function listUnfinishedDeletions(limit: number = UNFINISHED_DELETIONS_LIMIT) {
  const where = { OR: [{ stripeDoneAt: null }, { clerkDoneAt: null }] };
  const [rows, total] = await prisma.$transaction([
    prisma.clinicDeletion.findMany({ where, orderBy: { deletedAt: "asc" }, take: limit, select: DELETION_FIELDS }),
    prisma.clinicDeletion.count({ where }),
  ]);
  return { rows, total };
}
