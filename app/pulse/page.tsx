import type { Metadata } from "next";
import { ClinicStatus } from "@prisma/client";
import Link from "next/link";
import { INPUT, PRIMARY_BUTTON, SECONDARY_BUTTON } from "@/components/ui/styles";
import { PULSE_CLINICS_PAGE_SIZE, listClinicsForPulse } from "@/lib/db/clinics";
import { listFlaggedQrCodesToday, type FlaggedQrCodeRow } from "@/lib/db/qr-codes";
import { getSettings } from "@/lib/db/settings";
import { countNeedingAttention } from "@/lib/db/attention";
import { pageInfo, readPage } from "@/lib/paging";
import { requirePulseStaff } from "@/lib/pulse";
import { Pager, StatusBadge, formatDate, statusLabel } from "./ui";
import { NewClinicForm } from "./NewClinicForm";

/**
 * The clinics table: every clinic on the platform, one row each, sorted by
 * whoever made a share link most recently. Search by name and filter by
 * status through the form at the top (a plain GET form, so the address bar
 * carries the search and a page reload keeps it).
 *
 * Shown a page at a time (PULSE_CLINICS_PAGE_SIZE rows), with Previous and
 * Next under the table; the page number is in the address too (?page=2). The
 * search, the sort and the paging all happen in the database, so this page
 * never loads every clinic, however many there are.
 *
 * "Seats taken / paid": seats held by people plus seats held by open
 * invitations, over the seats on the plan, from our own tables (see
 * lib/seats.ts). A row reading 4 / 3 is a clinic over its plan. People
 * waiting for a seat are not in the first number; they are on the clinic's
 * own page, People tab, which also brings the seats into line with Clerk.
 * "No account owner" beside a name means the clinic has none on record.
 *
 * Staff only. Rendered fresh on every request.
 */
export const dynamic = "force-dynamic";

const STATUSES = Object.values(ClinicStatus);

