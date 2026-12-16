# Seats (the file once headed "Surgeon seats")

Moved out of the root `CLAUDE.md` in November 2026, word for word except where the pull request that moved it says otherwise.
A section name in quotes ("Billing state", "Roles") is a heading in one of the files under `docs/areas/`; the index at the end of the root `CLAUDE.md` says which.

## Surgeon seats

This is the section other documents point at as "Surgeon seats"; the heading keeps that name so they still find it.
The word on every screen is "seats", and a seat is for everyone who uses the library, not only surgeons.
The column is still called `Clinic.surgeonSeats`, because the schema is not renamed.

**The model (Evan and Van, 2026-11-23: "A seat is a seat. No free owner seat and no free admin seat. Admin rights are a switch on a person."; Evan, 2026-12-02: "Everyone needs a seat", and someone without one is "Shut out"; replacing the model of 2026-09-21, in which the account owner needed none):** everyone who uses the library holds one of the seats its plan pays for (`Clinic.surgeonSeats`), the account owner and office admins included, and an open invitation holds one too.
Being an admin is a switch on a person who has a seat, and never changes the count.
There is no free "staff" kind and no surgeon question.
The word on every screen is "seats" (until 2026-12-02 the screens said "surgeon seats", which was wrong once an office manager held one).
Every plan has at least one seat (checkout refuses zero: `readPlanSelection()`, `quote()` and `acceptPlanForCheckout()` all say so), so nobody gets the library by signing up as owner alone.
The rules are `lib/seats.ts` (pure); read the top of that file first.

**Our tables are the authority on who holds a seat.**
`SeatAllocation` has one row per person holding a seat; `SeatInvitation` has one row per open invitation holding one.
Together they are what is compared with the plan.
Membership, roles and invitations themselves live in Clerk.
A person with no row is **waiting for a seat**, and is **shut out of the library**: every page under `/library` draws the no-seat page instead ("You do not have a seat at <clinic> yet."), and every library Server Action refuses (see "Nobody without a seat uses the library" below).
`/admin` is unchanged for an office admin without a seat: People and Billing stay open, so they can always fix it.

