import { Prisma, type BillingEventStatus, type BillingInterval, type ClinicStatus } from "@prisma/client";
import type { Category } from "../categories";
import {
  FIRST_PAYMENT_UNDER_WAY,
  NO_BILLING,
  SELF_SERVE_REFUSALS,
  decideBilling,
  decideGone,
  effectiveAccess,
  sameBillingFacts,
  selfServeEligibility,
  type BillingDecision,
  type BillingFacts,
  type SubscriptionSnapshot,
} from "../billing-state";
import { CLOCK_SLACK_MINUTES, SESSION_MINUTES, attemptIsReusable, samePlanShape } from "../checkout-rules";
import { chargeTotalCents } from "../pricing";
import { checkSeatReduction, overAllocatedWords, seatSummary } from "../seats";
import { BILLING_SYNC_LOCK, PLAN_CHANGE_LOCK, takeNamedBillingLock } from "./billing-locks";
import { readClinicLocked } from "./clinic-lock";
import { getCategoryList } from "./category-config";
import { prisma } from "./client";
import { countSeatsInUseIn, seatOwnerIfDue } from "./seats";
import { readSettingsIn } from "./settings";
import { inGrace } from "../clinic-status";

/**
 * Every billing query. Three tables:
 *
 *   ClinicBilling   Stripe's side of one clinic: the financial record.
 *   BillingPlan     the plans a clinic accepted. Written once, never edited.
 *   BillingEvent    one row per notification from Stripe, by Stripe's own
 *                   event id, which is what makes a repeat harmless.
 *
 * The one rule that matters here: EVERYTHING THAT CHANGES A CLINIC'S BILLING
 * OR ITS ACCESS HAPPENS IN ONE TRANSACTION THAT HOLDS THE CLINIC'S ROW LOCK
 * (readClinicLocked, the same lock every staff change to a clinic takes).
 * Two notifications about one clinic, or a notification and a staff pause,
 * therefore happen one after the other, never at once, and each reads what
 * the one before it wrote.
 *
 * NO ROW LOCK IS EVER HELD WHILE STRIPE IS BEING ASKED (audit finding E1):
 * a look at Stripe holds the clinic's billing sync lock instead (a named lock
 * only other looks at Stripe wait for, lib/db/billing-locks.ts), asks, and
 * only then takes the row lock for the write. So a slow Stripe never holds
 * up a link being made for the clinic.
 *
 * The code asks Stripe where the subscription stands NOW
 * and applies that (decideBilling in lib/billing-state.ts), rather than
 * applying what the notification said. So it does not matter in what order
 * notifications arrive, how late, or how many times: whichever is handled
 * last has the freshest answer, and handling the same state twice changes
 * nothing and logs nothing.
 *
 * The clinic id these functions take comes from the server: from the
 * signed-in admin (checkout), from /pulse after the staff check, or
 * from looking a clinic up by the Stripe customer on a verified
 * notification. Never from a browser form.
 */

/** The ordinary client, or the client inside a transaction. */
type Db = Prisma.TransactionClient | typeof prisma;

/** Who the log says did it, for every entry billing writes. */
export const BILLING_AUTHOR = "billing";

/** Thrown when a billing write is refused. The message is a plain sentence, safe to show to staff. */
export class BillingRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BillingRefusedError";
  }
}

const FACTS_SELECT = {
  status: true,
  stripeCustomerId: true,
  stripeSubscriptionId: true,
  pendingPlanId: true,
  currentPlanId: true,
  currentPeriodEnd: true,
  cancelAt: true,
  paymentFailedAt: true,
  graceEndsAt: true,
  scheduledPlanId: true,
  scheduledChangeAt: true,
} as const;

/** One clinic's financial record, as the rules read it. A clinic with no row has NO_BILLING. */
export async function readBillingFacts(db: Db, clinicId: string): Promise<BillingFacts> {
  const row = await db.clinicBilling.findUnique({ where: { clinicId }, select: FACTS_SELECT });
  return row ?? NO_BILLING;
}

const PLAN_SELECT = {
  id: true,
  pricingVersionId: true,
  categories: true,
  entitledCategories: true,
  fullLibrary: true,
  surgeonSeats: true,
  interval: true,
  perSeatCents: true,
  extraSeatCents: true,
  totalCents: true,
  acceptedByName: true,
  createdAt: true,
  pricingVersion: { select: { version: true } },
} as const;

/**
 * A plan as it stands now: a plan bought as the full library includes every
 * category there is today, ones added on /pulse/videos since it was bought
 * included (Option A, decided by Evan on 2026-10-26). Its stored
 * entitledCategories are what it included the day it was accepted, kept as
 * history; every screen and rule that asks "what does this plan include"
 * reads the plans through this.
 */
export function includedNow<T extends { fullLibrary: boolean; entitledCategories: Category[] }>(plan: T, all: Category[]): T {
  return plan.fullLibrary ? { ...plan, entitledCategories: [...all] } : plan;
}

/** Everything /pulse shows about one clinic's billing: the record, and the plans it points at. Null when the clinic has none. */
export async function getClinicBilling(clinicId: string) {
  const [row, all] = await Promise.all([
    prisma.clinicBilling.findUnique({
      where: { clinicId },
      select: {
        ...FACTS_SELECT,
        lastReconciledAt: true,
        currentPlan: { select: PLAN_SELECT },
        pendingPlan: { select: PLAN_SELECT },
        scheduledPlan: { select: PLAN_SELECT },
      },
    }),
    allCategories(),
  ]);
  if (!row) return null;
  const now = <P extends { fullLibrary: boolean; entitledCategories: Category[] } | null>(plan: P) => (plan ? includedNow(plan, all) : plan);
  return { ...row, currentPlan: now(row.currentPlan), pendingPlan: now(row.pendingPlan), scheduledPlan: now(row.scheduledPlan) };
}

/** Every category that exists, in list order. */
async function allCategories(): Promise<Category[]> {
  return (await getCategoryList()).map((entry) => entry.value);
}

/** Which clinic a Stripe customer belongs to, or null. stripeCustomerId is unique, so at most one. */
export async function findClinicIdByStripeCustomer(stripeCustomerId: string): Promise<string | null> {
  const row = await prisma.clinicBilling.findUnique({ where: { stripeCustomerId }, select: { clinicId: true } });
  return row?.clinicId ?? null;
}

/** How long a billing transaction may run. Longer than Prisma's five seconds because it waits on Stripe (eight at most, see lib/stripe.ts). */
const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

/**
 * Record the Stripe customer made for a clinic. Set once: asking again with
 * the same id changes nothing, and a different id is refused, because a
 * clinic with two customers could be charged twice and only one of them
 * would ever be matched to it. Checkout (lib/checkout.ts) calls this before
 * it creates anything else in Stripe, so that by the time Stripe sends news
 * about the customer, the clinic can be found.
 */
export async function setStripeCustomer(clinicId: string, stripeCustomerId: string) {
  if (!/^cus_[A-Za-z0-9_]+$/.test(stripeCustomerId)) throw new BillingRefusedError("That is not a Stripe customer id.");
  return prisma.$transaction(async (tx) => {
    const clinic = await readClinicLocked(tx, clinicId, { id: true });
    if (!clinic) throw new BillingRefusedError("That clinic no longer exists.");
    const existing = await tx.clinicBilling.findUnique({ where: { clinicId }, select: { stripeCustomerId: true } });
    if (existing?.stripeCustomerId && existing.stripeCustomerId !== stripeCustomerId) {
      throw new BillingRefusedError("This clinic already has a Stripe customer. A second one is never attached.");
    }
    return tx.clinicBilling.upsert({
      where: { clinicId },
      create: { clinicId, stripeCustomerId },
      update: { stripeCustomerId },
      select: FACTS_SELECT,
    });
  }, TX_OPTIONS);
}

