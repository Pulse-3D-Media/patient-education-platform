import type { Metadata } from "next";
import Link from "next/link";
import { headers } from "next/headers";
import { staffLook } from "@/app/brand-look";
import { AdminsOnly } from "@/components/ui/AdminsOnly";
import { ClinicClosed } from "@/components/ui/ClinicClosed";
import { PatientPhonePreview } from "@/components/ui/PatientPhonePreview";
import { PLACEHOLDER_BADGE, SECONDARY_BUTTON } from "@/components/ui/styles";
import { requireClinicPage, type CurrentClinic } from "@/lib/clinic";
import { clinicIsOpen } from "@/lib/clinic-status";
import { listOpenOfficeRequests, type OfficeRequestRow } from "@/lib/db/office-requests";
import { listLiveQrCodesForClinic } from "@/lib/db/qr-codes";
import { qrOriginFor } from "@/lib/qr-code";
import { listRenewalRequestsForClinic, summarizeSharesForClinic, type RenewalRequestRow } from "@/lib/db/shares";
import { addDays } from "@/lib/expiry";
import { describeLinkDate } from "@/lib/format";
import { ROLE_WORDS } from "@/lib/role-names";
import { listOpenInvitationsForClinic } from "@/lib/seat-changes";
import { AdminFrame } from "./AdminFrame";
import { OfficeRequestActions } from "./OfficeRequestActions";
import { DetailHeader, Facts, Rule, WithPreview, daysAgo, longDate, shortDate } from "./DetailParts";
import { ReactivateForm } from "./reactivate/[id]/ReactivateForm";
import { SplitView, type SplitItem } from "./SplitView";

/**
 * The clinic admin overview, at /admin: the first thing an office manager
 * sees. Called Overview, never "Inbox" (the approved design, screen 08).
 *
 * A list on the left, the chosen item's detail on the right (SplitView):
 *
 *   NEW, each with a dot, is what wants a look:
 *     - a surgeon asking the office to send a patient a link ("Dr. Jane
 *       Smith asked for a link to Total Knee Replacement"), with Make the
 *       link and Dismiss; open requests only, never a history (at most
 *       ten, newest first, gone once made, dismissed or seven days old);
 *     - a paused link a patient has asked to have turned back on, with the
 *       link's details and the Confirm button right there (the same form
 *       and Server Action as /admin/reactivate/<id>, which every check runs
 *       again), beside a picture of the patient page it would bring back;
 *     - an invitation nobody has accepted yet, with a way to it on People;
 *     - a printed code that needs a look (its surgeon no longer holds a
 *       seat, or its video is not available), with a way to it on Shared
 *       links;
 *     - links that point at a video that is not available, so they do not
 *       work (one sentence, no list).
 *   EARLIER: printed codes made in the last 30 days (at most three).
 *
 * NOT HERE, on purpose: a list of past patient links (there is none
 * anywhere on the clinic side), play starts or any other usage number
 * (clinics get none, Van 2026-10-08 and the user 2026-11-16), and plan or
 * price information (that lives on /admin/billing and nowhere else). Every
 * read is bounded: at most ten waiting links, one count of links that do not
 * work, the clinic's live printed codes (at most a hundred, read once), and
 * Clerk's list of open invitations.
 *
 * Admins only (org:admin). A member sees the plain admins-only note. An
 * admin of a clinic that is not open sees why, with a way to Billing, which
 * is the one page that stays open for them.
 */
export const dynamic = "force-dynamic";

/** How many paused links a patient has asked about the overview lists at once (the most recently asked first). */
const WAITING_LINKS = 10;

/** How many open "please send this" requests from surgeons the overview lists at once (the newest first). */
const OFFICE_REQUESTS = 10;

/** How far back "Printed code made" reaches, and how many it shows. */
const RECENT_CODE_DAYS = 30;
const RECENT_CODES = 3;

type OverviewProps = { searchParams?: Promise<Record<string, string | string[] | undefined>> };

