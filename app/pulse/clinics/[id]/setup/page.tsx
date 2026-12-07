import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { getCategoryAvailability, getCategoryList } from "@/lib/db/category-config";
import { getClinicForPulse } from "@/lib/db/clinics";
import { getSeatSummary } from "@/lib/db/seats";
import { getSettings } from "@/lib/db/settings";
import { setupGaps } from "@/lib/clinic-setup";
import { SECONDARY_BUTTON } from "@/components/ui/styles";
import { organizationExists } from "@/lib/people";
import { requirePulseStaff } from "@/lib/pulse";
import { ORGANIZATION_GONE, checkSeats } from "@/lib/seat-changes";
import { seatSummary } from "@/lib/seats";
import { StatusBadge } from "../../../ui";
import { SetupChecklist } from "./SetupChecklist";
import { DetailsForm, InviteOwnerForm, ManagedForm, OpenAfterSetupForm, OwnerForm, PlanForm, PracticeTypeForm, RevokeOwnerInvitationForm } from "../forms";

/**
 * The guided set-up: setting up a clinic by hand, start to finish, on one
 * screen, in the order that matters (lib/clinic-setup.ts has the rule).
 *
 *   1. Name          the Details form (renames the Clerk organization too)
 *   2. Plan          the Plan form: categories and seats, any number of seats
 *   3. Payment       practice type and managed by Pulse
 *   4. Owner         who runs the account: the owner on record, or invite one
 *                    with admin, then make them owner once they have joined
 *   5. Open          only once 2, 3 and 4 are done; the server checks again
 *
 * Every step is one of the clinic page's own forms and Server Actions, so
 * the rules are the same ones, written once. Each step saves on its own and
 * logs on its own, so leaving half way loses nothing, and coming back shows
 * what is still missing. A clinic started from nothing comes here from "New clinic"
 * on /pulse (lib/new-clinic.ts), which made its Clerk organization first.
 *
 * Staff only. Rendered fresh on every request.
 */
export const dynamic = "force-dynamic";