/** A plan as a clinic accepted it. Every amount comes from the pricing engine on the server (rule 8), never from a form. */
export type AcceptedPlanInput = {
  pricingVersionId: string;
  categories: Category[];
  entitledCategories: Category[];
  surgeonSeats: number;
  interval: BillingInterval;
  perSeatCents: number;
  /**
   * The seat price shape: what each seat after the first costs for the interval, charged by Stripe as a second line.
   * Null or left out on a plan priced the old way, where every seat costs perSeatCents.
   */
  extraSeatCents?: number | null;
  totalCents: number;
  acceptedById: string;
  acceptedByName: string;
  /** Bought as the full library (the pricing engine's quote.fullLibrary): it then includes every category, ones added later too. Left out, false. */
  fullLibrary?: boolean;
};

const MAX_CENTS = 2_000_000_000; // what a Postgres integer holds, near enough

function checkPlan(input: AcceptedPlanInput) {
  const whole = (n: number, min: number) => Number.isInteger(n) && n >= min && n <= MAX_CENTS;
  if (!whole(input.surgeonSeats, 1)) throw new BillingRefusedError("A plan needs at least one seat.");
  const extraSeatCents = input.extraSeatCents ?? null;
  if (!whole(input.perSeatCents, 0) || !whole(input.totalCents, 0) || (extraSeatCents !== null && !whole(extraSeatCents, 0))) {
    throw new BillingRefusedError("The plan's amounts are not whole cents.");
  }
  // The total must be exactly what Stripe's lines come to (chargeLines in lib/pricing.ts): the per-seat amount times the
  // seats on the old shape, or the first-seat amount plus the extra-seat amount for each further seat on the seat price shape.
  if (input.totalCents !== chargeTotalCents({ perSeatCents: input.perSeatCents, extraSeatCents, seats: input.surgeonSeats })) {
    throw new BillingRefusedError(
      extraSeatCents === null
        ? "The plan's total is not its per-seat amount times its seats."
        : "The plan's total is not its first-seat amount plus its extra-seat amount for each further seat.",
    );
  }
  if (input.categories.length === 0) throw new BillingRefusedError("A plan needs at least one category.");
  if (new Set(input.categories).size !== input.categories.length) throw new BillingRefusedError("A category is on the plan twice.");
  if (new Set(input.entitledCategories).size !== input.entitledCategories.length) throw new BillingRefusedError("A category is included twice.");
  if (!input.categories.every((category) => input.entitledCategories.includes(category))) {
    throw new BillingRefusedError("The plan does not include a category it charges for.");
  }
  if (!input.acceptedById || !input.acceptedByName) throw new BillingRefusedError("A plan has to say who accepted it.");
}

/**
 * Every category on a plan must be one that exists, a CategoryConfig row.
 * Since K2 a category is text, so the database would store any word; the
 * pricing engine has already refused anything it does not sell, and this is
 * the writer's own check, so no accepted plan can ever name a made-up one.
 */
async function checkPlanCategories(input: AcceptedPlanInput) {
  const known = new Set((await prisma.categoryConfig.findMany({ select: { category: true } })).map((row) => row.category));
  const unknown = [...input.categories, ...input.entitledCategories].filter((category) => !known.has(category));
  if (unknown.length > 0) throw new BillingRefusedError("A category on the plan is not one of ours.");
}

/**
 * A plan may not be accepted with fewer seats than people hold right
 * now (a clinic Pulse opened by hand can have surgeons seated before it ever
 * pays by card). This is the "when it is scheduled" half of the rule in
 * lib/seats.ts; the count is read under the clinic's lock, which the caller
 * holds. The message tells the admin what to do about it.
 *
 * A change to a paid plan calls this too, when the change is accepted
 * (acceptPlanForChange), and the place that applies it checks again (see
 * reconcileSubscription below for how "when it takes effect" is handled).
 */
async function refuseFewerSeatsThanInUse(tx: Prisma.TransactionClient, clinicId: string, surgeonSeats: number) {
  const check = checkSeatReduction(await countSeatsInUseIn(tx, clinicId), surgeonSeats);
  if (!check.ok) throw new BillingRefusedError(check.message);
}

/**
 * Write down the plan a clinic accepted and make it the one waiting for a
 * first payment. The plan row is never edited afterwards. An earlier plan
 * that was waiting is left in the table as history and simply stops being
 * pointed at.
 *
 * Refused while the clinic has a live subscription: changing a plan that is
 * being paid for is its own, later, step (proration, scheduled reductions).
 *
 * The plain writer. Checkout uses acceptPlanForCheckout (further down),
 * which also checks who may pay and finds an identical recent attempt
 * instead of writing a second one.
 */
export async function recordAcceptedPlan(clinicId: string, input: AcceptedPlanInput) {
  checkPlan(input);
  await checkPlanCategories(input);
  return prisma.$transaction(async (tx) => {
    const clinic = await readClinicLocked(tx, clinicId, { id: true });
    if (!clinic) throw new BillingRefusedError("That clinic no longer exists.");
    const facts = await readBillingFacts(tx, clinicId);
    if (facts.status === "ACTIVE" || facts.status === "PAST_DUE") {
      throw new BillingRefusedError("This clinic already has a subscription. A plan that is being paid for is changed on the Billing page, not replaced.");
    }
    if (facts.status === "INCOMPLETE") throw new BillingRefusedError(FIRST_PAYMENT_UNDER_WAY);
    await refuseFewerSeatsThanInUse(tx, clinicId, input.surgeonSeats);
    const plan = await tx.billingPlan.create({ data: { clinicId, ...input }, select: { id: true } });
    await tx.clinicBilling.upsert({
      where: { clinicId },
      create: { clinicId, pendingPlanId: plan.id },
      update: { pendingPlanId: plan.id },
      select: { clinicId: true },
    });
    return plan;
  }, TX_OPTIONS);
}

// ---------------------------------------------------------------------------
// Checkout
// ---------------------------------------------------------------------------

/** What the Billing page and the checkout flow read about one clinic, in one query. */
export async function getCheckoutFacts(clinicId: string) {
  const all = await allCategories();
  const now = <P extends { fullLibrary: boolean; entitledCategories: Category[] } | null>(plan: P) => (plan ? includedNow(plan, all) : plan);
  const clinic = await prisma.clinic.findUnique({
    where: { id: clinicId },
    select: {
      name: true,
      practiceType: true,
      managedByPulse: true,
      staffAccess: true,
      billing: { select: { ...FACTS_SELECT, currentPlan: { select: PLAN_SELECT }, pendingPlan: { select: PLAN_SELECT }, scheduledPlan: { select: PLAN_SELECT } } },
    },
  });
  if (!clinic) return null;
  const { billing, ...rest } = clinic;
  return {
    ...rest,
    facts: billing
      ? {
          status: billing.status,
          stripeCustomerId: billing.stripeCustomerId,
          stripeSubscriptionId: billing.stripeSubscriptionId,
          pendingPlanId: billing.pendingPlanId,
          currentPlanId: billing.currentPlanId,
          currentPeriodEnd: billing.currentPeriodEnd,
          cancelAt: billing.cancelAt,
          paymentFailedAt: billing.paymentFailedAt,
          graceEndsAt: billing.graceEndsAt,
          scheduledPlanId: billing.scheduledPlanId,
          scheduledChangeAt: billing.scheduledChangeAt,
        }
      : NO_BILLING,
    currentPlan: now(billing?.currentPlan ?? null),
    pendingPlan: now(billing?.pendingPlan ?? null),
    scheduledPlan: now(billing?.scheduledPlan ?? null),
  };
}

