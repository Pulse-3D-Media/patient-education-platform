"use client";

import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { AdminPills } from "@/components/ui/AdminPills";
import { AppShell } from "@/components/ui/AppShell";
import type { ClinicShellProps } from "@/components/ui/ClinicShell";
import { adminPathHasFrame, adminPathShowsPaymentNotice } from "@/lib/admin-nav";

/**
 * The frame around every admin page: the side rail, the top bar with the
 * clinic's logo, and (for admins) the row of pills, drawn ONCE by the admin
 * layout, so moving between admin pages keeps the very same elements on
 * screen and only the page area changes, as in the library. Before
 * 2026-12-04 each page drew its own frame, so every move took the frame
 * down and put a new one up, and the logo blinked while it loaded again.
 *
 * Everything here is about looks. Who may see a page is still decided by
 * the page itself, on the server, on every request (rule 8): a layout is
 * not run again on each move, so it never decides access.
 *
 * Decided from the address, on the client, because a layout does not know
 * which page is inside it:
 *   - the printable pages (the pamphlet, a printed code) get no frame at all
 *     (adminPathHasFrame in lib/admin-nav.ts);
 *   - the failed-payment line under the pills is left off Billing
 *     (adminPathShowsPaymentNotice).
 * The active pill and the rail's active entry follow the address by
 * themselves (AdminPills and SideRail read it).
 *
 * `shell` is null when the clinic could not be read; then there is no frame
 * and the page inside fails and says so (error.tsx). `paymentNotice` is the
 * line and its return check, drawn on the server, or null when the clinic's
 * payment has not failed or the person is not an admin.
 */
export function AdminChrome({
  shell,
  isAdmin,
  paymentNotice,
  children,
}: {
  shell: ClinicShellProps | null;
  isAdmin: boolean;
  paymentNotice: ReactNode;
  children: ReactNode;
}) {
  const pathname = usePathname();
  if (!shell || !adminPathHasFrame(pathname)) return <>{children}</>;
  // A member who opens an admin address sees "admins only" inside the frame with no pills, as before.
  const pageNav = isAdmin ? (
    <>
      <AdminPills />
      {adminPathShowsPaymentNotice(pathname) && paymentNotice}
    </>
  ) : undefined;
  return (
    <AppShell {...shell} pageNav={pageNav}>
      {children}
    </AppShell>
  );
}
