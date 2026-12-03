import type { ReactNode } from "react";
import { AdminPills } from "@/components/ui/AdminPills";
import { ClinicShell } from "@/components/ui/ClinicShell";
import { PastDueReturnCheck } from "@/components/ui/PastDueReturnCheck";
import { PaymentFailedNotice, paymentFailedNoticeShown } from "@/components/ui/PaymentFailedNotice";
import type { CurrentClinic } from "@/lib/clinic";

/**
 * The frame every clinic admin page draws itself inside: the same frame as
 * the library (ClinicShell and its side rail, Evan, 2026-11-20: Home,
 * Library and one Admin link to the overview) in the clinic's own branding,
 * then the row of admin pills at the top of the page on every screen size
 * (AdminPills, Evan, 2026-12-03), then the page's own title and content.
 *
 * Only the page decides whether the person may see it: this frame is
 * drawn AFTER the page has checked that they are an admin (a member gets
 * <AdminsOnly /> with no frame and no navigation). A closed clinic's admin
 * does get the frame, so the row of pills is how they reach Billing, the
 * page that stays open when the rest is closed (the other pages say calmly
 * that the clinic is closed, with a button to Billing).
 * (The rail also lists the library, whose pages say for themselves that the
 * clinic is closed: a link shown grants nothing.)
 *
 * `bare` is for the pages that lay themselves out: the list-and-detail
 * pages (SplitView.tsx), whose title sits at the top of the list, and the
 * one-column pages that draw their own header (DetailParts.tsx). Every page
 * still has exactly one main landmark and one top-level heading.
 *
 * It takes the clinic the page already fetched (requireClinicPage), so the
 * branding, the categories and the setup reminder cost no extra read. The
 * look is worked out on the server (ClinicShell, staffLook()), and only the
 * checked values go to the browser.
 */
export function AdminFrame({
  clinic,
  title,
  intro,
  wide = false,
  bare = false,
  paymentNotice = true,
  children,
}: {
  clinic: CurrentClinic;
  /** The page's title. Not drawn when `bare` is set: the page draws its own. */
  title: string;
  /** One or two plain sentences under the title, or nothing. */
  intro?: ReactNode;
  /** True for the pages that hold lists (shared links), which want the full width. */
  wide?: boolean;
  /** True for a page that lays itself out (see above). */
  bare?: boolean;
  /**
   * Under the pills, while the clinic's card payment has failed (status
   * PAST_DUE), one amber line points to Billing (PaymentFailedNotice, audit
   * finding C7, 2026-12-03). It reads only the status already on `clinic`.
   * False on Billing, which leads with the problem itself.
   */
  paymentNotice?: boolean;
  children: ReactNode;
}) {
  const pageNav = (
    <>
      <AdminPills />
      {paymentNotice && paymentFailedNoticeShown(clinic) && (
        <>
          <PaymentFailedNotice />
          {/* Reads the page again when the person comes back, so the line goes once the payment has gone through. */}
          <PastDueReturnCheck />
        </>
      )}
    </>
  );
  if (bare) {
    return (
      <ClinicShell clinic={clinic} showAdmin={clinic.isAdmin} pageNav={pageNav}>
        <main>{children}</main>
      </ClinicShell>
    );
  }
  return (
    <ClinicShell clinic={clinic} showAdmin={clinic.isAdmin} pageNav={pageNav}>
      <main className="px-4 py-6 sm:px-8 sm:py-8">
        <div className={`mx-auto ${wide ? "max-w-6xl" : "max-w-4xl"}`}>
          <header>
            <h1 className="text-2xl font-semibold sm:text-3xl">{title}</h1>
            {intro && <p className="mt-1 max-w-2xl text-ink-soft">{intro}</p>}
          </header>
          {children}
        </div>
      </main>
    </ClinicShell>
  );
}