export type CheckoutFacts = NonNullable<Awaited<ReturnType<typeof getCheckoutFacts>>>;

/** The purchase attempt a checkout page is made for. */
export type PurchaseAttempt = {
  planId: string;
  /** When the attempt was written. The checkout page's expiry is worked out from this, so asking twice gives the same page. */
  createdAt: Date;
  /** True when an identical attempt from a moment ago was found and used again, instead of a second one being written. */
  reused: boolean;
};

/**
 * Write down the plan an admin just accepted as a PURCHASE ATTEMPT, or find
 * the identical one they made a moment ago. This is the durable record that
 * makes a double click, a retry and a second browser tab harmless:
 *
 *   - It runs under the clinic's row lock, so two requests for one clinic
 *     happen one after the other. The second one reads what the first wrote.
 *   - If the plan already waiting is the same in every way that is charged
 *     for or included, and it is recent, THAT attempt is returned again.
 *     Both requests then ask Stripe for a payment page with the same
 *     idempotency key (built from the attempt's id), and Stripe hands both
 *     the same page. One attempt, one page, at most one subscription.
 *   - A different selection writes a new row and points "waiting" at it. The
 *     earlier row is never edited; the caller closes its payment page.
 *
 * Everything that could have changed since the page was drawn is checked
 * again here, under the lock: who may pay by card (a clinic marked managed
 * or paused by Pulse a second ago is refused), whether a subscription has
 * started in the meantime, and whether a first payment is still under way
 * (INCOMPLETE): a second attempt then could be paid alongside the first.
 *
 * The Stripe customer must already be on file (setStripeCustomer). That
 * order is what lets a notification about the purchase find its clinic.
 */
export async function acceptPlanForCheckout(
  clinicId: string,
  input: AcceptedPlanInput,
  options: { now?: Date; forceNew?: boolean } = {},
): Promise<PurchaseAttempt> {
  checkPlan(input);
  await checkPlanCategories(input);
  return prisma.$transaction(async (tx) => {
    const clinic = await readClinicLocked(tx, clinicId, { id: true, practiceType: true, managedByPulse: true, staffAccess: true });
    // The clock is read AFTER the lock is held, so it is later than anything an earlier request wrote while this one waited.
    const now = options.now ?? new Date();
    if (!clinic) throw new BillingRefusedError("That clinic no longer exists.");

    const eligibility = selfServeEligibility(clinic);
    if (!eligibility.eligible) throw new BillingRefusedError(SELF_SERVE_REFUSALS[eligibility.reason]);

    const facts = await readBillingFacts(tx, clinicId);
    if (facts.status === "ACTIVE" || facts.status === "PAST_DUE") {
      throw new BillingRefusedError("Your clinic already has a subscription, so a second one was not started.");
    }
    // A first payment still under way: no second attempt until it settles or
    // Stripe drops it, or both could end up paid (see FIRST_PAYMENT_UNDER_WAY).
    if (facts.status === "INCOMPLETE") throw new BillingRefusedError(FIRST_PAYMENT_UNDER_WAY);
    if (!facts.stripeCustomerId) throw new BillingRefusedError("The clinic has no Stripe customer yet, so checkout cannot start.");
    await refuseFewerSeatsThanInUse(tx, clinicId, input.surgeonSeats);

    // forceNew: the caller found that the earlier attempt's payment page has closed, so that attempt cannot be paid any more.
    if (facts.pendingPlanId && !options.forceNew) {
      const waiting = await tx.billingPlan.findUnique({
        where: { id: facts.pendingPlanId },
        select: { id: true, clinicId: true, createdAt: true, pricingVersionId: true, categories: true, entitledCategories: true, surgeonSeats: true, interval: true, perSeatCents: true, extraSeatCents: true, totalCents: true, fullLibrary: true },
      });
      if (waiting && waiting.clinicId === clinicId && samePlanShape(waiting, input) && attemptIsReusable(waiting.createdAt, now)) {
        return { planId: waiting.id, createdAt: waiting.createdAt, reused: true };
      }
    }

    const plan = await tx.billingPlan.create({ data: { clinicId, ...input }, select: { id: true, createdAt: true } });
    await tx.clinicBilling.update({ where: { clinicId }, data: { pendingPlanId: plan.id }, select: { clinicId: true } });
    return { planId: plan.id, createdAt: plan.createdAt, reused: false };
  }, TX_OPTIONS);
}

// ---------------------------------------------------------------------------
// Changing a plan that is being paid for
// ---------------------------------------------------------------------------

/** When a change takes effect: now (an upgrade, once its payment succeeds) or at the next renewal (everything else). */
export type ChangeTiming = "now" | "renewal";

/**
 * Write down the plan one of a clinic's office admins just accepted as a CHANGE to
 * the plan it is paying for. Like every accepted plan, the row is written
 * once and never edited.
 *
 * Nothing here changes what the clinic has or pays. The row is only what
 * the Stripe price for the change is marked with; the change becomes real
 * when Stripe says the subscription is on that price (an upgrade whose
 * payment succeeded, or a scheduled change whose date came), and
 * reconcileSubscription applies it then. A row whose change never happens
 * (a declined card, a change cancelled before renewal) stays as history.
 *
 * Everything that could have changed since the page was drawn is checked
 * again here, under the clinic's row lock:
 *
 *   - who may pay by card (a clinic marked managed, a hospital, or paused by
 *     hand a second ago is refused);
 *   - that the subscription is paid up and not set to end;
 *   - that the plan being changed FROM is still the plan in force
 *     (`basePlanId`), so two tabs cannot both change "the plan I was looking at";
 *   - that no other change is in the way;
 *   - the seat floor: never fewer seats than are taken right now, by people
 *     and open invitations together. This is the "when it is scheduled" half
 *     of the rule in lib/seats.ts.
 */
export async function acceptPlanForChange(
  clinicId: string,
  input: AcceptedPlanInput,
  options: { basePlanId: string; timing: ChangeTiming },
): Promise<{ planId: string }> {
  checkPlan(input);
  await checkPlanCategories(input);
  return prisma.$transaction(async (tx) => {
    const clinic = await readClinicLocked(tx, clinicId, { id: true, practiceType: true, managedByPulse: true, staffAccess: true });
    if (!clinic) throw new BillingRefusedError("That clinic no longer exists.");

    const eligibility = selfServeEligibility(clinic);
    if (!eligibility.eligible) throw new BillingRefusedError(SELF_SERVE_REFUSALS[eligibility.reason]);

    const facts = await readBillingFacts(tx, clinicId);
    if (facts.status === "PAST_DUE") throw new BillingRefusedError("Your last payment did not go through. Settle that first, then change your plan.");
    if (facts.status !== "ACTIVE" || !facts.currentPlanId) throw new BillingRefusedError("Your clinic has no subscription to change.");
    if (facts.cancelAt) throw new BillingRefusedError("Your subscription is set to end. Keep it going first, then change your plan.");
    if (facts.currentPlanId !== options.basePlanId) throw new BillingRefusedError(PLAN_MOVED_MESSAGE);
    if (facts.pendingPlanId) throw new BillingRefusedError("A plan change is waiting for its payment. Pay for it or cancel it first.");
    if (options.timing === "now" && facts.scheduledPlanId) {
      throw new BillingRefusedError("A change is already scheduled for your next renewal. Cancel that one first, then make this one.");
    }
    await refuseFewerSeatsThanInUse(tx, clinicId, input.surgeonSeats);

    const plan = await tx.billingPlan.create({ data: { clinicId, ...input }, select: { id: true } });
    return { planId: plan.id };
  }, TX_OPTIONS);
}

