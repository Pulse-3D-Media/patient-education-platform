/**
 * The sections of the clinic admin area (app/admin), in the order the
 * navigation shows them, and the rule for which one a given address belongs
 * to. Pure: no database, no Clerk, safe for the browser, so the navigation
 * component and its test can both use it.
 *
 * Each section has one job (see "The four surfaces" in CLAUDE.md). Adding a
 * section is one entry here; the navigation renders from this list.
 *
 * There is no Reports section, on purpose: clinics get no reports or usage
 * numbers at all for now (decided by Van on 2026-10-08), so /admin/reports
 * only sends an old bookmark back to the overview. Reports are for Pulse
 * staff, on /pulse/reports.
 */

export type AdminSection = {
  href: "/admin" | "/admin/links" | "/admin/people" | "/admin/branding" | "/admin/billing";
  label: string;
  /** One line under the title on that section's page, and the description on the overview's cards. */
  blurb: string;
};

export const ADMIN_SECTIONS: AdminSection[] = [
  { href: "/admin", label: "Overview", blurb: "What needs a look, and the way into each section." },
  { href: "/admin/links", label: "Shared links", blurb: "Create a link for a procedure, from one of your surgeons, then copy it, download its QR code, or print it." },
  { href: "/admin/people", label: "People", blurb: "Everyone who can sign in, who is a surgeon, and who is an admin." },
  { href: "/admin/branding", label: "Clinic branding", blurb: "Your logo, colour, font and phone, as your team and your patients see them." },
  { href: "/admin/billing", label: "Billing", blurb: "The categories and seats on your plan, and what it comes to." },
];

/**
 * Which section an address under /admin belongs to, so the navigation can
 * mark it as the current page. The overview matches only its own address,
 * plus the page that turns a paused link back on (/admin/reactivate), since
 * the overview's "Links waiting to be reactivated" is where that page is
 * reached from; every other section matches itself and everything under
 * it. The QR picture and the printable pamphlet belong to Shared links,
 * since that is where their buttons are. Null for an address that is not
 * in the admin area at all.
 */
export function activeAdminSection(pathname: string): AdminSection["href"] | null {
  if (pathname === "/admin" || under(pathname, "/admin/reactivate")) return "/admin";
  if (under(pathname, "/admin/links") || under(pathname, "/admin/print") || under(pathname, "/admin/qr")) return "/admin/links";
  for (const section of ADMIN_SECTIONS) {
    if (section.href !== "/admin" && under(pathname, section.href)) return section.href;
  }
  return null;
}

/**
 * Whether an address under /admin is drawn inside the admin frame (the side
 * rail, the top bar and the row of pills, AdminChrome). The printable pages
 * are not: the pamphlet (/admin/print/<code>) and a printed code's page
 * (/admin/qr-codes/<id>) are meant for paper, and /admin/qr/<code> is a
 * picture. Everything else under /admin is.
 */
export function adminPathHasFrame(pathname: string): boolean {
  return !(under(pathname, "/admin/print") || under(pathname, "/admin/qr-codes") || under(pathname, "/admin/qr"));
}

/**
 * Whether the failed-payment line (PaymentFailedNotice) belongs under the
 * pills on this admin address: every admin page but Billing and its return
 * page, which lead with the problem itself.
 */
export function adminPathShowsPaymentNotice(pathname: string): boolean {
  return !under(pathname, "/admin/billing");
}

/** True when the address is this path or something beneath it ("/admin/people" and "/admin/people/anything", not "/admin/peoples"). */
function under(pathname: string, path: string) {
  return pathname === path || pathname.startsWith(`${path}/`);
}
