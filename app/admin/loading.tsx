import { AdminPills } from "@/components/ui/AdminPills";
import { ClinicShell } from "@/components/ui/ClinicShell";
import { getClinicForShell } from "@/lib/clinic";

/**
 * What an admin page shows while it is being read (Next.js draws this file
 * in place of the page until the page is ready).
 *
 * Each admin page draws its own frame (AdminFrame) after checking that the
 * person is an admin, so this file draws the same frame itself: the side
 * rail and the row of pills, in the clinic's own look, with a few quiet grey
 * blocks where the page will be. Moving between admin pages then keeps the
 * rail and pills in place while only the page area changes.
 *
 * The clinic comes from getClinicForShell(), the same read the admin layout
 * has already made for this request (it is cached), so this costs no extra
 * read. It is used for looks only. Someone who is not an admin, or a clinic
 * that cannot be read, gets the grey blocks with no frame, exactly as the
 * page itself would draw no navigation for them.
 *
 * Calm on purpose: no plan, price or billing detail, no spinner and no
 * pulsing (the blocks stand still, so reduce motion has nothing to turn
 * off), only the colour tokens, so light and dark both work. Screen readers
 * hear "Loading" once.
 */
export default async function AdminLoading() {
  const clinic = await getClinicForShell();
  const blocks = <LoadingBlocks />;
  if (!clinic?.isAdmin) return <main>{blocks}</main>;
  return (
    <ClinicShell clinic={clinic} showAdmin pageNav={<AdminPills />}>
      <main>{blocks}</main>
    </ClinicShell>
  );
}

/** The grey stand-ins: a title, a line under it, and three cards. */
function LoadingBlocks() {
  return (
    <div className="px-4 py-6 sm:px-8 sm:py-8" aria-busy="true">
      <div className="mx-auto max-w-4xl">
        <p className="sr-only" role="status">
          Loading
        </p>
        <div aria-hidden="true">
          <div className="h-8 w-56 rounded bg-wash-strong" />
          <div className="mt-3 h-4 w-80 max-w-full rounded bg-wash" />
          <div className="mt-8 grid gap-4">
            <div className="h-28 rounded-2xl bg-wash" />
            <div className="h-28 rounded-2xl bg-wash" />
            <div className="h-28 rounded-2xl bg-wash" />
          </div>
        </div>
      </div>
    </div>
  );
}
