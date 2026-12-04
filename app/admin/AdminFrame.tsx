import type { ReactNode } from "react";

/**
 * The page area of a clinic admin page: its title and content, inside the
 * frame the admin layout draws once (AdminChrome: the side rail, the top bar
 * with the logo, and the row of pills, with the failed-payment line under
 * them on every page but Billing). Until 2026-12-04 this drew the whole
 * frame itself, which made the logo blink on every move between admin pages.
 *
 * Only the page decides whether the person may see it: this is drawn AFTER
 * the page has checked that they are an admin (a member gets <AdminsOnly />).
 * A closed clinic's admin still sees the pills, which is how they reach
 * Billing, the page that stays open when the rest is closed (the other pages
 * say calmly that the clinic is closed, with a button to Billing).
 *
 * `bare` is for the pages that lay themselves out: the list-and-detail
 * pages (SplitView.tsx), whose title sits at the top of the list, and the
 * one-column pages that draw their own header (DetailParts.tsx). Every page
 * still has exactly one main landmark and one top-level heading.
 *
 * `clinic` is kept so every admin page passes the clinic it checked; the
 * frame's looks come from the layout's read of the same clinic (cached for
 * the request).
 */
export function AdminFrame({
  title,
  intro,
  wide = false,
  bare = false,
  children,
}: {
  clinic: unknown;
  /** The page's title. Not drawn when `bare` is set: the page draws its own. */
  title: string;
  /** One or two plain sentences under the title, or nothing. */
  intro?: ReactNode;
  /** True for the pages that hold lists (shared links), which want the full width. */
  wide?: boolean;
  /** True for a page that lays itself out (see above). */
  bare?: boolean;
  children: ReactNode;
}) {
  if (bare) return <main>{children}</main>;
  return (
    <main className="px-4 py-6 sm:px-8 sm:py-8">
      <div className={`mx-auto ${wide ? "max-w-6xl" : "max-w-4xl"}`}>
        <header>
          <h1 className="text-2xl font-semibold sm:text-3xl">{title}</h1>
          {intro && <p className="mt-1 max-w-2xl text-ink-soft">{intro}</p>}
        </header>
        {children}
      </div>
    </main>
  );
}
