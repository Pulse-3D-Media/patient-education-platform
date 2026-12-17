/**
 * Keeps "Review change" and "Confirm" on Billing about the SAME picks
 * (audit item 15, Codex M12, 2026-12-16).
 *
 * The problem it solves: asking the server for a review takes a moment. If
 * the admin changes a pick while that answer is on its way, the answer for
 * the OLD picks used to arrive and be shown, and Confirm then sent the NEW
 * picks. When both came to the same total, the server could not tell, and a
 * plan the admin never saw reviewed was the one changed.
 *
 * The fix, in two plain parts:
 *   1. Every new pick bumps a counter. A review answer is shown only if the
 *      counter has not moved since the review was asked for; otherwise it is
 *      dropped and the admin presses Review again.
 *   2. Confirm sends a copy of the picks the review was made from, taken when
 *      Review was pressed, never whatever the boxes say at the moment of
 *      Confirm.
 *
 * No React here, so it can be tested on its own (review-ticket.test.ts).
 */

/** What Review was asked about: the counter at that moment, and a copy of the form's picks. */
export type ReviewTicket = { generation: number; picks: [string, string][] };

/** The "seen" values Confirm sends back with the picks (lib/plan-change.ts readChangeConfirm). */
export type ReviewSeen = {
  now: { atSeconds: number; dueNowCents: number } | null;
  renewal: { waiting: string } | null;
};

export function reviewTracker() {
  let generation = 0;
  return {
    /** Call on every change to a pick: an answer already on its way is now out of date. */
    picksChanged() {
      generation += 1;
    },
    /** Call when Review is pressed, with the form as it is right then. */
    start(form: FormData): ReviewTicket {
      const picks: [string, string][] = [];
      form.forEach((value, key) => {
        if (typeof value === "string") picks.push([key, value]);
      });
      return { generation, picks };
    },
    /** Is the answer for this ticket still about the picks on screen? */
    stillCurrent(ticket: ReviewTicket) {
      return ticket.generation === generation;
    },
  };
}

/** What Confirm sends: the reviewed picks (not the boxes as they are now), plus what the review showed. */
export function confirmFormData(ticket: ReviewTicket, seen: ReviewSeen): FormData {
  const data = new FormData();
  for (const [key, value] of ticket.picks) data.append(key, value);
  data.set("seenTiming", seen.now ? "now" : "renewal");
  if (seen.now) {
    data.set("seenAt", String(seen.now.atSeconds));
    data.set("seenDueNowCents", String(seen.now.dueNowCents));
  }
  // Which change was already waiting when this was reviewed, so a newer one is never replaced unseen (item 14).
  if (seen.renewal) data.set("seenWaiting", seen.renewal.waiting);
  return data;
}
