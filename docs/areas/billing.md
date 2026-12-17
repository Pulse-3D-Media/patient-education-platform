# Billing: state, self-serve checkout, plan changes

Moved out of the root `CLAUDE.md` in November 2026, word for word except where the pull request that moved it says otherwise.
A section name in quotes ("Billing state", "Roles") is a heading in one of the files under `docs/areas/`; the index at the end of the root `CLAUDE.md` says which.

## Billing state

Stripe, in **test mode only**.
`lib/stripe.ts` is the only file that talks to Stripe and it refuses any key that does not start with `sk_test_` or `rk_test_`; a live-mode notification is refused too.
Going live is a deliberate, reviewed change to that file, never a value pasted into Vercel.
This section is the state underneath checkout; "Self-serve checkout", after it, is how a clinic gets a subscription in the first place.

**Two things are kept apart.**
The **financial record** (`ClinicBilling`) is what Stripe says about the clinic's one expected subscription; it is brought up to date from Stripe whatever else is true, so it can always be checked against Stripe.
**Access** (`Clinic.status`, `Clinic.graceEndsAt`) is worked out by `effectiveAccess()` in `lib/billing-state.ts` from three inputs.
The state table, first rule that fits wins:

| Staff set by hand | Managed by Pulse | Billing | Status | Open? |
|---|---|---|---|---|
| PAUSED | any | any | PAUSED | no |
| CANCELED | any | any | CANCELED | no |
| OPEN | any | any | ACTIVE | yes |
| nothing | yes | any | PENDING | no |
| nothing | no | NONE or INCOMPLETE | PENDING | no |
| nothing | no | ACTIVE (also: cancellation scheduled) | ACTIVE | yes |
| nothing | no | PAST_DUE | PAST_DUE | until `graceEndsAt` |
| nothing | no | CANCELED | CANCELED | no |

- **What staff set by hand always wins.**
  No notification, old or new, reopens a clinic staff paused; billing never writes `staffAccess` to PAUSED, CANCELED or OPEN.
  Who, why and when are stored with it, and removing it ("Follow billing") hands the clinic back to its billing record.
  **One automatic change exists (decided while building, flagged for Evan):** when a self-serve clinic's first card payment is confirmed, a hand setting of OPEN is cleared, with a log entry, so a clinic opened by hand before billing follows its payments from then on.
  PAUSED and CANCELED are never cleared by anything but staff.
- **A Pulse-managed clinic keeps the plan and access staff gave it.**
  Billing news still updates its financial record and is still logged, but changes neither.
  Turning managed ON for a clinic that is open keeps it open (it is given OPEN in the same write).
- **Pausing, cancelling or marking a clinic managed does NOT cancel anything in Stripe.**
  A card subscription keeps charging until it is cancelled in Stripe, and every screen, script and log line that does one of those says so.
  Never describe hiding billing as stopping charges.
- **The webhook never applies what a notification says.**
  `POST /api/webhooks/stripe` first refuses a body whose Content-Length says it is over 1 MiB (413) or is not a number (400), before reading a byte of it (`judgeContentLength()` and `MAX_STRIPE_WEBHOOK_BYTES` in `lib/body-size.ts`; real notifications are a few kilobytes).
  Then it reads the body with a byte count that stops at the same 1 MiB (`readBodyWithin()`), so the limit holds when the header is missing or smaller than the body, and answers 413 the moment it is passed; the signature is checked over the exact bytes read.
  It then checks the signature over the raw body, then `handleStripeEvent()` (`lib/billing-events.ts`) writes the notification down under Stripe's event id (insert first, catch the unique refusal: a repeat finds the row and, if it is finished, nothing at all is done), takes only the customer id and subscription id from its body, finds the clinic by the customer, and calls `reconcileSubscription()` (`lib/db/billing.ts`).
  That takes the clinic's billing **sync lock** (a named lock, `lib/db/billing-locks.ts`), asks Stripe where the subscription stands **now** while holding **no row lock**, then locks the clinic's row (the same lock every staff change takes), checks the record still expects the same subscription and customer it did when Stripe was asked (if not, nothing is written from that answer and Stripe is asked again, at most three times, then the attempt fails and is retried like any failure), and applies the answer with `decideBilling()`, writing the record, the plan, the status, one log entry and the notification's "finished" mark in **one transaction**.
  So order, lateness and repeats do not matter, two looks at Stripe for one clinic happen one after the other (an older answer is never written over a newer one), a notification and a staff pause happen one after the other, and "finished" is never true of work that did not commit.
  Event time and arrival order are never used to decide freshness.
- **What waits on what (audit finding E1, 2026-11-16).**
  No database row lock is ever held while Stripe is being asked something.
  Before, billing asked Stripe holding the clinic's row lock, which a surgeon's Send (`createShare()`) and a printed code's Play (`issueShareFromQrCode()`) take a share of, so a slow Stripe could make links fail for that clinic.
  Now: the **sync lock** is held for one whole look at Stripe and only another look at the same clinic (a notification, Check with Stripe, the staff reset) waits for it; the **plan change lock** is held while a plan change, or cancelling one, talks to Stripe, and only another plan change at the same clinic waits for it; the **clinic's row lock** is taken by billing only for its write, after Stripe has answered, so a link waits at most for that write.
  `lib/db/billing.slow-stripe.race.test.ts` holds Stripe slow and makes a link for the same clinic meanwhile, with a control that holds the row lock across the call (the old way) and shows the link waiting.
- **The Stripe API version is pinned** (`STRIPE_API_VERSION` in `lib/stripe.ts`, audit finding E6): the version the installed `stripe` package was built for, `2026-08-26.dahlia` with stripe 22.6.2.
  What Stripe does with a request follows the version, and two settings here must stay (see "Plan changes and billing recovery"), so a package update must not move it quietly.
  `lib/stripe.test.ts` fails if the pin is removed, and when the package is updated to one built for another version: then the version is changed on purpose and the plan-change checks against Stripe test mode are run again.