export default async function AdminOverviewPage(props: OverviewProps = {}) {
  const clinic = await requireClinicPage();

  if (!clinic.isAdmin) {
    return (
      <AdminsOnly />
    );
  }

  if (!clinicIsOpen(clinic)) {
    return (
      <AdminFrame clinic={clinic} title="Overview">
        <Notice text={clinic.noticeText} />
        <div className="mt-6">
          <ClinicClosed status={clinic.status} clinicName={clinic.name} billingLink inFrame />
        </div>
      </AdminFrame>
    );
  }

  const now = new Date();
  const [summary, office, waiting, invitations, printed, params] = await Promise.all([
    summarizeSharesForClinic(clinic.id),
    listOpenOfficeRequests(clinic.id, OFFICE_REQUESTS, now),
    listRenewalRequestsForClinic(clinic.id, WAITING_LINKS, now),
    listOpenInvitationsForClinic(clinic.id),
    listLiveQrCodesForClinic(clinic.id),
    props.searchParams ?? Promise.resolve({} as Record<string, string | string[] | undefined>),
  ]);

  const look = staffLook(clinic);
  const fresh: SplitItem[] = [];

  // Where a link made from a request points: the same origin Shared links uses.
  const baseUrl = qrOriginFor((await headers()).get("host"), process.env)?.origin ?? "";
  for (const request of office.rows) fresh.push(officeItem(request, clinic, baseUrl, now));
  if (office.open > office.rows.length) {
    fresh.push({
      key: "office-more",
      dot: true,
      title: "More link requests are waiting",
      sub: "They show here as you make or dismiss these",
      detail: (
        <>
          <DetailHeader title="More link requests are waiting" />
          <p className="mt-8 max-w-xl text-[16px] text-ink">Make or dismiss the requests above, and the next ones show here.</p>
        </>
      ),
    });
  }

  for (const request of waiting) fresh.push(renewalItem(request, clinic, look, now));

  for (const invitation of invitations ?? []) {
    const sent = new Date(invitation.createdAt);
    fresh.push({
      key: `invitation-${invitation.id}`,
      dot: true,
      title: "Invitation not accepted yet",
      sub: `${invitation.email} · sent ${daysAgo(sent, now)}`,
      meta: shortDate(sent, now),
      detail: (
        <>
          <DetailHeader title="Invitation not accepted yet" sub={`Sent ${daysAgo(sent, now)}`} />
          <div className="mt-8 max-w-xl">
            <Facts
              rows={[
                { label: "Email", value: invitation.email },
                { label: "Can do", value: ROLE_WORDS[invitation.role] },
                { label: "Sent", value: longDate(sent) },
              ]}
            />
            <Rule />
            <Link href={`/admin/people?person=invitation-${invitation.id}`} className={`${SECONDARY_BUTTON} h-11 px-5 text-[15px]`}>
              Open on People
            </Link>
          </div>
        </>
      ),
    });
  }

  for (const code of printed.rows) {
    const problem = !code.surgeonSeated
      ? `${code.surgeonName ?? "Its surgeon"} no longer holds a seat. The code still works, but the links it gives patients now name only the clinic. Retire it, and make a new one from a surgeon who holds a seat.`
      : !code.isPublished
        ? "Its video is not available right now, so the code gives patients nothing until it is back."
        : null;
    if (!problem) continue;
    fresh.push({
      key: `code-${code.id}`,
      dot: true,
      title: "A printed code needs a look",
      // The office's name for the code first when it has one (staff side only, lib/qr-label.ts).
      sub: `${code.label ? `${code.label} · ` : ""}${code.videoTitle} · ${code.surgeonName ?? "no surgeon name"}`,
      meta: shortDate(code.createdAt, now),
      detail: (
        <>
          <DetailHeader title="A printed code needs a look" sub={code.label ? `${code.label} · ${code.videoTitle}` : code.videoTitle} />
          <div className="mt-8 max-w-xl">
            <p className="text-[16px] text-ink">{problem}</p>
            <Rule />
            <Link href={`/admin/links?code=${code.id}`} className={`${SECONDARY_BUTTON} h-11 px-5 text-[15px]`}>
              Open in Shared links
            </Link>
          </div>
        </>
      ),
    });
  }

  if (summary.notWorking > 0) {
    const words = `${summary.notWorking} ${summary.notWorking === 1 ? "link points" : "links point"} at a video that is not available right now, so ${summary.notWorking === 1 ? "it does" : "they do"} not work.`;
    fresh.push({
      key: "not-working",
      dot: true,
      title: summary.notWorking === 1 ? "A link does not work right now" : "Some links do not work right now",
      sub: "Its video is not available",
      detail: (
        <>
          <DetailHeader title={summary.notWorking === 1 ? "A link does not work right now" : "Some links do not work right now"} />
          <p className="mt-8 max-w-xl text-[16px] text-ink">{words} Ask Pulse 3D about the video, or make a new link to another procedure on Shared links.</p>
        </>
      ),
    });
  }

  const recentSince = addDays(now, -RECENT_CODE_DAYS);
  const earlier: SplitItem[] = printed.rows
    .filter((code) => code.createdAt >= recentSince)
    .slice(0, RECENT_CODES)
    .map((code) => ({
      key: `made-${code.id}`,
      title: "Printed code made",
      sub: `${code.label ? `${code.label} · ` : ""}${code.videoTitle} · ${code.surgeonName ?? "no surgeon name"}`,
      meta: shortDate(code.createdAt, now),
      detail: (
        <>
          <DetailHeader title="Printed code made" sub={longDate(code.createdAt)} />
          <div className="mt-8 max-w-xl">
            <Facts
              rows={[
                ...(code.label ? [{ label: "Name", value: code.label }] : []),
                { label: "Procedure", value: code.videoTitle },
                { label: "From", value: code.surgeonName ?? "No surgeon name set" },
                { label: "Made", value: longDate(code.createdAt) },
              ]}
            />
            <Rule />
            <Link href={`/admin/links?code=${code.id}`} className={`${SECONDARY_BUTTON} h-11 px-5 text-[15px]`}>
              Open in Shared links
            </Link>
          </div>
        </>
      ),
    }));

  const asked = typeof params.item === "string" ? params.item : null;

  return (
    <AdminFrame clinic={clinic} title="Overview" bare>
      <SplitView
        title="Overview"
        param="item"
        initialKey={asked}
        // After Confirm the paused link leaves the list; its detail, with the server's "Done" sentence, stays until the admin moves on.
        keepGone
        groups={[
          { heading: "New", items: fresh },
          { heading: "Earlier", items: earlier },
        ]}
        above={
          <>
            <Notice text={clinic.noticeText} />
            {invitations === null && (
              <p role="alert" className="mt-4 px-2 text-sm text-ink-soft">
                We could not check for open invitations just now. Reload this page in a moment.
              </p>
            )}
          </>
        }
        empty={<p className="mt-4 px-2 text-[15px] text-ink-soft">Nothing needs a look right now.</p>}
        emptyDetail={
          <>
            <DetailHeader title="Nothing needs a look" />
            <p className="mt-8 max-w-xl text-[16px] text-ink-soft">
              Requests from your surgeons to send a patient a link, paused links a patient asks about, and invitations nobody has accepted show up here. To send a patient a video, make a link on{" "}
              <Link href="/admin/links" className="font-medium text-brand-bright underline underline-offset-2">
                Shared links
              </Link>
              .
            </p>
          </>
        }
      />
    </AdminFrame>
  );
}