/** What an admin is told when the plan was changed by someone else between drawing the page and pressing the button. */
export const PLAN_MOVED_MESSAGE = "Your plan changed a moment ago. Reload this page and check it before changing anything.";

/** Longer than TX_OPTIONS: a plan change asks Stripe two or three things while the lock is held, each bounded at eight seconds (one retry). */
const CHANGE_TX_OPTIONS = { maxWait: 10_000, timeout: 45_000 } as const;

/**
 * After this long since the plan change began (counting any wait for the
 * lock), no NEW Stripe write is started (audit finding E7). That leaves at
 * least 20 seconds of the 45-second transaction, more than one Stripe call
 * is allowed (eight seconds, once retried), so a write that is started is
 * expected to finish before the database lets the lock go. A Stripe call
 * that hangs past its own time limit is the one case this cannot cover.
 */
export const PLAN_CHANGE_WRITE_CUTOFF_MS = 25_000;

/** Thrown when a plan change ran so long that it stopped rather than start another Stripe write. Nothing more was asked of Stripe. */
export class PlanChangeOverrunError extends Error {
  constructor() {
    super("Billing: a plan change took too long, so it stopped before asking Stripe to change anything more.");
    this.name = "PlanChangeOverrunError";
  }
}

/**
 * Run one clinic's plan change while holding the clinic's plan change lock
 * (a named lock, lib/db/billing-locks.ts; not the row lock, so links are
 * never held up by a slow Stripe), so two plan changes for one clinic (two tabs, a double click, two admins) happen
 * one after the other, never at once. The second one starts by asking Stripe
 * where the subscription stands, and sees what the first one did.
 *
 * `work` talks to Stripe and writes NOTHING to the database: if this
 * transaction fails after Stripe has made the change, nothing here is lost,
 * because the change is applied from what Stripe says (reconcileSubscription),
 * by the caller straight afterwards and by Stripe's own notification.
 */
export async function withPlanChangeLock<T>(
  clinicId: string,
  work: (ensureHeld: () => void) => Promise<T>,
  options: { writeCutoffMs?: number } = {},
): Promise<T> {
  // The clock starts BEFORE the transaction does. The database lets the lock go when the
  // transaction's own time runs out (CHANGE_TX_OPTIONS), and that time counts from the start,
  // including any wait behind another plan change. Timing from here, a little earlier than the
  // transaction's start, means the cutoff can only be reached sooner than it needs to be, never later.
  const startedAt = Date.now();
  const cutoff = options.writeCutoffMs ?? PLAN_CHANGE_WRITE_CUTOFF_MS;
  // A named lock only other plan changes at this clinic wait for (lib/db/billing-locks.ts), so a
  // slow Stripe here never holds up a link, a seat or a staff change (audit finding E1).
  return prisma.$transaction(async (tx) => {
    const clinic = await tx.clinic.findUnique({ where: { id: clinicId }, select: { id: true } });
    if (!clinic) throw new BillingRefusedError("That clinic no longer exists.");
    await takeNamedBillingLock(tx, PLAN_CHANGE_LOCK, clinicId);
    // `work` calls ensureHeld() before each Stripe write: past the cutoff it throws instead, so a change
    // that overran (by waiting for the lock, or by slow Stripe calls) stops rather than starting a write
    // the database might let go of the lock in the middle of.
    const ensureHeld = () => {
      if (Date.now() - startedAt > cutoff) throw new PlanChangeOverrunError();
    };
    return work(ensureHeld);
  }, CHANGE_TX_OPTIONS);
}

/** One accepted plan of one clinic, in the shape two plans are compared by, or null when it is not this clinic's. */
export async function getPlanShape(clinicId: string, planId: string) {
  const plan = await prisma.billingPlan.findUnique({
    where: { id: planId },
    select: { clinicId: true, pricingVersionId: true, categories: true, entitledCategories: true, surgeonSeats: true, interval: true, perSeatCents: true, extraSeatCents: true, totalCents: true },
  });
  if (!plan || plan.clinicId !== clinicId) return null;
  return plan;
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

const EVENT_SELECT = {
  id: true,
  stripeEventId: true,
  type: true,
  clinicId: true,
  stripeCustomerId: true,
  stripeSubscriptionId: true,
  status: true,
  outcome: true,
  attempts: true,
  lastErrorCode: true,
  receivedAt: true,
  processedAt: true,
  lookedAt: true,
  lookedByName: true,
} as const;

export type BillingEventRow = Prisma.BillingEventGetPayload<{ select: typeof EVENT_SELECT }>;

/** True once nothing more will be done for a notification. */
export function isFinished(status: BillingEventStatus): boolean {
  return status === "PROCESSED" || status === "IGNORED";
}

/**
 * Write a notification down, once. The unique constraint on Stripe's event
 * id does the work: the first delivery inserts the row; a repeat (or two
 * deliveries arriving together) hits the constraint and gets the row that
 * is already there instead. `fresh` says which happened.
 *
 * Insert first and catch the refusal, never look-then-insert: two
 * deliveries at the same moment would both look, both find nothing, and
 * both insert.
 */
export async function receiveBillingEvent(event: {
  stripeEventId: string;
  type: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
}): Promise<{ row: BillingEventRow; fresh: boolean }> {
  try {
    const row = await prisma.billingEvent.create({ data: event, select: EVENT_SELECT });
    return { row, fresh: true };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const row = await prisma.billingEvent.findUnique({ where: { stripeEventId: event.stripeEventId }, select: EVENT_SELECT });
      if (row) return { row, fresh: false };
    }
    throw error;
  }
}

/** One notification by our own row id, for the Try again button. */
export async function getBillingEvent(id: string) {
  return prisma.billingEvent.findUnique({ where: { id }, select: EVENT_SELECT });
}

/** Count one more attempt, before the work starts. */
export async function beginBillingAttempt(id: string) {
  await prisma.billingEvent.update({ where: { id }, data: { attempts: { increment: 1 } }, select: { id: true } });
}

/** Note which clinic a notification turned out to be about, as soon as it is known, so a failed one can be traced to its clinic. */
export async function setBillingEventClinic(id: string, clinicId: string) {
  await prisma.billingEvent.update({ where: { id }, data: { clinicId }, select: { id: true } });
}

/**
 * Close a notification with nothing done, and say why. Used for the cases
 * decided before any clinic is locked. Like markBillingEventFailed, it only
 * touches a notification that is not finished yet: one that another attempt
 * (a retry, or Stripe sending it again) has already PROCESSED or IGNORED
 * keeps its own outcome rather than being relabelled "nothing was done".
 */
export async function ignoreBillingEvent(id: string, outcome: string, clinicId: string | null = null) {
  await prisma.billingEvent.updateMany({
    where: { id, status: { in: ["RECEIVED", "FAILED"] } },
    data: { status: "IGNORED", outcome, processedAt: new Date(), lastErrorCode: null, ...(clinicId ? { clinicId } : {}) },
  });
}

/**
 * Record that the work threw. Only the KIND of error is kept (a class name
 * or a code), never its message, which could carry an id, an address or
 * part of a key. A notification already finished by another attempt is
 * left alone.
 */
export async function markBillingEventFailed(id: string, errorCode: string) {
  await prisma.billingEvent.updateMany({
    where: { id, status: { in: ["RECEIVED", "FAILED"] } },
    data: { status: "FAILED", lastErrorCode: errorCode.slice(0, 60) },
  });
}