export default async function PulseClinicsPage({ searchParams }: PageProps<"/pulse">) {
  await requirePulseStaff();

  const params = await searchParams;
  const query = typeof params.q === "string" ? params.q.trim() : "";
  const statusParam = typeof params.status === "string" ? params.status : "";
  const status = (STATUSES as string[]).includes(statusParam) ? (statusParam as ClinicStatus) : undefined;
  const filtering = Boolean(query) || Boolean(status);

  const settings = await getSettings();
  const [{ rows: clinics, total, page }, flagged, attentionCount] = await Promise.all([
    listClinicsForPulse({ query, status, page: readPage(params.page) }),
    listFlaggedQrCodesToday(settings.qrDailyFlag),
    countNeedingAttention(),
  ]);
  const info = pageInfo(page, total, PULSE_CLINICS_PAGE_SIZE);

  /** The address of another page of the same search. */
  function hrefFor(target: number) {
    const search = new URLSearchParams();
    if (query) search.set("q", query);
    if (status) search.set("status", status);
    if (target > 1) search.set("page", String(target));
    const text = search.toString();
    return text ? `/pulse?${text}` : "/pulse";
  }

  return (
    <main className="px-5 py-6 sm:px-8">
      <div className="mx-auto max-w-6xl">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <h1 className="text-2xl font-semibold sm:text-3xl">Clinics</h1>
          <NewClinicForm />
        </header>

        {attentionCount > 0 && (
          <Link
            href="/pulse/attention"
            className="mt-4 flex items-center justify-between gap-3 rounded-2xl border border-[#f3b94d]/40 bg-[#f3b94d]/10 px-5 py-4 text-[15px] font-medium text-white hover:border-[#f3b94d]"
          >
            <span>
              {attentionCount} {attentionCount === 1 ? "thing needs" : "things need"} attention
            </span>
            <span className="text-[#f3b94d]">Open</span>
          </Link>
        )}

        {flagged.rows.length > 0 && (
          <FlaggedCodes rows={flagged.rows} total={flagged.total} flagAt={settings.qrDailyFlag} capAt={settings.qrDailyCap} />
        )}

        <form method="get" className="mt-6 flex flex-wrap items-end gap-3" role="search">
          <div className="min-w-56 flex-1">
            <label htmlFor="q" className="mb-1 block text-sm font-medium text-[#bfbfbf]">
              Search by name
            </label>
            <input id="q" name="q" type="search" defaultValue={query} placeholder="Clinic name" className={INPUT} />
          </div>
          <div>
            <label htmlFor="status" className="mb-1 block text-sm font-medium text-[#bfbfbf]">
              Status
            </label>
            <select id="status" name="status" defaultValue={status ?? ""} className={`${INPUT} w-44`}>
              <option value="">Any status</option>
              {STATUSES.map((value) => (
                <option key={value} value={value}>
                  {statusLabel(value)}
                </option>
              ))}
            </select>
          </div>
          <button type="submit" className={`${PRIMARY_BUTTON} h-11`}>
            Search
          </button>
          {filtering && (
            <Link href="/pulse" className={`${SECONDARY_BUTTON} h-11`}>
              Show all
            </Link>
          )}
        </form>

        <p className="mt-6 text-sm text-ink-muted">
          {total} {total === 1 ? "clinic" : "clinics"}
          {filtering ? (total === 1 ? " matches" : " match") : ""}
          {info.pages > 1 ? `. Showing ${info.from} to ${info.to}.` : ""}
        </p>

        {clinics.length === 0 ? (
          <p className="mt-3 rounded-2xl border border-dashed border-white/15 p-6 text-[#bfbfbf]">
            {filtering ? "No clinics match that search." : "No clinics yet. The first one appears when someone signs up."}
          </p>
        ) : (
          // The table scrolls sideways inside this box on a narrow screen, so
          // the page itself never overflows.
          <div className="mt-3 overflow-x-auto rounded-2xl border border-white/10 bg-[#0d1113]">
            <table className="w-full min-w-[880px] text-left text-[15px]">
              <thead className="text-xs uppercase tracking-wider text-ink-muted">
                <tr className="border-b border-white/10">
                  <th className="px-4 py-3 font-medium">Clinic</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium">Managed</th>
                  <th className="px-4 py-3 text-right font-medium">Categories</th>
                  <th className="px-4 py-3 text-right font-medium">Seats taken / paid</th>
                  <th className="px-4 py-3 text-right font-medium">Links, 30 days</th>
                  <th className="px-4 py-3 font-medium">Last link</th>
                  <th className="px-4 py-3 font-medium">Created</th>
                </tr>
              </thead>
              <tbody>
                {clinics.map((clinic) => (
                  <tr key={clinic.id} className="border-b border-white/5 last:border-b-0 hover:bg-white/[.03]">
                    <td className="px-4 py-3">
                      <Link href={`/pulse/clinics/${clinic.id}`} className="font-medium text-white hover:text-[#5fb8d4]">
                        {clinic.name}
                      </Link>
                      {/* Made before owners existed, or its owner left without handing over. Set one on the clinic's People tab. */}
                      {!clinic.hasOwner && clinic.clerkOrgId && <span className="ml-2 whitespace-nowrap text-xs text-[#f3b94d]">No account owner</span>}
                      {clinic.status === "PENDING" && clinic.clerkOrgId && (
                        <Link href={`/pulse/clinics/${clinic.id}/setup`} className="ml-2 whitespace-nowrap text-xs text-[#5fb8d4] hover:text-white">
                          Not open: set up
                        </Link>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={clinic.status} />
                    </td>
                    <td className="px-4 py-3 text-[#bfbfbf]">{clinic.managedByPulse ? "By Pulse" : "Self-serve"}</td>
                    <td className="px-4 py-3 text-right text-[#bfbfbf]">{clinic.categories.length}</td>
                    <td className="px-4 py-3 text-right text-[#bfbfbf]">
                      {clinic.seatsInUse} / {clinic.surgeonSeats}
                    </td>
                    <td className="px-4 py-3 text-right text-[#bfbfbf]">{clinic.recentLinks}</td>
                    <td className="px-4 py-3 text-[#bfbfbf]">{clinic.lastLinkAt ? formatDate(clinic.lastLinkAt) : "Never"}</td>
                    <td className="px-4 py-3 text-[#bfbfbf]">{formatDate(clinic.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Pager info={info} hrefFor={hrefFor} />
      </div>
    </main>
  );
}


/**
 * Printed QR codes that reached the flag today (the qrDailyFlag setting,
 * counted from midnight UTC), at any clinic, busiest first. Drawn only when
 * there is one. Pulse staff only, like everything here: a clinic never sees
 * it. A code at the daily limit (qrDailyCap) is handing out nothing more
 * until midnight UTC, and says so. The numbers are links made by a tap on
 * Play, not scans and not people.
 */
function FlaggedCodes({ rows, total, flagAt, capAt }: { rows: FlaggedQrCodeRow[]; total: number; flagAt: number; capAt: number }) {
  return (
    <section aria-labelledby="flagged-heading" className="mt-6 rounded-2xl border border-[#f3b94d]/40 bg-[#0d1113] p-5">
      <h2 id="flagged-heading" className="text-base font-semibold text-[#f3b94d]">
        Printed QR codes flagged today
      </h2>
      <p className="mt-1 max-w-2xl text-sm text-[#bfbfbf]">
        Codes that handed out {flagAt} or more links since midnight UTC. A code stops at {capAt} until midnight UTC. Links, not scans or people.
        {total > rows.length ? ` Showing the busiest ${rows.length} of ${total}.` : ""}
      </p>
      <ul className="mt-3 flex flex-col gap-2">
        {rows.map((code) => (
          <li key={code.id} className="flex flex-wrap items-baseline gap-x-3 text-[15px]">
            <Link href={`/pulse/clinics/${code.clinicId}#links`} className="font-medium text-white hover:text-[#5fb8d4]">
              {code.clinicName}
            </Link>
            <span className="text-[#bfbfbf]">{code.videoTitle}</span>
            <span className="text-[#f3b94d]">
              {code.issuedToday} {code.issuedToday === 1 ? "link" : "links"} today
              {code.issuedToday >= capAt ? ", at the daily limit" : ""}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The browser tab's name for this page; the layout's template adds " · Pulse 3D". */
export const metadata: Metadata = { title: "Clinics" };
