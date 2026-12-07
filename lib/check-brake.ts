/**
 * A brake on how often one clinic can make the server ask Stripe where its
 * payment stands ("Check again" on the return page and "Check with Stripe"
 * on Billing, both in app/admin/billing/actions.ts).
 *
 * The rule: one real check per clinic per CHECK_INTERVAL_MS (10 seconds).
 * A press inside that window does not ask Stripe again: it gets the answer
 * of the check that already ran (or, if that check is still running, waits
 * for it and shares its answer), so two presses at once make one call to
 * Stripe, and the page looks as if the check ran and nothing changed.
 * A check that fails is forgotten at once, so the next press tries again.
 *
 * Plain on purpose, with no server imports, so it can be tested on its own.
 *
 * What it is NOT: a guarantee. The memory it keeps belongs to one running
 * server instance, and Vercel may run several, so each one brakes on its own.
 * The browser has its own limit too (lib/return-check.ts); this is the one
 * the server keeps, whatever the browser sends.
 */

export const CHECK_INTERVAL_MS = 10_000;

type Entry<T> = { startedAt: number; answer: Promise<T> };

export class CheckBrake<T> {
  private entries = new Map<string, Entry<T>>();

  constructor(
    private intervalMs: number = CHECK_INTERVAL_MS,
    private clock: () => number = Date.now,
  ) {}

  /**
   * Run `check` for `key` (a clinic id), unless a check for that key started
   * less than the interval ago: then return that check's answer instead.
   * `fresh` says whether this call made a new check.
   */
  async run(key: string, check: () => Promise<T>): Promise<{ answer: T; fresh: boolean }> {
    const now = this.clock();
    this.forgetOld(now);

    const recent = this.entries.get(key);
    if (recent && now - recent.startedAt < this.intervalMs) {
      return { answer: await recent.answer, fresh: false };
    }

    const answer = check();
    const entry: Entry<T> = { startedAt: now, answer };
    this.entries.set(key, entry);
    try {
      return { answer: await answer, fresh: true };
    } catch (error) {
      // A failed check is not remembered: the next press asks Stripe again.
      if (this.entries.get(key) === entry) this.entries.delete(key);
      throw error;
    }
  }

  /** Drop entries past the interval, so the map never grows past the clinics pressing right now. */
  private forgetOld(now: number) {
    for (const [key, entry] of this.entries) {
      if (now - entry.startedAt >= this.intervalMs) this.entries.delete(key);
    }
  }
}
