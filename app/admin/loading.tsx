/**
 * What an admin page shows while it is being read (Next.js draws this in
 * place of the page until the page is ready). It fills only the page area:
 * the side rail, the top bar with the logo and the row of pills are drawn
 * once by the admin layout (AdminChrome) and stay exactly as they are.
 *
 * Calm on purpose: a few still grey blocks, no spinner and no pulsing (so
 * reduce motion has nothing to turn off), only the colour tokens, so light
 * and dark both work, and no plan, price or billing detail. Screen readers
 * hear "Loading" once.
 *
 * The printable pages have their own empty loading file (app/admin/print and
 * app/admin/qr-codes), so paper never gets grey blocks.
 */
export default function AdminLoading() {
  return (
    <main className="px-4 py-6 sm:px-8 sm:py-8" aria-busy="true">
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
    </main>
  );
}
