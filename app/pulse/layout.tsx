import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PulseShell } from "@/components/ui/PulseShell";
import { StaffClerkProvider } from "@/components/ui/StaffClerkProvider";
import { STAFF_TEXT_FAMILY, STAFF_TYPE_CLASS } from "@/app/staff-fonts";
import { demoSiteUrl } from "@/lib/demo-site";
import { countNeedingAttention } from "@/lib/db/attention";
import { isPulseStaff } from "@/lib/pulse";

/**
 * Every page of the Pulse 3D master dashboard sits inside this layout.
 *
 * It checks isPulseStaff() itself so that the not-found page a non-staff
 * visitor gets is the plain site one, without the dashboard's rail around
 * it. That check is not the security boundary: a layout does not re-run on
 * every navigation, so every page and every action under /pulse calls
 * requirePulseStaff() for itself as well.
 *
 * Clerk's provider goes around the shell so the user button works.
 * The dashboard is always dark (the shell says so itself, so it never
 * depends on the staff screens' default, which is light), and it uses the
 * staff screens' fonts (app/staff-fonts.ts).
 *
 * The demo site's address (DEMO_SITE_URL, see lib/demo-site.ts) is read here,
 * on the server and only after the staff check, and handed to the shell for
 * its "Open demo site" link. Unset, or not a plain https address: no link.
 */
export default async function PulseLayout({ children }: LayoutProps<"/pulse">) {
  if (!(await isPulseStaff())) notFound();

  // The Needs attention badge: four COUNTs in one transaction, after the staff check. A layout is drawn on a full load and
  // when an action revalidates it (Dealt with does), not on every move between pages, so the number can lag a few clicks;
  // the Needs attention page itself always reads fresh.
  const attentionCount = await countNeedingAttention();

  return (
    <StaffClerkProvider theme="dark" fontFamily={STAFF_TEXT_FAMILY}>
      <div className={`${STAFF_TYPE_CLASS} contents`}>
        <PulseShell demoSiteUrl={demoSiteUrl()} attentionCount={attentionCount}>{children}</PulseShell>
      </div>
    </StaffClerkProvider>
  );
}

/**
 * Browser tab titles: each page under here names itself ("People" becomes
 * "People · Pulse 3D"), and a page that does not gets "Pulse 3D".
 */
export const metadata: Metadata = { title: { template: "%s · Pulse 3D", default: "Pulse 3D" } };
