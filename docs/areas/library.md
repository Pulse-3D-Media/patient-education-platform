# The library, access to videos, and keeping things working as it fills

Moved out of the root `CLAUDE.md` in November 2026, word for word except where the pull request that moved it says otherwise.
A section name in quotes ("Billing state", "Roles") is a heading in one of the files under `docs/areas/`; the index at the end of the root `CLAUDE.md` says which.

## `app/library`, the exam-room surface

**`app/library` is the exam-room surface.**
A surgeon opens it mid-consult, finds the procedure, and either plays it right there on their own device or sends the patient a link.
It is used standing up, in front of a patient, under time pressure.
**It obeys the same speed rule as the patient viewer**: tablet-first, big touch targets, **browse to playing in three taps** (a card opens the video's watch page paused, and Play starts it; see the speed rule), Play and Send as **separate one-tap actions**, no dense tables.
It shows only what the clinic's plan allows (see Category entitlements).
**The home page is Netflix rows** (decided by Evan on 2026-10-15; the rules and limits are in `lib/library-rows.ts`), top to bottom, with no headline: category pills, centered at the top of the page, under the top bar with its search box at the right ("All" and the categories on the plan; a pill opens that category's page, which keeps the pills at its top with its own lit, and the search results light none); **My favorites**, the videos this person hearted, newest heart first, as bigger cards, or one quiet line, "Tap the heart on any video to keep it here."; **Most watched**, this person's own most-played videos across every category, up to 10, shown once they have played at least 3 different ones; one row per category on the plan with its newest 5 videos and a "View category" link (a category on the plan with nothing to show says so in one quiet line); then the closed "More categories" section below.

**What the search box finds** (widened 2026-12-04): a video this clinic may use whose title contains the words typed, or whose category's name does ("knee" finds every knee video), ignoring capitals, at most 60 (`searchUsableVideos()` in `lib/db/videos.ts`, `categoriesNamed()` in `lib/library-rows.ts`).
A category found by its name still has to be on the plan, so the access rule is unchanged.
Nothing else is searched: a video has no description or other words of its own, its staff notes are never shown to a clinic, and its chapter titles are not searched yet.
A word in no title and no category name (a nickname or abbreviation the title does not use) finds nothing; matching those would need a place to keep extra search words for each video, which is a schema change and a decision for Evan.
Rows scroll sideways by swipe, with arrow buttons on a computer; no hover previews; thumbnails off the screen load only when scrolled near.
**The category rows are one database query** (2026-12-12): `listHomeVideos()` in `lib/db/videos.ts` reads every category's newest five in one trip, with only the fields a card needs, where the page used to ask once per category.
Its access rule is a hand-written copy of `usableClause()` in plain SQL (see "The lists are filtered in the query, not after" under Category entitlements).
**A card carries a picture and nothing that plays** (2026-12-12), on every page of cards (the home rows, a category page, search, and "More in" on the watch page): what a card is given is `LibraryItem` in `app/library/library-item.ts`, chosen on the server by `libraryPicture()` in `lib/playback-auth.ts`.
That is the poster Pulse staff set; else, for a video on Mux, its signed still (good for one hour), never its stream and never the old CDN address its row may still hold; else, for a plain CDN file, the file's address, used only to show its frame at one second once the card is near the screen; else nothing, and the card shows the branded panel.
Before, every card was also handed what to play (a signed Mux playlist, or the file), though a card never plays anything.
Only the watch page is handed something to play.
The same Mux video on two rows of one page has its still signed once (`libraryCards()` in `app/library/items.ts`).
**A card opens the video's watch page**, `/library/watch/<videoId>`, laid out like YouTube (decided by Evan on 2026-10-15; `app/library/watch/[videoId]/`): the video top left and, on a tablet held sideways or a computer (the `side-by-side:` variant in `app/globals.css`: at least 1024px wide and in landscape), a right column, "More in <category>", that scrolls on its own and lists only the other videos in that category this clinic may use (read through the access rule in the query, `listMoreInCategory()`, at most `MORE_IN_CATEGORY_LIMIT`); on a phone or a tablet held upright the column is under the video.
Under the video: the title; a channel line like YouTube's, the category's tile image in a round frame (its first letter when there is no image or it will not load) with the category's name, the whole of it a link to the category's page; the length and the placeholder mark; then one row of buttons, **Favorite**, **Send to patient** (the Send panel) and **Show QR on screen** (makes the link exactly as Send does and shows its QR code as large as the screen allows, on white, for the patient to scan in the room), and a fourth, **Chapters**, only when the video has chapters (below).
A back arrow returns to where the surgeon came from (the browser's back while the tab has a library page behind it, else the video's category).
**The video opens PAUSED and waits for a Play tap** (decided by Evan on 2026-10-15: a surgeon may open it while still talking to the patient), with one big Play button and the clinic's mark until then; it starts fetching at once so the tap is quick.
The player is the shared Vimeo-style one, with its own full screen.
**Chapters** (decided by Evan on 2026-10-15; `lib/chapters.ts`, read its top comment first): Pulse staff type a video's chapters on its page at `/pulse/videos`, one line each, a start time like "1:03" and a title.
The first starts at 0:00; times are whole seconds, all different, and before the video's length when it is known; titles are 1 to 40 characters on one line; at most 20; lines may be typed in any order and are saved sorted by time; removing every line clears them.
One pure parser (`parseChapterLines()`) is asked by the form before it is sent and by the server again, and a refusal is one plain sentence with every line kept.
A form drawn before someone else's save keeps the row's chapters when its own lines were left as it showed them (`shownChapters`, like the shown Mux fields).
On the watch page, the Chapters button opens the Chapters panel at the TOP of the right column and pushes "More in" down, like YouTube's (on a phone or an upright tablet, where that column is under the video, it opens in the same place, just under the buttons), with a close button; it lists each chapter's start and name, lights the one playing, and a tap jumps there, playing on if the video was playing and staying paused if it was paused.
The progress bar carries a small gap at each chapter start and the current chapter's name beside the time.
A video with no chapters has no button and no panel, and a damaged column reads as none.
**Chapters are for the library only: the patient page never shows them.**
No Transcript button until there is something behind it.
The address carries the video's id and nothing else: the page reads the video through the access rule in the query (`getUsableVideo()`), and then asks the rule again about that very row and signs that same row to play (`playbackForLibraryRow()` in `lib/playback-auth.ts`, since 2026-12-12; before, the check and the signing read the video separately, so an edit landing in between could be signed); anything else (off the plan, unpublished, a hidden placeholder, made up, junk) is the staff not-found page with nothing playable sent.
Nothing is signed until the seat has been checked.
The player's refresh (`refreshPlaybackAction`, through `playbackForLibraryVideo()`) reads the clinic's access and the video again each time and goes through the same `playbackForLibraryRow()`.
**Favorites and plays are per person** (`PersonalVideo`, written only by `lib/db/personal-videos.ts`): anyone in an open clinic who can browse may heart a video, on its card and on its watch page; the heart says what it wants ("a favorite" or not, never "flip it"), so a repeat is harmless, and the clinic and person come from the session, never the form.
A library play is counted once per opening of the watch page, at the first real "playing" event (so never before Play is tapped, and never again for a pause and a replay), into `playCount` and `lastPlayedAt`.
**No number about hearts or plays is ever shown on the clinic side**, and they are not in the Pulse reports either; they only order "Most watched".
Every row is read through the access rule in the query, so a favorite whose category left the plan is hidden, not deleted, and is back if the category returns.
The hearts on the home page's cards are looked up only for the cards it draws (one bounded read, `listFavoriteIdsAmong()`); while Most watched is hidden (fewer than three different videos played), its videos are not looked up (until 2026-12-12 they were, for cards that were never drawn; nothing on the page changed, only the read got smaller).
**What the clinic bought comes first** (Van, 2026-09-21): the rows are the categories on the plan; a category off the plan that has something in it is one row of its own (padlock, name, then "Not on your plan" or the link below) in a one-column list under a closed "More categories" section (decided at the 2026-10-08 huddle: set side by side, the names read as a line of blue links and were skimmed past), and its own page is a locked page, never a list of videos; a category off the plan with nothing in it yet is not on the home page at all.
**A locked category that is for sale carries one small link, "Add to your plan"** (Van's idea, approved by Evan on 2026-10-02), on its line and on its own page: for an office admin it opens `/admin/billing?add=<slug>` with that category already ticked in the plan form, beside the plan the clinic has and nothing else (Van, 2026-10-08: anything more feels like being talked into more; see "Plan changes and billing recovery" for which plan that is); a member is told to ask an office admin and gets no link; a category that is not for sale offers nothing.
The link changes nothing by itself: the category in the address is only a suggestion for which box starts ticked (`lib/add-to-plan.ts`; a forged, unknown, unbuyable or already-owned one is ignored), the server prices and decides as always, and the category stays locked until the change is paid and confirmed.
A clinic that cannot change its plan by card lands on the words Billing already has for its case.
No price is ever shown in the library.
**Only someone holding a seat uses the library at all** (Evan and Van, 2026-11-23: "A seat is a seat"; Evan, 2026-12-02: "Everyone needs a seat", and without one, "Shut out"), and a link they send is from them automatically, with no picker.
Every library page reads the seat with its videos and draws the no-seat page instead when there is none (`NoSeatPage`, words from `noSeatHelp()` in `lib/seats.ts`): a member is told "You do not have a seat at <clinic> yet." and to ask their office admin; an office admin, or the account owner with no seat free, gets Go to People and Go to Billing; everyone gets Sign out.
An account owner without a seat is given a free one before the page is drawn (`librarySeat()` in `app/library/seat-help.ts`), so they normally never see that page while a seat is free.
Every library action checks the seat again on the server (`requireLibrarySeat()` in `lib/library-seat.ts`; Send through `createShare()`), so a seat taken away shuts the person out at their next request.
The details, and what is read on the way to a video, are under "Nobody without a seat uses the library" in `docs/areas/seats.md`.
The one line under the videos for someone without a seat (`NoSeatNote`, audit C3 of 2026-11-16) is gone with this, because nobody without a seat sees the videos.
A plan with no categories says so, and an office admin also gets a **Go to Billing** link.
**"Finish setup" in the menu** (the approved design, screens 06-library-reminder and 06-library-collapsed): an office admin sees a card under Home in the open side rail and a clock on the closed one, on the library and the admin pages alike, until nothing in setup is left undone (`setupReminder()` in `lib/setup.ts`, decided 2026-11-19 after Evan's walkthrough).
While the steps are under way it says "Finish setup", a bar and "1 of 4 done", and opens setup at the step the clinic is on; once the last step is passed with something skipped, it names what is left ("Add your logo") and opens that step.
A step counts as done when its Continue (or Finish) was pressed, with whatever was saved.
A step is left undone by "Skip for now", by moving past it from the step list (which links one step ahead, so opening the next step there and pressing its Continue leaves the earlier one as Later; accepted by Evan on 2026-11-30), or by a logo upload that failed.
Members never see it, and a clinic made before setup never shows it.
**Coming back to a step left over** (Evan, 2026-11-30): once a step the clinic had already moved past (skipped, or passed from the step list) is completed or skipped from the reminder or the step list, setup goes on to the next step after it that is still undone, and leaves for the library only when none is left; a step completed with an earlier one still undone goes back to that one, and a step skipped with no later one undone leaves, so skipping never goes round in a circle (`nextUndoneStep()` and `isLeftoverStep()` in `lib/setup.ts`, used by `moveOn()` in `app/onboarding/setup/actions.ts`).
What is stored is unchanged: `setupStep` still only moves forward and `setupDone` still lists the completed steps.
Before this, completing the clinic's name from the reminder closed setup even though "Your team" was still undone.
**Step 4's Finish** (Evan, 2026-11-30): with a procedure picked and no code made yet, the first press makes the test code and shows it ("Scan the code with your phone, then press Finish."), and the next press ends setup; with nothing to pick, Finish ends setup at once; "Finish later" still leaves without making one; a double press makes one link at most (`finishMakesCodeFirst()` in `lib/setup.ts`).
**Leaving a step with typing on it** asks in the app's own small dialog, "What you typed on this step is not saved. Leave it anyway?", with "Leave without saving" and "Stay" (Stay has the keyboard first), instead of the browser's confirm pop-up (Evan, 2026-11-30; `StepLink` in `app/onboarding/setup/StepLink.tsx`); closing the tab or reloading is left to the browser.
Every setup save redraws the library's frame (`revalidatePath("/library", "layout")`), because the browser keeps a layout between pages and the card once went on showing an older count.
It is drawn from the clinic row the shell already reads (`Clinic.setupStep`, `setupDone`), so it costs no extra request and adds nothing to playing a video.
**The side rail** (Evan, 2026-11-20; `components/ui/SideRail.tsx`, the rules in `lib/rail.ts`) is the same on the library and the admin pages.
At rest it is a narrow rail of icons at every width from a tablet up: the three lines at its top, then Home, Library and Admin (Admin for office admins only), the setup clock, "Take the tour", and the signed-in person's picture at the foot.
Open, it is the full menu, laid over the page: the three lines and the clinic's logo, Home, Library with the plan's categories under it (the "Orthopedic Surgery" line under Library came off on 2026-11-30, Evan), Admin, which is the link to the admin overview, with Shared links, People, Clinic branding and Billing listed under it (Evan, 2026-12-03: the rail calls the overview Admin; the overview page keeps its heading, and the row of pills at the top of every admin page stays), the setup card, "Take the tour", the picture with the person's name, and "Powered by Pulse 3D"; the page you are on is marked.
Home is the library home on both surfaces, and the clinic's logo in the top bar leads there too.
**With a mouse** it opens when the pointer rests on it for 150ms and closes 300ms after the pointer leaves, so a pointer passing across does not make it flap; a click on the three lines opens it until a click outside (and, when the pointer resting on the way there has already opened it, keeps it open rather than closing it), and closes it when it was opened by a click.
After it is closed on purpose (the three lines, Escape, a link) while the mouse is on it, it stays shut until the pointer leaves; closed by a tap or by Escape with the mouse elsewhere, the next hover opens it as usual.
**With touch** (a phone, a tablet, any device that reports no hover) only the three lines or the Library icon open it, and a tap outside, which presses nothing underneath, closes it.
Mouse or touch is told apart by what the pointer reports each time (a touch on a laptop's touch screen counts as touch), never by the screen's width, because a tablet has no hover.
**With the keyboard** it opens when the focus moves into it, Escape closes it and puts the focus on the three lines, and tabbing out of it or a click anywhere on the page outside it closes it; the narrow rail and the full menu are the same links, restyled, so the focus never jumps.
**Nothing underneath moves:** the rail is fixed to the left edge and the page keeps a 64px margin for it, both drawn by the server, so opening it shifts nothing on the page (measured as zero layout shift) and the first paint is final.
**It never opens on hover while a video on the page is playing**, so it never covers the player's controls; the three lines still open it.
Choosing a link closes it, and a new page starts with it closed.
It replaced the menu that folded between a full sidebar and a rail and was remembered in the browser (2026-11-19): with hover there is nothing to remember, so the rail always starts closed and nothing is stored.
A phone has no rail: the three lines in its top bar slide the full menu out from the left.
Its width transition is switched off for anyone whose device asks for reduced motion.

## Ways to send a new link (Evan, 2026-11-20)

Most clinics send materials through what they already use (a nurse's texting app, email, a patient portal such as MyChart), so the Send panel helps someone paste the link there rather than sending anything itself.
Under the new link is one row, in this order (Evan, 2026-11-30): **Copy link** (the bare address), **Copy link with message** (the ready-made message with the link in it), and **Share message**, or where the device has no share sheet its Text message and Email; under the row, the message itself, so staff can read what will be copied.
The same row (`PatientMessageButtons` in `components/ui`) is on Shared links; the sentence "Let the patient scan the code with their phone camera, or copy the link and send it to them." came off the Send panel the same day, and the QR code and the link stay.
The library watch page's own **Show QR on screen** is unchanged (it is in the speed rule).
The message is "Here is a short video about your procedure from <the name on the link>: <link>", with the clinic's name when the link names only the clinic.
Its words live in one place, `patientMessage()` in `lib/patient-message.ts`, and are not changed without asking.
They are true whoever pastes them and whenever (a nurse before the visit as well as the doctor after it), name no procedure (a text often shows on a locked screen), never mention consent or understanding, and carry no "for education only" line, because the patient page asks for that tick before the video plays.
**Share message** opens the browser's own share sheet (`navigator.share`, every phone and tablet and some computers) with the message.
Where there is no share sheet, **Email** opens the device's own email app (`mailto:`), and on a touch-first device (no hover, a finger as the pointer) **Text message** opens its own texting app (`sms:`); a computer with no share sheet gets Email only, since a Text message button there would do nothing.
What shows is decided by what the device can do, never by the width of the screen.
**There is never a recipient:** no box for a patient's name, number or email on our pages, and the text or email opens with nobody filled in, so the person sending picks the patient in their own app and the number or address never reaches us (rule 2).
The message is put together in the browser from what the panel already has; copying or sharing sends nothing to our server, records nothing and counts nothing.
A refused clipboard, or a share sheet that will not open, says so in one sentence and selects the message shown under the buttons, to copy by hand (for Copy link, the link is on screen above); a share sheet the person closes does nothing.
The buttons appear only with a link the server has just made, which is always working, so a paused or expired link is never offered for sharing.
Show QR on screen gets no message buttons: it is for a patient scanning in the room.
Setup's test link gets none either: it is for the admin to try, not for a patient.
Not built, on purpose (Evan, 2026-11-20): a front-desk list of links made in the exam room, texting from the app itself, and any MyChart integration.

## Ask the office to send it (Evan, asked for 2026-11-30, built 2026-12-02)

Under a ready link the Send panel has one more button, **Ask the office to send it**, for when the office, not the surgeon, has the patient's number or email in its own systems.
Only someone holding a seat sees the Send panel, and `askOfficeAction()` checks the seat again on the server, the same way as Send.
The tap makes no link and sends nothing about the patient: it records one open request (`OfficeSendRequest`: the clinic, the video, the seat holder and the name patients see on their links, and the time), and the panel says "Your office has been asked to send this."
There is no box to type into, ever (rule 2); the office knows which patient from its own schedule.
The link the panel already made is left as it is, as every unsent link is, and stops on its own.
The button is drawn only after Send has answered, so it adds nothing to the library's first load or the path to Play.
A second tap by the same person for the same video within ten seconds is the same request (`OFFICE_REQUEST_REPEAT_MS`); later, it is a new one, since a surgeon can see two patients for the same procedure in one morning.
A clinic can have at most fifty open requests (`OFFICE_REQUEST_OPEN_CAP`); past that the surgeon is told to ask the office in person or send the link themselves.
The office is emailed, at most ten emails per clinic per UTC day, as the paused-link emails are; the email goes after the answer (next/server's `after`), so the surgeon never waits on it, and a failed email loses nothing because the overview lists the request.
What the office does with it is in `docs/areas/admin-area.md`.
The numbers are in `lib/office-request-rules.ts`.

## The quick tour

**The tour** (the approved design, screens 07-tour-1 to 3; `lib/tour.ts` for the rules, `components/tour/` for the code) is two stops for everyone and a third for office admins.
Stop 1, "Navigate by specialty", on the library home: the side rail opened for the stop, with its Library block (the heading and the categories) and the search box highlighted together, title only (on a phone, which has no rail, the three lines that hold the categories and the search magnifier).
Stop 2, "Send it or save it", on an open video's watch page: the row with Favorite, Send to patient and Show QR on screen.
Stop 3, "Your admin pages", on the admin overview: the Admin icon on the closed side rail highlighted (on a phone, the row of admin pills), for office admins only.
It used to open the rail and highlight the Admin block, and it showed two ways: if the rail closed while the stop was up (its own three lines pressed, for one), the ring and the caption moved to the shrunken block, which is what Evan saw on 2026-12-03.
Now it never opens the rail, and at any stop, if the rail opens or closes while the stop is showing, the tour ends, so each stop has one look.
For stop 1 the tour asks the shell to open the rail (`RAIL_OPEN_EVENT` in `lib/rail.ts`) and waits for it; a press anywhere outside the rail and the caption, Escape, or the next stop's page closes it again (a press on the caption's Next or Back leaves it open until the next page).
While the tour is on screen the rail never opens on hover or keyboard focus (`tourIsRunning()` in `lib/tour.ts`, Evan, 2026-11-30); only the tour opens it.
At stop 1, a press on the page outside the caption and the rail ends the tour, because it closes the rail the stop points at (Evan, 2026-11-30), and choosing an item on an admin list never carries the tour's address along.
The video at stop 2 is the first card on the library home, so one the clinic's plan allows (the home page names it in a hidden attribute, from lists it already read through the access rule); a clinic with no video it can open skips that stop, and the count says "1 of 2".
"First" follows the order the page draws: the first favorite, else the first in Most watched when that row is shown, else the first card of the first category row (since 2026-12-12; before, it was the first category row's card even when a favorite was drawn above it, and a hidden Most watched row could be picked when there were no rows).
The tour only points at what the page already drew for this person; hiding or showing something in it decides nothing about who may do what.
**How it starts:** from the welcome dialog's "Take a quick tour" (after the first payment, and again after the last setup step, unless nothing is left undone and this browser has already started the tour, when the dialog is not shown at all and the library is; Evan, 2026-11-30, `nothingLeftToChoose()` in `app/library/WelcomeDialog.tsx`), from "Take the tour" in the account menu (Clerk's user button, on every library and admin page) at any time, and from the "Take the tour" notice.
**The notice** (Evan, 2026-11-20, `components/tour/TourNotice.tsx`): a small, quiet "Take the tour" at the foot of the side rail, on the library and the admin pages, just above the account picture (an icon with "Tour" on the closed rail, a line in the open one and in the menu that slides out on a phone).
It shows until this browser starts the tour, by any way in, and never while the tour is on screen.
It is a plain link in the menu, never over the page, so it covers nothing, Play included; it imports none of the tour's code, and the server draws nothing for it, so it appears just after the page wakes.
It replaced the one-time "Take a quick tour?" card for someone who had just joined, which would have shown alongside it: the join screen sends an invited person on to the library home (or, with no seat, its no-seat page), and an old `?tour=offer` address is read as no tour at all.
Where the tour is lives in the address (`?tour=nav`, `?tour=video`, `?tour=admin`, and `?tv=` for the video), and moving between stops replaces the address rather than adding to the history, so the browser's Back never brings it back.
**Whether it has been seen is kept in the browser's own storage** (one value, `p3-tour-seen`, written the moment a stop is shown), with no table and no schema change, because people live in Clerk and there is no per-person table.
It is per browser, not per person: a second device, another browser or cleared site data shows the notice once more.
It only decides the notice; when storage is blocked the notice is simply not shown, and the account menu still starts the tour.
**The speed rule outranks the tour.**
Its code is a separate file loaded lazily, only when the address asks for the tour, so a normal library visit downloads none of it and the first paint is unchanged.
It never starts by itself over a video (the offer is only ever on the library home), never starts, pauses or touches a video (the watch page opens paused, as always), and pressing Play ends it.
The darkening lets every tap through, so nothing under it, Play included, is ever blocked, and any stop can be left with one tap (End tour, or Done on the last) or the Escape key.
Each caption takes the keyboard and tells a screen reader which controls are highlighted, the keyboard goes back where it was when the tour ends, and nothing is animated, so reduced motion is honoured.
No package: plain markup, styles and the colour tokens.

## Category entitlements

A clinic can browse, play and issue new links only for the videos its current access permits.
The rule is one pure function, `decideVideoAccess()` in `lib/access.ts`, and access requires all four of: the clinic is open (`clinicIsOpen`), the video is published, the video's category is on the clinic's plan (`Clinic.categories`), and, for a placeholder, the clinic is shown placeholders (`Clinic.showPlaceholders`).
`managedByPulse` plays no part: it says who manages billing, so a managed clinic that is paused is closed and a managed clinic with no categories has none.
Whether a category is for sale plays no part either: `listSellableCategories()` governs new purchases, and a category already on the plan stays usable when it comes off sale.

- **A category added on `/pulse/videos` (K3) follows the same rule.**
  It is entitled by being on a clinic's plan: bought (on its own, or as part of the full library, which includes every category), or put there by Pulse staff by hand.
  It is Coming soon until a video in it is published.
  **A clinic paying for the full library gets each new category automatically**: `includeInFullLibraries()` in `lib/db/clinics.ts` adds it to every such clinic's `Clinic.categories` right after it is added, each with a clinic log entry under "billing" (never to a clinic Pulse manages, which keeps the plan staff gave it); and every look at Stripe (`reconcileSubscription()`) gives a clinic whose plan in force is the full library every category there is, so a clinic that was missed is put right at its next notification or Check with Stripe.
- **The categories on the plan are the effective category set.**
  `Clinic.categories` is what the rule reads.
  When a self-serve clinic's first payment is confirmed, billing writes the accepted plan's entitled set (`entitledCategories` from the pricing engine, every category when the full library is bought) into `Clinic.categories`, so the rule needed no change for checkout.
- **The reads live in `lib/db/access.ts`.**
  `getClinicAccess(clinicId)` reads the clinic once (status, plan, placeholder setting); pages call it once per request and decide for everything they list in memory, never once per card.
  `canUseVideo(clinicId, videoId)` answers for one video with the reason when the answer is no.
  The library no longer calls it (since 2026-12-12): its watch page and the player's refresh ask `decideVideoAccess()` about the very row they sign (`playbackForLibraryRow()`); `canUseVideo()` and `getVideoForPlayback()` stay (rule 4).
  The clinic id always comes from `getCurrentClinicId()`, never from the browser; a clinic id in a form is ignored, so a forged one cannot borrow another clinic's plan.
- **`createShare()` is the guarded write, and the check and the write are one moment.**
  Inside one transaction it reads the clinic and the video with a share lock (`lockClinicAccess()` and `lockVideoFacts()` in `lib/db/access.ts`, plain SQL with `FOR SHARE`, because Prisma's query builder cannot ask for a row lock), asks the rule, and throws a `ShareRefusedError` with a plain message (from `accessRefusalMessage()`) when the answer is no, writing nothing.
  The locks hold both rows against change until the transaction ends, so a plan removal, a pause, a placeholder-setting change or an unpublish that arrives while a link is being made either waits for the link to commit (and then applies, leaving the issued link usable, as issued links always are) or landed first and is seen by the locked read.
  Two links being made at once for the same clinic do not block each other.
  Both share-creating actions (the admin's Create link and the library's Send button) land there, so a hidden button or a filtered list is never the only thing standing between a clinic and a link, and a form drawn before a plan change is refused when it is sent.
- **The lists are filtered in the query, not after.**
  `listUsableVideosInCategory()` (the category page), `listUsableVideos()` (the `/admin/links` procedure picker), and `listFavoriteVideos()` and `listMostWatchedVideos()` in `lib/db/personal-videos.ts`, and `searchUsableVideos()` (the search box in the top bar; `%` and `_` are escaped so they are read as themselves), and `getUsableVideo()` and `listMoreInCategory()` (the watch page's video and its "More in" list) (through the relation to Video, with the same `usableClause()`) apply the same four conditions in the database, so an off-plan video's address never leaves the server.
  **One copy of the rule is written by hand:** the home page's rows come from `listHomeVideos()`, one plain-SQL query (Prisma cannot ask for "the newest five in each category" at once), which writes `usableClause()`'s conditions out again (the clinic being open is checked before it runs).
  A change to `usableClause()` must be made there too; `lib/db/videos.test.ts` pins `usableClause()` to exactly the conditions the SQL copies and checks the two give the same videos for every kind of video, so the tests fail until both agree.
  The library home and the category page decide their state with `categoryState()` from `countPublishedVideosByKind()`, one query for every category.
- **Issued patient links are not governed by this.**
  See "Nothing breaks while the library fills up": a link keeps working after its category leaves the plan, after a payment lapse or a pause, until its own expiry, its cancellation, or the video being unpublished.
  `app/watch` and its first-play handler read no clinic plan, on purpose.
  A printed QR code is checked at the moment it hands out a new link, by the same rule, in `issueShareFromQrCode()` (lib/db/shares.ts), which locks the clinic, the code and the video just as `createShare()` does.
  Turning a paused link back on (`renewShareForClinic()`) is checked by the same rule as well, because it gives the patient new time (decided by Evan on 2026-10-08; see "How a link expires, pauses, and is turned back on").

## Nothing breaks while the library fills up

Finished animations arrive slowly and placeholders stand in until they do, while clinics use the app the whole time.
Every change has to be safe to ship with the library half full.

- **A migration only adds.**
  Every new column has a default or is optional.
  Never delete or rename.
- **Anything shown to a person has a fallback for when its data is missing.**
  No logo: show the clinic name.
  No poster: the branded fallback (or, for a Mux video, its signed still).
  No Mux id: the CDN file.
  Neither (a video whose upload has not finished): the player's calm "did not load" panel, and the form will not let it be published.
  A Mux id that cannot be signed (no key on this deployment): the same calm panel, and never the CDN file, because that video was moved to protected playback on purpose.
- **The catalogue is edited at `/pulse/videos`; the seed scripts are for a fresh database only.**
  Adding a video, publishing it, replacing a placeholder with the finished file, setting a poster, typing its chapters: all of it happens on that page, through `createVideo()` and `updateVideo()` in `lib/db/videos.ts`.
  `prisma/seed-video.ts` and `prisma/seed-placeholders.ts` still work and are **create-only**: a video that already has one of their titles in its category is reported and left exactly as it is, address, length and published flag included, so a rerun can never publish again a video that was unpublished to withdraw it.

- **Category names, categories as text, and adding or deleting a category** are in `docs/areas/categories.md`.

- **Replacing an animation is an edit to the same `Video` row, never a new row**, so every Share and every QR code that points at it keeps working.
  Moving it to Mux is the same kind of edit (its signed playback id lands on the row, written by the upload flow when Mux says the new asset is ready, or pasted by hand; see "The video boundary"), and so is moving it back (clear the id, for a video that still has a CDN address to go back to).
- **Unpublishing a video is the one control for withdrawing content, and it stops every link to it, old ones included**: the patient page shows the calm "not available right now" page, views are not counted, `createShare()` refuses new links, and the overview's newest links say "Not working".
  Publishing it again makes them all work again.
  Nothing else withdraws a video that has already been sent.
  Unticking Published on `/pulse/videos/[id]` asks for a yes that says how many links stop right now, and the change goes in the server log under the staff member's name (see "Guard rails against a slip").
- **Patient links already issued outlive the clinic-side changes around them.**
  Taking a category off a clinic's plan, pausing or closing the clinic, running out of seats, or a category no longer being for sale: none of these cancels a link a patient already has.
  An issued link follows its own rules only: its expiry, or the video being unpublished.
  (Once a played link has PAUSED, turning it back on gives it new time, so that follows the plan like making a link: see "How a link expires, pauses, and is turned back on".)
  (Clinics could cancel a link until the list of past links was removed; the clinic side no longer offers it. `deleteShareForClinic()` in `lib/db/shares.ts` stays, unused, for whenever a way to withdraw one link is decided.)
  (The patient page does not check the clinic's status, on purpose.)
  This policy changes only when a prompt says so in as many words, and any page copy that suggests otherwise is wrong and should be fixed to match.
- **Sale eligibility is about new purchases.**
  Turning a category's `sellable` switch off, or it having no published video, changes what a new plan may include.
  It never silently removes a category from a clinic that already has it.
- **A library category is in one of four states for a clinic, decided by `categoryState()` in `lib/access.ts`, and the home page and the category's own page always agree.**
  The home page puts the categories on the plan first, as rows, and the rest below (`app/library/page.tsx`; layout only, the rule is unchanged).
  A category with no published video at all is **Coming soon** (a row with one quiet line and no "View category" when it is on the plan, left off the home page when it is not, the same message on its own page, and the category is not offered for sale; the sentence is the category's `comingSoonText` from `CategoryConfig`, or the default).
  A category with published content that is not on the clinic's plan is **Locked** (one row with a padlock, in a one-column list under the home page's closed "More categories" section, saying "Not on your plan" or, for an office admin when the category is for sale, carrying the "Add to your plan" link to Billing; the same on its own page; and nothing playable sent to the browser, even when the address is typed).
  A category on the plan whose only published videos are placeholders this clinic is not shown is **Nothing yet** (an honest empty state, not "coming soon").
  Otherwise it is available: a row of its newest videos and "View category".
  A category is offered for sale only while its `sellable` switch is on; `listSellableCategories()` in `lib/db/category-config.ts` is the one list billing and the plan screens should offer, and whether a category is for sale plays no part in the four states.
- **A placeholder video carries its mark everywhere it appears**: the library card, the player, the Send result, the printed pamphlet, the patient page, the admin lists, and any surface added later.
  Swapping in the real file is an edit to the same row, never a new row, so share links and QR codes keep working.
  Unticking "Placeholder" on `/pulse/videos` asks for a yes first, because links already sent start playing the new file at once.
- **A video with a `posterUrl` shows it on the library card**; without one, a Mux video's card shows its signed still and a CDN video's card its own first frame, and the branded fallback if that cannot load (see "A card carries a picture and nothing that plays" above).
- **Settings come from `getSettings()` in `lib/db/settings.ts`, never constants.**
  Expiry days and limits are one AppSettings row, read at request time.
  Prices are not settings: they are pricing versions, read through `getActivePricing()` (see Pricing shape).
  `getSettings()` returns the code defaults when the row does not exist, so nothing depends on it having been saved.
  A clinic can carry its own override for a setting (`Clinic.viewDaysOverride` today); read the clinic's value first, then the platform's.
  Never put one of these numbers in a page or a constant.
  The expiry numbers are read when a link is made and copied onto it (`getShareTerms()` and `createShare()` in `lib/db/shares.ts` resolve them the same way), so a settings edit changes links made from then on and never a link a patient already has; see "How a link expires".
  **A save and a link being made never cross:** `createShare()` reads the settings inside its own transaction through `lockSettings()`, which holds the settings lock shared, and `saveSettings()` takes the same lock exclusively, so a save either landed before the link read the settings or waits until the link is written.
  Any future write to the settings row goes through `saveSettings()` for that reason.
  **The one setting that is deliberately not copied onto a link is `maxRenewals`**: how many times a paused link may be turned back on is read at the moment it is needed, so a change applies to every link at once, links already sent included (decided by Evan on 2026-09-25; see "How a link expires, pauses, and is turned back on").
- **Access is decided in one function each, on the server, and every mutation rechecks it.**
  Whether a clinic may use the app at all: `clinicIsOpen(clinic)` in `lib/clinic-status.ts`, which reads the clinic's status and its grace deadline: ACTIVE is open, PAST_DUE is open until the exact moment `graceEndsAt` (and closed when no deadline is stored), everything else is closed.
  The library, `createShare()` and a printed code's `issueShareFromQrCode()` all reach it (the last two through the access rule), so they cannot disagree.
  Whether a person is an admin: `isClinicAdmin()`. What a clinic may use, and whether it may use one video: `getClinicAccess()` in `lib/db/access.ts` and the rule in `lib/access.ts`, `decideVideoAccess()` (asked about a row already read, as the library's watch page does, or through `canUseVideo()`; see Category entitlements).
  Whether someone can open `/pulse`: `isPulseStaff()`. Pages call these and never re-implement any check, and a Server Action calls the same function again rather than trusting that the page did.

**Placeholder videos.**
A video with `isPlaceholder` true carries a real procedure name but plays a sample animation, so the library can be tested before the finished animations exist.
This is not the same as unpublished: placeholders are visible on purpose.
The app marks them everywhere they appear: an amber "Placeholder" mark on the library card, in the player and beside the length on the watch page (and on its "More in" list), across the top of the patient page, and in the admin lists.
The Send panel carries the selected video's placeholder mark, and so does the printed pamphlet (in black and white, so it survives any printer).
**If you show a video somewhere new, carry the mark with it.**
Placeholders are added, edited and replaced on `/pulse/videos` like any other video; `prisma/seed-placeholders.ts` only fills a fresh database, and `prisma/seed-video.ts` (the first real animation) never touches them.
