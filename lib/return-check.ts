/**
 * When an admin page of a past-due clinic should look again at where the
 * payment stands, as the person comes back to it (from Stripe's invoice
 * page, another tab, or the browser's Back button). Pure, so the tests can
 * read it; PastDueReturnCheck (components/ui) is the only caller.
 *
 * At most one look per return: nothing while the page is hidden, nothing
 * while a look is already running, and nothing within RETURN_CHECK_GAP_MS of
 * the last one, so flicking between tabs cannot ask Stripe again and again.
 * Check with Stripe has no limit of its own on the server, so this is the
 * limit (one every 10 seconds per open page).
 */

/** The shortest time between two looks from one open page. */
export const RETURN_CHECK_GAP_MS = 10_000;

export function shouldCheckOnReturn(args: { now: number; lastCheck: number | null; hidden: boolean; busy: boolean }): boolean {
  if (args.hidden || args.busy) return false;
  return args.lastCheck === null || args.now - args.lastCheck >= RETURN_CHECK_GAP_MS;
}