- **Nobody without a seat uses the library (2026-12-02).**
  Each library page (home, a category, search, a video's watch page) already read the person's seat in the same `Promise.all` as its videos; it now draws `NoSeatPage` (`app/library/NoSeatPage.tsx`) when there is none, before anything playable is drawn (`librarySeat()` in `app/library/seat-help.ts`).
  So someone holding a seat makes no extra database read and no Clerk call on the way to a playing video.
  The library's actions (favourite, counting a play, refreshing a playing video's address) ask `requireLibrarySeat()` in `lib/library-seat.ts`, one indexed read of our own seat row at that clinic; Send and Show QR were already refused without a seat by `createShare()` under a lock, and the Send panel's name change by `setOwnPatientName()`.
  A seat let go (someone removed, a seat taken away, or a seat row gone) shuts that person out at their very next request; a video already loaded on their screen plays on until its signed address runs out, and is not renewed.
  The page's words come from `noSeatHelp()` in `lib/seats.ts`: a member is told to ask their office admin, an office admin (or the owner with no seat free) gets Go to People and Go to Billing, and every version has Sign out.
  An invitation made outside our page (Clerk's dashboard) holds no seat, so its person lands on that page until someone gives them one.
  The owner invitation Pulse staff send from the guided set-up on `/pulse` is an ordinary invitation with admin that holds a seat; whoever accepts it keeps that seat and, when the clinic has no owner, becomes the account owner (see "The owner invitation becomes the owner by itself" in `docs/areas/auth-and-roles.md`).
  Pulse staff have no way into a clinic's library of their own: they see it as members of whichever clinic is active for them, and need a seat there like anyone else; `/pulse` itself is unchanged.
- **A seat is only taken under the clinic's row lock.**
  `reserveSeat()` (a person) and `holdSeatForInvitation()` (an invitation) in `lib/db/seats.ts` lock the clinic, count people and holds, and only then write (`readSeatsLocked()` in `lib/db/seat-lock.ts` is the lock-then-count).
  Two requests for the last seat, whether people or invitations or one of each, run one after the other and the second is refused.
  Lowering a plan takes the same lock.
  One row per person per clinic makes a repeated request harmless.
- **The account owner is given a free seat on their own, and is never given one that is not free.**
  The person who signs up takes a seat (Evan, 2026-11-19), so a clinic of three seats is "you and 2 more" in setup's team step.
  At the moment a clinic BECOMES OPEN WITH SEATS (its first confirmed payment, a recovery, or Pulse staff opening it by hand or setting its plan), the account owner is given a seat when the clinic was not open with at least one seat a moment before and is now, it has an owner who holds no seat yet, and **a seat is free** (the seats people hold and the open invitations together are fewer than the plan pays for).
  Until 2026-12-02 this was also limited to clinics made after setup existed (or with exactly one seat) and to once per clinic, because the owner did not need a seat; both limits went with "Everyone needs a seat".
  The rule is `ownerAutoSeatDue()` in `lib/seats.ts`; the write is `seatOwnerIfDue()` in `lib/db/seats.ts`, called at the end of `reconcileSubscription()` and of `changeClinicWithLog()` (every Pulse staff change to a clinic), so every path that opens a clinic gets it and no page does.
  It runs inside the caller's transaction, under the clinic's row lock that every seat is taken under, so two openings at once seat the owner once, and an invitation reaching for the last seat at the same moment either takes it first (the owner is then not seated) or finds it taken (`lib/db/owner-auto-seat.test.ts` forces both overlaps).
  It writes one log entry under "seats", starting with fixed words (`OWNER_AUTO_SEAT_WORDS`).
  **An owner who opens the library without a seat** (an older clinic, a seat freed since, or a clinic that opened full) is given a free one there and then (`seatOwnerOnArrival()` in `lib/seat-changes.ts`, through `reserveSeat()` with `onlyIfOwner`, so the owner and the free seat are both checked under the clinic's lock), logged under "seats" ("The account owner was given a free seat on opening the library ..."); two tabs at once give one seat and one entry.
  It runs only on the no-seat path, never for someone who holds a seat, and never asks Clerk.
  A seat someone holds or was invited to is never taken, and nothing is ever bought on the owner's behalf: when every seat is taken the owner is shut out of the library like anyone else, and the no-seat page points them at People (free a seat) and Billing (add one, with the price shown before it is bought).
  Any office admin may give the owner a seat on People, and the owner may take one with **Take a seat** on their own row or on the no-seat page (`takeMySeatAction()`, which is Give a seat on People for themselves, with the same checks).
  There is no "give up my seat" any more (only the owner ever could).
  An office admin frees someone else's seat with **Take seat away** on `/admin/people` (`takeSeatAway()` in `lib/seat-changes.ts`, 2026-12-02): the person stays in the clinic, is shut out of the library at their next request, the seat is free, and the change is logged; not the owner's seat and not your own, under the admin-change lock and the clinic's row lock, safe to repeat.
  Links the person already sent keep working (a link carries the clinic and the name it was made with, not a live seat), and a printed QR code in their name keeps working with new links naming only the clinic (see "Printed QR codes").
  Or an admin removes someone from the clinic, which frees their seat too.
- **Invitations are sent from `/admin/people`, or from setup's team step, never before the clinic is paid for.**
  Setup's team step (`/onboarding/setup/team`) has one email box per seat nobody holds and no invitation holds, and sends each address through People's own invite action, always as a member (nothing about admins is asked in setup); each address is answered on its own, so a bad, repeated or already-invited address keeps its box with the reason under it.
  One press tries no more addresses than there are free seats (at least one, so People's own check against Clerk still runs when none is free), and any address past that gets People's "all seats are taken" sentence without a call to Clerk.
  Until the clinic is open the page says "Choose a plan first" and the actions refuse (they use `getCurrentClinicId()`, which is null for a closed clinic).
  `inviteSomeone()` in `lib/seat-changes.ts` holds a seat first, then asks Clerk to send the invitation with the hold's id in its public metadata (`{ seatHold: id }`), then records Clerk's invitation id on the hold.
  If Clerk refuses, the hold is let go; if the server dies in between, the hold lets itself go after `PENDING_WINDOW_MS` (two minutes), or is linked by the next check if the invitation did go out.
  An admin can only have as many open invitations as there are free seats.
  Revoking (`revokeInvitation()`) revokes in Clerk, then frees the hold.
  **Resend invitation** (`resendInvitation()`, Evan, 2026-11-30) sends an open invitation again to the same address with the same role, and the seat stays held throughout: Clerk has no resend, and refuses a second open invitation to the same address, so under the admin-change lock it unlinks our hold from the old invitation and restarts its clock (`restartSeatHold()` in `lib/db/seats.ts`, under the clinic's lock; the hold row is never deleted, so nobody else can take the seat), revokes the old invitation, makes a new one carrying the same hold id, and records it on the hold.
  If Clerk will not revoke, the hold is linked back and nothing changes; if the new one cannot be made, the admin is told to invite the person again and the seat is freed with a log line; if the server dies between, the hold is linked by the next check (the new invitation carries its id) or lets itself go after `PENDING_WINDOW_MS`, as for any invitation.
  A second press waits for the lock, finds the old invitation no longer open and changes nothing, so one new email goes out; an invitation sent from outside our page holds no seat and is not offered Resend. There is no daily limit on invitations in the app (Clerk keeps its own), and real Clerk was not exercised when this was built, only the stand-in.
- **An accepted invitation becomes that person's seat.**
  Clerk copies the invitation's public metadata onto the new membership, so the seat check sees the hold id on the person and turns the hold into their seat in one step, under the lock: the count never changes and nobody else waiting can take it.
  An invitation made outside our page (the Clerk dashboard) carries no hold: the People page lists it as holding no seat, and its person arrives waiting for one.
  Clerk's own organization panel, whose Members tab could send one, is no longer on our screens (Prompt L).
- **A database transaction cannot make a call to Clerk part of itself, and nothing pretends it can.**
  No database row lock is ever held across a call to Clerk.
  The one lock that is, the admin-change lock above, is a named lock only other admin changes at the same clinic wait for, and each Clerk call under it has the five-second limit.
  Every change that writes to Clerk (invite, revoke, remove, admin on or off, making someone owner) is ordered in `lib/seat-changes.ts` so that every way it can stop halfway leaves something harmless that `checkSeats()` puts right.
  Giving a seat and handing over the owner touch only our database.
- **`lib/seat-changes.ts` is the only place the Clerk writes in `lib/people.ts` may be called from.**
  A test reads the source tree and fails if anything else uses them, or calls Clerk's membership or invitation writes directly.
  Every function there looks the clinic's own organization up from the clinic's row and checks with Clerk that the person is a member of **that** organization (or, for an invitation, that it is open in that organization) before anything is written, so an id sent by the browser can never reach into another clinic.
- **Nobody is removed or relabelled to make the numbers fit.**
  Removing someone is an admin's choice on `/admin/people` (never the owner, never yourself); it frees their seat, and the admin is told they can no longer open the library.
  People in the clinic before this model (including anyone once marked "staff") are shown as waiting for a seat, and are given one only by an office admin (or, for the owner, on opening the library with one free).
  The Clerk `kind` label those people may still carry is ignored.
- **`checkSeats(clinicId)` brings the tables back into line with Clerk** (`planSeatCheck()` decides, `applySeatCheck()` does it under the lock).
  It turns accepted invitations into seats, records invitation ids a failed request left out, lets go the seat of someone who has left, lets go holds whose invitation Clerk says was revoked or expired (asked one by one before any hold is let go; a hold is kept whenever Clerk cannot be asked), and clears the owner when the owner has left.
  **It never gives a free seat to anyone waiting** (Evan, 2026-12-02: seats never fill themselves; it used to, oldest member first, which would have handed a seat taken away straight back): a free seat stays free until an office admin presses Give a seat on People, or the owner opens the library with one free.
  So after a seat is bought on Billing, nobody is seated by themselves: Billing's confirmation says how many seats are free and to give them on People, and People names who is waiting next to how many seats are free.
  A person who joins through an invitation from our form still arrives with the seat their invitation held; one invited from Clerk's own dashboard arrives waiting, even with a seat free.
  It never removes anyone, never gives anyone a seat except an invitation's own, and writes nothing (and logs nothing) when there is nothing to put right.
  An empty member list from Clerk is treated as "could not say" for the seats and the owner: no seat is let go and the owner is not cleared.
  The invitations' holds are still put right with an empty list (audit, 2026-12-16), because they rest on Clerk's own word about each invitation, not on the members: a clinic set up by hand has nobody in it until its owner invitation is accepted, and an owner invitation that ran out there used to keep the only seat for good, so its replacement was refused with "no free seat".
  **It reads Clerk's invitations before its members** (audit, 2026-12-16): an invitation is "closed" the moment it is accepted, so with the members read first, one accepted in between looked closed with nobody arriving on it, and the person who had just joined lost the seat it held. In this order an acceptance either lands before the invitation read (and its person is in the member list read after) or after it (and the invitation still counts as open); `lib/seat-changes.accept-race.test.ts` forces the gap.
  There are no background jobs, so it runs when the Clerk webhook reports a membership change or a deleted organization (see "Roles"), when `/admin/people` or a clinic's `/pulse` page is opened, after a handoff, and **before anyone is told a clinic is full**.
- **Seats cannot be lowered below the number taken without saying so.**
  `checkSeatReduction()` is asked, under the lock, wherever seats can go down: `acceptPlanForCheckout()` and `recordAcceptedPlan()` refuse a plan with fewer seats than are taken, people and open invitations together (this is "when it is scheduled"); `setClinicPlan()` refuses too unless `allowFewerSeatsThanInUse` is set, which the `/pulse` Plan form sends only when the staff member ticked the box that says so (`npm run db:set-plan` has `--allow-fewer-seats`).
  When a plan **takes effect** short of what is taken (seats can be taken between accepting a plan and paying for it), it is applied, because it was paid for, and `reconcileSubscription()` says so in the log.
  **A change to a paid plan asks `checkSeatReduction()` both when it is accepted (`acceptPlanForChange()`, which refuses) and again when it takes effect** (`reconcileSubscription()`, which applies what was paid for and says so in the log if it lands short).
  **In between, a scheduled reduction is itself the limit:** from the moment a plan with fewer seats is scheduled for the renewal, nobody can be given a seat or an invitation past that lower number (`scheduledReductionBlocks()` in `lib/seats.ts`, read under the lock by `readSeatsLocked()`), and the admin is told to cancel the scheduled change on Billing first.
  So a scheduled reduction cannot land below what is taken unless a row was written around the app.
- **An over-the-plan clinic is shown, never quietly fixed.**
  Nobody is removed, no seat is taken away and no charge is changed.
  The gap is said in plain words on `/admin/people`, `/admin/billing` and the clinic's `/pulse` page, the log entry says by how much, and `hasFreeSeat()` refuses every new seat and invitation until someone is removed, an invitation revoked, or the seats raised.
- **Seat and owner changes are in the clinic log**, written in the same transaction as the change where the change is ours: a seat given or let go, an invitation sent or revoked, a removal (under "<name> (clinic admin)"), a name for patients (under "<name> (clinic admin)", or "<name> (surgeon)" when a surgeon set their own), a handoff, an owner set by Pulse staff, and anything `checkSeats()` put right (under "seats").
  Admin on or off is logged right after Clerk confirms it.
  A hold whose invitation was never made is not written up.
  Nothing about the person is stored but a Clerk id and, when one has been chosen, the name patients see on their links (`SeatAllocation.displayName`, staff data): other names appear only in the log's sentences, and invited email addresses live only in Clerk.
- **Who a link is from.**
  Every new link records its surgeon (`Share.senderUserId`) and the name patients see (`Share.senderName`), copied when it is made, so a later name change or the surgeon leaving never changes a link already sent.
  The name is the one chosen for them, else their first and last name from Clerk as they are ("Jane Smith"), else none, in which case the link names only the clinic; their email is never used.
  **The default is the bare name (decided by the user on 2026-11-16, audit C5), replacing "Dr. First Last":** not everyone holding a seat is a doctor.
  A name typed in Clerk that already starts with "Dr" stays as typed.
  Nothing stored was rewritten: names already chosen (`SeatAllocation.displayName`), names already copied onto links (`Share.senderName`) and printed QR codes' recorded fallback names (`QrCode.senderFallbackName`) keep the words they had.
- **How the name is chosen (decided by Evan on 2026-10-02).**
  A name box that holds only the name, and an optional title from a list (labelled "Title (optional)", with a line saying what each does): MD, DO and DPM put "Dr." in front ("Dr. Jane Smith, DO"); PA-C and NP do not ("Jane Smith, PA-C"); Other takes a short typed credential (letters and hyphens, up to 12) shown after the name with no "Dr." ("Jane Smith, LAc"); None is just the name, and is the choice for **anyone without a credential, office staff included** (decided by the user on 2026-11-18, which dropped a "Staff" title that had been on this unreleased branch for two days).
  "Staff" typed under Other is refused with that reason, and a stored name ending in ", Staff" is shown, and copied onto new links, without it (`withoutStaff()` in `lib/sender-name.ts`; none was stored anywhere when it was dropped).
  Nobody is given a credential in advance: someone nobody has chosen for keeps the bare-name default, and the editor opens on None for them, because that is what patients see; "Choose..." is offered only for an old "Dr." name with no title after it.
  The name box refuses a comma and a leading "Dr", so the "Dr." and the credential come only from the list.
  The finished words are stored in `SeatAllocation.displayName` (no new column): `parseNameChoice()` in `lib/sender-name.ts` checks a choice and builds the words, and `readSenderName()` reads stored words back into the choice so the editor opens on what was saved.
  Both are pure and the browser and the server use the same ones; the server always builds the words itself from the name and credential sent, never takes finished words from the browser.
  There is no "go back to the default" any more: once chosen, a name is changed, not cleared.
  One editor (`SenderNameForm` in `components/ui`) is used in three places.
  **An invited person** enters their own on the join screen when they accept (`/onboarding/join`, decided by Evan on 2026-11-19, screen 05-join): the admin only types an email.
  Clerk's sign-up form sends them there once the invitation is accepted (and `/onboarding` sends a member of an open clinic there too; a member of a clinic that is not open goes straight to the library and its "ask your office admin" note).
  The page shows the editor only to someone in an open clinic who was given a seat within the last day and has no name chosen, so a surgeon who was seated before this screen existed and never typed a name is never stopped by it.
  When the person has no seat yet and the clinic has an invitation out that Clerk has made (`hasInvitationWaiting()` in `lib/db/seats.ts`), the page runs the seat check once to turn the held seat into theirs; with no such invitation it does not ask Clerk at all.
  Everyone else goes on to the library, and whoever sees the editor can press "Skip for now" to go on without saving, so it never holds anyone.
  **The account owner invited by Pulse staff** (a clinic set up on `/pulse`, with setup still ahead) sees the same screen, and both "Skip for now" and saving lead to the welcome dialog (`/library?welcome=1`), the one a signed-up owner gets after paying, which offers setup, the tour and the library (2026-12-04).
  The seat check the page runs is also what makes them the owner, so the page asks who owns the clinic again after it.
  An owner whose clinic's setup is behind it, and an owner who accepts before the clinic is opened, go to the library as before; once the clinic opens, the "Finish setup" reminder offers setup.
  The name chosen here is the seat's name for patients, not the Clerk account name: `/pulse`'s seat roster shows it under "Patients see", and People under "Patients see" too.
  It saves through the Send panel's own action (below), so someone who leaves it sets their name later from the Send panel, as before.
  Its button reads "Join the library", and it shows none of the editor's helper sentences, only "Patients will see ..." as the live result (Evan, 2026-11-20); the rules behind them are the same, so a name with "Dr" or a comma is still refused with its own sentence.
  **An office admin** sets anyone's who holds a seat on `/admin/people` (`setPatientName()` in `lib/seat-changes.ts`).
  **A person holding a seat** sets their own from the library's Send panel, which shows "Sent as Dr. Jane Smith, DO" with Change (`setOwnPatientName()`, through `setMyPatientNameAction` in `app/library/[category]/actions.ts`): what the browser sends has no "whose name", the person is the signed-in user, so a surgeon can never change anyone else's, and someone with no seat is refused.
  Both are checked with Clerk, written under the clinic's lock and logged in the same transaction.
  The link already in the Send panel keeps the name it was made with; after a change the panel says so and offers to make the link again with the new name (the first link is left as it is, like every unsent link).
- **Staff see the sender labelled as the surgeon**, so nobody mistakes the name for a patient's (Van did, on 2026-09-28): "Surgeon:" in the renewal email, on `/admin/reactivate/<id>`, in the overview's waiting list, and on a new link's menu on `/admin/links`.
  The overview's newest links do not show a sender.
  `lib/senders.ts` lists who can be picked and checks a pick with Clerk (`resolveSender()`); `createShare()` then reads the seat with a share lock (`lockSenderSeat()` in `lib/db/access.ts`) in the transaction that writes the link and throws `SenderRefusedError`, writing nothing, when that person holds no seat at this clinic right now.
  The patient page and the pamphlet name the doctor on one line and the clinic on the line under it ("Dr. Jane Smith, DO", then "<clinic>"), with no "Sent by" (decided by Evan on 2026-10-05: two lines, because one line with commas left the reader to guess where the name ended); a link made before this (or by the tests and seed scripts, which pass no sender) says "From <clinic>" as before (`senderLines()`).
- **What this does not do.**
  A removal, a revocation or an owner leaving in Clerk's own panel is noticed within seconds when the Clerk webhook delivers its notification (see "Roles"), and otherwise the next time someone opens the People page or the clinic's `/pulse` page; the webhook finds a change, it never prevents one, and a preview cannot receive it.
  And that the metadata really is copied from an invitation to the membership is Clerk's documented behaviour, proved here only with the stand-in: the walkthrough with a real Clerk test organization is the check.