/**
 * A surgeon asking the office to send a patient a link. The office knows
 * which patient from its own schedule; nothing about the patient is here,
 * because nothing is stored.
 */
function officeItem(request: OfficeRequestRow, clinic: CurrentClinic, baseUrl: string, now: Date): SplitItem {
  const sameDay = shortDate(request.createdAt, now) === shortDate(now, now);
  const time = request.createdAt.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/Denver" });
  const who = request.requesterName ?? "A surgeon";
  const title = `${who} asked for a link to ${request.videoTitle}`;
  return {
    key: `office-${request.id}`,
    dot: true,
    title: "Please send a patient a link",
    sub: title,
    meta: sameDay ? time : shortDate(request.createdAt, now),
    detail: (
      <>
        <DetailHeader title={title} sub={`${sameDay ? "Today" : shortDate(request.createdAt, now)}, ${time}`} />
        <div className="mt-8 max-w-xl">
          <Facts
            rows={[
              {
                label: "Procedure",
                value: (
                  <span className="inline-flex flex-wrap items-center gap-2">
                    {request.videoTitle}
                    {request.isPlaceholder && <span className={PLACEHOLDER_BADGE}>Placeholder</span>}
                  </span>
                ),
              },
              { label: "From", value: request.requesterName ?? "No name for patients set" },
              { label: "Asked", value: `${sameDay ? "Today" : longDate(request.createdAt)}, ${time}` },
            ]}
          />
          <Rule />
          <OfficeRequestActions requestId={request.id} baseUrl={baseUrl} clinicName={clinic.name} />
        </div>
      </>
    ),
  };
}

