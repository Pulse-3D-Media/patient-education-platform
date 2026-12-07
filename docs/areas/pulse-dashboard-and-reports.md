# The Pulse dashboard (`app/pulse`), the reports and the clinic log

Moved out of the root `CLAUDE.md` in November 2026, word for word except where the pull request that moved it says otherwise.
A section name in quotes ("Billing state", "Roles") is a heading in one of the files under `docs/areas/`; the index at the end of the root `CLAUDE.md` says which.

## `app/pulse`, the Pulse 3D master dashboard

**`app/pulse` is the Pulse 3D master dashboard.**
Used only by Pulse staff, Evan and Van.
It shows every clinic, every video, and every price and rule.
**Nothing on it is visible to clinics.**
It is not a bigger `app/admin`: admin shows one clinic its own data, pulse sees across all of them, so the two never share a page.

**Who may open it is decided in one function, `isPulseStaff()` in `lib/pulse.ts`.**
A person is Pulse staff when their Clerk user has `pulseStaff: true` in its public metadata, set by hand in the Clerk dashboard (Users, the user, Metadata, Public) and nowhere else.
It is read on the server from Clerk's backend API on every request.
**Every page and every Server Action under `app/pulse` calls `requirePulseStaff()` first**, which ends the request with not-found for anyone else: not a redirect, not a message, so the dashboard's existence is not confirmed to people who cannot use it.
The `/pulse` layout checks too, so the not-found page has no dashboard rail around it.
Never check this in the browser only.

**The demo site link.**
The banner at the top of every `/pulse` page has "Open demo site", which opens the demo site in a new tab (`rel="noopener noreferrer"`).
The demo site is a second copy of the app at a steady address (planned: `demo.pulse3dmedia.com`) on Stripe's test key, Clerk's test instance and the Neon `testing` branch, for sales calls: a standing showroom clinic, and a lead can be walked through signing up a new clinic and paying with Stripe's test card (decided 2026-11-18).
The address comes from `DEMO_SITE_URL`, read on the server by `demoSiteUrl()` in `lib/demo-site.ts` inside the `/pulse` layout, after its staff check; it must be a plain `https:` address with no user name or password in it, and anything else counts as not set, when the link is simply not drawn.
It is never taken from the browser and never appears on a clinic's screens.
Demo clinics pile up on the demo side; `npm run db:clear-demo-clinics` clears them (see "The demo clean-up" under The database).