/** How the outcome of a notification that a person should check begins. /pulse/billing finds them by it. */
export const NEEDS_LOOK = "Needs a look: ";

/** A notification written down but not finished after this long has probably lost its process. */
const STUCK_AFTER_MS = 10 * 60 * 1000;

function attentionWhere(now: Date): Prisma.BillingEventWhereInput {
  return {
    OR: [
      { status: "FAILED" },
      { status: "RECEIVED", receivedAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) } },
      // A "Needs a look" row leaves the list once staff mark it dealt with (Needs attention on /pulse, lib/db/attention.ts).
      { outcome: { startsWith: NEEDS_LOOK }, lookedAt: null },
    ],
  };
}

/** Does this row belong in "needs attention"? The same rule as the query above, for one row already in hand. */
export function needsAttention(row: Pick<BillingEventRow, "status" | "receivedAt" | "outcome"> & { lookedAt?: Date | null }, now: Date = new Date()): boolean {
  if (row.status === "FAILED") return true;
  if (row.status === "RECEIVED" && row.receivedAt.getTime() < now.getTime() - STUCK_AFTER_MS) return true;
  return (row.outcome?.startsWith(NEEDS_LOOK) ?? false) && !row.lookedAt;
}

/** The most notifications /pulse/billing ever lists. */
export const BILLING_EVENT_LIMIT = 100;

/** The newest notifications, newest first, bounded. `attention` narrows to the ones a person should look at. */
export async function listBillingEvents(filter: { attention?: boolean } = {}, now: Date = new Date()) {
  return prisma.billingEvent.findMany({
    where: filter.attention ? attentionWhere(now) : {},
    orderBy: { receivedAt: "desc" },
    take: BILLING_EVENT_LIMIT,
    select: EVENT_SELECT,
  });
}

/** How many notifications need a person to look. Counted in the database. */
export async function countBillingEventsNeedingAttention(now: Date = new Date()): Promise<number> {
  return prisma.billingEvent.count({ where: attentionWhere(now) });
}

// ---------------------------------------------------------------------------
// Reconciling one clinic with Stripe
// ---------------------------------------------------------------------------

export type ReconcileResult = {
  /** What became of it: work done, nothing to do, or another attempt had already finished this notification. */
  kind: "processed" | "ignored" | "already-done";
  /** One plain sentence, the same one stored on the notification. */
  outcome: string;
  /** How many log entries were written: 1 when something a person cares about changed, 0 otherwise. */
  logged: number;
  /**
   * Set only by the look at Stripe that read a paying clinic's subscription as
   * gone and ended it (ACTIVE or PAST_DUE to CANCELED, audit finding E3). It is
   * decided inside the transaction that made the change, under the billing
   * sync lock, so exactly one look sees it per ending, however many overlap:
   * the next one finds the record already ended. The caller emails Pulse
   * staff once it has committed (lib/billing-gone-alert.ts).
   */
  goneClosure?: GoneClosure;
  /**
   * Set only by the look at Stripe that FIRST recorded a failed renewal for a
   * clinic whose status is now PAST_DUE (audit finding C7, 2026-12-03). The
   * record moving into PAST_DUE is itself the note that this failure has been
   * told: it is decided in the same transaction, under the billing sync lock,
   * so however many times Stripe repeats or reorders its notifications, only
   * one look sees the move, and the next ones find the record already past
   * due. A clinic Pulse manages, or one staff hold by hand, never reaches the
   * status PAST_DUE, so it never gets one. The caller emails the clinic's
   * admins after the commit (lib/payment-failed-email.ts).
   */
  paymentFailure?: PaymentFailure;
};

/** Which clinic's renewal payment just failed, for the email to its admins. No amount, no card, no Stripe ids. */
export type PaymentFailure = {
  clinicId: string;
  clinicName: string;
  /** The clinic's Clerk organization, whose admins are emailed; null means nobody can be. */
  clerkOrgId: string | null;
  /** True while the grace period runs (the library and links still work); false when there is no grace, and the clinic is closed. */
  inGrace: boolean;
  /** When the failure was first recorded (ClinicBilling.paymentFailedAt), for the email's idempotency key. */
  at: Date;
};

/** Which clinic a vanished subscription just ended, for the email to Pulse staff. Names and the new status only. */
export type GoneClosure = {
  clinicId: string;
  clinicName: string;
  /** The clinic's status after the change (normally Canceled; unchanged for a clinic Pulse manages). */
  clinicStatus: ClinicStatus;
  /** When the change was made, for the email's idempotency key. */
  at: Date;
};

/** What the locked read asks for about the clinic. */
const RECONCILE_CLINIC = { id: true, status: true, graceEndsAt: true, staffAccess: true, managedByPulse: true, categories: true, surgeonSeats: true } as const;

const STATUS_WORDS: Record<ClinicStatus, string> = {
  PENDING: "Pending",
  ACTIVE: "Active",
  PAUSED: "Paused",
  PAST_DUE: "Past due",
  CANCELED: "Canceled",
};

/** Thrown when a look at Stripe could not be finished because the record kept changing under it. Retried like any failure. */
export class BillingBusyError extends Error {
  constructor() {
    super("Billing: the clinic's billing record kept changing while Stripe was being asked.");
    this.name = "BillingBusyError";
  }
}

/**
 * How long one look at Stripe may hold the sync lock: up to two Stripe calls
 * (each bounded at eight seconds, with one retry, see lib/stripe.ts), then a
 * write of a few milliseconds. A second look at the same clinic waits inside
 * this time too.
 */
const SYNC_TX_OPTIONS = { maxWait: 10_000, timeout: 45_000 } as const;

/** How many times one look starts again when the record's subscription or customer changed while Stripe was being asked. */
export const RECONCILE_TRIES = 3;

/** Says "ask Stripe again": the record changed under the answer. */
const STALE = Symbol("stale");

/**
 * Bring one clinic's billing, and its access, into line with what Stripe
 * says about one subscription right now. See the top of this file for why
 * it is shaped this way.
 *
 * The order inside, and why (audit finding E1, 2026-11-16):
 *
 *   1. Take the clinic's billing SYNC lock (lib/db/billing-locks.ts), a named
 *      lock nothing but another look at Stripe for this clinic waits for. Two
 *      looks therefore still happen one after the other.
 *   2. Ask Stripe, holding NO row lock, so a surgeon's Send or a patient's
 *      Play at this clinic is never held up by a slow Stripe.
 *   3. Take the clinic's row lock (the lock every change to a clinic takes),
 *      and check that the record still expects the same subscription and the
 *      same customer it did when Stripe was asked. If not (a row written
 *      around the app, say), nothing is written from that answer: the attempt
 *      ends having written nothing (its transaction commits empty, letting
 *      both locks go) and Stripe is asked again, at most RECONCILE_TRIES times.
 *   4. Decide and write, in one transaction: the record, the plan, the
 *      status, one log entry and the notification's "finished" mark.
 *
 *   fetchSubscription   how to ask Stripe (lib/stripe.ts in the app; a
 *                       stand-in in the tests). Called under the sync lock,
 *                       so what it returns cannot be older than what any
 *                       earlier look applied.
 *   eventId             the BillingEvent row this work is for, when there
 *                       is one. It is marked finished in the SAME
 *                       transaction as the changes, so "finished" can never
 *                       be true of work that did not commit: if the process
 *                       dies first, everything rolls back, the row is still
 *                       unfinished, and Stripe's next delivery does the work.
 *   now                 the server's clock, a parameter for the tests.
 *
 * A subscription Stripe no longer has at all (deleted, or a test-mode one a
 * different Stripe key cannot see) is its own outcome when it is the one this
 * clinic expects: the record says it has ended (decideGone in
 * lib/billing-state.ts), logged, and flagged for a person, rather than the
 * record freezing as it was (audit finding E3).
 *
 * Throws when Stripe or the database fails; the caller records the failure
 * and answers Stripe with an error so it sends the notification again.
 */
