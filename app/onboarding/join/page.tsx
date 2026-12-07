import type { Metadata } from "next";
import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { ClinicLogo } from "@/components/ui/ClinicLogo";
import { PatientPhonePreview } from "@/components/ui/PatientPhonePreview";
import { requireClinicPage } from "@/lib/clinic";
import { clinicIsOpen } from "@/lib/clinic-status";
import { getSeatFor, hasInvitationWaiting } from "@/lib/db/seats";
import { errorKind } from "@/lib/error-kind";
import { PULSE_STAFF_LIGHT_THEME, themeVars } from "@/lib/branding";
import { checkSeats } from "@/lib/seat-changes";
import { isNewSeat } from "@/lib/seats";
import { OWNER_WELCOME_HREF, setupIsDue } from "@/lib/setup";
import { LIBRARY_HOME } from "@/lib/tour";
import { previewFacts } from "../setup/setup-view";
import { JoinForm } from "./JoinForm";

/**
 * "Join <clinic>" (screen 05-join): where an invited person lands when they
 * accept, to enter their own name and credential, which is the name patients
 * see on the links they send ("Marcus Lee, DO"). The office admin only typed
 * their email (decided by Evan on 2026-11-19); People keeps the admin's
 * Change, to correct it.
 *
 * HOW THEY GET HERE: the invitation email's link opens our sign-up page with
 * Clerk's ticket; Clerk's own form makes the account and accepts the
 * invitation, then sends them here (forceRedirectUrl on that form, and the
 * "already accepted" case of the sign-up page).
 *
 * WHO SEES THE FORM: someone in an open clinic (its account owner only while
 * setup is still ahead, which is the owner Pulse staff invited), who
 * was given a seat within the last day and has no name chosen yet. Their
 * invitation's held seat becomes theirs when the seats are checked against
 * Clerk; Clerk's notification usually does that within seconds, and this page
 * checks once itself if it has not happened yet, but only when the clinic has
 * an invitation out that could have been accepted (otherwise that check could
 * not give them a seat, and it is a dozen calls to Clerk).
 *
 * Anyone else goes straight to the library:
 *   - a member of a clinic that is not open, where the library shows its
 *     "ask your office admin" note (a name could not be saved there anyway);
 *   - someone whose seat is more than a day old, who was in the clinic before
 *     this screen existed or has been here before (names were optional, so an
 *     existing surgeon may have none), and is never stopped here;
 *   - someone with no seat, or with a name already chosen.
 * And whoever does see the form can press "Skip for now" to go on to the
 * library without saving. So the page never holds anyone: a name can be set
 * later from the Send panel, as always.
 *
 * The name is saved through the library's own "change my name" action
 * (setMyPatientNameAction), with the same checks and rules (lib/sender-name.ts):
 * only the signed-in person's own seat, logged, checked with Clerk.
 */
export const dynamic = "force-dynamic";

export default async function JoinPage() {
  const clinic = await requireClinicPage();
  const { userId } = await auth();
  if (!userId) redirect("/library");
  // An owner whose clinic's setup is behind it (or never had setup): the library, as before.
  if (clinic.isOwner && !setupIsDue(clinic.setup ?? null)) redirect("/library");
  // A clinic that is not open: the library's "ask your office admin" note, as before this screen existed.
  if (!clinicIsOpen(clinic)) redirect("/library");

  let isOwner = clinic.isOwner;
  let seat = await getSeatFor(clinic.id, userId);
  if (!seat && (await hasInvitationWaiting(clinic.id))) {
    // The invitation's seat may not have been turned into theirs yet: check once. The same check makes the person who
    // accepted an owner invitation the account owner (a clinic Pulse staff set up by hand), so ask again who owns it.
    const board = await checkSeats(clinic.id).catch((error) => {
      console.error("Join: the seats could not be checked", errorKind(error));
      return null;
    });
    if (board) isOwner = board.ownerUserId === userId;
    seat = await getSeatFor(clinic.id, userId);
  }
  // The account owner who arrived by invitation, with setup still ahead: the welcome dialog after this screen, Skip or
  // save, exactly as a signed-up owner gets it after paying (it offers setup, the tour and the library). Evan, 2026-12-04.
  const next = isOwner && setupIsDue(clinic.setup ?? null) ? OWNER_WELCOME_HREF : null;
  // Someone without a seat has no name to choose: straight to the library, whose menu shows "Take the tour" until this
  // browser has started it. Someone who already chose a name has joined before: just the library.
  if (!seat) redirect(next ?? LIBRARY_HOME);
  if (seat.displayName) redirect(next ?? "/library");
  // A seat given more than a day ago: someone already working here, never stopped by this screen.
  if (!isNewSeat(seat.reservedAt)) redirect(next ?? "/library");

  const preview = await previewFacts(clinic);

  return (
    <div className="flex min-h-screen flex-col bg-sunken text-ink-soft" style={themeVars(PULSE_STAFF_LIGHT_THEME)}>
      <header className="flex h-[76px] shrink-0 items-center border-b border-line bg-surface px-6 sm:px-10">
        <ClinicLogo src={preview.logoUrl} name={clinic.name} boxClassName="h-10 w-[220px] max-w-[70vw]" nameClassName="truncate text-[17px] font-semibold text-ink" />
      </header>
      <main className="flex flex-1 justify-center px-6 py-10 sm:px-12 sm:py-14">
        <div className="flex w-full max-w-[884px] flex-col gap-10 lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0 flex-1 lg:max-w-[480px]">
            <h1 className="text-[2.25rem] font-semibold leading-tight tracking-[-0.02em] text-ink sm:text-[2.5rem]">Join {clinic.name}</h1>
            <JoinForm defaultName={clinic.defaultPatientName} next={next ?? LIBRARY_HOME} />
          </div>
          <div className="hidden shrink-0 lg:block">
            <PatientPhonePreview {...preview} />
          </div>
        </div>
      </main>
    </div>
  );
}

/** The browser tab's name for this page; the layout's template adds " · Pulse 3D". */
export const metadata: Metadata = { title: "Join your clinic" };