- **A subscription Stripe no longer has** (deleted, Stripe's test data cleared, or a key that cannot see it: **at go-live, every clinic that paid in test mode**, because a live key cannot see a single test-mode object) is its own outcome, never a frozen record (audit finding E3).
  When it is the subscription the clinic expects, `decideGone()` (`lib/billing-state.ts`) reads a live one as ended (CANCELED, closed by the state table) and a first payment that never finished as never started (NONE), with one log entry, and the notification is flagged "Needs a look"; the Stripe ids stay on the record as history.
  Closing a paying clinic this way is deliberate (Evan, 2026-11-18).
  **When it ends a clinic that was ACTIVE or PAST_DUE, Pulse staff get one email** (`lib/billing-gone-alert.ts`, through `lib/email.ts` to `ERROR_ALERT_EMAIL`, like the other Pulse alerts): the clinic's name, its new status, a link to its `/pulse` page built from the trusted origin, and what to do if it was a mistake (Reset billing, then the clinic buys again); no payment detail and no Stripe ids.
  A first payment that never finished ends with no email.
  Whether to send is decided in the same transaction as the change, under the sync lock (`goneClosure` on the result), so a notification and Check with Stripe that overlap send one email between them, and a repeat sends none; the send starts after the commit, handed to `after()`, under an idempotency key, and a failed send never fails or undoes the change (one log line, words and `errorKind()` only).
  Every caller outside `lib/db` goes through `reconcileAndTellPulse()` for this.
  The error alerts' ceiling does not apply: this is one email per closure, bounded by the number of clinics.
  **Switching the Stripe key to another account, including test mode to live at go-live, closes every clinic whose subscription the new key cannot see, at its next look at Stripe, with one email each.**
  A missing subscription that is not the expected one changes nothing, as before.
  Check again and checkout ask about the subscription on record even when Stripe no longer lists it, and a customer Stripe no longer has reads as having no subscriptions.
  **Reset billing**, on the clinic's `/pulse` page under Card billing (`resetBillingAction`, `requirePulseStaff()` first, a tick box saying Stripe was checked), then clears the Stripe ids, the waiting and scheduled plans and the dates, so the clinic's admin can choose a plan again with a new customer: under the sync lock it asks Stripe (`checkStripeIds()`) and is **refused while the recorded subscription, or any subscription on the recorded customer, is still alive** (a first payment under way included), **or while the customer has a Stripe payment page open**; under the row lock it is also **refused while a checkout attempt made within the hour** (the payment page's lifetime, plus five minutes) is on record, even if Stripe listed no open page a moment before.
  Clearing the customer then would strand a payment: Stripe's notification would name a customer no clinic has any more, and be ignored, so the clinic would have paid with no access; under the row lock it writes the record (CANCELED for a clinic that was ever paid for, NONE otherwise), the access the state table gives, and one log entry under the staff member's name, in one transaction.
  It changes nothing in Stripe and charges or refunds nothing.
- **Whose subscription it is.**
  The subscription Stripe returns must belong to the clinic's own Stripe customer (set once, by `setStripeCustomer()`, before checkout creates anything).
  Only the expected subscription is applied.
  A different one may take over only when the expected one is over or never started, it carries the id of the plan the clinic accepted and is waiting on (`metadata.billingPlanId` on the **subscription itself**, which checkout must put there: session metadata does not appear on subscription events), and it is not already dead.
  News of an old cancelled subscription therefore cannot touch its replacement.
  A second live subscription changes nothing and is flagged for a person ("Needs a look").
  A "Needs a look" notification stays on `/pulse/billing`'s "Needs attention" filter until Pulse staff press Dealt with on it under Needs attention on `/pulse` (2026-12-03), which records who and when (`BillingEvent.lookedAt`, `lookedByName`) and changes nothing else; the full list then shows it as dealt with (see "Needs attention" in `docs/areas/pulse-dashboard-and-reports.md`).
  So is any subscription on the clinic's own customer that is being **charged** and is not the plan the clinic accepted last (an earlier attempt's page paid after a newer one was started): nothing is changed, because what it bought cannot be known from here, but a person has to look.
  An unrecognised subscription nobody is paying for is noise and is not flagged.
  **A never-paid subscription that dies (it expired, or was cancelled before paying) clears the waiting plan only when it carried that very plan**: if the admin has started again since, the newer plan stays waiting, or the new checkout would be paid and then not recognised.
- **Payment is never inferred.**
  Not from a redirect, not from checkout completing, not from Stripe's word "active" alone: the first activation, and a recovery from PAST_DUE, both need the subscription's latest invoice to be **paid** (Stripe also says "active" when an invoice is written off).
  A first activation needs a paid invoice on every path (`addPaidEvidence()` in `lib/stripe.ts`).
  A clinic that was live and fails a renewal gets its grace period.
  A failed **first** payment leaves the subscription INCOMPLETE: no grace, no access.
  No trial and no second payment method exists; a trialing or paused subscription changes nothing and is flagged.
- **Grace.**
  Starts once, at the server's time when the failed renewal is first recorded (a late notification can only give a clinic more time, never less).
  The deadline is that moment plus the grace days setting as it was then (1 to 365; `graceDeadline()`), fixed: repeated failures never move it.
  It is cleared by a confirmed recovery.
  At the deadline itself the clinic is closed; no job has to run, because `clinicIsOpen()` compares the stored deadline with the server's clock on every request.
  A setting or a deadline that cannot be read means **no** grace, never unlimited.
- **The clinic is told outside Billing when a renewal fails (audit finding C7, 2026-12-03).**
  Its admins see one amber line at the top of every other admin page while the status is PAST_DUE (see "`app/admin`, the back-office surface" in `docs/areas/admin-area.md`).
  And they get one email (`lib/payment-failed-email.ts`): the look at Stripe whose transaction first moves the record into PAST_DUE, for a clinic whose own status is then PAST_DUE, sets `paymentFailure` on its result (`reconcileSubscription()`), and `reconcileAndTellPulse()` hands the send to `after()` once it has committed.
  The record's move into PAST_DUE is the note that it was told, so no column was added: it is decided under the sync lock and the row lock, so repeated, reordered or overlapping notifications send one email between them, and a later notification about an old failure asks Stripe, finds the subscription as it is now, and sends nothing.
  A recovery and then another failed renewal is a new failure, and sends a new email.
  A failure that comes while the record is already PAST_DUE (Stripe's retries of the same invoice, or a second unpaid invoice before the first is settled) sends nothing more.
  It goes to every office admin of the clinic, the owner included, read from Clerk (`listPeople()`), each with their own copy; a clinic with no owner still has its admins told, and one with no admins tells nobody.
  It says the payment did not go through, that the library and shared links keep working for now (only while the grace deadline is ahead; with no grace it says they are off until the payment goes through), that links patients already have keep working, and gives the Billing page's address; no amount, no card digits, no Stripe ids.
  Nothing is sent for a failed first payment (INCOMPLETE, never open), for a clinic Pulse manages, or for one staff hold by hand.
  A failed send never fails the notification or the change: one log line, words and the reason or `errorKind()` only, and that failure is then not emailed again (the notice still shows it). Resend gets an idempotency key from the clinic and the failure's time.
  While the clinic is past due, an admin page brings itself up to date when the admin comes back to it (the tab shown again, the window focused, or the page restored by the browser's Back button), so paying on Stripe's invoice page and pressing Back needs no refresh (`PastDueReturnCheck`, Evan's walkthrough of 2026-12-03): Billing runs Check with Stripe (which rechecks the admin on the server, and also works on a preview), the other admin pages only read their own data again and never ask Stripe, at most once every 10 seconds per open page (`RETURN_CHECK_GAP_MS` in `lib/return-check.ts`), never on a timer or while hidden, and nothing at all for a clinic that is not past due; a repeated look sends no second email.
- **A failure is retried, never lost.**
  When the work throws, everything rolls back, the notification is marked FAILED with the kind of error only, and the route answers 500 so Stripe sends it again.
  Staff can also press Try again on `/pulse/billing`.
  The work is awaited before answering: nothing runs in the background after the response.
- **Accepted plans are immutable.**
  `acceptPlanForCheckout()` (checkout's writer; `recordAcceptedPlan()` is the plain one) writes a `BillingPlan` row (amounts from the pricing engine on the server, checked again here) and points `pendingPlanId` at it.
  **A first confirmed payment starts the plan the paid subscription was bought for** (the plan id on the subscription's own metadata, which `reconcileSubscription()` accepts only when it is one of this clinic's own accepted plans), never whichever plan the record happens to be waiting on, and for a self-serve clinic copies its entitled categories, seats and pricing version onto the clinic.
  A paid subscription not marked with one of the clinic's plans starts nothing and is flagged "Needs a look" (found by the security audit of 2026-10-08: a second checkout started while the first payment was still unconfirmed, followed by the first being paid, used to grant the second, bigger plan while Stripe charged for the first).
  It is refused while a subscription is live, and while a first payment is still under way (INCOMPLETE; see "Self-serve checkout"): a paid plan is changed, not replaced (see "Plan changes and billing recovery", whose writer is `acceptPlanForChange()`). It is also refused with fewer seats than are taken right now, by people and open invitations (see "Surgeon seats").
- **Who may pay by card** is `selfServeEligibility()`: a clinic that is not a hospital, is not managed by Pulse, and has not been paused or ended by Pulse staff by hand (what staff set wins over billing, so its payment would be taken and it would stay closed; it talks to Pulse first).
  UNKNOWN, where every clinic starts, counts as a clinic.
  **Decided by Evan on 2026-09-25**, after the Prompt 3 preview test: the "clinic or hospital?" question was dropped from `/admin/billing`, because the seat limit already sends big practices to Pulse.
  The trade-off, accepted: a small hospital within the seat limit can pay by card without talking to Pulse first, unless Pulse staff have marked it a hospital.
  A hospital never may pay by card, and only Pulse staff can mark one, on the clinic's `/pulse` page, logged like every other change there; a clinic cannot set its own practice type, and a `practiceType` field in any clinic-side form is never read.
  No rows were changed: UNKNOWN rows stay UNKNOWN and simply count as clinics.
  A clinic staff are holding OPEN may pay; its first confirmed payment hands its access over to its payments.
  The seat limit is separate and also enforced on the server: more seats than the active version's Clinic maximum is Enterprise, quoted with no amount, and refused.
- **Issued patient links are untouched by all of this**, as always.
- To try it against real Stripe test mode on your own computer: put a test key and `BILLING_CHECKOUT="test"` in `.env`, run `stripe listen --forward-to localhost:3000/api/webhooks/stripe`, and put the signing secret it prints in `STRIPE_WEBHOOK_SECRET`.
  The server keeps its own limit on Check again and Check with Stripe: one look at Stripe per clinic per 10 seconds, shared by both (`CheckBrake` in `lib/check-brake.ts`, used in `app/admin/billing/actions.ts` after the admin and clinic check).
  A press inside the window, or while a look is still running, gets that look's answer and the page is read again, so two presses at once make one call to Stripe and nothing shows a failure; a look that failed is forgotten, so the next press asks again.
  It is kept in each running server instance's memory, so every instance brakes on its own: a brake, not a guarantee.
  Without the Stripe CLI the purchase still completes at Stripe, and "Check again" on the return page brings the clinic into line.

## Self-serve checkout

An admin of an eligible clinic picks categories, seats and monthly or yearly on `/admin/billing`, sees the total, and is sent to a payment page hosted by Stripe.
A new clinic's owner on the sign-up payment step types the card into Stripe's own form drawn inside our page instead (see "Sign-up's plan and payment steps"); everything in this section applies to both.
Card details never touch this app: on Stripe's page, or in Stripe's frame on ours, they go from the browser straight to Stripe.
The flow is `startCheckout()` in `lib/checkout.ts` (server only); its pure rules are `lib/checkout-rules.ts`; everything it asks of Stripe goes through the `CheckoutGateway` in `lib/stripe.ts`.
**No schema was added for it:** the `BillingPlan` row from the billing foundation is the durable purchase attempt.

- **Where it is open.**
  `checkoutIsOpen()` in `lib/stripe.ts`: `BILLING_CHECKOUT` is exactly `"test"`, the key is a test key, **the deployment is not Vercel's production one, and the database is not production's** (compared with `PRODUCTION_DATABASE_HOST` by `databaseKind()` in `prisma/preflight.ts`, the operator scripts' check; on a computer, a database that cannot be told apart from production keeps checkout shut, and only a Vercel preview, which has no `PRODUCTION_DATABASE_HOST` to compare with, stays open without one).
  In test mode a "purchase" is paid with Stripe's public test card, so offering it on the production site would let anyone open a clinic for nothing.
  Opening checkout to real customers is part of going live, a reviewed change to that function together with the live keys.
  Where it is shut, the Billing page says plans are not open yet and the action refuses.
- **The server prices it (rule 8).**
  The form says what was picked and nothing about money that is believed: `readPlanSelection()` reads categories, seats, the interval, and which pricing version and total the admin was *looking at*.
  A clinic id, an amount, a discount or a founding flag added to the request is never read.
  The price is worked out from the **active** saved version (an estimate is refused) and the categories for sale right now (`listSellableCategories()`), with `practiceType: "clinic"` once eligibility has been checked (a hospital was refused there, and a clinic never marked counts as a clinic).
  A category that is not for sale, or is coming soon, is not a purchase option; a plan a clinic already has is never reduced because sale eligibility changed later.
- **Nobody pays a total they did not see.**
  If the version or the total differs from what was on screen (prices changed while the page was open, or a forged form), nothing is created, the admin is shown the new total, and has to press again.
  Once an attempt is written, its payment page charges that attempt's amounts even if the active version changes a minute later, and it pins that version when paid.
  The page stops being payable after `SESSION_MINUTES` (60).
- **One customer, one page, one subscription.**
  The clinic's Stripe customer is made with an idempotency key built from the clinic id and stored by `setStripeCustomer()` **before** anything else exists in Stripe.
  The attempt is written by `acceptPlanForCheckout()` under the clinic's row lock, where eligibility and "no live subscription" are checked again and an identical recent attempt is found instead of a second one being written (the clock is read after the lock is held, and a small negative age still counts as recent, or a double click would make two attempts).
  The payment page is made with an idempotency key built from the attempt's id, so identical requests get the same page.
  Each kind of page has its own key (`checkoutIdempotencyKey()`), and a flow only ever reuses its own kind: Stripe's hosted page for Billing and the hosted sign-up fallback, the card form for the sign-up card form.
  Every other open page of that customer is closed, so a hosted page and a card form are never both payable.
  If a different attempt became the waiting one while this request ran (two tabs, different picks), this request closes its own page and says so.
  Stripe answers a repeated key with its **first** answer, so for a reused attempt the page's current state is asked for: already paid sends the admin to the return page, closed starts a fresh attempt.
- **What Stripe is asked to charge** is `checkoutSessionParams()`, pure and tested, with the lines from `chargeLines()` (see "Pricing shape").
  On an old version, one line: the engine's per-seat amount for the interval as the unit price and the seats as the quantity.
  On the seat price shape (pricing part 2, 2026-12-02), two lines on one subscription: the plan line (the first-seat amount, quantity 1) and the extra-seat line (the extra-seat amount, quantity seats minus 1); one seat has the plan line only.
  The hosted page and the sign-up card form are the same request, so both get the same lines.
  **A yearly plan is a yearly price of the whole year's amount**, for both lines, never the monthly amount with "year" on it.
  Two fixed products: the plan line is `PRODUCT_ID`, the extra-seat line is `EXTRA_SEAT_PRODUCT_ID` ("Pulse 3D extra seats"), which is how the two lines are told apart on any subscription, including one a first checkout made, whose prices carry no marks (`lineKindOf()`); both are made in Stripe the first time they are needed.
  Stripe generates a Price object for each page, which is fine: our versioned engine is the pricing authority, not Stripe's price list.
  The only payment method type asked for is `card`, with a fixed quantity, no promotion codes, no trial and no tax.
  (Stripe's page, and Stripe's card form on the sign-up step, can still offer the card wallets and Link, including Link's bank option (seen as "Bank, $5 back" in the card form on 2026-11-20), that are switched on in the Stripe account's own settings; that is a Stripe setting to decide before live payments, and whatever is used, nothing opens until the invoice is paid.)
  The accepted plan's id goes on the **subscription's own metadata**, the only place the webhook looks.
- **Return addresses are trusted origins.**
  `pickTrustedOrigin()` in `lib/trusted-origin.ts` uses the request's Host header only to choose among addresses the deployment already knows are its own (Vercel's own variables, the optional `APP_ORIGINS` list, localhost on a developer's computer).
  With none, checkout is refused.
  Patient links, their QR codes and their pamphlets take their address the same careful way, through `qrOriginFor()` (see "Printed QR codes"): nothing is ever built from the Host header on its own.
- **The return page grants nothing.**
  `/admin/billing/return` reads the clinic's billing record and says confirmed, confirming, failed or nothing to confirm.
  Anybody can type its address; it changes no state.
  While confirming it first checks with Stripe directly, at once and then about every two seconds, six checks in all (`runQuickChecks()` in `app/admin/billing/return/confirming-flow.ts`, through `checkPaymentAction()`), so a preview Stripe's notification cannot reach does not wait.
  The quick checks never overlap, stop when the tab is hidden or the screen goes, show nothing when one fails, and do not use up the person's Check again presses.
  Then it looks again a fixed number of times and stops; then "Check again" (`checkPayment()`) finds the clinic's own subscription through its own customer id and runs the same `reconcileSubscription()` the webhook runs, which activates only on an active subscription with a paid invoice.
  It exists because a notification can be late, or unable to reach a deployment at all (a preview behind Vercel's sign-in).
  It is bounded too, harmless to repeat, and never starts another checkout.
  An admin who pays and closes the browser loses nothing: the webhook does the work.
- **One first payment at a time.**
  While Stripe has a first payment under way for the clinic (the record says INCOMPLETE, or Stripe has a subscription on the clinic's customer that has neither started nor died), no new checkout is started: `startCheckout()` asks Stripe first and brings the record into line with the same reconcile the webhook runs (a payment that has just gone through sends the admin to the return page), and `acceptPlanForCheckout()` refuses INCOMPLETE again under the lock.
  The admin is told to wait for it to clear or for Stripe to drop it (about a day for one that is never completed), and the Billing page shows "Your first payment is under way" instead of the picker, saying that a failed or unfinished payment is dropped by Stripe 23 hours after checkout started, with Check on your payment and **Check with Stripe right in that box** (audit finding E2), so the admin always has one working action: once Stripe has dropped it, Check with Stripe brings the record back to no subscription and the picker returns, even on a deployment no notification reaches.
  Cancelling the first subscription in Stripe was the alternative, and was not chosen: a bank payment already in flight can still arrive for a subscription that has been cancelled, and then has to be refunded by hand.
- **An existing subscription routes to its plan, not to a second checkout.**
  A clinic with a live subscription sees the plan it accepted, with the real amounts instead of an estimate, and is refused a new checkout on the server.
  Changing it, updating a card and cancelling are the next section.
- **Before live payments**, Evan and Van approve: the prices, founding terms, tax, refund and cancellation terms, and the customer-facing wording about recurring charges.
  The words on the picker today are test-mode placeholders.

## Sign-up's plan and payment steps

Built with the design of 2026-11-19 (screens 02-signup-2, 3, 3b and 03-welcome): after the email code, a new clinic's owner chooses a plan and pays without first landing in the admin console.
Stripe test mode only, like everything above, and offered only where Billing's own plan picker is.

- **The pages.**
  `/onboarding/plan` ("Choose your plan": category tiles, seats with minus and plus, Monthly or Yearly with "2 months free" beside Yearly when the prices make it true, "Your plan" with the total), `/onboarding/payment` ("Payment method", no subtitle) and `/onboarding/done` (the return from Stripe), all inside `SignUpFrame` (`components/sign-up`): the logo and "Finish later" across the top and the progress list on the left (Email, Plan, Payment), never the app's menu.
  "Finish later" goes to `/admin/billing`, and is on the plan step only: the payment step and "Confirming your payment" have none (Evan, 2026-11-30).
- **Offered only where Billing's picker is.**
  `requireSignUpPicker()` (`app/onboarding/sign-up-view.ts`) draws the steps only when `getCheckoutView()` would draw Billing's plan picker for the clinic, so `checkoutIsOpen()` (not edited), a missing pricing version, a first payment under way, a hospital, a managed clinic, a hand pause and a live subscription all keep them shut.
  In every one of those cases the person is sent to `/admin/billing`, which is exactly where a new clinic's owner went before (its "not open yet" card on production), so there is never a dead end and never a payment form; a member, or a clinic already open, goes to the library.
  There is no practice question to answer first: it was dropped from Billing (see "Who may pay by card").
  `app/onboarding/sign-up-pages.test.tsx` proves that with `VERCEL_ENV=production` and the real `checkoutIsOpen()`, neither step is offered and Pay is refused before anything is written.
- **The server prices it (rule 8).**
  The plan step only moves to the payment step with the picks in the address (`lib/sign-up-steps.ts`, read back by `readPlanFromAddress()`, which refuses anything it does not recognise).
  The payment page works the total out again on the server from the active version (`quotePlan()`, the same engine and inputs as Billing's picker), and "Pay $X and start" sends the picks and that total to `startSignUpCheckoutAction`, which is Billing's checkout (`checkoutFor()` in `app/admin/billing/actions.ts`) with only two differences: Stripe's return addresses, and a sentence for a sign-in that ran out mid-flow.
  Every guard above (one customer, one attempt, one page, one first payment at a time) is the same code.
- **The card is entered on our page, in Stripe's own frame** (Evan, 2026-11-20, approving the content policy change and the package question; no package was needed in the end).
  `CardForm` (`components/sign-up/CardForm.tsx`) asks `startSignUpCardAction` for a payment page as the page opens; it is Billing's checkout again (`checkoutFor()`) with `flow: "signup-card"`, which asks Stripe for its embedded mode (`ui_mode: "embedded_page"`) instead of a hosted page.
  The answer is the one-time value Stripe's script needs to draw that one page (`clientSecret`), never logged or stored.
  Stripe's script is loaded from `https://js.stripe.com/dahlia/stripe.js` (`STRIPE_JS_URL` in `lib/stripe-pages.ts`; "dahlia" matches the pinned API version and the two move together), only on this page, and draws the form in Stripe's frame: the order line, Link and the wallets the Stripe account offers, the card boxes, its own Subscribe button, its own sentence for a declined card, and the bank check (3-D Secure) some cards ask for.
  The card number, date and digits go from the browser straight to Stripe; our page, server, logs and database never see them.
  When Stripe says the payment went through it calls the page back (`redirect_on_completion: "if_required"`, so a card never leaves our page), and the page goes to `/onboarding/done`, which still waits for the record to say paid.
  Opening the page again, a second tab, or a refresh gets the same attempt and the same payment page; after paying, the server answers "confirming" and the page goes straight to `/onboarding/done`; a first payment under way is refused as above.
  If the script or the server fails, the page says "The card form could not be loaded just now. Nothing was charged. Try again in a moment." (or the server's own sentence) with Try again and "Pay on Stripe's page", and the plan stays on the page.
  "Pay on Stripe's page" is the hosted fallback's own action (`startSignUpCheckoutAction`, the same checks and the same server pricing); the server closes the card form's page as it opens the hosted one, so only one is ever payable, and a new clinic can always pay even when Stripe's script is blocked (an ad blocker, a clinic's network, a key from another Stripe account).
  "Loading the secure card form..." has a time limit, 20 seconds (`CARD_FORM_TIME_LIMIT_MS`), after which the same sentence and both buttons show; anything that answers later is ignored; a Stripe script still loading is left in place and Try again waits on it with a fresh time limit (taking it away would not stop the browser running it, and a second copy could run too), and only a script that failed or loaded without Stripe in it is replaced with a fresh one.
  **Every link and move this app writes to the payment step is a full page load** (2026-12-02): only its content policy lets Stripe in, and a browser keeps the policy of the page it first loaded, so an in-app move (Next.js's router or a `<Link>`) left Stripe's script blocked and the form said "could not be loaded" on the demo site.
  The plan step's Continue uses `window.location.assign`, and the confirming page's "Go back to payment" is a plain link.
  What this app does not write itself, a sign-in handed back by Clerk's own component and the browser's Back or Forward, is covered by the page's own check: if the browser says the page it loaded was another one, the card form loads the payment step again before it asks the server for anything (`arrivedWithoutPageLoad()` in `lib/sign-up-steps.ts`).
  Where a browser gives no navigation information, that check cannot tell, and the form shows the problem state after 20 seconds with "Pay on Stripe's page".
  "Go back to payment" does not add `?stopped=1`: "The payment was not finished" shows only when Stripe's own page sends someone back unpaid (its cancel address), with the card form or without it.
  Never reach `/onboarding/payment` with `router.push`, `<Link>` or `redirect()`; `app/onboarding/payment/full-page-load.test.ts` reads the source for those, and says what it cannot see.
  Back after paying no longer shows "already has a subscription": on the sign-up steps that refusal moves on to `/onboarding/done`, which reads the record and moves the person on (Billing still shows the sentence).
  "Show the new total" loads the page again, so the server draws the new total and the form starts afresh with it.
  Opening the payment step still starts the purchase as it opens (a plan record accepted, other open payment pages of the clinic closed), before anything is pressed: Stripe's form cannot be drawn without the payment page it belongs to, so waiting would mean a button before the form, which the approved design does not have; nothing is charged and nothing is granted until the invoice is paid.
  **Test mode only:** the form needs `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`, read on the server and accepted only as a `pk_test_` key (`isTestPublishableKey()`), to match the server's refusal of a live secret key.
  With no key, or a live one, the payment step falls back to Stripe's hosted page exactly as before (the box "You enter your card on Stripe's secure page." and "Pay $X and start").
  The page is offered only where checkout is open, so on the production deployment neither the form nor Stripe's script is ever loaded, and the content policy there names no Stripe host (see "Security headers and link guessing").
  Stripe's frame repeats the plan's name and total at its top, and that cannot be switched off from our side; how it looks inside is Stripe's (its Branding settings in the Stripe dashboard), because our page's styles cannot reach into Stripe's frame.
- **Coming back from the hosted fallback.**
  `checkoutSessionParams()` takes `flow: "signup"`: Stripe sends a payment to `/onboarding/done` and a person who leaves its page to `/onboarding/payment?stopped=1` (`checkoutReturnUrls()`); its idempotency key ends `:signup` so Stripe never sees one key with two sets of return addresses (`checkoutIdempotencyKey()`); Billing's addresses and key are unchanged.
  A page already open for the same accepted plan is reused whichever flow made it, so its return address may be the other flow's; both return pages only read the record.
  `?stopped=1` shows "The payment was not finished. Nothing was charged. Try again, with another card or payment method if yours was declined." with the plan kept (from the attempt on record) and Try again: Stripe's own page says when a card is declined, and our page cannot know which it was, so it does not claim a decline.
- **The return grants nothing**, like `/admin/billing/return`: `/onboarding/done` reads the record, shows "Confirming your payment" with the same `Confirming` part (bounded looks, then Check again), and only once the record says ACTIVE and the clinic is open does it send the owner to `/library?welcome=1` (any other admin to `/library`).
- **The welcome dialog** ("Thanks for signing up.", `app/library/WelcomeDialog.tsx`) shows over the library only when the clinic is open, and only with `?welcome=` in the address, which it takes out as it opens, so a refresh or a second notification never shows it again; no schema.
  With `?welcome=1` (after the first payment) it is for the account owner only.
  With `?welcome=setup` (after the last setup step, Evan, 2026-11-20, replacing the full "You're ready for patients." page) it is for an office admin whose clinic's setup is behind it, headed "You're ready for patients.".
  "Finish setting up (recommended)" opens setup (`/onboarding/setup`, the step the clinic is on); once setup is behind the clinic that choice is drawn ticked as "Setup done", a line and not a button, naming in a few words anything skipped ("Left for later: your logo."), which the library's "Finish setup" reminder still opens.
  "Take a quick tour" starts the tour, and "Go to the library" closes it.

## One more seat from setup

Setup's team step (`/onboarding/setup/team`) offers **Add another** where a paying clinic may change its plan right now: exactly where Billing would show its change form (`getCheckoutView()` gives a "changer"), so test mode only and never on the production deployment; elsewhere the button is not drawn.
It opens **Add a seat?** (screen 04-setup-3b-add-seat): the plan's seats now and after, the new price with what it was, what each amount is for (`priceBreakdown()`, see "Pricing shape" in `docs/areas/pricing.md`), and what is charged today.
The change is built on the server, never from the browser: the plan in force with the same categories and interval, at the prices the clinic signed up at, plus one seat (`reviewAddSeat()` and `confirmAddSeat()` in `lib/plan-changes.ts`, called by `reviewAddSeatAction` and `confirmAddSeatAction` in `app/admin/billing/actions.ts`).
Both run through `reviewPlanChange()` and `confirmPlanChange()`, so every check of a plan change applies, Stripe is asked what it would charge today, and the live admin check runs before anything is bought.
What the confirmation sends back is only what it was shown (the pricing version, the new total, the moment and the amount due today, read by `readAddSeatConfirm()` in `lib/plan-change.ts`), and it is only compared: a second press, another admin's change or new prices make it "out of date", nothing is bought, and the new figures are shown.
Once Stripe confirms the payment the seat is the clinic's and a new email box opens.

## Plan changes and billing recovery

A clinic that is paying changes its plan on `/admin/billing`, and uses Stripe's own billing page for its card, its invoices and cancelling.
Stripe test mode only, and only where checkout is open (`checkoutIsOpen()`: never on the production deployment).
**No schema was added:** an accepted change is a `BillingPlan` row like any other, and `ClinicBilling.scheduledPlanId`, `scheduledChangeAt` and `pendingPlanId`, which existed, now carry copies of what Stripe says is waiting.
The timing rule is `lib/plan-change.ts` (pure; read its top comment first); the flow is `lib/plan-changes.ts` (server only); everything it asks of Stripe goes through the `PlanGateway` in `lib/stripe.ts`.

- **Who.**
  Any office admin, the account owner included (decided by Evan on 2026-10-05; the build plan had said the owner only).
  Every action starts with `getBillingClinicId()`, which is null for a member or anyone signed out; the page is an admin page, so everyone who sees it sees the buttons.
  A clinic that is managed by Pulse, a hospital, or paused by hand is refused (`planChangeBlock()`, the same sentence on the page and from the server), UNKNOWN counts as a clinic as everywhere, and a plan cannot be changed while the last payment is unpaid, while the subscription is set to end, or while another change is waiting for its payment.
- **The one rule about timing (the financial policy; it is not changed without Evan's say-so).**
  A change that only ADDS (more categories, more seats, or both, same interval, same prices) starts NOW, once its payment has succeeded.
  EVERYTHING ELSE starts at the NEXT RENEWAL, as one whole change: taking anything away, adding one thing while taking another away (a mixed change), monthly to yearly or back, and moving to newer prices.
  `classifyPlanChange()` sorts a change by what the clinic GETS (categories included, seats), **never by whether the price goes up or down**.
- **Review, then confirm.**
  "Review change" works out what the picks would do and changes nothing.
  For a change that starts now it asks Stripe what it would charge today and shows that amount, to the cent.
  Confirm sends back what was on screen; the server works everything out again, asks Stripe again FOR THE SAME MOMENT (the review's own clock, good for `REVIEW_MINUTES`, 15), and does nothing if the total, the amount due or the kind of change differs.
  The form keeps the review tied to the picks it was made from (audit item 15, Codex M12, 2026-12-16; `app/admin/billing/review-ticket.ts`): a review answer that arrives after a pick has changed is dropped rather than shown, and Confirm sends a copy of the picks taken when Review was pressed, never the boxes as they are at Confirm, so two plans with the same total cannot be swapped.
  Nothing the browser sends is charged.
- **Where the form starts, and the total while picking** (Prompt H, from the 2026-10-08 huddle).
  The change form opens from **Change plan** under Your plan (`?change=1`), or from an "Add to your plan" link; until then the page stays short.
  The change form, and its review step, have a "Keep my current plan" button that goes back to `/admin/billing` with nothing saved and nothing sent to Stripe (2026-12-03); the sign-up plan step and a clinic choosing its first plan have no plan to keep, so they have no such button.
  It opens on the plan the clinic PAYS FOR (the accepted plan in force), plus the one category from an "Add to your plan" link, and nothing else.
  That is what a change is priced and sorted against; the library opens `Clinic.categories`, which billing copies from the paid plan whenever a plan starts or changes, and which only differs when Pulse staff edited it by hand on `/pulse`.
  Where the two differ (`planLibraryGap()` in `lib/plan-change.ts`), the box says so ("Paid for, off in your library", "In your library, not paid for") and the page says, above the form, what Pulse turned off and what a change would do to a category Pulse added; a link asking for a category that is paid for but turned off ticks nothing extra and says there is nothing to add (decided in the billing-picks PR; Evan may overrule).
  Starting from `Clinic.categories` instead was not chosen: a plain add would then read as also taking the turned-off categories away, which waits for the renewal and stops paying for them.
  The first-plan picker reopens on a checkout that was started and not paid, except from an "Add to your plan" link, where it opens on the plan on file plus that category.
  Both forms keep a **running total** in view while picking (`RunningTotal` in `app/admin/billing/PlanFields.tsx`: pinned to the bottom of the screen while the form is on it, the total and what each amount is for (`priceBreakdown()`: the categories with the first seat, then the extra seats), a brief flash when it changes unless the computer asks for less motion, and, on the change form, what the plan comes to now).
  It says **Total** (or New total) and nothing more: the "Estimate" badge and the "an estimate until..." words came off on 2026-11-30 (Evan). It comes from the same engine, the amount that is charged is still the one shown by Review or on Stripe's page, and the server works the price out again (rule 8).
- **The first-plan picker's words** (Evan, 2026-11-30): no sentence under "Choose a plan", no visible "Categories" heading (kept for screen readers), and above the boxes only "Select N or more categories and the rest are free.", N being the pricing version's full-library count (`fullLibraryFrom`), shown only when the version has a full-library offer; the box under the total that said what the plan includes and how Stripe charges it came off (Stripe's page shows the charge before anything is paid), leaving only a way to schedule a call past the self-serve seat limit.
  The Test mode notices are unchanged. The change form keeps its box under the total, because it says whether the change starts now or at the renewal; the sign-up plan step (`components/sign-up/SignUpPlanForm.tsx`) is its own design, shares neither piece, and was not changed.
- **Prices.**
  A change is quoted from the pricing version on the clinic's CURRENT plan, the prices it signed up at.
  **Nobody is moved to other prices by loading a page or by a notification.**
  "Move to current pricing" is a tick box, offered only when the active version is a different one; ticked, the change is quoted from the active version and is always a renewal change, and the clinic's pin moves only when it takes effect.
  No founding offer is ever applied (none is approved, so there is none to preserve).
  A category the clinic already has may be kept through a change after it comes off sale; a new one must be for sale.
- **An upgrade** is one Stripe call: move the subscription to the prices made for the accepted plan, every line in that one request (`subscriptionItemsFor()`: the plan line changed in place, the extra-seat line changed, added or deleted), invoice the difference now (`proration_behavior: "always_invoice"`, with the review's moment as `proration_date`), and only change the subscription if that invoice is PAID (`payment_behavior: "pending_if_incomplete"`).
  A declined card, or a card whose bank wants the charge approved, therefore changes nothing: Stripe holds the change aside with an unpaid invoice, the clinic keeps exactly what it had, and the page shows the change as waiting, with Pay now (Stripe's own invoice page, where an approval can be completed) and Cancel this change (the invoice is voided, which drops it).
  Stripe drops it by itself after about a day.
- **A renewal change** is a Stripe subscription schedule: the current period exactly as it is, then the new plan from the renewal date.
  A subscription has at most one schedule, so there are never two; a new renewal change replaces the waiting one in place, and Cancel this change releases the schedule.
  Both act only on the change the admin saw (audit M11, 2026-12-16).
  The review of a renewal change says which change was already waiting (none, or the plan it moves to, `waitingChangeKey()` in `lib/plan-changes.ts`), Confirm sends that back, and if a different change is waiting by then (another admin scheduled, replaced or cancelled one) nothing is changed and the admin is asked to look at Billing and review again.
  Cancel this change sends the plan the page shows the change moving to, and if a newer change has taken its place since the page loaded, nothing is cancelled and the page says so.
  Both checks are made under the plan-change lock, against what Stripe says at that moment.
  Setup's "Add a seat?" does not send it: one more seat always starts now, and a change that starts now is refused while any change is scheduled.
  Nothing is charged or granted until the date.
  **Two settings there were found by testing against Stripe and must stay:** the new phase has `billing_cycle_anchor: "phase_start"` (without it a move from monthly to yearly made NO invoice for the first year), and the schedule is written with `proration_behavior: "none"` at the top and on the current phase (without it Stripe added stray lines to the next invoice, which came to a cent).
  An upgrade is refused while a change is scheduled: one change at a time.
- **Two lines, one write (pricing part 2).**
  The amount shown before a change that starts now is Stripe's own preview of the same lines at the same moment (`previewUpgrade`), so it is the true charge for either shape.
  Moving between shapes (an old-shape clinic choosing "move to current pricing" onto a version with an extra-seat price, or the reverse when a version without one is made active again) is always a move to other prices, so it waits for the renewal, and the new phase of the schedule holds exactly the new lines: one line becomes two, or two become one.
  Every change is a single Stripe write; the only earlier Stripe calls make the plan's prices (one per line, each with its own idempotency key, `p3d:price:<plan>` and `p3d:price:<plan>:extra`), which change nothing by existing.
  So if Stripe fails after the prices are made, the subscription and the clinic are exactly as they were, and pressing again is handed the same prices and makes the change.
  Stripe is the source of truth for what is charged and when; our `BillingPlan` row is the record of what was accepted and at what amounts; `reconcileSubscription()` brings the clinic into line with Stripe whenever it looks, and a change that never reached Stripe leaves only an unused plan row and unused prices.
  An upgrade that starts now only adds (same prices, same interval, never fewer seats), so it adds the extra-seat line or raises it and never removes it; the line is taken away only at a renewal, by the schedule (`subscriptionItemsFor()` refuses to drop it).
  The preview makes sure both Stripe products exist before naming them, because it runs before the prices are made, and a clinic that started on one seat may be the first in the Stripe account to need the extra-seat product.
  A subscription with lines this app did not put there (a third line, or two plan lines, or two extra-seat lines, added in Stripe's dashboard) is refused for any plan change, with the sentence to talk to Pulse 3D, so a stray line is never left billing beside a change.
  A schedule edited by hand in Stripe's dashboard is applied as Stripe holds it, and is not compared with our stored plan.
  What was run against real Stripe test mode on 2026-12-02:
  a probe script, on a throwaway customer, made a checkout page with two lines (and one with a $0 extra-seat line), added an extra-seat line to a paid one-line subscription, raised its quantity, and deleted it, each with `pending_if_incomplete`, and Stripe accepted all of them;
  then a script through this app's own `lib/stripe.ts` made a checkout page for $89 + 2 x $20 (total $129), paid it (the first invoice was $129 with the two lines apart), previewed and made a move from 3 to 5 seats now ($40 previewed and paid, leaving 1 x $89 and 4 x $20), and scheduled a move down to 1 seat and a move to a one-line plan, reading back the schedule's phases; the customer was deleted and the subscription cancelled afterwards.
  A scheduled change was not run through to its renewal date against real Stripe; the tests cover that with the stand-in.
- **Stripe says what happened; this app never grants a change itself.**
  A Stripe price is made once per accepted plan and line, and marked with the plan's id.
  `reconcileSubscription()` reads three plan ids off the subscription every time it looks: the plan its price was made for (the plan in force: Stripe only moves a subscription once an upgrade is paid or a scheduled date arrives), a plan in a pending update (waiting for its payment), and the plan in the schedule's next phase (with its date).
  `decideBilling()` applies the first and copies the other two into the record, with one log entry per real change.
  So a late or repeated notification cannot grant a scheduled category early, and a change that never happens leaves only an unused `BillingPlan` row and an unused Stripe price.
  A plan id that is not one of this clinic's own accepted plans is never acted on and is flagged "Needs a look" on `/pulse/billing`.
- **One change at a time.**
  The accepted plan is written under the clinic's row lock (`acceptPlanForChange()`, which rechecks eligibility, the plan being changed FROM, and the seat floor).
  The Stripe calls then run inside `withPlanChangeLock()`, which holds the clinic's **plan change lock** (a named lock only other plan changes at the same clinic wait for, so links are never held up by Stripe; since audit finding E1 it is no longer the row lock) and starts by asking Stripe where the subscription stands: a second request waits, sees what the first did, and is told the plan has moved (or, for the very same change, that it is done).
  The work inside that lock writes nothing to the database, so a failure after Stripe made the change loses nothing: the reconcile straight afterwards, and Stripe's own notification, apply it.
  **A change that overruns stops** (audit finding E7): the lock is held for at most 45 seconds, counted from the start of the transaction, so including any wait behind another change; after 25 seconds counted the same way (the clock starts just before the transaction does), no new Stripe write is started (`ensureHeld()` before each one throws `PlanChangeOverrunError`).
  A write that does start therefore has at least 20 seconds left, more than a Stripe call is allowed (eight seconds, once retried); only a Stripe call that hangs past its own limit could outlast the lock.
  While a plan change talks to Stripe, a look at Stripe (a notification, Check with Stripe) is not held up by it and applies what Stripe says at that moment; the look the plan change makes straight afterwards applies the finished change.
- **Stripe's billing page** (`openBillingPortal()`): update the card, see invoices, cancel at the end of the paid period (and undo that before then).
  It is opened for the Stripe customer on the clinic's own record, never one from a request, with settings the app makes and names itself (`ensurePortalConfiguration()` in `lib/stripe.ts`) in which **changing the plan is switched off**, so nothing there can skip the seat and category rules.
  It stays reachable for a clinic that is past due or ended, and is refused for a clinic Pulse manages and before a first payment has been confirmed (`billingPortalAllowed()` in `lib/plan-change.ts`, which the page draws the button from and the server asks again).
  Stripe refuses a cancellation while a schedule is attached, so a schedule whose change has already happened is released before the visit.
  While a real change is scheduled, Stripe's page still offers Cancel subscription (seen on the preview, 2026-10-05); whatever it leaves behind is read from Stripe like everything else (a cancellation date, and the scheduled change gone if Stripe dropped it).
  The cancellation terms are NOT approved: end-of-period with no refund is the test-mode placeholder.
- **The payment method and billing history on the page** (built with the design of 2026-11-19, `getBillingHistory()` in `app/admin/billing/history.ts`): the card on file (brand, last four digits and expiry, or the kind of method when it is not a card) and the newest six invoices (`BILLING_HISTORY_LIMIT`), each with its date, what it was for (from Stripe's own reason: first payment, renewal, plan change), its amount and status as Stripe reports them, and Stripe's own page for it (only an address on `invoice.stripe.com`).
  Read from Stripe at the moment of asking, through `readBillingRecord()` in `lib/stripe.ts`, and never stored: no schema, no package and no change to the content policy (the receipt is a link, opened in a new tab).
  Asked only where Stripe's billing page may be opened (`portal`, the same gate as Update on Stripe), for the customer and subscription on the clinic's own record.
  The page never waits for it: the rest of Billing is drawn first, with the two headings and grey bars in their place, and this section follows when Stripe answers (its own `Suspense` section, `PaymentArea` in `app/admin/billing/page.tsx`).
  These reads have a three-second limit and are never tried twice (`QUICK_READ` in `lib/stripe.ts`), so Billing stays quick for a closed or past-due clinic; calls that change something keep the client's eight seconds and one retry.
  When Stripe cannot be reached, the page says so in a calm sentence and the rest of the page is unaffected; only the kind of failure is logged.
  Older invoices are on Stripe's billing page.
- **Recovery.**
  A clinic whose renewal failed sees "Settle the missed payment", which goes to Stripe's page for that invoice (`findInvoiceToPay()`, which hands out an invoice only where the page offers one: a missed renewal, or an upgrade waiting for its payment, never a first payment; `invoicePaymentAllowed()`), and can change its card on Stripe's billing page.
  Coming back from Stripe proves nothing: the clinic recovers when Stripe says the invoice is paid, by notification or by "Check with Stripe" (any admin; the same reconcile, safe to repeat).
  An ended clinic starts again with the plan picker.
- **Notifications.**
  The webhook also handles `customer.subscription.pending_update_applied` and `pending_update_expired`, `invoice.voided`, and the five `subscription_schedule.*` events.
  Which events Stripe SENDS is a setting on the webhook endpoint in the Stripe dashboard, changed by Evan, never by code; without the new ones the app still catches up from `customer.subscription.updated` and from Check with Stripe.
- **What this does not do.**
  A change made by hand in the Stripe dashboard (a price, a quantity, a schedule) is not understood as a plan and is flagged, not applied.
  Stripe's billing page itself cannot be driven from a test and is a click-through; a cancellation made there while a change was scheduled has not been followed through to the renewal.
  Year-to-month at a renewal could not be run on a Stripe test clock (the clock will not advance a year) and rests on the same code path as month-to-year, which was.
  **Before live payments** the list above (prices, founding terms, tax, refund and cancellation terms, the wording about recurring charges) still stands, plus the words on the change form and the billing-page settings.
