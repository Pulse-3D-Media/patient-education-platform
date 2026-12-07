import type { Metadata } from "next";
import { StaffClerkProvider } from "@/components/ui/StaffClerkProvider";
import { brandFontFamily } from "@/app/brand-fonts";
import { STAFF_TEXT_FAMILY, STAFF_TYPE_CLASS } from "@/app/staff-fonts";
import { DEFAULT_BRAND_FONT, DEFAULT_BRAND_THEME, staffTheme } from "@/lib/branding";
import { getClinicForShell } from "@/lib/clinic";
import { clinicShellProps } from "@/components/ui/ClinicShell";
import { PastDueReturnCheck } from "@/components/ui/PastDueReturnCheck";
import { PaymentFailedNotice, paymentFailedNoticeShown } from "@/components/ui/PaymentFailedNotice";
import { AdminChrome } from "./AdminChrome";

/**
 * Every admin page (the console, the printable pamphlet) gets Clerk's
 * provider, so the user button and sign-out work there.
 *
 * The frame (the side rail, the top bar with the logo, the row of pills) is
 * drawn here once, through AdminChrome, so it stays the same elements while
 * a person moves between admin pages; the printable pages are left without
 * it (see AdminChrome). Each page still checks who is asking itself.
 *
 * The one thing read here is the clinic's look (colour, font, light or
 * dark), so Clerk's own pieces (the user menu, the People panel) match the
 * screens around them.
 * That is about looks only; who may see an admin page is checked by each
 * page, on every request, never here (a layout is not run again on a move
 * between pages). getCurrentClinic() is cached for the length of a request and every
 * admin page calls it too, so this costs no extra read. No clinic yet means
 * the Pulse teal in light, the default, and so does a clinic that cannot be
 * read right now (getClinicForShell answers null rather than failing; the
 * page inside then fails the same way and its error page, error.tsx, says so).
 *
 * The wrapper sets the staff screens' fonts (app/staff-fonts.ts) and the
 * clinic's light or dark mode for every page inside, including the ones drawn
 * without the shell: the error and not-found pages (error.tsx, not-found.tsx)
 * take the clinic's mode from here, light when it is not known. The shell
 * sets the same mode again on its own frame.
 */
export default async function AdminLayout({ children }: LayoutProps<"/admin">) {
  const clinic = await getClinicForShell();
  const theme = clinic?.branding.theme ?? DEFAULT_BRAND_THEME;
  const font = clinic?.branding.font ?? DEFAULT_BRAND_FONT;
  const accent = staffTheme(clinic?.branding.color ?? null, theme);
  return (
    <StaffClerkProvider accent={accent.accent} onAccent={accent.onAccent} theme={theme} fontFamily={font === DEFAULT_BRAND_FONT ? STAFF_TEXT_FAMILY : brandFontFamily(font)}>
      <div data-theme={theme} className={`${STAFF_TYPE_CLASS} contents`}>
        <AdminChrome
          shell={clinic ? clinicShellProps(clinic, clinic.isAdmin) : null}
          isAdmin={clinic?.isAdmin ?? false}
          paymentNotice={
            clinic && paymentFailedNoticeShown(clinic) ? (
              <>
                <PaymentFailedNotice />
                {/* Reads the page again when the person comes back, so the line goes once the payment has gone through. */}
                <PastDueReturnCheck />
              </>
            ) : null
          }
        >
          {children}
        </AdminChrome>
      </div>
    </StaffClerkProvider>
  );
}

/**
 * Browser tab titles: each page under here names itself ("People" becomes
 * "People · Pulse 3D"), and a page that does not gets "Admin · Pulse 3D".
 */
export const metadata: Metadata = { title: { template: "%s · Pulse 3D", default: "Admin · Pulse 3D" } };
