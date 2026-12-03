/**
 * The quick checks behind "Confirming your payment" (Confirming.tsx), as a plain function with everything it
 * touches handed in, so the timing can be tested with fake timers (confirming-flow.test.ts). Pure and safe for
 * the browser: no server imports.
 *
 * When the screen appears it asks the server to check with Stripe at once, then every two seconds or so, six
 * checks in all (about ten seconds). Each check is the same "Check again" path (checkPaymentAction, which runs
 * the reconcile the webhook runs), so the server stays the only judge: nothing opens until Stripe says the
 * invoice is paid. After the quick checks, the screen falls back to its slower page reloads and the button.
 *
 * Bounded: a fixed number of checks, never two at once (the next waits for the last to finish, however slow),
 * and it stops for good when the tab is hidden or the screen goes. A check that fails or throws shows the
 * person nothing; the next one, or the fallback, carries on.
 */

/** How many quick checks, and how far apart (counted from the end of the last one). The first is at once. */
export const QUICK_CHECKS = 6;
export const QUICK_EVERY_MS = 2000;

export type QuickCheckDeps = {
  /** Ask the server to check with Stripe. Resolves true when the payment is confirmed. */
  check(): Promise<boolean>;
  /** Ask the server to draw the page again (it shows the confirmed page once the record says so). */
  refresh(): void;
  /** The tab is hidden: stop, and leave the rest to the fallback and the webhook. */
  hidden(): boolean;
  /** The quick checks are over (all used, confirmed, or stopped by a hidden tab). Not called after stop(). */
  done(): void;
  timers: { set(run: () => void, ms: number): unknown; clear(handle: unknown): void };
};

/** Starts the quick checks. Returns stop(), for when the screen goes. */
export function runQuickChecks(deps: QuickCheckDeps): () => void {
  let stopped = false;
  let made = 0;
  let timer: unknown = null;

  const finish = () => {
    if (stopped) return;
    stopped = true;
    deps.done();
  };

  async function one() {
    timer = null;
    if (stopped) return;
    if (deps.hidden()) return finish();
    made += 1;
    let confirmed = false;
    try {
      confirmed = await deps.check();
    } catch {
      // Nothing for the person to see: the server logs its own failures, and the next check carries on.
    }
    if (stopped) return;
    deps.refresh();
    if (confirmed || made >= QUICK_CHECKS) return finish();
    timer = deps.timers.set(() => void one(), QUICK_EVERY_MS);
  }

  void one();
  return () => {
    stopped = true;
    if (timer !== null) deps.timers.clear(timer);
    timer = null;
  };
}