export async function reconcileSubscription(args: {
  clinicId: string;
  subscriptionId: string;
  fetchSubscription: (subscriptionId: string) => Promise<SubscriptionSnapshot | null>;
  eventId?: string;
  now?: Date;
}): Promise<ReconcileResult> {
  for (let attempt = 1; attempt <= RECONCILE_TRIES; attempt += 1) {
    const result = await reconcileOnce(args);
    if (result !== STALE) return result;
  }
  throw new BillingBusyError();
}

async function reconcileOnce(args: {
  clinicId: string;
  subscriptionId: string;
  fetchSubscription: (subscriptionId: string) => Promise<SubscriptionSnapshot | null>;
  eventId?: string;
  now?: Date;
}): Promise<ReconcileResult | typeof STALE> {
  const { clinicId, subscriptionId, fetchSubscription, eventId } = args;

  return prisma.$transaction(async (tx) => {
    // 1. Only one look at Stripe per clinic at a time. Nothing else waits for this lock.
    await takeNamedBillingLock(tx, BILLING_SYNC_LOCK, clinicId);

    // Another attempt at the same notification may have finished while this
    // one waited for the lock. Then there is nothing left to do.
    if (eventId) {
      const event = await tx.billingEvent.findUnique({ where: { id: eventId }, select: { status: true, outcome: true } });
      if (event && isFinished(event.status)) return { kind: "already-done", outcome: event.outcome ?? "", logged: 0 };
    }

    // 2. Ask Stripe, with no row lock held.
    const before = await readBillingFacts(tx, clinicId);
    const snap = await fetchSubscription(subscriptionId);

    // 3. Now the row lock, for the write only.
    const clinic = await readClinicLocked(tx, clinicId, RECONCILE_CLINIC);
    if (!clinic) throw new Error("Billing: the clinic for a known Stripe customer has gone.");
    const current = await readBillingFacts(tx, clinicId);
    if (current.stripeSubscriptionId !== before.stripeSubscriptionId || current.stripeCustomerId !== before.stripeCustomerId) return STALE;

    const now = args.now ?? new Date();
    const finish = async (status: "PROCESSED" | "IGNORED", outcome: string) => {
      if (!eventId) return;
      await tx.billingEvent.update({
        where: { id: eventId },
        data: { status, outcome, clinicId, processedAt: now, lastErrorCode: null },
        select: { id: true },
      });
    };

    if (!snap) {
      if (subscriptionId !== current.stripeSubscriptionId) {
        const outcome = "Stripe has no such subscription in test mode. Nothing was changed.";
        await finish("IGNORED", outcome);
        return { kind: "ignored", outcome, logged: 0 };
      }
      // The very subscription this clinic expects is gone from Stripe.
      const gone = decideGone(current);
      if (gone.kind === "ignored") {
        await finish("IGNORED", gone.reason);
        return { kind: "ignored", outcome: gone.reason, logged: 0 };
      }
      const applied = await applyDecision(tx, { clinicId, clinic, current, decision: gone, now, finish, strangePlan: false, needsLook: GONE_LOOK });
      // A paying clinic just ended: Pulse staff get one email about it, sent by
      // the caller after this commits. A first payment that never finished
      // (INCOMPLETE) ends quietly; it was never open.
      if (current.status !== "ACTIVE" && current.status !== "PAST_DUE") return applied;
      const after = await tx.clinic.findUniqueOrThrow({ where: { id: clinicId }, select: { name: true, status: true } });
      return { ...applied, goneClosure: { clinicId, clinicName: after.name, clinicStatus: after.status, at: now } };
    }

    // The plans Stripe names for a plan change (the one the subscription is
    // on, one waiting for its payment, one scheduled) are ids this server
    // wrote on its own Stripe prices. Any that is not one of THIS clinic's
    // accepted plans is not acted on: it can only come from a price changed
    // by hand in Stripe, and a person is asked to look.
    //
    // The same goes for the plan the subscription was BOUGHT for (its
    // metadata, `planId`), which is what a first payment starts: one that is
    // not this clinic's is blanked, and decideBilling then starts nothing and
    // asks for a look rather than guessing (lib/billing-state.ts).
    const isId = (id: string | null | undefined): id is string => typeof id === "string" && id.length > 0;
    const named = [snap.itemPlanId, snap.pendingPlanId, snap.scheduledPlanId].filter(isId);
    const asked = isId(snap.planId) ? [...named, snap.planId] : named;
    const known = new Set(
      asked.length > 0 ? (await tx.billingPlan.findMany({ where: { id: { in: asked }, clinicId }, select: { id: true } })).map((plan) => plan.id) : [],
    );
    const ours = (id: string | null | undefined) => (id && known.has(id) ? id : null);
    const strangePlan = named.some((id) => !known.has(id));
    const checked: SubscriptionSnapshot = {
      ...snap,
      planId: ours(snap.planId),
      itemPlanId: ours(snap.itemPlanId),
      pendingPlanId: ours(snap.pendingPlanId),
      scheduledPlanId: ours(snap.scheduledPlanId),
    };

    const settings = await readSettingsIn(tx);
    const decision = decideBilling(current, checked, now, settings.graceDays);

    if (decision.kind === "ignored") {
      const outcome = (decision.needsLook ? NEEDS_LOOK : "") + decision.reason;
      await finish("IGNORED", outcome);
      return { kind: "ignored", outcome, logged: 0 };
    }

    const applied = await applyDecision(tx, { clinicId, clinic, current, decision, now, finish, strangePlan, needsLook: null });
    // A renewal payment has just failed for the first time (the record moved
    // into PAST_DUE in this transaction). When the clinic's own status is now
    // PAST_DUE too, its admins get one email, sent by the caller after commit.
    if (current.status === "PAST_DUE" || decision.next.status !== "PAST_DUE") return applied;
    const after = await tx.clinic.findUniqueOrThrow({ where: { id: clinicId }, select: { name: true, status: true, clerkOrgId: true, graceEndsAt: true } });
    if (after.status !== "PAST_DUE") return applied;
    return {
      ...applied,
      paymentFailure: {
        clinicId,
        clinicName: after.name,
        clerkOrgId: after.clerkOrgId,
        inGrace: inGrace(after.graceEndsAt, now),
        at: decision.next.paymentFailedAt ?? now,
      },
    };
  }, SYNC_TX_OPTIONS);
}

/** A subscription that is gone from Stripe is flagged with these words, so a person checks Stripe and, if so, uses the reset on the clinic's /pulse page. */
const GONE_LOOK =
  "Stripe no longer has this clinic's subscription (it was deleted, or the Stripe key in use cannot see it), so the record now says it has ended. Check Stripe; if it really is gone, use Reset billing on the clinic's page so the clinic can choose a plan again.";

type ClinicForReconcile = Prisma.ClinicGetPayload<{ select: typeof RECONCILE_CLINIC }>;

/**
 * Write one decision: the record, the plan, the status and one log entry,
 * then mark the notification finished. Runs inside the reconcile's
 * transaction, with the clinic's row lock already held.
 */
