import "server-only";
import { readDeletionReason } from "./clinic-deletion-rules";
import {
  getClinicDeletion,
  markClerkStepDone,
  markClerkStepFailed,
  markClinicDeleted,
  markStripeStepDone,
  markStripeStepFailed,
  type MarkDeletedOutcome,
} from "./db/clinic-deletion";
import { errorKind } from "./error-kind";
import { deleteOrganizationInClerk } from "./people";
import { demoCleanupStripe } from "./stripe";

/**
 * Deleting a clinic at its own request, from its /pulse page (Evan's eight
 * decisions of 2026-12-04, in docs/decisions.md).
 *
 * Three steps, always in this order (decision 8):
 *   1. Our database, in one transaction (lib/db/clinic-deletion.ts): blank
 *      the clinic, stop its links and printed codes, empty its Notes and
 *      write the deletion record with "Stripe to do, Clerk to do". From here
 *      on the clinic is gone from the app, whatever happens next.
 *   2. Stripe: cancel the subscription now (no refund from the app; the
 *      customer stays in Stripe). Before Clerk, because a subscription left
 *      running could renew.
 *   3. Clerk: delete the organization (members' own accounts stay).
 *
 * Who is the source of truth for what:
 *   - that the clinic is deleted, and which outside steps are left: the
 *     ClinicDeletion record, in our database;
 *   - whether the subscription is still running: Stripe (step 2 asks it, and
 *     an already-cancelled or missing subscription counts as done);
 *   - whether the organization still exists: Clerk (a missing one counts as
 *     done).
 *
 * When step 2 or 3 fails, the record keeps the id and the kind of failure
 * (never its message), the clinic page shows "Try again", and Needs
 * attention lists the clinic until both are done. finishClinicDeletion() is
 * safe to run any number of times: a done step is skipped, and each outside
 * call is harmless to repeat. If Stripe fails, Clerk is still tried: the two
 * do not depend on each other, and leaving the organization in place helps
 * nobody.
 */

/** The outside services, handed in so the tests use stand-ins. */
export type DeletionServices = {
  /** Cancel this subscription now, only if it carries this clinic's id. Already cancelled or gone counts as done. */
  cancelSubscription(subscriptionId: string, clinicId: string): Promise<void>;
  /** Delete this organization. Already gone counts as done. */
  deleteOrganization(clerkOrgId: string): Promise<void>;
};

const realServices: DeletionServices = {
  cancelSubscription: (subscriptionId, clinicId) => demoCleanupStripe.cancelSubscription(subscriptionId, clinicId),
  deleteOrganization: deleteOrganizationInClerk,
};

/** Where the outside steps stand after a try. */
export type OutsideSteps = { stripeDone: boolean; clerkDone: boolean };

/** What pressing Delete did. */
export type DeleteClinicResult =
  | { kind: "refused"; reason: Extract<MarkDeletedOutcome, { kind: "refused" }>["reason"] | "no-reason" }
  | ({ kind: "deleted" } & OutsideSteps);

/** Delete a clinic: the database step, then Stripe and Clerk. Every check is made on the server. */
export async function deleteClinic(
  clinicId: string,
  input: { typedName: unknown; reason: unknown; staffUserId: string; staffName: string },
  services: DeletionServices = realServices,
): Promise<DeleteClinicResult> {
  const reason = readDeletionReason(input.reason);
  if (!reason) return { kind: "refused", reason: "no-reason" };
  const typedName = typeof input.typedName === "string" ? input.typedName : "";

  const outcome = await markClinicDeleted(clinicId, { typedName, reason, staffUserId: input.staffUserId, staffName: input.staffName });
  if (outcome.kind === "refused") return outcome;
  return { kind: "deleted", ...(await finishClinicDeletion(clinicId, services)) };
}

/**
 * Run whichever outside steps are still to do, Stripe first, and record the
 * result of each. Returns where both stand. For a clinic that was never
 * deleted, nothing is done and both read as done.
 */
export async function finishClinicDeletion(clinicId: string, services: DeletionServices = realServices): Promise<OutsideSteps> {
  const deletion = await getClinicDeletion(clinicId);
  if (!deletion) return { stripeDone: true, clerkDone: true };

  let stripeDone = deletion.stripeDoneAt !== null;
  if (!stripeDone) {
    try {
      if (deletion.stripeSubscriptionId) await services.cancelSubscription(deletion.stripeSubscriptionId, clinicId);
      await markStripeStepDone(clinicId);
      stripeDone = true;
    } catch (error) {
      const kind = errorKind(error);
      console.error("Clinic deletion: the Stripe step failed", kind);
      await markStripeStepFailed(clinicId, kind);
    }
  }

  let clerkDone = deletion.clerkDoneAt !== null;
  if (!clerkDone) {
    try {
      if (deletion.clerkOrgId) await services.deleteOrganization(deletion.clerkOrgId);
      await markClerkStepDone(clinicId);
      clerkDone = true;
    } catch (error) {
      const kind = errorKind(error);
      console.error("Clinic deletion: the Clerk step failed", kind);
      await markClerkStepFailed(clinicId, kind);
    }
  }

  return { stripeDone, clerkDone };
}
