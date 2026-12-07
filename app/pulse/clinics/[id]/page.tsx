import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { allFontClasses } from "@/app/brand-look";
import { BrandingForm } from "@/components/ui/BrandingForm";
import { PLACEHOLDER_BADGE, SECONDARY_BUTTON } from "@/components/ui/styles";
import { organizationExists } from "@/lib/people";
import { BILLING_STATUS_WORDS, STAFF_ACCESS_WORDS, hasLiveSubscription } from "@/lib/billing-state";
import { parseLogoUrl, readBranding } from "@/lib/branding";
import { labelOf, type CategoryDetails } from "@/lib/categories";
import { getClinicBilling } from "@/lib/db/billing";
import { getCategoryAvailability, getCategoryList } from "@/lib/db/category-config";
import { getClinicForPulse } from "@/lib/db/clinics";
import { NOTES_PAGE_SIZE, countNotesForClinic, listNotesForClinic } from "@/lib/db/notes";
import { listQrCodesForPulse, type PulseQrCodeRow } from "@/lib/db/qr-codes";
import { getSeatSummary } from "@/lib/db/seats";
import { getSettings } from "@/lib/db/settings";
import { countSharesForClinic, listRecentSharesForPulse } from "@/lib/db/shares";
import { shareExpiryState } from "@/lib/expiry";
import { pageInfo, readPage } from "@/lib/paging";
import { formatUsPhone } from "@/lib/phone";
import { formatCents, priceBreakdownWords } from "@/lib/pricing";
import { requirePulseStaff } from "@/lib/pulse";
import { shortLinkId } from "@/lib/renewal-note";
import { ORGANIZATION_GONE, checkSeats } from "@/lib/seat-changes";
import { seatCountWords, seatSummary } from "@/lib/seats";
import { saveBrandingAction } from "../../actions";
import { Pager, Section, StatusBadge, formatDate, formatDateTime } from "../../ui";
import { ClinicTabs } from "./ClinicTabs";
import { DeleteClinicForm, RetryDeletionForm } from "./DeleteClinic";
import { deletableAccess } from "@/lib/clinic-deletion-rules";
import { getClinicDeletion } from "@/lib/db/clinic-deletion";
import { SetupChecklist } from "./setup/SetupChecklist";
import { setupGaps } from "@/lib/clinic-setup";
import { clinicIsOpen } from "@/lib/clinic-status";
import { SeatRoster } from "./SeatRoster";
import { DetailsForm, ManagedForm, NoteForm, OwnerForm, PlanForm, PracticeTypeForm, ResetBillingForm, StatusForm } from "./forms";

/**
 * One clinic, everything Pulse staff can see and change about it, in seven
 * sections behind a row of pills (ClinicTabs): Overview (status, managed by
 * Pulse), Plan, Details, Branding, People, Links, Notes.
 *
 * The editable sections are forms in forms.tsx, each saving through its own
 * Server Action. People come from Clerk, with who holds a seat and who is
 * the account owner from our own tables; links are the same list the clinic's own admin console
 * shows; Notes is the running log, newest first, to which every change saved
 * on this page adds an entry of its own.
 *
 * The two lists that keep growing are never read whole. Links shows the
 * newest RECENT_LINK_LIMIT and a count. Notes shows one page
 * (NOTES_PAGE_SIZE entries) with Newer and Older under it; which page is in
 * the address (?notes=2#notes).
 *
 * Opening this page also brings the clinic's seats into line with its people
 * (checkSeats in lib/seat-changes.ts): an accepted invitation becomes its
 * person's seat, the seat of someone who has left is let go, and free seats
 * go to people who were waiting. It never removes anyone and never goes over
 * the plan, and it writes nothing when there is nothing to put right. If the
 * account owner has left, it clears the owner, and this page says so and
 * offers "Make account owner" (the backup for an owner who left without
 * handing over).
 *
 * Staff only. Rendered fresh on every request so a save is seen at once.
 */
export const dynamic = "force-dynamic";