export default async function ClinicSetupPage({ params }: PageProps<"/pulse/clinics/[id]/setup">) {
  await requirePulseStaff();

  const { id } = await params;
  const clinic = await getClinicForPulse(id);
  if (!clinic) notFound();

  // Brings the seats into line first (an accepted invitation becomes a seat; an owner who left is cleared). Null when Clerk cannot be read.
  const board = clinic.clerkOrgId ? await checkSeats(clinic.id).catch(() => null) : null;
  const orgGone = clinic.clerkOrgId && !board ? (await organizationExists(clinic.clerkOrgId)) === false : false;
  const [settings, availability, list, storedSeats] = await Promise.all([getSettings(), getCategoryAvailability(), getCategoryList(), getSeatSummary(clinic.id)]);
  const seats = board?.summary ?? storedSeats ?? seatSummary(clinic.surgeonSeats, 0);

  const ownerUserId = board ? board.ownerUserId : clinic.ownerClerkUserId;
  // The open owner invitation, sent from this page (at most one at a time). Null when Clerk could not be read.
  const ownerInvitation = board?.invitations ? (board.invitations.find((invitation) => invitation.ownerInvitedBy !== null) ?? null) : undefined;
  const gaps = setupGaps({
    categories: clinic.categories,
    surgeonSeats: clinic.surgeonSeats,
    managedByPulse: clinic.managedByPulse,
    hasOwner: ownerUserId !== null,
    ownerInvited: ownerInvitation === undefined ? null : ownerInvitation !== null,
  });
  const openByHand = clinic.staffAccess === "OPEN";
  const people = board?.people ?? null;
  const owner = people?.find((person) => person.userId === ownerUserId) ?? null;
  // Accepted the owner invitation, but making them owner has not finished (Clerk failed part way): the next seat check finishes it.
  const ownerPending = people?.find((person) => person.ownerInvitedBy && person.userId !== ownerUserId) ?? null;

  return (
    <main className="px-5 py-6 sm:px-8">
      <div className="mx-auto max-w-3xl">
        <header className="mb-6">
          <p className="text-sm text-ink-muted">
            <Link href="/pulse" className="hover:text-white">
              Clinics
            </Link>
            <span className="mx-2">/</span>
            <Link href={`/pulse/clinics/${clinic.id}`} className="hover:text-white">
              {clinic.name}
            </Link>
            <span className="mx-2">/</span>
            <span className="text-[#bfbfbf]">Set up</span>
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold sm:text-3xl">Set up {clinic.name}</h1>
            <StatusBadge status={clinic.status} />
            <Link href={`/pulse/clinics/${clinic.id}`} className={`${SECONDARY_BUTTON} h-10 sm:ml-auto`}>
              Back to the clinic&apos;s page
            </Link>
          </div>
          <SetupChecklist gaps={gaps} open={openByHand} />
        </header>

        {!clinic.clerkOrgId ? (
          <p className="rounded-lg border border-[#f3b94d]/40 bg-[#f3b94d]/10 p-4 text-[15px] text-[#f3b94d]">
            This clinic has no Clerk organization, so nobody can sign in to it. Link one first with npm run db:link-clinic.
          </p>
        ) : (
          <ol className="flex flex-col gap-5">
            <Step number={1} title="Name" done>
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
            </Step>

            <Step number={2} title="Plan" done={!gaps.includes("plan")}>
              <PlanForm
                clinicId={clinic.id}
                categories={clinic.categories}
                surgeonSeats={clinic.surgeonSeats}
                seatsInUse={seats.inUse}
                availability={availability}
                list={list.map((category) => ({ value: category.value, label: category.label }))}
              />
            </Step>

            <Step number={3} title="Payment" done={!gaps.includes("payment")}>
              <div className="flex flex-col gap-5">
                <PracticeTypeForm clinicId={clinic.id} practiceType={clinic.practiceType} />
                <ManagedForm clinicId={clinic.id} managedByPulse={clinic.managedByPulse} />
              </div>
            </Step>

            <Step number={4} title="Account owner" done={!gaps.includes("owner")}>
              <div className="flex flex-col gap-5">
                {orgGone ? (
                  <p className="text-[15px] text-[#f3b94d]">{ORGANIZATION_GONE}</p>
                ) : people === null ? (
                  <p className="text-[15px] text-[#f3b94d]">Could not read this clinic&apos;s people from Clerk right now. Reload in a moment.</p>
                ) : owner ? (
                  <p className="text-[15px] text-[#bfbfbf]">Owner now: {owner.name} ({owner.email}).</p>
                ) : ownerPending ? (
                  <p className="text-[15px] text-[#f3b94d]">
                    {ownerPending.name} accepted the owner invitation, but making them owner has not finished. Reload this page in a moment.
                  </p>
                ) : ownerInvitation ? (
                  <>
                    <p className="text-[15px] text-[#bfbfbf]">
                      Owner invitation open: {ownerInvitation.email}, sent by {ownerInvitation.ownerInvitedBy}. They become the account owner when they accept.
                    </p>
                    <RevokeOwnerInvitationForm clinicId={clinic.id} invitationId={ownerInvitation.id} />
                  </>
                ) : (
                  <>
                    <p className="text-[15px] text-[#bfbfbf]">No account owner yet. Invite them; they become the owner when they accept.</p>
                    <InviteOwnerForm clinicId={clinic.id} />
                  </>
                )}
                {people && people.length > 0 && (
                  <OwnerForm
                    key={ownerUserId ?? "none"}
                    clinicId={clinic.id}
                    people={people.map(({ userId, name, email }) => ({ userId, label: `${name} (${email})` }))}
                    ownerUserId={ownerUserId}
                  />
                )}
              </div>
            </Step>

            <Step number={5} title="Open" done={openByHand}>
              <OpenAfterSetupForm clinicId={clinic.id} ready={gaps.length === 0 && !openByHand} />
            </Step>
          </ol>
        )}
      </div>
    </main>
  );
}

function Step({ number, title, done, children }: { number: number; title: string; done: boolean; children: ReactNode }) {
  return (
    <li className="rounded-2xl border border-white/10 bg-[#0d1113] p-5 sm:p-6">
      <h2 className="flex items-center gap-3 text-lg font-semibold">
        <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm ${done ? "bg-[#2a829b] text-white" : "border border-white/15 text-[#bfbfbf]"}`}>
          {number}
        </span>
        {title}
        {done && <span className="text-sm font-normal text-[#5fb8d4]">Done</span>}
      </h2>
      <div className="mt-4">{children}</div>
    </li>
  );
}

/** The browser tab's name for this page; the layout's template adds " · Pulse 3D". */
export const metadata: Metadata = { title: "Clinic setup" };
