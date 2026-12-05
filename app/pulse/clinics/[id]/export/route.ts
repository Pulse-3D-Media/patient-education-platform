import { exportClinicData } from "@/lib/db/clinic-export";
import { errorKind } from "@/lib/error-kind";
import { getPulseStaffUser } from "@/lib/pulse";

/**
 * GET /pulse/clinics/<id>/export: "Download clinic data" on a clinic's
 * /pulse page. One JSON file with what our database holds about that clinic
 * (see lib/db/clinic-export.ts for what is in it and what is left out).
 *
 * Pulse staff only, checked here on every request: anyone else gets a plain
 * 404 and nothing is read. The clinic id in the address only picks which
 * clinic staff asked for; it is not anyone's identity. Each download is
 * recorded in the clinic's Notes, once a day per staff member. The file name
 * holds no clinic name, only the row id's end and the day. Never cached; a
 * failure is logged as its kind only.
 *
 * JSON, not CSV, because the data is several lists of different shapes and
 * one file must hold them all without a zip package.
 */
export const dynamic = "force-dynamic";

function plain(status: number, text: string) {
  return new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function GET(_request: Request, { params }: RouteContext<"/pulse/clinics/[id]/export">) {
  let staff;
  try {
    staff = await getPulseStaffUser();
  } catch (error) {
    console.error("Clinic data export: sign-in could not be checked", errorKind(error));
    return plain(503, "We could not reach sign-in just now. Try again in a moment.");
  }
  if (!staff) return plain(404, "Not found.");

  const { id } = await params;
  // A clinic id is a short run of letters and digits; anything else is a hand-made address.
  if (!/^[a-z0-9]{1,40}$/i.test(id)) return plain(404, "Not found.");

  const now = new Date();
  try {
    const data = await exportClinicData(id, staff.name, now);
    if (!data) return plain(404, "Not found.");
    const fileName = `clinic-data-${id.slice(-8)}-${now.toISOString().slice(0, 10)}.json`;
    return new Response(JSON.stringify(data, null, 2), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${fileName}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error("Clinic data export failed", errorKind(error));
    return plain(500, "The file could not be made just now. Try again in a moment.");
  }
}