/** How many of the clinic's newest links to show. */
const RECENT_LINK_LIMIT = 20;

export default async function PulseClinicPage({ params, searchParams }: PageProps<"/pulse/clinics/[id]">) {
  await requirePulseStaff();

  const { id } = await params;
  const clinic = await getClinicForPulse(id);
  if (!clinic) notFound();
  // A deleted clinic has nothing left to change: only its deletion record is shown (lib/clinic-deletion.ts).
  if (clinic.deletedAt) return <DeletedClinic clinicId={clinic.id} />;

  // First, because it may add an entry to the log that is read just below. Null when Clerk cannot be read.
  const board = clinic.clerkOrgId ? await checkSeats(clinic.id).catch(() => null) : null;
  // When Clerk could not be read: is the organization gone for good (deleted in Clerk), rather than Clerk being down?
  const orgGone = clinic.clerkOrgId && !board ? (await organizationExists(clinic.clerkOrgId)) === false : false;

  const [settings, shares, shareCount, noteCount, availability, billing, storedSeats, printed, list] = await Promise.all([
    getSettings(),
    // Read without the link code: the code is the working patient link, so this page never has it (listRecentSharesForPulse).
    listRecentSharesForPulse(clinic.id, RECENT_LINK_LIMIT),
    countSharesForClinic(clinic.id),
    countNotesForClinic(clinic.id),
    getCategoryAvailability(),
    getClinicBilling(clinic.id),
    getSeatSummary(clinic.id),
    listQrCodesForPulse(clinic.id),
    getCategoryList(),
  ]);
  // One page of the log, never the whole of it. A typed-in page number past the end lands on the last page.
  const notesInfo = pageInfo(readPage((await searchParams).notes), noteCount, NOTES_PAGE_SIZE);
  const notes = await listNotesForClinic(clinic.id, notesInfo.page);
  const now = new Date();
  const people = board?.people ?? null;
  // The seats in use come from our own table, so they are known even when Clerk cannot be read.
  const seats = board?.summary ?? storedSeats ?? seatSummary(clinic.surgeonSeats, 0);
  // Read from our own row, so it is known even when Clerk cannot be read. The seat check above clears it if the owner has left.
  const ownerMissing = board ? board.ownerUserId === null : clinic.ownerClerkUserId === null;

  const overview = (
    <>
      <Section
        title="Status"
        blurb={
          clinic.statusChangedAt
            ? `Last changed by ${clinic.statusChangedBy ?? "unknown"} on ${formatDateTime(clinic.statusChangedAt)}${
                clinic.statusReason ? `: ${clinic.statusReason}` : ""
              }`
            : "Never changed. New clinics start pending until they are opened here or pay by card."
        }
      >
        <p className="mb-4 text-[15px] text-[#bfbfbf]">
          {clinic.staffAccess
            ? `Set by hand to ${STAFF_ACCESS_WORDS[clinic.staffAccess]}. That wins over billing until it is changed here.`
            : clinic.managedByPulse
              ? "Nothing is set by hand, and this clinic is managed by Pulse, so it stays pending until it is opened here."
              : "Nothing is set by hand, so this clinic's status follows its card payments."}
          {clinic.status === "PAST_DUE" && clinic.graceEndsAt ? ` Its grace period ends ${formatDateTime(clinic.graceEndsAt)}.` : ""}
        </p>
        <StatusForm clinicId={clinic.id} staffAccess={clinic.staffAccess} />
      </Section>

      <Section title="Managed by Pulse">
        <ManagedForm clinicId={clinic.id} managedByPulse={clinic.managedByPulse} />
      </Section>

      <Section
        title="Card billing"
        blurb="What Stripe says about this clinic's subscription. Read-only: it is kept up to date from Stripe's notifications, whatever is set by hand above. Test mode only."
      >
        {billing ? (
          <dl className="grid gap-x-8 gap-y-3 text-[15px] sm:grid-cols-2">
            <Fact label="Subscription">{BILLING_STATUS_WORDS[billing.status]}</Fact>
            <Fact label="Stripe customer">{billing.stripeCustomerId ?? "None"}</Fact>
            <Fact label="Stripe subscription">{billing.stripeSubscriptionId ?? "None"}</Fact>
            <Fact label="Paid through">{billing.currentPeriodEnd ? formatDate(billing.currentPeriodEnd) : "Not known"}</Fact>
            {billing.cancelAt && <Fact label="Cancellation scheduled for">{formatDateTime(billing.cancelAt)}</Fact>}
            {billing.paymentFailedAt && <Fact label="Payment failure first recorded">{formatDateTime(billing.paymentFailedAt)}</Fact>}
            {billing.graceEndsAt && <Fact label="Grace period ends">{formatDateTime(billing.graceEndsAt)}</Fact>}
            <Fact label="Plan in force">{planWords(list, billing.currentPlan)}</Fact>
            {billing.pendingPlan && (
              <Fact label={billing.status === "ACTIVE" || billing.status === "PAST_DUE" ? "Plan change waiting for its payment" : "Plan waiting for a first payment"}>
                {planWords(list, billing.pendingPlan)}
              </Fact>
            )}
            {billing.scheduledPlan && (
              <Fact label={`Plan change scheduled for ${billing.scheduledChangeAt ? formatDateTime(billing.scheduledChangeAt) : "the next renewal"}`}>
                {planWords(list, billing.scheduledPlan)}
              </Fact>
            )}
            <Fact label="Last checked against Stripe">{billing.lastReconciledAt ? formatDateTime(billing.lastReconciledAt) : "Never"}</Fact>
          </dl>
        ) : (
          <p className="text-[15px] text-[#bfbfbf]">This clinic has never started a card checkout, so there is nothing in Stripe for it.</p>
        )}
        {billing && hasLiveSubscription(billing.status) && (clinic.managedByPulse || clinic.staffAccess === "PAUSED" || clinic.staffAccess === "CANCELED") && (
          <p className="mt-4 rounded-lg border border-[#f3b94d]/40 bg-[#f3b94d]/10 px-4 py-3 text-[15px] text-[#f3b94d]">
            This clinic is closed or managed by hand, but its card subscription is still live in Stripe and keeps being charged until it is cancelled
            there.
          </p>
        )}
        {billing && (billing.stripeCustomerId || billing.stripeSubscriptionId) && <ResetBillingForm clinicId={clinic.id} />}
      </Section>

      <Section
        title="Practice type"
        blurb="A hospital or health system is always Enterprise and is never offered card checkout. Clinics are not asked: a clinic that is not set counts as a clinic and may pay by card, as long as it stays within the seat limit. Mark a hospital here."
      >
        <PracticeTypeForm clinicId={clinic.id} practiceType={clinic.practiceType} />
      </Section>

      {/* Only for a clinic paused or cancelled by hand; the server checks that again (lib/clinic-deletion.ts). */}
      {deletableAccess(clinic.staffAccess) && (
        <Section title="Delete this clinic" blurb="Only when the clinic has asked for its data to be removed.">
          <DeleteClinicForm clinicId={clinic.id} clinicName={clinic.name} />
        </Section>
      )}
    </>
  );

  const plan = (
    <Section
      title="Plan"
      blurb="Which categories the clinic can use and how many seats it pays for. A category marked Not for sale or Coming soon can still be ticked (an enterprise or comped clinic may get one early); the label makes it a choice, not an accident. Once billing exists, self-serve clinics set this themselves and it becomes read-only here unless the clinic is managed by Pulse."
    >
      <PlanForm clinicId={clinic.id} categories={clinic.categories} surgeonSeats={clinic.surgeonSeats} seatsInUse={seats.inUse} availability={availability} list={list.map((category) => ({ value: category.value, label: category.label }))} />
    </Section>
  );

  const details = (
    <Section title="Clinic details">
      <DetailsForm
        clinicId={clinic.id}
        values={{
          name: clinic.name,
          noticeText: clinic.noticeText,
          showPlaceholders: clinic.showPlaceholders,
          viewDaysOverride: clinic.viewDaysOverride,
          platformViewDays: settings.viewDays,
        }}
      />
    </Section>
  );

  // The clinic's look: logo, colour, font, phone. The clinic's own admin can change the last
  // three as well (/admin/branding); both saves are logged and the last one wins. Stored values
  // are checked on the way out, so the form opens on what the clinic's screens really show.
  const stored = readBranding(clinic);
  const branding = (
    <Section
      title="Branding"
      blurb="The clinic's logo, brand colour, font and office phone, as they show on its admin screens, in its library and on every patient page it sends. The clinic's own admin can change the colour, font and phone too, from their Branding page; whoever saves last wins, and every change is logged in Notes with who made it. The logo is the one exception: the clinic sets its own by uploading it on its Branding page (it is stored on the clinic's Clerk organization), and the address typed here is used only until it does."
    >
      <BrandingForm
        action={saveBrandingAction}
        clinicId={clinic.id}
        clinicName={clinic.name}
        values={{ logoUrl: parseLogoUrl(clinic.logoUrl), phone: clinic.phone, brandColor: stored.color, brandFont: stored.font, brandTheme: stored.theme }}
        showLogoField
        fontClasses={allFontClasses()}
      />
    </Section>
  );

  const peopleSection = (
    <Section
      title="People"
      blurb={
        orgGone
          ? `${ORGANIZATION_GONE} From our own records: ${seatCountWords(seats)}.`
          : people === null
          ? `Could not read this clinic's people from Clerk right now. From our own records: ${seatCountWords(seats)}.`
          : `${people.length} ${people.length === 1 ? "person" : "people"}. ${seatCountWords(seats)}. Everyone needs a seat to use the library, the account owner included; an open invitation holds one.`
      }
    >
      {ownerMissing && (
        <p className="mb-4 rounded-lg border border-[#f3b94d]/40 bg-[#f3b94d]/10 p-3 text-[15px] text-[#f3b94d]">
          No account owner. Choose one below.
        </p>
      )}
      {board?.ownerNotAdmin && (
        <p className="mb-4 rounded-lg border border-[#f3b94d]/40 bg-[#f3b94d]/10 p-3 text-[15px] text-[#f3b94d]">
          The account owner&apos;s admin was switched off in Clerk&apos;s own panel. The owner should always be an admin: choose them again below to switch it
          back on.
        </p>
      )}
      {seats.overBy > 0 && (
        <p className="mb-4 rounded-lg border border-[#f3b94d]/40 bg-[#f3b94d]/10 p-3 text-[15px] text-[#f3b94d]">
          {seats.inUse} seats are taken (people and open invitations) and the plan pays for {seats.seats}: {seats.overBy} over. Nobody has been removed and
          nothing extra is being charged. Nobody new can be given a seat until someone is removed, an invitation is revoked, or the seats are raised on the
          Plan tab.
        </p>
      )}
      {board && board.waiting > 0 && (
        <p className="mb-4 rounded-lg border border-white/15 p-3 text-[15px] text-[#bfbfbf]">
          {board.waiting} {board.waiting === 1 ? "person has" : "people have"} no seat, so cannot open the library. Seats never fill themselves: a clinic admin gives each one on People.
        </p>
      )}
      {/* Who holds each seat, who is waiting, invitations holding one, and how many are free. Read-only. */}
      <SeatRoster people={people} invitations={board?.invitations ?? null} seats={seats} />
      {board?.invitations && board.invitations.some((invitation) => !invitation.holdsSeat) && (
        <p className="mt-3 text-sm text-[#bfbfbf]">
          Also open, made outside the People page and holding no seat: {board.invitations.filter((invitation) => !invitation.holdsSeat).length}.
        </p>
      )}
      {people && people.length > 0 && (
        <div className="mt-6 border-t border-white/10 pt-5">
          <h3 className="text-base font-semibold">Account owner</h3>
          <p className="mt-1 max-w-2xl text-sm text-[#bfbfbf]">
            The owner is made an admin if they are not one. Seats are not changed. Logged under your name.
          </p>
          {/* Keyed by the owner, so the picker starts again from the new owner after a save. */}
          <OwnerForm key={board?.ownerUserId ?? "none"} clinicId={clinic.id} people={people.map(({ userId, name, email }) => ({ userId, label: `${name} (${email})` }))} ownerUserId={board?.ownerUserId ?? null} />
        </div>
      )}
    </Section>
  );

  const flagged = printed.rows.filter((code) => code.issuedToday >= settings.qrDailyFlag).length;

  const links = (
    <>
      <Section
        title="Printed QR codes"
        blurb={`Permanent codes this clinic printed. Each one hands every patient who taps Play a link of their own. Read-only here; the clinic retires and replaces them on Shared links. ${
          printed.total > printed.rows.length ? `Showing the newest ${printed.rows.length} of ${printed.total}, live ones first.` : ""
        }`}
      >
        <PrintedCodesTable rows={printed.rows} flagAt={settings.qrDailyFlag} capAt={settings.qrDailyCap} />
      </Section>
      <Section
        title="Recent links"
        blurb={`The newest ${shares.length} of ${shareCount} share ${shareCount === 1 ? "link" : "links"} this clinic has made, each named by its procedure, the day it was made and the end of its row id: a link's code is the working patient link, so it is never shown here. "Disclaimer accepted" is the anonymous record of the "for education only" box on the patient page: when it was first ticked on that link, and how many ticks were recorded (at most one per page load; not people). Recorded from October 2026.`}
      >
        {shares.length === 0 ? (
          <p className="text-sm text-ink-muted">No links yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] text-left text-[15px]">
              <thead className="text-xs uppercase tracking-wider text-ink-muted">
                <tr className="border-b border-white/10">
                  <th className="px-3 py-2 font-medium">Link</th>
                  <th className="px-3 py-2 font-medium">Procedure</th>
                  <th className="px-3 py-2 font-medium">Category</th>
                  <th className="px-3 py-2 font-medium">Expires</th>
                  <th className="px-3 py-2 text-right font-medium">Play starts</th>
                  <th className="px-3 py-2 font-medium">Disclaimer accepted</th>
                  <th className="px-3 py-2 font-medium">Created</th>
                </tr>
              </thead>
              <tbody>
                {shares.map((share) => {
                  const state = shareExpiryState(share, now);
                  const expired = state.kind === "expired";
                  // Expires: the date, plus how it got there (lib/expiry.ts). A link
                  // nobody has played yet stops on its unclaimed date unless it is
                  // played first; a legacy link's date is fixed and says so.
                  const expires =
                    state.kind === "expired"
                      ? `Expired ${formatDate(state.expiresAt)}`
                      : state.kind === "awaiting"
                        ? `${formatDate(state.unclaimedUntil)} if never played; ${state.daysAfterFirstPlay} days after the first play`
                        : state.kind === "played"
                          ? `${formatDate(state.expiresAt)} (first played ${formatDate(state.firstPlayedAt)})`
                          : `${formatDate(state.expiresAt)} (fixed date, made before the first-play rule)`;
                  return (
                    <tr key={share.id} className="border-b border-white/5 last:border-b-0">
                      {/* Named by the short end of its row id (with its video and its Created date in this row), never its code: the code would play the video. */}
                      <td className="whitespace-nowrap px-3 py-2 text-[#bfbfbf]">{shortLinkId(share.id)}</td>
                      <td className="px-3 py-2">
                        <span className="flex flex-wrap items-center gap-2">
                          {share.video.title}
                          {share.video.isPlaceholder && <span className={PLACEHOLDER_BADGE}>Placeholder</span>}
                          {share.qrCodeId && <span className="rounded-md bg-white/10 px-2 py-0.5 text-[12px] text-[#bfbfbf]">From a printed code</span>}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-[#bfbfbf]">{labelOf(list, share.video.category)}</td>
                      <td className={`px-3 py-2 ${expired ? "text-ink-muted" : "text-[#bfbfbf]"}`}>{expires}</td>
                      <td className="px-3 py-2 text-right text-[#bfbfbf]">{share.viewCount}</td>
                      <td className="px-3 py-2 text-[#bfbfbf]">
                        {/* Pulse staff only: the clinic side shows nothing about the box. */}
                        {share.disclaimerFirstAcceptedAt ? (
                          <>
                            {formatDateTime(share.disclaimerFirstAcceptedAt)}
                            <span className="block text-[13px] text-ink-muted">
                              {share.disclaimerAcceptances} {share.disclaimerAcceptances === 1 ? "tick" : "ticks"}
                              {share.disclaimerVersion ? `, wording of ${share.disclaimerVersion}` : ""}
                            </span>
                          </>
                        ) : (
                          <span className="text-ink-muted">Not ticked</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-[#bfbfbf]">{formatDate(share.createdAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </>
  );

  const notesSection = (
    <Section
      title="Notes"
      blurb="Internal, and the clinic never sees this. Every entry stays: a note is added, never edited or deleted, and every change made on this page (status, plan, details, branding, managed by Pulse) writes one on its own. So does a branding change the clinic's own admin makes, marked (clinic admin)."
    >
      <NoteForm clinicId={clinic.id} />
      {notes.length === 0 ? (
        <p className="mt-6 text-sm text-ink-muted">No notes yet.</p>
      ) : (
        <div className="mt-6">
          {notesInfo.pages > 1 && (
            <p className="mb-3 text-sm text-ink-muted">
              Showing {notesInfo.from} to {notesInfo.to} of {notesInfo.total}, newest first.
            </p>
          )}
          <ol className="flex flex-col gap-3">
            {notes.map((note) => (
              <li key={note.id} className="rounded-xl border border-white/10 bg-[#07090b] p-4">
                <p className="flex flex-wrap items-center gap-2 text-sm text-ink-muted">
                  <span
                    className={`rounded-md px-2 py-0.5 text-[12px] font-medium uppercase tracking-wide ${
                      note.kind === "STATUS" ? "bg-[#2a829b]/20 text-[#5fb8d4]" : "bg-white/10 text-[#bfbfbf]"
                    }`}
                  >
                    {note.kind === "STATUS" ? "Change" : "Note"}
                  </span>
                  <span className="text-[#bfbfbf]">{note.authorName}</span>
                  <span>{formatDateTime(note.createdAt)}</span>
                </p>
                <p className="mt-2 whitespace-pre-wrap text-[15px] text-white">{note.body}</p>
              </li>
            ))}
          </ol>
          {/* The #notes at the end keeps the Notes pill pressed after the page changes. */}
          <Pager
            info={notesInfo}
            hrefFor={(target) => `/pulse/clinics/${clinic.id}${target > 1 ? `?notes=${target}` : ""}#notes`}
            previousLabel="Newer"
            nextLabel="Older"
          />
        </div>
      )}
    </Section>
  );

  return (
    <main className="px-5 py-6 sm:px-8">
      <div className="mx-auto max-w-5xl">
        <header className="mb-6">
          <p className="text-sm text-ink-muted">
            <Link href="/pulse" className="hover:text-white">
              Clinics
            </Link>
            <span className="mx-2">/</span>
            <span className="text-[#bfbfbf]">{clinic.name}</span>
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold sm:text-3xl">{clinic.name}</h1>
            <StatusBadge status={clinic.status} />
            {clinic.managedByPulse && (
              <span className="rounded-md bg-white/10 px-2 py-0.5 text-[13px] font-medium uppercase tracking-wide text-[#bfbfbf]">
                Managed by Pulse
              </span>
            )}
            {/* Always here, so the guided set-up (and the owner invitation's state, once the clinic is open) is never lost. */}
            <Link href={`/pulse/clinics/${clinic.id}/setup`} className={`${SECONDARY_BUTTON} h-10 sm:ml-auto`}>
              {clinicIsOpen(clinic, now) ? "Owner and set-up" : "Set up by hand"}
            </Link>
            {/* A plain download link to the route handler, which checks Pulse staff again and logs the download in Notes. */}
            <a href={`/pulse/clinics/${clinic.id}/export`} download className={`${SECONDARY_BUTTON} h-10`}>
              Download clinic data
            </a>
          </div>
          <p className="mt-1 text-sm text-ink-muted">
            Created {formatDate(clinic.createdAt)}
            {clinic.phone && <> · {formatUsPhone(clinic.phone)}</>}
            {!clinic.clerkOrgId && <> · Not linked to a Clerk organization yet</>}
          </p>
          {/* A clinic that is not open: what the guided set-up still needs (the way in is the button above). */}
          {!clinicIsOpen(clinic, now) && clinic.staffAccess !== "PAUSED" && clinic.staffAccess !== "CANCELED" && (
            <div className="mt-3 rounded-lg border border-white/15 p-4">
              <SetupChecklist
                open={false}
                gaps={setupGaps({
                  categories: clinic.categories,
                  surgeonSeats: clinic.surgeonSeats,
                  managedByPulse: clinic.managedByPulse,
                  hasOwner: !ownerMissing,
                  ownerInvited: board?.invitations ? board.invitations.some((invitation) => invitation.ownerInvitedBy !== null) : null,
                })}
              />
            </div>
          )}
        </header>

        <ClinicTabs
          panels={[
            { id: "overview", label: "Overview", content: overview },
            { id: "plan", label: "Plan", content: plan },
            { id: "details", label: "Details", content: details },
            { id: "branding", label: "Branding", content: branding },
            { id: "people", label: "People", content: peopleSection },
            { id: "links", label: flagged > 0 ? `Links (${flagged} flagged)` : "Links", content: links },
            { id: "notes", label: `Notes${noteCount ? ` (${noteCount})` : ""}`, content: notesSection },
          ]}
        />
      </div>
    </main>
  );
}

/** One labelled fact in the Card billing section. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-sm text-ink-muted">{label}</dt>
      <dd className="mt-0.5 break-all">{children}</dd>
    </div>
  );
}

/** One accepted plan in a line: what, how many seats, how much, who accepted it. */
function planWords(list: CategoryDetails[], plan: NonNullable<Awaited<ReturnType<typeof getClinicBilling>>>["currentPlan"]) {
  if (!plan) return "None";
  const per = plan.interval === "YEAR" ? "year" : "month";
  // What each amount is for, in the words every screen uses (priceBreakdown), then the total they make.
  const lines = priceBreakdownWords({ perSeatCents: plan.perSeatCents, extraSeatCents: plan.extraSeatCents, seats: plan.surgeonSeats }, plan.interval, {
    fullLibrary: plan.fullLibrary,
    names: plan.entitledCategories.map((category) => labelOf(list, category)),
  });
  return `${lines}; ${formatCents(plan.totalCents)} a ${per}; prices version ${plan.pricingVersion.version}; accepted by ${plan.acceptedByName} on ${formatDate(plan.createdAt)}`;
}

/**
 * A clinic's printed QR codes, read-only: the procedure, the surgeon, when it
 * was made and retired, and how many links it handed out. The two counts are
 * links MADE by a tap on Play, not scans and not people (a scan nobody taps
 * makes nothing; one patient visiting twice makes two). "Today" is since
 * midnight UTC; "30 days" is the 30 times 24 hours before now. A code at or
 * over the qrDailyFlag setting today is flagged: a sign to look, which stops
 * nothing. A code at the qrDailyCap setting has reached its daily limit and
 * hands out nothing more until midnight UTC.
 */
function PrintedCodesTable({ rows, flagAt, capAt }: { rows: PulseQrCodeRow[]; flagAt: number; capAt: number }) {
  if (rows.length === 0) return <p className="text-sm text-ink-muted">No printed codes yet.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[720px] text-left text-[15px]">
        <thead className="text-xs uppercase tracking-wider text-ink-muted">
          <tr className="border-b border-white/10">
            <th className="px-3 py-2 font-medium">Procedure</th>
            <th className="px-3 py-2 font-medium">Surgeon</th>
            <th className="px-3 py-2 font-medium">Status</th>
            <th className="px-3 py-2 text-right font-medium">Links today (UTC)</th>
            <th className="px-3 py-2 text-right font-medium">Links, last 30 days</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((code) => {
            const flagged = code.issuedToday >= flagAt;
            return (
              <tr key={code.id} className="border-b border-white/5 last:border-b-0">
                <td className="px-3 py-2">
                  <span className="flex flex-wrap items-center gap-2">
                    {code.videoTitle}
                    {code.isPlaceholder && <span className={PLACEHOLDER_BADGE}>Placeholder</span>}
                  </span>
                </td>
                <td className="px-3 py-2 text-[#bfbfbf]">
                  {code.surgeonName ?? "No name set"}
                  {!code.surgeonSeated && !code.retiredAt && <span className="block text-sm text-[#f3b94d]">No seat now: its links name only the clinic</span>}
                </td>
                <td className="px-3 py-2 text-[#bfbfbf]">
                  {code.retiredAt ? `Retired ${formatDate(code.retiredAt)}` : `Live since ${formatDate(code.createdAt)}`}
                </td>
                <td className={`px-3 py-2 text-right ${flagged ? "font-semibold text-[#f3b94d]" : "text-[#bfbfbf]"}`}>
                  {code.issuedToday}
                  {flagged && (
                    <span className="block text-sm font-normal">
                      {code.issuedToday >= capAt ? `At the daily limit (${capAt}): nothing more until midnight UTC` : `Flagged: ${flagAt} or more today`}
                    </span>
                  )}
                </td>
                <td className="px-3 py-2 text-right text-[#bfbfbf]">{code.issuedRecently}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** A deleted clinic's page: the record of who deleted it, when and why, and where Stripe and Clerk stand, with Try again while either is left. */
async function DeletedClinic({ clinicId }: { clinicId: string }) {
  const deletion = await getClinicDeletion(clinicId);
  const step = (done: Date | null | undefined, errorKind: string | null | undefined) =>
    done ? `Done ${formatDateTime(done)}` : errorKind ? `Not done yet: the last try failed (${errorKind})` : "Not done yet";
  return (
    <main className="px-5 py-6 sm:px-8">
      <div className="mx-auto max-w-5xl">
        <header className="mb-6">
          <p className="text-sm text-ink-muted">
            <Link href="/pulse" className="hover:text-white">
              Clinics
            </Link>
            <span className="mx-2">/</span>
            <span className="text-[#bfbfbf]">Deleted clinic</span>
          </p>
          <h1 className="mt-1 text-2xl font-semibold sm:text-3xl">Deleted clinic</h1>
        </header>
        <Section title="Deletion" blurb="Its details were blanked at its request. Its links and play starts still count in the reports, under this name.">
          {deletion ? (
            <>
              <dl className="grid gap-x-8 gap-y-3 text-[15px] sm:grid-cols-2">
                <Fact label="Deleted by">{deletion.deletedByName}</Fact>
                <Fact label="When">{formatDateTime(deletion.deletedAt)}</Fact>
                <Fact label="Why">{deletion.reason}</Fact>
                <Fact label="Stripe subscription cancelled">{step(deletion.stripeDoneAt, deletion.stripeErrorKind)}</Fact>
                <Fact label="Clerk organization deleted">{step(deletion.clerkDoneAt, deletion.clerkErrorKind)}</Fact>
              </dl>
              {(!deletion.stripeDoneAt || !deletion.clerkDoneAt) && (
                <div className="mt-4">
                  <RetryDeletionForm clinicId={clinicId} />
                </div>
              )}
            </>
          ) : (
            <p className="text-[15px] text-[#bfbfbf]">No record of the deletion was found.</p>
          )}
        </Section>
      </div>
    </main>
  );
}

/** The browser tab's name for this page; the layout's template adds " · Pulse 3D". */
export const metadata: Metadata = { title: "Clinic" };
