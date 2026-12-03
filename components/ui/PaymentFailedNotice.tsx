import Link from "next/link";
import type { ClinicStatus } from "@prisma/client";

/**
 * The one line at the top of the admin pages while a clinic's card payment
 * has failed (audit finding C7, 2026-12-03). It is a pointer to Billing and
 * nothing more: no amount, no date, no plan, because plan and billing detail
 * live only on /admin/billing (CLAUDE.md, "The four surfaces").
 *
 * WHEN. The clinic's status is PAST_DUE: the same reading /admin/billing
 * uses for "Payment failed" and "Past due". The status is already on the
 * clinic every admin page has fetched, so this costs no read at all, and it
 * never asks Stripe. A clinic Pulse manages, or one staff hold open or
 * paused by hand, never has the status PAST_DUE (lib/billing-state.ts), so it
 * never sees this. It goes away by itself once the payment goes through and
 * the status moves on; there is no dismiss button.
 *
 * WHO. Only an admin of the clinic: AdminFrame draws it only for an admin,
 * after the page has checked that on the server. Members never see it, and
 * the library never draws it (the speed rule).
 *
 * Amber, never red, like the rest of the app's warnings.
 */
export function paymentFailedNoticeShown(clinic: { status: ClinicStatus; isAdmin: boolean }): boolean {
  return clinic.isAdmin && clinic.status === "PAST_DUE";
}

/** The words, kept here so the tests can read them. */
export const PAYMENT_FAILED_NOTICE = "Your last payment did not go through. Update your card on Billing.";

export function PaymentFailedNotice() {
  return (
    <p
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-warn/40 bg-warn/10 px-4 py-2.5 text-[15px] text-ink sm:px-8"
    >
      <span>
        <span aria-hidden="true" className="mr-2 inline-block h-2 w-2 rounded-sm bg-warn align-middle" />
        {PAYMENT_FAILED_NOTICE}
      </span>
      <Link
        href="/admin/billing"
        className="font-semibold text-warn underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-bright"
      >
        Go to Billing
      </Link>
    </p>
  );
}