async function applyDecision(
  tx: Prisma.TransactionClient,
  args: {
    clinicId: string;
    clinic: ClinicForReconcile;
    current: BillingFacts;
    decision: Extract<BillingDecision, { kind: "apply" }>;
    now: Date;
    finish: (status: "PROCESSED" | "IGNORED", outcome: string) => Promise<void>;
    strangePlan: boolean;
    /** Words for "Needs a look", when this outcome must be flagged whatever else it says. */
    needsLook: string | null;
  },
): Promise<ReconcileResult> {
  const { clinicId, clinic, current, decision, now, finish, strangePlan, needsLook } = args;
  {
    const { next, activatePlanId } = decision;
    const entries = [...decision.entries];

    // 1. The financial record. Always brought up to date, managed clinic or
    //    not, so it can be checked against Stripe.
    const recordChanged = !sameBillingFacts(current, next);
    await tx.clinicBilling.update({
      where: { clinicId },
      data: {
        status: next.status,
        stripeSubscriptionId: next.stripeSubscriptionId,
        pendingPlanId: next.pendingPlanId,
        currentPlanId: next.currentPlanId,
        currentPeriodEnd: next.currentPeriodEnd,
        cancelAt: next.cancelAt,
        paymentFailedAt: next.paymentFailedAt,
        graceEndsAt: next.graceEndsAt,
        scheduledPlanId: next.scheduledPlanId,
        scheduledChangeAt: next.scheduledChangeAt,
        lastReconciledAt: now,
      },
      select: { clinicId: true },
    });

    // 2. The plan, when a first payment was just confirmed, or when a plan
    //    change has taken effect in Stripe. A managed clinic keeps the plan
    //    and the access Pulse staff gave it.
    const clinicData: Prisma.ClinicUncheckedUpdateInput = {};
    let staffAccess = clinic.staffAccess;
    if (activatePlanId) {
      if (clinic.managedByPulse) {
        entries.push("This clinic is managed by Pulse, so its plan and access were left as staff set them.");
      } else {
        const plan = await tx.billingPlan.findUnique({
          where: { id: activatePlanId },
          select: { clinicId: true, entitledCategories: true, fullLibrary: true, surgeonSeats: true, pricingVersionId: true },
        });
        if (!plan || plan.clinicId !== clinicId) throw new Error("Billing: the accepted plan does not belong to this clinic.");
        // Every accepted plan was checked when it was written (checkPlanCategories). Should one ever name a
        // category that is not in CategoryConfig (a row written around the app), the payment is still honoured
        // for every real category, and the log says what was left out so a person can look.
        const known = new Set((await tx.categoryConfig.findMany({ select: { category: true } })).map((row) => row.category));
        const leftOut = plan.entitledCategories.filter((category) => !known.has(category));
        if (leftOut.length > 0) entries.push(`Needs a look: the plan names ${leftOut.join(", ")}, which is not one of our categories, so it was left out.`);
        // A full-library plan includes every category there is now, ones added since it was bought too (Option A),
        // so every look at Stripe also brings such a clinic up to date with the library.
        clinicData.categories = plan.fullLibrary ? [...known].sort() : plan.entitledCategories.filter((category) => known.has(category));
        clinicData.surgeonSeats = plan.surgeonSeats;
        clinicData.pricingVersionId = plan.pricingVersionId;
        entries.push(
          `${decision.planChanged ? "The plan is now" : "Plan started:"} ${(clinicData.categories as string[]).length} ${(clinicData.categories as string[]).length === 1 ? "category" : "categories"}${plan.fullLibrary ? " (the full library)" : ""}, ${plan.surgeonSeats} ${plan.surgeonSeats === 1 ? "seat" : "seats"}.`,
        );
        // The "when it takes effect" half of the seat rule. The plan was
        // checked against the seats in use when it was accepted, but people
        // can be given seats between then and the payment. The payment has
        // been made, so the plan is applied regardless; what must not happen
        // is anything silent. Nobody is relabelled, no seat is taken away and
        // no charge is changed: the log says the clinic is over its plan, and
        // nobody new can be given a seat until that is settled.
        const over = overAllocatedWords(seatSummary(plan.surgeonSeats, await countSeatsInUseIn(tx, clinicId)));
        if (over) entries.push(over);
        if (staffAccess === "OPEN" && !decision.planChanged) {
          // The one hand setting billing ever clears, and only this one, only
          // here, at a FIRST payment (see the top of lib/billing-state.ts).
          staffAccess = null;
          clinicData.staffAccess = null;
          entries.push("The clinic had been opened by hand; it now pays by card, so its access follows its payments from here on.");
        }
      }
    } else if (!clinic.managedByPulse && next.currentPlanId) {
      // No plan started or changed. A plan in force that is the full library still includes every category there
      // is now (Option A): if one was added since and this clinic did not get it (includeInFullLibraries() in
      // lib/db/clinics.ts missed it), it is given here, so any look at Stripe puts it right.
      const inForce = await tx.billingPlan.findUnique({ where: { id: next.currentPlanId }, select: { fullLibrary: true, clinicId: true } });
      if (inForce?.fullLibrary && inForce.clinicId === clinicId) {
        const known = (await tx.categoryConfig.findMany({ select: { category: true } })).map((row) => row.category);
        const missing = known.filter((category) => !clinic.categories.includes(category));
        if (missing.length > 0) {
          clinicData.categories = [...clinic.categories, ...missing];
          entries.push(`The full library now includes ${missing.join(", ")}, added to the library since.`);
        }
      }
    } else if (clinic.managedByPulse && entries.length > 0) {
      entries.push("This clinic is managed by Pulse, so its access was not changed.");
    }

    // 3. Access, worked out again from all three inputs.
    const access = effectiveAccess({
      staffAccess,
      managedByPulse: clinic.managedByPulse,
      billingStatus: next.status,
      billingGraceEndsAt: next.graceEndsAt,
    });
    const graceMoved = (access.graceEndsAt?.getTime() ?? null) !== (clinic.graceEndsAt?.getTime() ?? null);
    if (access.status !== clinic.status) {
      clinicData.status = access.status;
      clinicData.statusChangedBy = BILLING_AUTHOR;
      clinicData.statusChangedAt = now;
      clinicData.statusReason = entries.join(" ").slice(0, 300) || null;
      entries.push(`Status is now ${STATUS_WORDS[access.status]}.`);
    } else if (entries.length > 0 && clinic.staffAccess !== null && staffAccess !== null && !clinic.managedByPulse) {
      entries.push(`Status stays ${STATUS_WORDS[clinic.status]}: it was set by hand, and that wins over billing.`);
    }
    if (graceMoved) clinicData.graceEndsAt = access.graceEndsAt;
    if (Object.keys(clinicData).length > 0) {
      await tx.clinic.update({ where: { id: clinicId }, data: clinicData, select: { id: true } });
    }

    // 4. One log entry for this real change; none when nothing changed.
    if (entries.length > 0) {
      await tx.clinicNote.create({
        data: { clinicId, kind: "STATUS", body: `Billing: ${entries.join(" ")}`, authorName: BILLING_AUTHOR },
        select: { id: true },
      });
    }

    // 5. A clinic that has just opened with seats (a first confirmed payment,
    //    or a recovery) seats its owner when a seat is free and the rule says
    //    so (ownerAutoSeatDue() in lib/seats.ts). Same lock, same
    //    transaction, its own log entry.
    await seatOwnerIfDue(tx, clinicId, clinic, now);

    const words = entries.length > 0 ? entries.join(" ") : recordChanged ? "Dates updated from Stripe." : "Checked against Stripe. Nothing had changed.";
    const outcome = strangePlan
      ? `${NEEDS_LOOK}The subscription in Stripe names a plan this app did not make for this clinic, so that part was not acted on. Check its price and schedule in Stripe. ${words}`
      : words;
    await finish("PROCESSED", needsLook ? `${NEEDS_LOOK}${needsLook} ${outcome}` : outcome);
    return { kind: "processed", outcome: needsLook ? `${NEEDS_LOOK}${needsLook} ${outcome}` : outcome, logged: entries.length > 0 ? 1 : 0 };
  }
}

