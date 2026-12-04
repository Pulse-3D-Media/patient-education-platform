/**
 * Setting up a clinic by hand, from /pulse (the guided set-up at
 * /pulse/clinics/<id>/setup). A plain rule with no server imports, so the
 * page, the clinics table and the server's own check all read the same one.
 *
 * A clinic Pulse staff set up by hand (a large practice or a hospital, which
 * is "talk to us" and never self-serve) may only be opened once three things
 * are in place, in this order:
 *
 *   1. the plan: at least one category and at least one seat;
 *   2. how it is paid: managed by Pulse (invoiced by hand). A clinic that
 *      pays by card opens itself when its payment goes through, so it is
 *      never opened from here;
 *   3. an account owner: one on record, or the owner invitation sent from the
 *      guided set-up, waiting to be accepted (whoever accepts it becomes the
 *      owner by themselves, if the clinic still has none).
 *
 * Opening is the last step, and the server checks all three again, under the
 * clinic's lock, right before it opens (openClinicAfterSetup in
 * lib/db/clinics.ts). Hiding the button is only a courtesy.
 */

/** What is still missing before a clinic may be opened, in the order it should be done. */
export type SetupGap = "plan" | "payment" | "owner";

/** The facts the rule reads. All from our own row, except ownerInvited, which is Clerk's. */
export type SetupFacts = {
  categories: readonly string[];
  surgeonSeats: number;
  managedByPulse: boolean;
  hasOwner: boolean;
  /** An open owner invitation (sent from the guided set-up) in the clinic's organization. Null when Clerk could not be asked. */
  ownerInvited: boolean | null;
};

/** What each gap says on the screen. */
export const SETUP_GAP_WORDS: Record<SetupGap, string> = {
  plan: "Plan: at least one category and one seat",
  payment: "Payment: managed by Pulse",
  owner: "Account owner: one on record, or an owner invitation",
};

/** The steps still missing, in order. Empty means the clinic may be opened. */
export function setupGaps(facts: SetupFacts): SetupGap[] {
  const gaps: SetupGap[] = [];
  if (facts.categories.length === 0 || !(facts.surgeonSeats > 0)) gaps.push("plan");
  if (!facts.managedByPulse) gaps.push("payment");
  // An owner on record is enough. Without one, only an invitation Clerk confirms counts; a Clerk that could not be asked counts as no.
  if (!facts.hasOwner && facts.ownerInvited !== true) gaps.push("owner");
  return gaps;
}

/** The sentence a refused opening says. */
export function setupRefusal(gaps: readonly SetupGap[]): string {
  return `Not opened yet. Still missing: ${gaps.map((gap) => SETUP_GAP_WORDS[gap]).join("; ")}.`;
}

/** The reason kept with the status when a clinic is opened from the guided set-up. */
export const SETUP_OPEN_REASON = "Set up by hand on /pulse: plan, payment and account owner in place.";
