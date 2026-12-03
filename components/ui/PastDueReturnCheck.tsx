"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { shouldCheckOnReturn } from "@/lib/return-check";

/**
 * Brings an admin page of a past-due clinic up to date by itself when the
 * person comes back to it, so nobody has to refresh after paying on
 * Stripe's invoice page (which has no way back to the app) and pressing
 * the browser's Back button. Evan's walkthrough of PR #147, 2026-12-03.
 *
 * Drawn only while the clinic's status is PAST_DUE, and only for an admin
 * (AdminFrame and the Billing page decide that on the server), so a healthy
 * clinic's pages carry none of this.
 *
 * "Coming back" is the tab becoming visible again (visibilitychange), the
 * window regaining focus, or the page being restored from the browser's
 * back/forward cache (pageshow with persisted). Never on a timer.
 *
 * On Billing, `check` is the Check with Stripe action, which asks Stripe and
 * rechecks on the server that the person is an admin of the clinic, so it
 * works on a preview too, where Stripe's notifications do not arrive. On the
 * other admin pages there is no `check`: only the page's own data is read
 * again (router.refresh()), and Stripe is never asked from those pages.
 * The limits are in lib/return-check.ts.
 *
 * Draws nothing.
 */
export function PastDueReturnCheck({ check }: { check?: () => Promise<unknown> }) {
  const router = useRouter();
  const lastCheck = useRef<number | null>(null);
  const busy = useRef(false);

  useEffect(() => {
    const onReturn = () => {
      if (!shouldCheckOnReturn({ now: Date.now(), lastCheck: lastCheck.current, hidden: document.visibilityState === "hidden", busy: busy.current })) return;
      lastCheck.current = Date.now();
      busy.current = true;
      void (async () => {
        try {
          // The action says nothing to the person here: a failed look leaves the page as it was.
          if (check) await check();
        } catch {
          // Nothing to show: the page simply stays as it was.
        } finally {
          busy.current = false;
          router.refresh();
        }
      })();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) onReturn();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [check, router]);

  return null;
}