/**
 * A paused link a patient has asked about: its details, the Confirm button
 * (or why it cannot be turned back on), and the patient page it would bring
 * back. The form is the reactivate page's own (ReactivateForm), so the
 * Server Action and every check behind it are the same.
 */
function renewalItem(request: RenewalRequestRow, clinic: CurrentClinic, look: ReturnType<typeof staffLook>, now: Date): SplitItem {
  const sameDay = shortDate(request.requestedAt, now) === shortDate(now, now);
  const askedTime = request.requestedAt.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/Denver" });
  const from = request.senderName ?? clinic.name;
  return {
    key: `request-${request.id}`,
    dot: true,
    title: "A paused link asks to come back",
    sub: `${request.videoTitle} · ${from}`,
    meta: sameDay ? askedTime : shortDate(request.requestedAt, now),
    detail: (
      <>
        <DetailHeader title="A paused link asks to come back" sub={`${sameDay ? "Today" : shortDate(request.requestedAt, now)}, ${askedTime}`} />
        <WithPreview
          preview={
            <PatientPhonePreview
              clinicName={clinic.name}
              logoUrl={look.logoUrl}
              color={clinic.branding.color}
              fontClass={look.fontClass}
              senderName={request.senderName}
              title={request.videoTitle}
              deadline={`This link works until ${describeLinkDate(addDays(now, request.daysPerRenewal), now, "America/Denver")}.`}
            />
          }
        >
          <Facts
            rows={[
              {
                label: "Procedure",
                value: (
                  <span className="inline-flex flex-wrap items-center gap-2">
                    {request.videoTitle}
                    {request.isPlaceholder && <span className={PLACEHOLDER_BADGE}>Placeholder</span>}
                  </span>
                ),
              },
              { label: "From", value: request.senderName ?? "No surgeon recorded" },
              { label: "Paused", value: longDate(request.pausedAt) },
              { label: "Asked", value: `${sameDay ? "Today" : longDate(request.requestedAt)}, from the patient's link` },
            ]}
          />
          <Rule />
          {request.planBlock ? (
            // The plan no longer allows this video, so the link is marked, not offered. The page behind it says why and what would change that.
            <div className="flex flex-col items-start gap-3">
              <p className="text-[15px] text-warn">
                {request.planBlock === "not-on-plan" ? "This procedure is not on your plan, so the link cannot be turned back on." : "Placeholder videos are hidden for your clinic, so the link cannot be turned back on."}
              </p>
              <Link href={`/admin/reactivate/${request.id}`} className={`${SECONDARY_BUTTON} h-11 px-5 text-[15px]`}>
                See why
              </Link>
            </div>
          ) : (
            <ReactivateForm shareId={request.id} paused days={request.daysPerRenewal} renewalsLeft={request.renewalsLeft} whyNot="" />
          )}
        </WithPreview>
      </>
    ),
  };
}

/** A line from Pulse 3D for this clinic, set on /pulse. Nothing shows when there is none. */
function Notice({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <p role="status" className="mt-4 rounded-xl border border-brand/50 bg-brand/15 px-4 py-3 text-[15px] text-ink">
      <span className="mr-2 font-semibold text-brand-bright">From Pulse 3D:</span>
      {text}
    </p>
  );
}

/** The browser tab's name for this page; the layout's template adds " · Pulse 3D". */
export const metadata: Metadata = { title: "Overview" };
