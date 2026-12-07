import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { listNeedingAttention } from "@/lib/db/attention";
import { requirePulseStaff } from "@/lib/pulse";
import { formatDate, formatDateTime } from "../ui";
import { DealtWithButton } from "./DealtWithButton";

/**
 * Needs attention: the things Pulse staff must act on, in one place (audit
 * finding D5). Failed payments, clinics with no account owner, stuck video
 * uploads, and billing notifications marked "Needs a look". Each row links
 * to where it is fixed. The rules for each group are in lib/db/attention.ts.
 *
 * Staff only. Rendered fresh on every request. Every group is counted in the
 * database and shows at most ATTENTION_LIMIT rows, then "and N more".
 */
export const dynamic = "force-dynamic";

const UPLOAD_WORDS: Record<string, string> = {
  waiting: "Waiting for the file",
  preparing: "Preparing at Mux",
  failed: "Upload failed",
};

export default async function PulseAttentionPage() {
  await requirePulseStaff();

  const now = new Date();
  const data = await listNeedingAttention(now);

  return (
    <main className="px-5 py-6 sm:px-8">
      <div className="mx-auto max-w-5xl">
        <header>
          <h1 className="text-2xl font-semibold sm:text-3xl">Needs attention</h1>
        </header>

        {data.total === 0 ? (
          <p className="mt-6 rounded-2xl border border-dashed border-white/15 p-6 text-[#bfbfbf]">Nothing needs attention.</p>
        ) : (
          <div className="mt-6 space-y-6">
            <Group title="Payment failed" total={data.pastDue.total} shown={data.pastDue.rows.length} moreHref="/pulse?status=PAST_DUE">
              {data.pastDue.rows.map((c) => (
                <Row key={c.id} href={`/pulse/clinics/${c.id}`} title={c.name}>
                  {c.failedAt ? `Failed ${formatDate(c.failedAt)}. ` : ""}
                  {c.graceEndsAt && c.graceEndsAt > now ? `Grace ends ${formatDateTime(c.graceEndsAt)}.` : "Grace has ended; closed."}
                </Row>
              ))}
            </Group>

            <Group title="No account owner" total={data.noOwner.total} shown={data.noOwner.rows.length} moreHref="/pulse">
              {data.noOwner.rows.map((c) => (
                <Row key={c.id} href={`/pulse/clinics/${c.id}#people`} title={c.name}>
                  Choose an owner on People.
                </Row>
              ))}
            </Group>

            <Group title="Clinic deletion unfinished" total={data.deletions.total} shown={data.deletions.rows.length} moreHref="/pulse">
              {data.deletions.rows.map((d) => (
                <Row key={d.clinicId} href={`/pulse/clinics/${d.clinicId}`} title="Deleted clinic">
                  Deleted {formatDate(d.deletedAt)}. Still to do: {[!d.stripeDoneAt && "Stripe", !d.clerkDoneAt && "Clerk"].filter(Boolean).join(" and ")}. Try again on its page.
                </Row>
              ))}
            </Group>

            <Group title="Stuck video uploads" total={data.uploads.total} shown={data.uploads.rows.length} moreHref="/pulse/videos">
              {data.uploads.rows.map((v) => (
                <Row key={v.id} href={`/pulse/videos/${v.id}`} title={v.title}>
                  {UPLOAD_WORDS[v.muxUploadState ?? ""] ?? "Upload"} since {formatDateTime(v.updatedAt)}.
                </Row>
              ))}
            </Group>

            <Group title="Billing: needs a look" total={data.billing.total} shown={data.billing.rows.length} moreHref="/pulse/billing">
              {data.billing.rows.map((e) => (
                <li key={e.id} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <p className="font-medium text-white">
                      {e.type} <span className="font-normal text-ink-muted">{formatDateTime(e.receivedAt)}</span>
                    </p>
                    <p className="mt-1 text-sm text-[#bfbfbf]">{e.outcome}</p>
                    {e.clinicId && (
                      <Link href={`/pulse/clinics/${e.clinicId}`} className="mt-1 inline-block text-sm text-[#5fb8d4] hover:underline">
                        Open clinic
                      </Link>
                    )}
                  </div>
                  <DealtWithButton eventId={e.id} />
                </li>
              ))}
            </Group>
          </div>
        )}
      </div>
    </main>
  );
}

/** One group: a heading with its count, its rows, and "and N more" when there are more than shown. Drawn only when its count is above zero. */
function Group({ title, total, shown, moreHref, children }: { title: string; total: number; shown: number; moreHref: string; children: ReactNode }) {
  if (total === 0) return null;
  return (
    <section className="rounded-2xl border border-white/10 bg-[#0d1113]">
      <h2 className="flex items-center gap-2 border-b border-white/10 px-4 py-3 text-lg font-semibold">
        {title}
        <span className="rounded-full bg-[#f3b94d]/20 px-2 text-sm font-semibold text-[#f3b94d]">{total}</span>
      </h2>
      <ul className="divide-y divide-white/5">{children}</ul>
      {total > shown && (
        <p className="border-t border-white/10 px-4 py-3 text-sm">
          <Link href={moreHref} className="text-[#5fb8d4] hover:underline">
            and {total - shown} more
          </Link>
        </p>
      )}
    </section>
  );
}

function Row({ href, title, children }: { href: string; title: string; children: ReactNode }) {
  return (
    <li>
      <Link href={href} className="block px-4 py-3 hover:bg-white/5">
        <span className="font-medium text-white">{title}</span>
        <span className="mt-0.5 block text-sm text-[#bfbfbf]">{children}</span>
      </Link>
    </li>
  );
}

/** The browser tab's name for this page; the layout's template adds " · Pulse 3D". */
export const metadata: Metadata = { title: "Needs attention" };