// ---------------------------------------------------------------------------
// The staff reset, for a clinic whose subscription Stripe no longer has
// ---------------------------------------------------------------------------

/**
 * What Stripe says about a clinic's recorded ids, for the reset. "live" (a
 * subscription that has not ended) and "checkout-open" (a payment page that
 * can still be paid) both refuse it.
 */
export type StripeIdsCheck = "live" | "checkout-open" | "gone";

/** What the reset tells the staff member when Stripe still knows a live subscription. */
export const RESET_REFUSED_LIVE =
  "Stripe still has a live subscription for this clinic, so nothing was reset. Cancel it in Stripe first if it should end, then try again.";

/**
 * What the reset tells the staff member while a payment page could still be
 * paid. Clearing the customer then would strand that payment: Stripe's
 * notification would name a customer no clinic has any more, and be ignored,
 * so the clinic would have paid with no access.
 */
export const RESET_REFUSED_CHECKOUT =
  "The clinic's admin has a payment page open, or opened one in the last hour, so nothing was reset. A payment page closes an hour after it was made: try again after that.";

/** A checkout attempt this recent may still have a payment page that can be paid. */
function checkoutMayBeOpen(attemptCreatedAt: Date, now: Date): boolean {
  return now.getTime() - attemptCreatedAt.getTime() < (SESSION_MINUTES + CLOCK_SLACK_MINUTES) * 60_000;
}

/**
 * Clear the Stripe ids on a clinic whose subscription Stripe says is gone
 * (audit finding E3). Pulse staff only (the action calls requirePulseStaff()
 * first); logged under the staff member's name.
 *
 * When it is needed: Stripe's test data was deleted, or the clinic paid in
 * test mode and the app has moved to a different Stripe key. AT GO-LIVE THAT
 * IS EVERY TEST-MODE CLINIC: a live key cannot see a single test-mode
 * customer or subscription. Without the reset such a clinic is stuck, because
 * a clinic's Stripe customer is set once and never replaced (setStripeCustomer).
 *
 *   1. The billing sync lock, so no look at Stripe for this clinic is half
 *      way through (lib/db/billing-locks.ts). No row lock yet.
 *   2. Stripe is asked (`checkStripe`, built from lib/stripe.ts by the
 *      caller): is the recorded subscription, or any subscription on the
 *      recorded customer, still alive, or does the customer have a payment
 *      page open? If so, nothing is done.
 *   3. The clinic's row lock, and the ids checked to be the very ones Stripe
 *      was asked about, and no checkout attempt made within the hour (its
 *      page might still be paid). Then, in one transaction: the ids, the waiting and
 *      scheduled plans and the dates are cleared, the status becomes CANCELED
 *      for a clinic that was ever paid for and NONE otherwise, access follows
 *      the state table, and one log entry is written. The plan in force stays
 *      as history; the plans themselves are never edited.
 *
 * Nothing in Stripe is changed by this, and nothing is charged or refunded.
 * The clinic's admin then starts again with the plan picker, which makes a
 * new Stripe customer.
 */
export async function resetVanishedStripeRecord(
  clinicId: string,
  args: { staffName: string; checkStripe: (ids: { customerId: string | null; subscriptionId: string | null }) => Promise<StripeIdsCheck>; now?: Date },
): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
  return prisma.$transaction(async (tx) => {
    await takeNamedBillingLock(tx, BILLING_SYNC_LOCK, clinicId);
    const before = await readBillingFacts(tx, clinicId);
    if (!before.stripeCustomerId && !before.stripeSubscriptionId) return { ok: false, message: "This clinic has no Stripe ids on record, so there is nothing to reset." };

    const verdict = await args.checkStripe({ customerId: before.stripeCustomerId, subscriptionId: before.stripeSubscriptionId });
    if (verdict === "checkout-open") return { ok: false, message: RESET_REFUSED_CHECKOUT };
    if (verdict !== "gone") return { ok: false, message: RESET_REFUSED_LIVE };

    const clinic = await readClinicLocked(tx, clinicId, { id: true, status: true, graceEndsAt: true, staffAccess: true, managedByPulse: true });
    if (!clinic) return { ok: false, message: "That clinic no longer exists." };
    const current = await readBillingFacts(tx, clinicId);
    if (current.stripeCustomerId !== before.stripeCustomerId || current.stripeSubscriptionId !== before.stripeSubscriptionId) {
      return { ok: false, message: "The clinic's billing changed a moment ago. Reload the page and look again." };
    }
    // Our own record of a checkout attempt, checked under the row lock (checkout's own writes take
    // it too): a page made in the last hour may still be paid, even one Stripe did not list a moment
    // ago because it was being made at that very moment.
    if (current.pendingPlanId) {
      const attempt = await tx.billingPlan.findUnique({ where: { id: current.pendingPlanId }, select: { createdAt: true } });
      if (attempt && checkoutMayBeOpen(attempt.createdAt, args.now ?? new Date())) return { ok: false, message: RESET_REFUSED_CHECKOUT };
    }

    const everPaid = current.status === "ACTIVE" || current.status === "PAST_DUE" || current.status === "CANCELED" || current.currentPlanId !== null;
    const status = everPaid ? "CANCELED" : "NONE";
    await tx.clinicBilling.update({
      where: { clinicId },
      data: {
        status,
        stripeCustomerId: null,
        stripeSubscriptionId: null,
        pendingPlanId: null,
        currentPeriodEnd: null,
        cancelAt: null,
        paymentFailedAt: null,
        graceEndsAt: null,
        scheduledPlanId: null,
        scheduledChangeAt: null,
      },
      select: { clinicId: true },
    });

    const access = effectiveAccess({ staffAccess: clinic.staffAccess, managedByPulse: clinic.managedByPulse, billingStatus: status, billingGraceEndsAt: null });
    const words = [
      `Billing reset by ${args.staffName}: Stripe no longer has this clinic's subscription or customer, so the Stripe ids on record were cleared.`,
      "The clinic starts again with the plan picker. Nothing in Stripe was changed and nothing was charged or refunded.",
    ];
    const clinicData: Prisma.ClinicUncheckedUpdateInput = {};
    if (access.status !== clinic.status) {
      clinicData.status = access.status;
      clinicData.statusChangedBy = args.staffName;
      clinicData.statusChangedAt = new Date();
      clinicData.statusReason = words[0].slice(0, 300);
      words.push(`Status is now ${STATUS_WORDS[access.status]}.`);
    }
    if ((access.graceEndsAt?.getTime() ?? null) !== (clinic.graceEndsAt?.getTime() ?? null)) clinicData.graceEndsAt = access.graceEndsAt;
    if (Object.keys(clinicData).length > 0) await tx.clinic.update({ where: { id: clinicId }, data: clinicData, select: { id: true } });
    await tx.clinicNote.create({ data: { clinicId, kind: "STATUS", body: words.join(" "), authorName: args.staffName }, select: { id: true } });
    return { ok: true, message: "Billing reset. The clinic's admin can choose a plan again on their Billing page." };
  }, SYNC_TX_OPTIONS);
}