Built so far: the clinics table (`/pulse`, fifty clinics to a page, with "Printed QR codes flagged today" above it whenever a printed code at any clinic has reached the flag since midnight UTC, busiest first, at most twenty, each linked to its clinic's Links tab; `listFlaggedQrCodesToday()`), one clinic's page (`/pulse/clinics/[id]`, seven sections behind a row of pills: Overview with access set by hand, managed-by-Pulse, the read-only Card billing facts and the practice type, Plan, Details, Branding, People (with "Make account owner", the backup for an owner who left), Links (the clinic's printed QR codes, read-only, with the links each handed out today in UTC and in the last 30 days and the daily flag, then the newest twenty links, each named by its video, the day it was made and the end of its row id (never its code: see "Guard rails against a slip" below), with "From a printed code" on those a code handed out, and "Disclaimer accepted": when the "for education only" box was first ticked on each and how many ticks were recorded), and Notes, an append-only log to which every change saved on the page adds an entry of its own, shown fifty entries to a page, with a box for a new note that keeps what was typed until the server confirms the save; the clinics table flags a clinic with "No account owner"), the catalogue (`/pulse/videos`: every video, the add and edit form, and the Categories panel), the platform settings (`/pulse/settings`, where a number nothing reads yet would be marked "not active yet"; none is today) and pricing (`/pulse/pricing`: the numbers behind every quote, a live calculator, and the saved versions with Make active on each), and billing diagnostics (`/pulse/billing`: what became of each notification from Stripe, the ones that need attention first, and Try again on a failed one; never a key, a secret, an error message or what a notification contained). reports (`/pulse/reports`, see "The Pulse reports" below), and Needs attention (`/pulse/attention`, see "Needs attention" below).
**Who holds each seat (Evan, 2026-12-02).**
A clinic's People tab on `/pulse` lists, read-only, who holds a seat (name, email, and Owner, Admin or Member), then who is waiting with no seat, then the open invitations that hold a seat, then how many seats are free (`SeatRoster` in `app/pulse/clinics/[id]/SeatRoster.tsx`).
It reads nothing new: it is drawn from the seat board the page's seat check already returns, and the seat counts from our own tables.
Each list stops at a hundred rows and says how many there are.
When Clerk cannot be read, the page still loads and says that names could not be read just now, with the counts from our own records.
There is no button in it: seats are given and taken by the clinic's own admins on `/admin/people`, never from `/pulse`.


### Setting up a clinic by hand (the guided set-up)

A clinic Pulse staff set up by hand (anything above the self-serve seat limit, and every hospital) is set up from one page, `/pulse/clinics/[id]/setup`, in five numbered steps: Name, Plan, Payment (practice type and managed by Pulse), Account owner, Open (audit finding D6, 2026-12-03).
A clinic that does not exist yet is started with **New clinic** at the top of the clinics table: one box, the clinic's name (checked by `readClinicName()`), and Create clinic makes its Clerk organization with nobody in it and our pending clinic row with no owner, plan or seats, writes "Clinic created on /pulse by <staff>, with no account owner yet." in its Notes, and lands on its set-up page (`startClinicFromPulse()` in `lib/new-clinic.ts`).
It is safe to press twice or retry: presses by one staff member for one name take turns under a lock, and each first looks in Clerk for an organization that staff member made with that name in the last ten minutes, so a double press, two tabs, or a press after Clerk made the organization but our row failed all end on the one clinic, logged once.
Two clinics may share a name: another staff member, or the same one after ten minutes, gets a new clinic.
An organization made in Clerk whose row was never written, and not retried within the ten minutes, stays in Clerk with nobody in it and appears nowhere in the app.
It is reached from a button always in the clinic page's header ("Set up by hand", or "Owner and set-up" once the clinic is open), from the "Still missing" box shown above a clinic that is not open (and not paused or cancelled by hand), and from "Not open: set up" beside every pending clinic in the clinics table; the set-up page has "Back to the clinic's page".
When the clinic's Clerk organization no longer exists (Clerk answers not found, as for old test clinics), the People tab and the owner step say so (`ORGANIZATION_GONE` in `lib/seat-changes.ts`, told apart from Clerk being down by `organizationExists()` in `lib/people.ts`), and inviting or making an owner is refused with that sentence instead of "try again"; the clinic itself is not changed.
Each step is the clinic page's own form and Server Action, so the rules are written once; each saves and logs on its own, so leaving half way loses nothing and coming back shows what is still missing.
The rule for what must come first is `setupGaps()` in `lib/clinic-setup.ts`: the plan (at least one category and one seat, any number of seats), managed by Pulse, and an account owner on record or an open owner invitation.
**Open is refused until all three are in place**, checked again on the server under the clinic's row lock (`openClinicAfterSetup()` in `lib/db/clinics.ts`), which sets access to Open by hand with the set-up's own reason; a second press, or two staff at once, writes nothing more.
The owner step can invite someone by email with admin (`inviteOwnerByStaff()` in `lib/seat-changes.ts`, the same invitation code as `/admin/people`, holding a seat, so it is refused until the plan has a free seat); Clerk is not told who invited, and the log says "(Pulse 3D staff)".
Whoever accepts it becomes the account owner by themselves when the clinic still has none (see "The owner invitation becomes the owner by itself" in `docs/areas/auth-and-roles.md`); the owner step shows nobody yet, the open owner invitation (its address and who sent it, with Revoke), or the owner.
"Make account owner" stays on the page for choosing someone already in the clinic.
Opening seats the owner when nobody else holds or is invited to a seat, as any opening by staff does.
**Nothing on our side makes a Clerk organization**, so the clinic must exist first: someone from it signs up (which makes the organization and the PENDING clinic, with them as owner), or an organization made in Clerk's dashboard is linked with `npm run db:link-clinic`.
The Status form on the Overview is unchanged and can still open a clinic by hand without these checks (comped clinics and previews use it).
A card-paying clinic is never opened from here: it opens itself when its payment goes through.
The plan form records no agreed price; what a managed clinic pays is agreed and invoiced outside the app.

### Downloading a clinic's data

Added on 2026-12-04 (plan row D8, the export half; deleting is the section below).
A clinic's page has **Download clinic data** in its header, for when a clinic asks Pulse to hand over what the platform holds about it.
It is a plain download link to a route handler, `app/pulse/clinics/[id]/export/route.ts`, not a Server Action, and it checks Pulse staff on every request; anyone else gets a plain 404 and nothing is read.
The file is one JSON file (several lists of different shapes, and no zip package), named `clinic-data-<end of the clinic's id>-<UTC day>.json`, with no clinic name in the name.
It holds what our database keeps about the clinic: the clinic row, its billing record and accepted plans, what became of its Stripe notifications, its seats and open invitations, its links, its printed QR codes, its library hearts and plays and its office requests (`exportClinicData()` in `lib/db/clinic-export.ts`).
It never holds a share link's code or a printed QR code's code (each is named by the end of its row id, as the Links tab does), `QrCode.liveKey`, the old `Clinic.notes` box, the Stripe customer and subscription ids, a playback address or a secret.
People are their Clerk user id plus the name patients see, when one was set; names and email addresses stay in Clerk and are not read for the file.
Nothing about a patient is in it, because none is stored.
Each list is the newest 5,000 rows (`EXPORT_ROW_LIMIT`) with its full count beside it and `truncated: true` past that; a list cut short means the rest has to be pulled by hand.
The clinic's Notes log is left out of the file, because it holds Pulse staff's own remarks rather than the clinic's data (Evan, 2026-12-07).
The file still holds a few fields Pulse staff wrote about the clinic, such as the status reason and who changed the status, so staff read the file before sending it on.
Each download writes "Clinic data downloaded on /pulse by <staff> (<UTC day> UTC)." in the clinic's Notes, under the clinic's row lock and after every read succeeded, and only when the newest entry is not already that sentence, so a double press, two tabs or a retry on the same day log once.
Nothing is asked of Clerk, Stripe or Mux; Mux holds nothing per clinic.

### Deleting a clinic

Added on 2026-12-04 (plan row D8), on Evan's eight decisions of that day (listed in `docs/decisions.md`).
A clinic's Overview has **Delete this clinic** only while the clinic is paused or cancelled by hand; it offers the data download first, says "This cannot be undone", and asks for the clinic's name typed in full and a reason.
The action (`app/pulse/clinics/[id]/delete-actions.ts`) calls `requirePulseStaff()` first; anyone else gets not-found and nothing changes.
Every rule is checked again on the server, under the clinic's row lock: the clinic exists, is not deleted already, is paused or cancelled by hand, and the typed name matches its name as it is now (spaces at the ends and doubled spaces do not count; letters and case do).
**Delete means blank, not remove.**
The clinic's row and its links stay, so the Pulse reports' link counts, play starts and procedures for past months do not change; the clinic is named "Deleted clinic" everywhere it still appears, and a surgeon's links in it are no longer told apart (one surgeon row with no name).
Blanked or removed, all in one transaction (`markClinicDeleted()` in `lib/db/clinic-deletion.ts`): the name, phone, logo address, colour, font, theme, notice, old notes box, status reason and owner; every seat, invitation hold and library heart and play; the names and Clerk ids on its links, printed codes, office requests and accepted plans, and a printed code's label; the free text and Stripe ids on its Stripe notifications (a notification still waiting to be tried again is set aside); and the whole Notes log, which the deletion record replaces.
Its access is set to Cancelled by hand, and the clinic counts as gone for every writer afterwards: `readClinicLocked()` answers null for a deleted clinic, and the `/pulse` forms find no clinic, so nothing can change, reopen or add to it.
Its page then shows only the deletion record.
**Links and printed codes stop at once:** every link still working gets its deadline moved to the moment of deletion, every live printed code is retired, and the patient's link, a paused link and a printed code all get the existing calm "We couldn't find this link" page (`getShareByCode()`, `getQrCodeByCode()` and `requestShareRenewal()` answer a deleted clinic's code like a code nobody has), so no clinic name or logo is shown; no patient wording was changed.
**The record** (`ClinicDeletion`, one per clinic, kept for good, Pulse only): who, when, why, and where the Stripe and Clerk steps stand, with the kind of each step's last failure (never its message).
**The order** (`lib/clinic-deletion.ts`): our database first, in the one transaction that also writes the record with "Stripe to do, Clerk to do"; then Stripe, which cancels the subscription now (no refund from the app; the customer stays in Stripe; it is the clean-up's own cancel, which only touches a subscription carrying this clinic's id in its metadata and counts one already ended or missing as done); then Clerk, which deletes the organization (one already gone counts as done; members' own accounts are not touched).
The deletion moves the subscription id off the clinic's billing row onto the record, so a Stripe notification arriving later finds no clinic and is ignored.
The organization id is copied onto the record and stays on the clinic until Clerk has deleted it: until then a former member who signs in lands on the closed clinic, nothing from Clerk is copied back (`upsertClinicForClerkOrg()` leaves a deleted clinic alone), and a Clerk notification about it is ignored (`lib/clerk-webhook.ts`).
When Stripe or Clerk fails, the clinic is already gone from the app; the clinic's page shows "Try again" (`retryClinicDeletionAction`), Needs attention lists it, and each step is safe to repeat; a failed Stripe step does not stop the Clerk step.
Nothing is emailed to anyone.
The daily setup reminder job never reaches a deleted clinic: it only writes to open clinics with an owner.

## Needs attention

Added on 2026-12-03 (audit finding D5).
`/pulse/attention` gathers, in one place, the things Pulse staff must act on, so nobody has to open each clinic or page to find them.
It is the first section in the rail, named "Needs attention", with an amber count on its icon when anything is waiting, and `/pulse` (the clinics table) shows "N things need attention" above the search, linked to it.
When nothing is waiting the page says "Nothing needs attention." and there is no badge or line.
Pulse staff only, like every page here; nothing on it reaches a clinic, and it holds no patient data because none exists.

Five groups, each with its count and at most ten rows (`ATTENTION_LIMIT`), then "and N more" linking to the page that has the rest; every count and row is read in the database (`lib/db/attention.ts`), and nothing asks Stripe, Mux or Clerk.

- **Payment failed:** clinics whose status is PAST_DUE, the same effective status the clinic's own Billing page reads; when the renewal failed (`ClinicBilling.paymentFailedAt`) and when grace ends (`Clinic.graceEndsAt`), or "Grace has ended; closed." The soonest deadline first; each row opens the clinic's page.
- **No account owner:** clinics with a Clerk organization and no owner on record, the same rule as the "No account owner" flag in the clinics table; newest first; each row opens the clinic's People tab, where "Make account owner" is.
  An owner who is in the clinic but is no longer an admin is not listed: knowing that needs a Clerk read per clinic.
- **Stuck video uploads:** a video whose Mux upload is "waiting" for over two hours (the upload address lasts two hours, `UPLOAD_TIMEOUT_SECONDS`, so nothing can arrive after that), "preparing" for over an hour (Mux usually takes a minute or two), or "failed" (until it is dismissed or started again on the video's page). The row records no start time for an upload, so the video's `updatedAt` stands in for it; an edit to the video's other fields moves it, so a stuck upload can show up later than it should, never sooner. Each row opens the video.
- **Billing, needs a look:** notifications on `/pulse/billing` whose outcome begins "Needs a look" and that nobody has marked dealt with yet, newest first, with "Open clinic" and **Dealt with**.
  Dealt with (`markDealtWithAction` in `app/pulse/attention/actions.ts`) records when and the staff member's name on the notification (`BillingEvent.lookedAt`, `lookedByName`); the notification, its status and its outcome are kept as they were, never deleted.
  The write only touches a row not yet dealt with, so a second press, or a press from a second tab, changes nothing and says "Already dealt with."
  A dealt-with notification leaves this list and `/pulse/billing`'s "Needs attention" filter, and `/pulse/billing`'s full list shows it with "Dealt with by <name>, <when>".
  Failed and unfinished notifications are not in this group: Try again on `/pulse/billing` deals with those.

- **Clinic deletion unfinished:** a clinic deleted on `/pulse` whose Stripe or Clerk step is not done yet (see "Deleting a clinic" above), oldest first, with what is left; each row opens the clinic's page, where Try again is.

**The badge is read in the `/pulse` layout**, after its staff check: five COUNTs in one transaction, on small tables.
A layout is drawn on a full page load and again when an action refreshes it (Dealt with does), not on every move between dashboard pages, so the badge can lag a few clicks behind; the Needs attention page and the line on `/pulse` always read fresh.

## The Pulse reports

`/pulse/reports` shows Pulse staff, in totals, how links are made and played across every clinic, and `/pulse/reports/clinics/<id>` one clinic's.
**Pulse staff only.
Clinics get no reports or analytics at all for now** (decided by Van on 2026-10-08, after Evan's 2026-10-07 "not yet": numbers handed to a clinic could talk it out of renewing; revisited only if clinics ask).
There is no Reports section on the clinic side, and `/admin/reports` only redirects to `/admin`.
What each number means is at the top of `lib/reports.ts` and in a box on both pages; the words follow "Writing copy": a link is not a person, a play start is not a viewer or a watch.

- **A period is a group of links, not a diary.** 30 days (the default), 90 (`?days=90`), or two dates (`?from=2026-09-01&to=2026-09-30`, chosen on the page; whole days in Utah time, from midnight at the start of the first to midnight at the end of the last or now if sooner; a start before 2024, after the end or after today, or a date that cannot be read, falls back to the last 30 days with a sentence saying why; `readReportRange()` in `lib/reports.ts`): the links MADE in that window, with the plays and renewals recorded on them so far.
  A link made 31 days ago and played yesterday is not in "the last 30 days".
  The app keeps a running count on each link, not a dated record of each play, so activity per day cannot be worked out, and the page says so (decided by Evan on 2026-10-07).
- **The numbers:** links made; played (links with at least one play start); the played rate (played over made, a dash when nothing was made); play starts (`viewCount` summed); renewal requests (`Share.renewalRequests` summed: recorded taps on Ask my clinic, counted from October 2026, earlier ones were never kept); renewals (`renewalsUsed` summed).
  "Right now" numbers say so: clinics by status, open clinics' seats, and paused links waiting for their clinic (the same conditions as the overview's waiting list).
- **Seats** are counted for open clinics only (`clinicIsOpen()`), split by who provides them (`seatSourceOf()`): **Paid by card** (the clinic follows its own payments) and **Set up by Pulse** (managed by Pulse, or opened by hand).
  Seats in use are people plus open invitations, as on People.
  Every clinic's links count, open or not, managed or not.
- **Shown by** category, procedure (with the placeholder mark), clinic, and, on a clinic's page, surgeon (the name on their newest link in the period; links made before surgeons were recorded are one row).
- **Download CSV** above each table (category, procedure and clinic on the platform page; surgeon and procedure on a clinic's), for the same range, from `GET /pulse/reports/export` (`app/pulse/reports/export/route.ts`).
  Pulse staff only, checked in the route (anyone else gets a plain 404), never cached, at most 5,000 rows a file (`REPORT_EXPORT_LIMIT`).
  A file holds exactly what its table holds, under the same headings (`lib/report-csv.ts`): no link code, no Clerk id, nothing about a patient.
  A cell a spreadsheet would run as a formula (a clinic named "=...") is written as plain text, and the file opens cleanly in Excel (`lib/csv.ts`).
  The dates are in the file's name.
- **Bounded:** every number is counted in the database (`lib/db/reports.ts`), the clinic table is fifty to a page, and the procedure and surgeon lists stop at a hundred and say so.
  The index on `Share(clinicId, createdAt)` keeps the per-clinic counts quick.
- **What is never measured:** how far into a video anyone got (decided by Evan on 2026-10-07: nothing beyond the play start is reported from the patient's phone), anything about a patient, and no link code, signed address or patient link appears on a report.
- **Nothing in the app deletes a link** (`deleteShareForClinic()` exists, unused), so the counts cover every link ever made.
  If a way to withdraw a link is ever built, it must keep the row or the reports lose history.

**The clinic log.**
`ClinicNote` is the history of a clinic as Pulse sees it: notes staff type (kind STAFF), and entries the app writes when something changes (kind STATUS, named for the first such change and shown as "Change").
**Every change staff save on a clinic's page writes an entry: access set by hand, plan, managed by Pulse, practice type, each detail field, and branding (including saves by clinic admins)**, saying what it was and what it became, under the staff member's name.
Seats given and let go, invitations sent and revoked, and account owner changes are logged the same way (see "Surgeon seats").
The change and its entry go in one transaction (`changeClinicWithLog()` in `lib/db/clinics.ts`), so the current state and the history cannot disagree, and a save that changes nothing writes nothing.
Entries are only ever added, with one exception: `npm run db:scrub-note-codes` (`prisma/scrub-note-codes.ts`, decided by Evan on 2026-11-16) rewrites the reactivation entries written before November 2026 so they name the link by its video and row id instead of its code (`lib/renewal-note.ts`), keeping everything else about them.
Billing writes the same pair under the name "billing": one entry for each real change to a clinic's subscription, none for a repeated or late notification that changed nothing.
If you add a new thing staff can change about a clinic, write it through the same helper so it is logged too.
Nothing in the log is ever shown to the clinic.

## Guard rails against a slip

Added in November 2026 (audit findings D1 to D4, 2026-11-16).
Pulse staff can change things that reach every clinic and every patient link at once, so the dashboard asks first and keeps a record.
**The yes is a courtesy against a slip of the hand, never the protection**: every action still calls `requirePulseStaff()` and checks every value on the server, and a refused or failed save keeps what was typed (`useKeptForm()`).

- **One popup.**
  `ConfirmPopup` and `useConfirmedSubmit()` in `app/pulse/ConfirmPopup.tsx`: the same look and behaviour as the clinic side's "Are you sure?" popup (`ConfirmButton` in `app/admin/people`, left as it is because it is the clinic's area), with No first and focused, Escape, No and the backdrop closing it and changing nothing, Tab kept inside it, and focus back on the button that was pressed when it closes.
  It sits in front of the form's own submit, so Yes sends the same form from the same button.
  Every yes-or-no on `/pulse/videos/[id]` and `/pulse/settings` uses it; there is no `window.confirm` left on the dashboard.
- **Unpublishing a video** asks first, saying how many links to it work right now and stop at once (`countWorkingLinksForVideo()` in `lib/db/videos.ts`, one COUNT through `countWorkingLinksAction`, asked at the moment of the save: links whose deadline is still ahead, for a published video; paused, finished and expired links are not counted; never a list and never a code).
  The other questions on that form (a placeholder becoming the finished animation, clearing a Mux-only video's id) go in the same popup.
- **A page left open cannot undo a colleague's save.**
  The video form carries what it was showing for the title, category, poster, notes, Published and Placeholder (`shownTitle` and the rest, `lib/video-form-guard.ts`), as it already did for the Mux ids, the length and the chapters.
  A field the staff member left as it was shown keeps the row's value as it is NOW; a deliberate change wins.
  The decision and the write are one transaction with the row locked (`updateVideoKeepingOthers()` in `lib/db/videos.ts`, `lockVideoForEdit()` in `lib/db/video-lock.ts`), so a second save waits for the first and sees what it wrote (forced overlap and control in `lib/db/videos.race.test.ts`).
  A form with no `shown...` box behaves as before.
- **No link code on a staff screen.**
  A clinic's Links tab reads its links with `listRecentSharesForPulse()`, which does not read the code at all; each link is named by its video, its date and the short end of its row id (`shortLinkId()` in `lib/renewal-note.ts`).
  The printed QR codes list there never had a code.
  A link's code is the working patient link, and staff screens get shared in demos.
- **Settings ask first** when a save lowers Maximum renewals (to 0 above all: it finishes every paused link everywhere, because the number is read live), lowers the printed-code limit or flag, or changes Unclaimed link days, Days after first play or Grace days.
  One plain sentence per change (`settingsWarnings()` in `lib/settings-warnings.ts`).
  Raising the printed-code numbers or renewals asks nothing.
- **Who did it, in the server log.**
  Videos, categories, settings and pricing belong to Pulse, not to a clinic, so there is no clinic log to write them in; each change is one `console.info` line under the staff member's name, as adding and deleting a category already were: `Video published|unpublished: "<title>" (<row id>) by <name>` (an added video that starts published counts); `Settings changed: viewDays 7 -> 10, maxRenewals 3 -> 0 by <name>` (names and numbers only, read under the settings lock so two saves describe the real previous numbers; `saveSettingsAndCompare()`); `Category changed: <key> (<what changed>) by <name>` (the switch, name, address and place in words, the picture and the coming-soon sentence only as "changed"); `Pricing version <n> made active by <name>`.
  A save that changes nothing writes no line.
  Never a link code, a signed address or an error message.
  A table recording these, readable on the dashboard, would be a schema change and is not built.
