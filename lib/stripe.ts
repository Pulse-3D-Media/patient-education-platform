import "server-only";
import Stripe from "stripe";
import { databaseKind } from "../prisma/preflight";
import type { SubscriptionSnapshot } from "./billing-state";
import { chargeLines, type ChargeLine, type PlanCharge } from "./pricing";
import { STRIPE_INVOICE_PREFIX, STRIPE_PORTAL_PREFIX } from "./stripe-pages";

/**
 * The only file that talks to Stripe. SERVER ONLY: it reads the secret key,
 * so nothing that runs in the browser may import it (rule 8 in CLAUDE.md).
 *
 * What the Stripe package ("stripe", Stripe's own library for Node) is used
 * for here:
 *
 *   - checking that a notification really came from Stripe (its signature,
 *     worked out over the exact bytes Stripe sent);
 *   - asking Stripe where one subscription stands right now;
 *   - checkout: making the clinic's one Stripe customer, and making, finding
 *     and closing the Stripe-hosted payment pages;
 *   - plan changes: previewing and making an upgrade, scheduling a change
 *     for the next renewal, cancelling either, and opening Stripe's own
 *     billing page for cards, invoices and cancelling (the bottom of this
 *     file).
 *
 * TEST MODE ONLY. Until launch the app refuses a live key outright: a key
 * that does not start with "sk_test_" (or "rk_test_", a restricted test key)
 * is treated as missing configuration. Going live is a deliberate change to
 * this file, made in its own reviewed step, not a value someone pastes into
 * Vercel.
 *
 * Two environment variables, both in .env and in Vercel, never in code:
 *
 *   STRIPE_SECRET_KEY       the test secret key
 *   STRIPE_WEBHOOK_SECRET   the signing secret of the webhook endpoint
 *                           (whsec_...), or the one `stripe listen` prints
 */

/** Thrown when Stripe is not set up (or is set up with a live key). The message never contains a key. */
export class StripeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StripeConfigError";
  }
}

/** Is this a key the app will use? Test keys only. */
export function isTestSecretKey(key: string | undefined): key is string {
  return typeof key === "string" && (key.startsWith("sk_test_") || key.startsWith("rk_test_"));
}

/**
 * The Stripe API version every request is made with, pinned on purpose (audit
 * finding E6, 2026-11-16). It is the version the installed "stripe" package
 * was built for (node_modules/stripe/cjs/apiVersion.js, stripe 22.6.2).
 *
 * Why pin it: what Stripe does with a request (how a schedule is billed, what
 * a subscription object looks like) follows the API version. Two settings in
 * this file were found by testing against Stripe and must stay
 * (`billing_cycle_anchor: "phase_start"` and `proration_behavior: "none"` on
 * the schedule); a routine package update must not quietly move the version
 * under them. lib/stripe.test.ts fails when this pin is removed, and when the
 * package is updated to a version built for a different API version, so the
 * change is made on purpose and the plan-change checks against Stripe test
 * mode are run again.
 */
export const STRIPE_API_VERSION = "2026-08-26.dahlia" as const;

let client: Stripe | null = null;

/** The Stripe client, made on first use. Throws a StripeConfigError when the key is missing or is not a test key. */
export function getStripe(): Stripe {
  if (client) return client;
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new StripeConfigError("STRIPE_SECRET_KEY is not set.");
  if (!isTestSecretKey(key)) throw new StripeConfigError("STRIPE_SECRET_KEY is not a test key. This app only runs Stripe in test mode.");
  client = new Stripe(key, {
    apiVersion: STRIPE_API_VERSION,
    // Bounded, because billing waits on the answer while it holds its named
    // lock for the clinic (see reconcileSubscription in lib/db/billing.ts; no
    // row lock is held across a Stripe call): a slow Stripe must fail the
    // attempt, not hang it. Stripe sends the notification again.
    timeout: 8000,
    maxNetworkRetries: 1,
  });
  return client;
}

/** The webhook signing secret. Throws a StripeConfigError when it is missing. */
export function getWebhookSecret(): string {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !secret.startsWith("whsec_")) throw new StripeConfigError("STRIPE_WEBHOOK_SECRET is not set.");
  return secret;
}

/**
 * Check a notification's signature against the exact text Stripe sent and
 * return the event. Throws when the signature is wrong, missing, or older
 * than Stripe's five-minute tolerance. No network call: this is arithmetic
 * on the body and the secret, so it works without a secret KEY, which is
 * why it builds its own bare client rather than calling getStripe().
 */
export function verifyWebhook(rawBody: string, signatureHeader: string | null, secret: string): Stripe.Event {
  if (!signatureHeader) throw new Error("No Stripe-Signature header.");
  return verifier().webhooks.constructEvent(rawBody, signatureHeader, secret);
}

let bare: Stripe | null = null;
function verifier(): Stripe {
  // The key given here is never sent anywhere: constructEvent makes no request.
  bare ??= new Stripe("sk_test_signature_check_only");
  return bare;
}

/** The customer and subscription a notification is about. Nothing else from its body is ever used. */
export type EventRefs = { customerId: string | null; subscriptionId: string | null };

/** The kinds of notification the app acts on. Every other kind is answered and dropped without being stored. */
export const HANDLED_EVENT_TYPES = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  // An upgrade that was waiting for its payment: paid, or given up on.
  "customer.subscription.pending_update_applied",
  "customer.subscription.pending_update_expired",
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.payment_action_required",
  "invoice.voided",
  // A change scheduled for the next renewal: made, replaced, cancelled, or finished.
  "subscription_schedule.created",
  "subscription_schedule.updated",
  "subscription_schedule.released",
  "subscription_schedule.canceled",
  "subscription_schedule.completed",
] as const;

export function isHandledEventType(type: string): boolean {
  return (HANDLED_EVENT_TYPES as readonly string[]).includes(type);
}

/** "cus_123" from either an id or an expanded object. */
function idOf(value: unknown): string | null {
  if (typeof value === "string") return value || null;
  if (value && typeof value === "object" && "id" in value && typeof (value as { id: unknown }).id === "string") {
    return (value as { id: string }).id;
  }
  return null;
}

/**
 * Pull the customer id and the subscription id out of a notification, and
 * nothing else. Works on the object's plain shape rather than Stripe's
 * types, because the shape of a notification follows the API version set on
 * the webhook endpoint, which may be older or newer than this library: an
 * invoice names its subscription at `parent.subscription_details.subscription`
 * since the 2025 "basil" versions and at `subscription` before them.
 */
export function eventRefs(event: { type: string; data: { object: unknown } }): EventRefs {
  const object = (event.data.object ?? {}) as Record<string, unknown>;
  const customerId = idOf(object.customer);

  if (event.type.startsWith("customer.subscription.")) {
    return { customerId, subscriptionId: idOf(object.id) };
  }
  if (event.type.startsWith("invoice.")) {
    const parent = object.parent as { subscription_details?: { subscription?: unknown } | null } | null | undefined;
    const subscriptionId = idOf(parent?.subscription_details?.subscription) ?? idOf(object.subscription);
    return { customerId, subscriptionId };
  }
  if (event.type.startsWith("checkout.session.")) {
    return { customerId, subscriptionId: idOf(object.subscription) };
  }
  if (event.type.startsWith("subscription_schedule.")) {
    // A schedule that has let go of its subscription names it under released_subscription.
    return { customerId, subscriptionId: idOf(object.subscription) ?? idOf(object.released_subscription) };
  }
  return { customerId, subscriptionId: null };
}

/** The key checkout puts on the subscription's own metadata to say which accepted plan it is for. */
export const PLAN_METADATA_KEY = "billingPlanId";

function fromUnix(seconds: number | null | undefined): Date | null {
  return typeof seconds === "number" && Number.isFinite(seconds) ? new Date(seconds * 1000) : null;
}

/** The accepted plan's id from a piece of metadata this server wrote, or null. */
function planIdIn(metadata: Record<string, string> | null | undefined): string | null {
  const planId = metadata?.[PLAN_METADATA_KEY];
  return typeof planId === "string" && planId ? planId : null;
}

/** The product id of a subscription line's price, whether Stripe gave the product as an id or expanded it. */
function productOf(price: { product?: string | { id: string } | null } | null | undefined): string | null {
  const product = price?.product;
  if (!product) return null;
  return typeof product === "string" ? product : product.id;
}

/**
 * The plan id carried by a subscription's lines. A plan priced the seat price shape way has two lines (the plan, and the
 * extra seats), and both prices made for a plan change carry the plan's id, so the first line with a mark is the answer.
 * Prices a first checkout made carry none.
 */
function planIdOnLines(items: { price?: { metadata?: Record<string, string> | null } | null }[] | null | undefined): string | null {
  for (const item of items ?? []) {
    const planId = planIdIn(item.price?.metadata);
    if (planId) return planId;
  }
  return null;
}

/**
 * The change a subscription's schedule will make at the next renewal: the
 * first phase that starts when the current one ends. Null when there is no
 * schedule, or the schedule has nothing left to change (its last phase is
 * the one running now).
 */
function nextPhaseOf(schedule: Stripe.SubscriptionSchedule | string | null | undefined): { planId: string | null; at: Date } | null {
  if (!schedule || typeof schedule === "string") return null;
  if (schedule.status !== "active" && schedule.status !== "not_started") return null;
  const currentEnd = schedule.current_phase?.end_date;
  if (typeof currentEnd !== "number") return null;
  const next = schedule.phases.find((phase) => phase.start_date >= currentEnd);
  const at = fromUnix(next?.start_date);
  if (!next || !at) return null;
  return { planId: planIdIn(next.metadata), at };
}

/**
 * Reduce a subscription, as Stripe returns it with its latest invoice
 * expanded, to the few facts the rules read. Pure, so the tests feed it
 * made-up subscriptions.
 */
export function snapshotFromSubscription(subscription: Stripe.Subscription): SubscriptionSnapshot | null {
  const customerId = idOf(subscription.customer);
  if (!customerId) return null;

  const invoice = subscription.latest_invoice;
  const latestInvoicePaid = typeof invoice === "object" && invoice !== null && invoice.status === "paid";

  // The period now lives on the subscription's items. With one price there is
  // one item; with several, the earliest end is the honest one.
  const ends = (subscription.items?.data ?? []).map((item) => item.current_period_end).filter((end) => typeof end === "number");
  const currentPeriodEnd = ends.length > 0 ? fromUnix(Math.min(...ends)) : null;

  const cancelAt = fromUnix(subscription.cancel_at) ?? (subscription.cancel_at_period_end ? currentPeriodEnd : null);

  // Plan changes. A price made for a plan change carries that plan's id; the
  // price a first checkout made carries none, so itemPlanId is null until a
  // subscription has been through a change. A two-line plan has the mark on both lines.
  const nextPhase = nextPhaseOf(subscription.schedule);

  return {
    subscriptionId: subscription.id,
    customerId,
    status: subscription.status,
    latestInvoicePaid,
    currentPeriodEnd,
    cancelAt,
    planId: planIdIn(subscription.metadata),
    itemPlanId: planIdOnLines(subscription.items?.data),
    pendingPlanId: planIdOnLines(subscription.pending_update?.subscription_items),
    scheduledPlanId: nextPhase?.planId ?? null,
    scheduledAt: nextPhase?.planId ? nextPhase.at : null,
  };
}

/** How the database layer asks for a subscription's current state. A parameter there, so tests hand in a stand-in. */
export type FetchSubscription = (subscriptionId: string) => Promise<SubscriptionSnapshot | null>;

/** Has this subscription ever had a paid invoice? One question to Stripe, stopping at the first it finds. */
async function subscriptionHasPaidInvoice(subscriptionId: string): Promise<boolean> {
  const paid = await getStripe().invoices.list({ subscription: subscriptionId, status: "paid", limit: 1 });
  return paid.data.length > 0;
}

/**
 * A failing subscription's latest invoice is the one that failed, so it cannot
 * say whether any earlier one was paid: for past_due and unpaid, Stripe is
 * asked. No other status needs the extra call. If Stripe cannot answer this
 * throws, like the fetch itself, and the attempt is tried again later.
 */
export async function addPaidEvidence(snapshot: SubscriptionSnapshot, hasPaidInvoice: (subscriptionId: string) => Promise<boolean>): Promise<SubscriptionSnapshot> {
  if (snapshot.status !== "past_due" && snapshot.status !== "unpaid") return snapshot;
  return { ...snapshot, everPaid: await hasPaidInvoice(snapshot.subscriptionId) };
}

/**
 * Where one subscription stands in Stripe right now. Null when Stripe has
 * no such subscription (or it is a live-mode one, which a test key cannot
 * see). Any other failure throws, and the attempt is tried again later.
 */
export const fetchSubscriptionSnapshot: FetchSubscription = async (subscriptionId) => {
  try {
    const subscription = await getStripe().subscriptions.retrieve(subscriptionId, { expand: ["latest_invoice", "schedule"] });
    if (subscription.livemode) return null;
    const snapshot = snapshotFromSubscription(subscription);
    return snapshot && addPaidEvidence(snapshot, subscriptionHasPaidInvoice);
  } catch (error) {
    if (error instanceof Stripe.errors.StripeInvalidRequestError && error.code === "resource_missing") return null;
    throw error;
  }
};

// ---------------------------------------------------------------------------
// Checkout
// ---------------------------------------------------------------------------

/**
 * Is self-serve checkout open on this deployment?
 *
 * While the app runs Stripe in TEST MODE ONLY, a "purchase" is paid for with
 * Stripe's public test card, which anybody can type. If that were offered on
 * the production site, anyone could sign up and open a clinic for nothing.
 * So test-mode checkout needs three things, all of them:
 *
 *   1. BILLING_CHECKOUT is set to exactly "test" (it is off unless someone
 *      turns it on, for a preview or on their own computer);
 *   2. the Stripe key is a test key;
 *   3. this is NOT Vercel's production deployment, whatever (1) says. Vercel
 *      sets VERCEL_ENV itself; a value pasted into the Production settings
 *      by mistake cannot open checkout there.
 *   4. the database is NOT the production one. A computer running the app
 *      against the production database (through .env.release, say) plus a test key
 *      and the switch would otherwise sell test-card plans against real
 *      clinics. The database is compared with PRODUCTION_DATABASE_HOST the way
 *      the operator scripts compare it (databaseKind() in prisma/preflight.ts),
 *      and it fails closed: on a computer, a database that cannot be told
 *      apart from production (the line missing or unreadable) keeps checkout
 *      shut. A Vercel preview is the one place that cannot compare, because
 *      PRODUCTION_DATABASE_HOST is not one of Vercel's settings; there the
 *      Preview settings point at the testing database, so a preview stays
 *      open unless the host is set and matches.
 *
 * Opening checkout to real customers is part of going live: a deliberate,
 * reviewed change to this function, together with the live keys.
 */
export function checkoutIsOpen(env: Record<string, string | undefined> = process.env): boolean {
  if (env.BILLING_CHECKOUT !== "test") return false;
  if (!isTestSecretKey(env.STRIPE_SECRET_KEY)) return false;
  if (env.VERCEL_ENV === "production") return false;
  const database = databaseKind(env);
  if (database === "production") return false;
  if (database === "unknown" && env.VERCEL_ENV !== "preview") return false;
  return true;
}

/** The one product every plan is sold as. Made once in Stripe, under this fixed id, the first time it is needed. */
export const PRODUCT_ID = "p3d_patient_education_library";
const PRODUCT_NAME = "Pulse 3D Patient Education Library";
/**
 * The product the extra-seat line of a seat price shape plan is sold as (pricing part 2). Its own product, so the line can
 * be told apart from the plan line on any subscription, including one a first checkout made, whose prices carry no marks.
 * Made once in Stripe, under this fixed id, the first time it is needed.
 */
export const EXTRA_SEAT_PRODUCT_ID = "p3d_patient_education_extra_seats";
const EXTRA_SEAT_PRODUCT_NAME = "Pulse 3D extra seats";

/** What one line of a subscription is for, from its product. */
export function lineKindOf(price: { product?: string | { id: string } | null } | null | undefined): ChargeLine["kind"] {
  return productOf(price) === EXTRA_SEAT_PRODUCT_ID ? "extra" : "plan";
}

const productFor = (kind: ChargeLine["kind"]) => (kind === "extra" ? EXTRA_SEAT_PRODUCT_ID : PRODUCT_ID);

/** The key on a Stripe customer and on a checkout page that says which clinic it is for. Written by this server, never read from a browser. */
export const CLINIC_METADATA_KEY = "clinicId";

/** What the checkout flow needs to know about one Stripe-hosted payment page. */
export type CheckoutSessionInfo = {
  id: string;
  /** Where to send the admin. Null once the page is no longer payable. */
  url: string | null;
  /** Stripe's word: open, complete or expired. */
  status: string;
  /** The accepted plan this page is for (metadata this server wrote when it made the page). */
  planId: string | null;
  /**
   * True for a card form drawn inside our own sign-up page (Stripe's "embedded_page" mode), false for
   * Stripe's own hosted page. The two are never swapped for each other: each flow only reuses its own kind.
   */
  embedded: boolean;
  /**
   * For an embedded card form only: the one-time value Stripe's script in the browser needs to draw the
   * form for this page. Meant for the browser by Stripe's design (it can only show and pay this one page),
   * but never written to a log, the database or the address bar. Null for a hosted page.
   */
  clientSecret: string | null;
};

/** What a payment page is made from. Every amount comes from an accepted BillingPlan row, never from a form. */
export type CheckoutSessionArgs = {
  customerId: string;
  clinicId: string;
  planId: string;
  /**
   * What ONE seat costs for ONE interval, in cents: a month's price for MONTH, the whole year's price for YEAR. On the seat
   * price shape, what the FIRST seat costs.
   */
  perSeatCents: number;
  /** The seat price shape: what each seat after the first costs for the interval. Null or left out on the old shape. */
  extraSeatCents?: number | null;
  seats: number;
  interval: "MONTH" | "YEAR";
  /** One line for the invoice: what the plan includes. */
  description: string;
  /** A trusted origin (lib/trusted-origin.ts), such as https://example.vercel.app. */
  origin: string;
  expiresAt: Date;
  /** Which page Stripe sends the person back to: Billing (left out) or the sign-up steps. Changes nothing about what is charged. */
  flow?: CheckoutFlow;
};

/**
 * Where a payment page was started from, and what kind it is:
 *
 *   billing       the Billing page; Stripe's own hosted page, by redirect
 *   signup        the sign-up payment step; Stripe's hosted page, by redirect (used only when the card
 *                 form cannot be drawn, because the publishable key is missing; see app/onboarding/payment)
 *   signup-card   the sign-up payment step; Stripe's card form drawn INSIDE our page (Evan, 2026-11-20).
 *                 The card is typed into Stripe's own frame and goes straight to Stripe, never to us.
 *
 * What is charged is identical for all three: only where the form is drawn and where the person is sent
 * afterwards differ.
 */
export type CheckoutFlow = "billing" | "signup" | "signup-card";

/**
 * Where Stripe sends the person back to, after paying (success) or after
 * leaving its page without paying (cancel). Neither address proves or grants
 * anything: the return pages only read the clinic's billing record.
 *
 * The card form inside our page has no "cancel": the person never leaves our page. It has one return
 * address, used only if a payment method ever needs a trip to the bank's own page; for a card Stripe
 * calls our page back instead (redirect_on_completion "if_required", see checkoutSessionParams).
 */
export function checkoutReturnUrls(origin: string, flow: CheckoutFlow = "billing"): { success: string; cancel: string | null } {
  if (flow === "signup-card") return { success: `${origin}/onboarding/done`, cancel: null };
  if (flow === "signup") return { success: `${origin}/onboarding/done`, cancel: `${origin}/onboarding/payment?stopped=1` };
  return { success: `${origin}/admin/billing/return`, cancel: `${origin}/admin/billing?checkout=cancelled` };
}

/**
 * The idempotency key a payment page is made with. Built from the accepted plan's id, so a double click
 * gets the same page. A page started from the sign-up steps has different return addresses (and the card
 * form is a different kind of page), and Stripe refuses a repeated key whose request differs, so each
 * key says which it is; Billing's key is unchanged.
 */
export function checkoutIdempotencyKey(planId: string, flow: CheckoutFlow = "billing"): string {
  if (flow === "signup-card") return `p3d:checkout:${planId}:signup-card`;
  return flow === "signup" ? `p3d:checkout:${planId}:signup` : `p3d:checkout:${planId}`;
}

/**
 * The exact request a payment page is made with. Pure, so the tests read
 * the amounts straight off it.
 *
 *   - The lines are chargeLines() in lib/pricing.ts. On the old shape, one
 *     line: the per-seat amount for the interval as the unit price, and the
 *     seats as the quantity. On the seat price shape, the plan line (the
 *     first-seat amount, quantity 1) and, from two seats up, the extra-seat
 *     line (its own product, the extra-seat amount, the seats after the first).
 *     Stripe multiplies and adds exactly as the pricing engine does, so the
 *     totals agree to the cent.
 *   - A yearly plan is a YEARLY price of the whole year's amount. It is never
 *     the monthly amount with "year" written on it.
 *   - The quantity cannot be changed on Stripe's page, no promotion codes, no
 *     trial. The payment method type asked for is "card" and nothing else, so
 *     no bank debit that settles days later is requested. Stripe's page can
 *     still offer the card wallets and Link (including Link's bank option)
 *     that are switched on in the Stripe ACCOUNT's own settings: seen on the
 *     real test-mode page. That is a Stripe setting, not something this
 *     request controls. Whatever is used, nothing opens until the
 *     subscription's invoice is PAID (lib/billing-state.ts).
 *   - The plan id goes on the SUBSCRIPTION's own metadata. That is the only
 *     place the webhook looks (lib/billing-state.ts): metadata on the page
 *     itself does not travel to subscription notifications.
 *   - No tax is collected or calculated. That is a decision still to be made
 *     before live payments, not one to slip in here.
 *   - The card form inside our sign-up page ("signup-card") is the same request
 *     with Stripe's "embedded_page" mode: Stripe answers with a one-time value
 *     for the browser instead of an address, and the form is drawn in Stripe's
 *     own frame on our page. "redirect_on_completion: if_required" means a card
 *     payment ends on our page (Stripe tells the page it is finished) and only a
 *     method that needs the bank's own page would use the return address.
 */
export function checkoutSessionParams(args: CheckoutSessionArgs): Stripe.Checkout.SessionCreateParams {
  const metadata = { [PLAN_METADATA_KEY]: args.planId, [CLINIC_METADATA_KEY]: args.clinicId };
  const returns = checkoutReturnUrls(args.origin, args.flow);
  const where: Partial<Stripe.Checkout.SessionCreateParams> =
    args.flow === "signup-card"
      ? { ui_mode: "embedded_page", return_url: returns.success, redirect_on_completion: "if_required" }
      : { success_url: returns.success, cancel_url: returns.cancel ?? undefined };
  return {
    mode: "subscription",
    customer: args.customerId,
    client_reference_id: args.clinicId,
    payment_method_types: ["card"],
    line_items: chargeLines({ perSeatCents: args.perSeatCents, extraSeatCents: args.extraSeatCents ?? null, seats: args.seats }).map((line) => ({
      quantity: line.quantity,
      price_data: {
        currency: "usd",
        product: productFor(line.kind),
        unit_amount: line.unitCents,
        recurring: { interval: args.interval === "YEAR" ? "year" : "month", interval_count: 1 },
      },
    })),
    subscription_data: { metadata, description: args.description.slice(0, 480) },
    metadata,
    ...where,
    expires_at: Math.floor(args.expiresAt.getTime() / 1000),
  };
}

function sessionInfo(session: Stripe.Checkout.Session): CheckoutSessionInfo {
  const planId = session.metadata?.[PLAN_METADATA_KEY];
  const embedded = session.ui_mode === "embedded_page";
  return {
    id: session.id,
    url: session.url ?? null,
    status: session.status ?? "",
    planId: typeof planId === "string" && planId ? planId : null,
    embedded,
    clientSecret: embedded ? (session.client_secret ?? null) : null,
  };
}

function isStripeRequestError(error: unknown, code?: string): boolean {
  return error instanceof Stripe.errors.StripeInvalidRequestError && (code === undefined || error.code === code);
}

let productReady = false;

/** Make sure one product exists. Asked for by its fixed id, so two first checkouts at the same moment end with one product. */
async function ensureOneProduct(id: string, name: string): Promise<void> {
  const stripe = getStripe();
  try {
    await stripe.products.retrieve(id);
  } catch (error) {
    if (!isStripeRequestError(error, "resource_missing")) throw error;
    try {
      await stripe.products.create({ id, name });
    } catch (createError) {
      if (!isStripeRequestError(createError, "resource_already_exists")) throw createError;
    }
  }
}

/** Make sure both products exist: the plan, and the extra seats. */
async function ensureProduct(): Promise<void> {
  if (productReady) return;
  await ensureOneProduct(PRODUCT_ID, PRODUCT_NAME);
  await ensureOneProduct(EXTRA_SEAT_PRODUCT_ID, EXTRA_SEAT_PRODUCT_NAME);
  productReady = true;
}

/**
 * Everything checkout asks of Stripe. A plain object of functions so the
 * checkout flow (lib/checkout.ts) takes it as a parameter and the tests
 * hand in a stand-in, the same way reconcileSubscription takes its fetch.
 */
export type CheckoutGateway = {
  /** Make the clinic's Stripe customer and return its id. Asking twice for the same clinic gives the same customer. */
  createCustomer(args: { clinicId: string; clinicName: string }): Promise<string>;
  /** The payment pages of this customer that can still be paid. */
  listOpenSessions(customerId: string): Promise<CheckoutSessionInfo[]>;
  /** Close a payment page so it can never be paid. Closing one that is already closed is not an error. */
  expireSession(sessionId: string): Promise<void>;
  /** Make the payment page for one accepted plan. Asking twice for the same plan gives the same page. */
  createSession(args: CheckoutSessionArgs): Promise<CheckoutSessionInfo>;
  /** One payment page as it stands now, or null when Stripe has none by that id. */
  getSession(sessionId: string): Promise<CheckoutSessionInfo | null>;
  /** This customer's subscriptions, newest first: which plan each carries and where Stripe says it stands. */
  listSubscriptions(customerId: string): Promise<{ id: string; planId: string | null; status: string }[]>;
};

/**
 * The real gateway. Two of its calls carry an idempotency key, which is
 * Stripe's own guard against doing the same thing twice: a second request
 * with the same key gets the first one's answer instead of a second
 * customer or a second payment page. The keys are built from our own ids
 * (the clinic, the accepted plan), so a double click, a retry after a lost
 * connection and a second browser tab all arrive with the same key.
 */
export const stripeGateway: CheckoutGateway = {
  async createCustomer({ clinicId, clinicName }) {
    const customer = await getStripe().customers.create(
      { name: clinicName.slice(0, 200), metadata: { [CLINIC_METADATA_KEY]: clinicId } },
      { idempotencyKey: `p3d:customer:${clinicId}` },
    );
    return customer.id;
  },

  async listOpenSessions(customerId) {
    let page: Stripe.ApiList<Stripe.Checkout.Session>;
    try {
      page = await getStripe().checkout.sessions.list({ customer: customerId, status: "open", limit: 20 });
    } catch (error) {
      // A customer Stripe no longer has has no payment pages open (as in listSubscriptions below).
      if (isStripeRequestError(error, "resource_missing")) return [];
      throw error;
    }
    return page.data.filter((session) => !session.livemode).map(sessionInfo);
  },

  async expireSession(sessionId) {
    try {
      await getStripe().checkout.sessions.expire(sessionId);
    } catch (error) {
      // Already paid, already expired, or gone: either way it is not open, which is all that was wanted.
      if (!isStripeRequestError(error)) throw error;
    }
  },

  async createSession(args) {
    await ensureProduct();
    const session = await getStripe().checkout.sessions.create(checkoutSessionParams(args), { idempotencyKey: checkoutIdempotencyKey(args.planId, args.flow) });
    if (session.livemode) throw new StripeConfigError("Stripe made a live-mode checkout page. This app only runs Stripe in test mode.");
    return sessionInfo(session);
  },

  async getSession(sessionId) {
    try {
      const session = await getStripe().checkout.sessions.retrieve(sessionId);
      return session.livemode ? null : sessionInfo(session);
    } catch (error) {
      if (isStripeRequestError(error, "resource_missing")) return null;
      throw error;
    }
  },

  async listSubscriptions(customerId) {
    let page: Stripe.ApiList<Stripe.Subscription>;
    try {
      page = await getStripe().subscriptions.list({ customer: customerId, status: "all", limit: 20 });
    } catch (error) {
      // A customer Stripe no longer has (test data deleted, or a key that cannot see it) has no
      // subscriptions; it is not an error to retry for ever (audit finding E3).
      if (error instanceof Stripe.errors.StripeInvalidRequestError && error.code === "resource_missing") return [];
      throw error;
    }
    return page.data
      .filter((subscription) => !subscription.livemode)
      .map((subscription) => {
        const planId = subscription.metadata?.[PLAN_METADATA_KEY];
        return { id: subscription.id, planId: typeof planId === "string" && planId ? planId : null, status: subscription.status };
      });
  },
};

/**
 * For the staff reset (resetVanishedStripeRecord in lib/db/billing.ts): does
 * Stripe still have a live subscription for these ids? "live" when the
 * recorded subscription, or any subscription on the recorded customer, has
 * neither ended nor expired; "checkout-open" when the customer has a payment
 * page that can still be paid (clearing the customer would strand that
 * payment); "gone" otherwise. Any failure to ask throws, so the reset never
 * goes ahead on a guess.
 */
export async function checkStripeIds(
  ids: { customerId: string | null; subscriptionId: string | null },
  deps: {
    fetchSubscription: FetchSubscription;
    listSubscriptions: CheckoutGateway["listSubscriptions"];
    listOpenSessions: CheckoutGateway["listOpenSessions"];
  } = {
    fetchSubscription: fetchSubscriptionSnapshot,
    listSubscriptions: (customerId) => stripeGateway.listSubscriptions(customerId),
    listOpenSessions: (customerId) => stripeGateway.listOpenSessions(customerId),
  },
): Promise<"live" | "checkout-open" | "gone"> {
  const alive = (status: string) => status !== "canceled" && status !== "incomplete_expired";
  if (ids.subscriptionId) {
    const snapshot = await deps.fetchSubscription(ids.subscriptionId);
    if (snapshot && alive(snapshot.status)) return "live";
  }
  if (ids.customerId) {
    const subscriptions = await deps.listSubscriptions(ids.customerId);
    if (subscriptions.some((subscription) => alive(subscription.status))) return "live";
    if ((await deps.listOpenSessions(ids.customerId)).length > 0) return "checkout-open";
  }
  return "gone";
}

// ---------------------------------------------------------------------------
// Plan changes, and Stripe's own billing page
// ---------------------------------------------------------------------------

export { STRIPE_INVOICE_PREFIX, STRIPE_PORTAL_PREFIX };

/** An invoice Stripe is still waiting to be paid for. */
export type OpenInvoice = {
  id: string;
  /** Stripe's own page for paying it, or null when Stripe gave none. */
  payUrl: string | null;
  dueCents: number;
};

/**
 * One subscription as a plan change needs to see it, read from Stripe at
 * the moment of asking. Never stored: the next request asks again.
 */
export type SubscriptionState = {
  subscriptionId: string;
  customerId: string;
  /** Stripe's own word: active, past_due, canceled and so on. */
  status: string;
  /** The plan line on the subscription. Its id CHANGES when a scheduled change takes effect, so it is never kept. */
  itemId: string;
  quantity: number;
  /** The extra-seat line of a seat price shape plan with more than one seat, or null when there is none. Never kept either. */
  extraItem: { id: string; quantity: number } | null;
  /**
   * True when the subscription has lines this app did not put there: more than two, or two plan lines, or two
   * extra-seat lines (someone added one in Stripe's dashboard, say). A plan change only rewrites the lines it knows, so
   * it refuses such a subscription instead of leaving the stray line billing unnoticed (stateProblem in lib/plan-changes.ts).
   */
  oddLines: boolean;
  /**
   * The accepted plan the subscription is on: the plan its price was made
   * for, or, for a subscription that has never been changed, the plan
   * checkout wrote on the subscription itself.
   */
  planId: string | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  cancelAt: Date | null;
  /** An upgrade Stripe is holding back until its invoice is paid. */
  pending: { planId: string | null } | null;
  /** The schedule attached to the subscription, when there is one. `next` is the change it will make at the next renewal, if any. */
  schedule: { id: string; next: { planId: string | null; at: Date } | null } | null;
  /** The latest invoice, when it is still unpaid: a failed renewal, or an upgrade waiting for its payment. */
  openInvoice: OpenInvoice | null;
};

/** The Stripe prices made for one accepted plan: the plan line's, and the extra-seat line's when the plan has one. */
export type PlanPrices = { planPriceId: string; extraPriceId: string | null };

/**
 * The lines a subscription is moved to, against the lines it has now (`state`): the plan line keeps its id and takes the
 * new price and quantity; an extra-seat line the subscription has is changed in place, or deleted when the new plan has
 * none; one it lacks is added. Pure, so the tests read the exact request. `price` is a price id, or the price written out
 * (for a preview, which makes nothing).
 */
export function subscriptionItemsFor<P>(
  state: Pick<SubscriptionState, "itemId" | "extraItem">,
  lines: { kind: ChargeLine["kind"]; quantity: number; price: P }[],
): ({ id?: string; quantity?: number; deleted?: true } & ({ price: P } | { deleted: true }))[] {
  const plan = lines.find((line) => line.kind === "plan");
  const extra = lines.find((line) => line.kind === "extra");
  if (!plan) throw new Error("A plan always has a plan line.");
  // Only an upgrade that starts now and its preview send items, and such an upgrade only ever ADDS (lib/plan-change.ts):
  // the same pricing version, the same interval, never fewer seats. So a subscription with an extra-seat line always
  // keeps one, and taking the line away happens only at a renewal, through a schedule (scheduleChange), never here.
  // A plan with no extra line meeting a subscription that has one means something is wrong, so it stops rather than
  // deleting a line it was not asked about.
  if (!extra && state.extraItem) throw new Error("An upgrade never removes the extra-seat line; that happens at a renewal.");
  const items: ({ id?: string; quantity?: number; deleted?: true } & ({ price: P } | { deleted: true }))[] = [{ id: state.itemId, price: plan.price, quantity: plan.quantity }];
  if (extra) items.push(state.extraItem ? { id: state.extraItem.id, price: extra.price, quantity: extra.quantity } : { price: extra.price, quantity: extra.quantity });
  return items;
}

/** Everything a plan change asks of Stripe. A plain object of functions, so the flow (lib/plan-changes.ts) takes it as a parameter and the tests hand in a stand-in. */
export type PlanGateway = {
  /** The subscription as it stands now, or null when Stripe has none by that id. */
  getState(subscriptionId: string): Promise<SubscriptionState | null>;
  /**
   * The Stripe prices for one accepted plan, made once: asking twice for the same plan gives the same prices. The
   * extra-seat price is made only for a seat price shape plan with more than one seat.
   */
  ensurePrice(args: { planId: string; charge: PlanCharge; interval: "MONTH" | "YEAR" }): Promise<PlanPrices>;
  /** What Stripe would charge today for moving to these lines at this exact moment. Changes nothing. */
  previewUpgrade(args: { state: SubscriptionState; charge: PlanCharge; interval: "MONTH" | "YEAR"; at: Date }): Promise<{ dueNowCents: number }>;
  /**
   * Move the subscription to this plan's price and seats now, charging the
   * difference for the rest of the period. `applied` is false when the
   * payment did not go through: Stripe then holds the change back, the
   * subscription stays exactly as it was, and the unpaid invoice can be paid
   * on Stripe's page (or voided, which drops the change).
   */
  applyUpgrade(args: { state: SubscriptionState; planId: string; prices: PlanPrices; charge: PlanCharge; at: Date }): Promise<{ applied: boolean }>;
  /** Set (or replace) the change made at the next renewal. Nothing is charged and nothing changes until then. Returns that date. */
  scheduleChange(args: { state: SubscriptionState; planId: string; prices: PlanPrices; charge: PlanCharge; interval: "MONTH" | "YEAR" }): Promise<{ at: Date }>;
  /** Let a schedule go. The subscription carries on exactly as it is now, with no change waiting. */
  releaseSchedule(scheduleId: string): Promise<void>;
  /** Void an unpaid invoice. For an upgrade waiting on its payment, this is what drops the upgrade. */
  /**
   * Void an unpaid invoice. True when Stripe voided it; false when Stripe would not, because it was already paid,
   * already void or gone (audit M10: the caller then looks again rather than assuming nothing was charged).
   */
  voidInvoice(invoiceId: string): Promise<boolean>;
  /** A visit to Stripe's own billing page for this customer: card, invoices, cancelling. Returns its address. */
  createPortalSession(args: { customerId: string; returnUrl: string }): Promise<string>;
};

const unix = (date: Date) => Math.floor(date.getTime() / 1000);

/** A plan's lines, each with the Stripe price made for it (ensurePrice). */
function linesWithPrices(charge: PlanCharge, prices: PlanPrices): { kind: ChargeLine["kind"]; quantity: number; price: string }[] {
  return chargeLines(charge).map((line) => {
    const price = line.kind === "extra" ? prices.extraPriceId : prices.planPriceId;
    if (!price) throw new Error("A plan with extra seats needs its extra-seat price.");
    return { kind: line.kind, quantity: line.quantity, price };
  });
}
const stripeInterval = (interval: "MONTH" | "YEAR") => (interval === "YEAR" ? "year" : "month");

/** Reduce a subscription (with its latest invoice and its schedule expanded) to what a plan change reads. Pure. */
export function stateFromSubscription(subscription: Stripe.Subscription): SubscriptionState | null {
  const customerId = idOf(subscription.customer);
  // The plan line, and the extra-seat line of a seat price shape plan (told apart by product, see EXTRA_SEAT_PRODUCT_ID).
  const lines = subscription.items?.data ?? [];
  const item = lines.find((line) => lineKindOf(line.price) === "plan");
  const extra = lines.find((line) => lineKindOf(line.price) === "extra");
  if (!customerId || !item) return null;
  const planLines = lines.filter((line) => lineKindOf(line.price) === "plan").length;
  const oddLines = lines.length > 2 || planLines > 1 || lines.length - planLines > 1;

  const invoice = typeof subscription.latest_invoice === "object" ? subscription.latest_invoice : null;
  const openInvoice: OpenInvoice | null =
    invoice && invoice.status === "open" && invoice.id
      ? {
          id: invoice.id,
          payUrl: invoice.hosted_invoice_url && invoice.hosted_invoice_url.startsWith(STRIPE_INVOICE_PREFIX) ? invoice.hosted_invoice_url : null,
          dueCents: invoice.amount_due,
        }
      : null;

  const schedule = typeof subscription.schedule === "object" && subscription.schedule !== null ? subscription.schedule : null;
  const scheduleId = idOf(subscription.schedule);

  return {
    subscriptionId: subscription.id,
    customerId,
    status: subscription.status,
    itemId: item.id,
    quantity: item.quantity ?? 1,
    extraItem: extra ? { id: extra.id, quantity: extra.quantity ?? 0 } : null,
    oddLines,
    planId: planIdOnLines(lines) ?? planIdIn(subscription.metadata),
    periodStart: fromUnix(item.current_period_start),
    periodEnd: fromUnix(item.current_period_end),
    cancelAt: fromUnix(subscription.cancel_at) ?? (subscription.cancel_at_period_end ? fromUnix(item.current_period_end) : null),
    pending: subscription.pending_update ? { planId: planIdOnLines(subscription.pending_update.subscription_items) } : null,
    schedule: scheduleId ? { id: scheduleId, next: nextPhaseOf(schedule) } : null,
    openInvoice,
  };
}

/** What Stripe's billing page may do. Changing the plan there is switched OFF: it would skip this app's seat and category rules. */
const PORTAL_KEY = "p3d";
const PORTAL_VERSION = "portal-v1";
let portalConfigurationId: string | null = null;

/**
 * The settings Stripe's billing page runs with for this app, found by the
 * mark this server puts on them, or made the first time they are needed.
 * Every visit names these settings, so it never depends on whatever is saved
 * as the default in the Stripe dashboard. (On a Stripe account that has no
 * billing-page settings at all, Stripe makes the first ones its default.)
 *
 *   - Updating the card: on.   Past invoices: on.
 *   - Cancelling: on, at the END of the period that has been paid for, with
 *     no refund worked out. Undoing a cancellation before then: Stripe's
 *     page offers it. (The cancellation terms are not approved yet; this is
 *     the test-mode placeholder.)
 *   - Changing the plan, the seats or the price there: OFF. Plan changes go
 *     through this app, which checks seats, categories and prices.
 */
async function ensurePortalConfiguration(): Promise<string> {
  if (portalConfigurationId) return portalConfigurationId;
  const stripe = getStripe();
  const existing = await stripe.billingPortal.configurations.list({ active: true, limit: 100 });
  const found = existing.data.find((configuration) => !configuration.livemode && configuration.metadata?.[PORTAL_KEY] === PORTAL_VERSION);
  if (found) {
    portalConfigurationId = found.id;
    return found.id;
  }
  const made = await stripe.billingPortal.configurations.create(
    {
      business_profile: { headline: PRODUCT_NAME },
      features: {
        payment_method_update: { enabled: true },
        invoice_history: { enabled: true },
        subscription_cancel: { enabled: true, mode: "at_period_end" },
        subscription_update: { enabled: false },
        customer_update: { enabled: true, allowed_updates: ["email", "address"] },
      },
      metadata: { [PORTAL_KEY]: PORTAL_VERSION },
    },
    { idempotencyKey: `p3d:${PORTAL_VERSION}` },
  );
  portalConfigurationId = made.id;
  return made.id;
}

/**
 * The real gateway. The calls that make something carry an idempotency key
 * built from the accepted plan's id, so a double click, a retry and a second
 * tab asking for the same change get the first one's answer, not a second
 * price or a second charge.
 */
export const stripePlanGateway: PlanGateway = {
  async getState(subscriptionId) {
    try {
      const subscription = await getStripe().subscriptions.retrieve(subscriptionId, { expand: ["latest_invoice", "schedule"] });
      if (subscription.livemode) return null;
      return stateFromSubscription(subscription);
    } catch (error) {
      if (isStripeRequestError(error, "resource_missing")) return null;
      throw error;
    }
  },

  async ensurePrice({ planId, charge, interval }) {
    await ensureProduct();
    // One price per line, each made once per accepted plan. The plan line keeps the key it has always had; the extra-seat
    // line has a key of its own, so the two never collide, and a retry of either gets the first answer.
    const make = async (line: ChargeLine) => {
      const price = await getStripe().prices.create(
        {
          currency: "usd",
          product: productFor(line.kind),
          unit_amount: line.unitCents,
          recurring: { interval: stripeInterval(interval), interval_count: 1 },
          // The mark the billing rules read (lib/billing-state.ts): a subscription on this price is on this plan.
          metadata: { [PLAN_METADATA_KEY]: planId },
        },
        { idempotencyKey: line.kind === "extra" ? `p3d:price:${planId}:extra` : `p3d:price:${planId}` },
      );
      if (price.livemode) throw new StripeConfigError("Stripe made a live-mode price. This app only runs Stripe in test mode.");
      return price.id;
    };
    const lines = chargeLines(charge);
    const extra = lines.find((line) => line.kind === "extra");
    const planPriceId = await make(lines[0]);
    return { planPriceId, extraPriceId: extra ? await make(extra) : null };
  },

  async previewUpgrade({ state, charge, interval, at }) {
    // The preview names the products by id, and runs BEFORE ensurePrice. A clinic whose first purchase was one seat
    // may be the first to need the extra-seat product in this Stripe account, so make sure both exist first.
    await ensureProduct();
    const recurring = { interval: stripeInterval(interval), interval_count: 1 } as const;
    const lines = chargeLines(charge).map((line) => ({
      kind: line.kind,
      quantity: line.quantity,
      price: { currency: "usd", product: productFor(line.kind), unit_amount: line.unitCents, recurring },
    }));
    const items = subscriptionItemsFor(state, lines).map(({ price, ...rest }: { price?: unknown; id?: string; quantity?: number; deleted?: true }) =>
      price ? { ...rest, price_data: price as Stripe.InvoiceCreatePreviewParams.SubscriptionDetails.Item.PriceData } : rest,
    );
    const preview = await getStripe().invoices.createPreview({
      customer: state.customerId,
      subscription: state.subscriptionId,
      subscription_details: {
        items,
        // The same two settings applyUpgrade uses, with the same moment, so the preview is the invoice.
        proration_behavior: "always_invoice",
        proration_date: unix(at),
      },
    });
    return { dueNowCents: preview.amount_due };
  },

  async applyUpgrade({ state, planId, prices, charge, at }) {
    // Every line moves in this ONE request, so Stripe changes both or neither (seen in test mode, December 2026: adding,
    // raising and deleting the extra-seat line are all accepted with pending_if_incomplete).
    const subscription = await getStripe().subscriptions.update(
      state.subscriptionId,
      {
        items: subscriptionItemsFor(state, linesWithPrices(charge, prices)),
        // Invoice the difference now, not at the next renewal.
        proration_behavior: "always_invoice",
        proration_date: unix(at),
        // Only change the subscription if that invoice is PAID. Otherwise
        // Stripe keeps the change aside (a "pending update") and the
        // subscription stays exactly as it was.
        payment_behavior: "pending_if_incomplete",
      },
      { idempotencyKey: `p3d:upgrade:${planId}` },
    );
    const item = subscription.items?.data?.find((line) => lineKindOf(line.price) === "plan");
    return { applied: !subscription.pending_update && item?.price?.id === prices.planPriceId };
  },

  async scheduleChange({ state, planId, prices, charge, interval }) {
    const stripe = getStripe();
    // A subscription can have one schedule. If it has one, its waiting change is replaced in place.
    const scheduleId = state.schedule?.id ?? (await stripe.subscriptionSchedules.create({ from_subscription: state.subscriptionId })).id;
    const schedule = await stripe.subscriptionSchedules.retrieve(scheduleId);
    const currentStart = schedule.current_phase?.start_date;
    const current = schedule.phases.find((phase) => phase.start_date === currentStart) ?? schedule.phases[0];
    const at = fromUnix(current?.end_date);
    if (!current || !at) throw new Error("Stripe returned a schedule with no current period.");

    await stripe.subscriptionSchedules.update(scheduleId, {
      // After the change has run for one period the schedule lets go, and the subscription simply carries on.
      end_behavior: "release",
      // Writing the schedule must not itself put anything on an invoice.
      // Without this, Stripe added two stray "unused time / remaining time"
      // lines to the NEXT invoice just for restating the current period
      // (seen in test mode, October 2026: they came to one cent).
      proration_behavior: "none",
      phases: [
        // The period being paid for now, exactly as it is.
        {
          start_date: current.start_date,
          end_date: current.end_date,
          proration_behavior: "none",
          items: current.items.map((phaseItem) => ({ price: idOf(phaseItem.price) as string, quantity: phaseItem.quantity ?? 1 })),
        },
        // From the renewal on: the new plan. Nothing is credited or charged
        // for the change itself ("none"); the new period starts on the
        // renewal date and is invoiced in full ("phase_start"). Without that
        // second setting, a move from monthly to yearly made NO invoice for
        // the first year (seen in Stripe test mode, October 2026).
        {
          items: linesWithPrices(charge, prices).map((line) => ({ price: line.price, quantity: line.quantity })),
          duration: { interval: stripeInterval(interval), interval_count: 1 },
          proration_behavior: "none",
          billing_cycle_anchor: "phase_start",
          metadata: { [PLAN_METADATA_KEY]: planId },
        },
      ],
    });
    return { at };
  },

  async releaseSchedule(scheduleId) {
    try {
      await getStripe().subscriptionSchedules.release(scheduleId);
    } catch (error) {
      // Already released, finished or gone: either way nothing is scheduled, which is all that was wanted.
      if (!isStripeRequestError(error)) throw error;
    }
  },

  async voidInvoice(invoiceId) {
    try {
      await getStripe().invoices.voidInvoice(invoiceId);
      return true;
    } catch (error) {
      // Already paid, already void, or gone. The caller looks at the subscription again to see which.
      if (!isStripeRequestError(error)) throw error;
      return false;
    }
  },

  async createPortalSession({ customerId, returnUrl }) {
    const configuration = await ensurePortalConfiguration();
    const session = await getStripe().billingPortal.sessions.create({ customer: customerId, configuration, return_url: returnUrl });
    if (session.livemode) throw new StripeConfigError("Stripe made a live-mode billing page. This app only runs Stripe in test mode.");
    return session.url;
  },
};

// ---------------------------------------------------------------------------
// The demo clean-up (prisma/clear-demo-clinics.ts, lib/demo-cleanup.ts). ONLY
// that script uses these. They remove a demo clinic's test customer from
// Stripe.
//
// A test key alone does NOT prove this is the demo's Stripe: production also
// runs on a test key until launch, and the two may share one Stripe sandbox.
// So two more locks, both here and in lib/demo-cleanup.ts:
//
//   1. accountId() names the Stripe account behind the key in use. The
//      clean-up refuses to start unless it equals DEMO_STRIPE_ACCOUNT_ID.
//   2. Nothing is cancelled or deleted unless Stripe's own record carries
//      THIS clinic's id in its metadata (CLINIC_METADATA_KEY, written when
//      the customer and the subscription were made). A demo database row that
//      names someone else's customer (a row copied from production, say) is
//      refused, not followed. The clean-up checks first and skips the whole
//      clinic; cancelSubscription and deleteCustomer check again themselves.
//
// "Already gone" counts as done, so running the clean-up twice is harmless.
// A live-mode object is refused outright, and getStripe() already refuses a
// key that is not a test key.
// ---------------------------------------------------------------------------

/** What Stripe's record says about who it belongs to: gone, or the clinic id in its metadata (null when there is none). */
export type StripeRecordOwner = { gone: true } | { gone: false; clinicId: string | null };

/** Thrown when a Stripe record does not carry the clinic id the clean-up expected. Its message names no id. */
export class StripeOwnerMismatchError extends Error {
  constructor(what: string) {
    super(`The Stripe ${what} does not carry this clinic's id in its metadata, so it was not touched.`);
    this.name = "StripeOwnerMismatchError";
  }
}

/** What the clean-up asks of Stripe. A plain object so the tests hand in a stand-in. */
export type DemoCleanupStripe = {
  /** The id (acct_...) of the Stripe account the key in use belongs to. */
  accountId(): Promise<string>;
  /** Who this customer belongs to, by its metadata, or gone. */
  customerOwner(customerId: string): Promise<StripeRecordOwner>;
  /** Who this subscription belongs to, by its metadata, or gone. */
  subscriptionOwner(subscriptionId: string): Promise<StripeRecordOwner>;
  /** Cancel this subscription now, only if it carries this clinic's id. Already cancelled or gone counts as done. */
  cancelSubscription(subscriptionId: string, clinicId: string): Promise<void>;
  /** Delete this customer, only if it carries this clinic's id. Already deleted or gone counts as done. */
  deleteCustomer(customerId: string, clinicId: string): Promise<void>;
};

function metadataClinicId(metadata: Record<string, string> | null | undefined): string | null {
  const value = metadata?.[CLINIC_METADATA_KEY];
  return typeof value === "string" && value ? value : null;
}

async function readCustomerOwner(customerId: string): Promise<StripeRecordOwner> {
  try {
    const customer = await getStripe().customers.retrieve(customerId);
    if ("deleted" in customer && customer.deleted) return { gone: true };
    if (customer.livemode) throw new StripeConfigError("Stripe returned a live-mode customer. The clean-up only touches test mode.");
    return { gone: false, clinicId: metadataClinicId(customer.metadata) };
  } catch (error) {
    if (isStripeRequestError(error, "resource_missing")) return { gone: true };
    throw error;
  }
}

async function readSubscriptionOwner(subscriptionId: string): Promise<StripeRecordOwner & { finished?: boolean }> {
  try {
    const subscription = await getStripe().subscriptions.retrieve(subscriptionId);
    if (subscription.livemode) throw new StripeConfigError("Stripe returned a live-mode subscription. The clean-up only touches test mode.");
    const finished = subscription.status === "canceled" || subscription.status === "incomplete_expired";
    return { gone: false, clinicId: metadataClinicId(subscription.metadata), finished };
  } catch (error) {
    if (isStripeRequestError(error, "resource_missing")) return { gone: true };
    throw error;
  }
}

export const demoCleanupStripe: DemoCleanupStripe = {
  async accountId() {
    const account = await getStripe().accounts.retrieveCurrent();
    return account.id;
  },

  customerOwner: readCustomerOwner,

  async subscriptionOwner(subscriptionId) {
    const owner = await readSubscriptionOwner(subscriptionId);
    return owner.gone ? { gone: true } : { gone: false, clinicId: owner.clinicId };
  },

  async cancelSubscription(subscriptionId, clinicId) {
    const owner = await readSubscriptionOwner(subscriptionId);
    if (owner.gone) return;
    if (owner.clinicId !== clinicId) throw new StripeOwnerMismatchError("subscription");
    if (owner.finished) return;
    try {
      await getStripe().subscriptions.cancel(subscriptionId);
    } catch (error) {
      if (isStripeRequestError(error, "resource_missing")) return;
      throw error;
    }
  },

  async deleteCustomer(customerId, clinicId) {
    const owner = await readCustomerOwner(customerId);
    if (owner.gone) return;
    if (owner.clinicId !== clinicId) throw new StripeOwnerMismatchError("customer");
    try {
      await getStripe().customers.del(customerId);
    } catch (error) {
      if (isStripeRequestError(error, "resource_missing")) return;
      throw error;
    }
  },
};

// ---------------------------------------------------------------------------
// Billing history and the card on file, for the Billing page. READ ONLY:
// nothing here writes to Stripe or to the database. The Billing page asks
// only where Stripe's own billing page may be opened (the same gate), and
// shows what Stripe says, amounts and dates as Stripe reports them.
// ---------------------------------------------------------------------------

/** How many invoices the Billing page shows: the newest few. Older ones are on Stripe's billing page. */
export const BILLING_HISTORY_LIMIT = 6;

/** One invoice, as the Billing page lists it. */
export type BillingHistoryEntry = {
  id: string;
  /** When Stripe made the invoice. */
  date: Date;
  /** What it was for, from Stripe's own reason: "First payment", "Renewal", "Plan change", "Invoice". */
  what: string;
  /** What was paid, for a paid invoice; what is due, for any other. In the smallest unit of the currency (cents). */
  amountCents: number;
  /** Stripe's three-letter currency code, lower case ("usd"). */
  currency: string;
  /** Stripe's own word for where it stands. */
  status: "paid" | "open" | "void" | "uncollectible" | "draft" | "other";
  /** Stripe's page for the invoice (with its receipt), or null. Only ever an address on invoice.stripe.com. */
  pageUrl: string | null;
};

/** The card the subscription pays with, as the Billing page shows it. Never the number: Stripe gives the last four digits only. */
export type CardOnFile = { brand: string; last4: string; expMonth: number; expYear: number };

/** What the Billing page shows about how the clinic pays. `method` is set when the default payment method is something other than a card ("Bank account", "Link"). */
export type BillingRecord = { card: CardOnFile | null; method: string | null; history: BillingHistoryEntry[] };

const REASON_WORDS: Record<string, string> = {
  subscription_create: "First payment",
  subscription_cycle: "Renewal",
  subscription_update: "Plan change",
};

/** Turn Stripe's invoices into the Billing page's rows. Pure, so it is tested without Stripe. Live-mode invoices are dropped, as everywhere. */
export function historyFromInvoices(invoices: Stripe.Invoice[]): BillingHistoryEntry[] {
  return invoices
    .filter((invoice) => !invoice.livemode && typeof invoice.id === "string")
    .map((invoice) => {
      const known = ["paid", "open", "void", "uncollectible", "draft"] as const;
      const status = (known as readonly string[]).includes(invoice.status ?? "") ? (invoice.status as BillingHistoryEntry["status"]) : "other";
      return {
        id: invoice.id as string,
        date: new Date(invoice.created * 1000),
        what: REASON_WORDS[invoice.billing_reason ?? ""] ?? "Invoice",
        amountCents: status === "paid" ? invoice.amount_paid : invoice.amount_due,
        currency: invoice.currency,
        status,
        pageUrl: invoice.hosted_invoice_url && invoice.hosted_invoice_url.startsWith(STRIPE_INVOICE_PREFIX) ? invoice.hosted_invoice_url : null,
      };
    });
}

/** The words for a payment method that is not a card. */
const METHOD_WORDS: Record<string, string> = { us_bank_account: "Bank account", link: "Link", cashapp: "Cash App Pay", amazon_pay: "Amazon Pay" };

/** The card (or the kind of method) from a payment method Stripe expanded. Pure. Null when there is none. */
export function paymentMethodFacts(method: Stripe.PaymentMethod | string | null | undefined): { card: CardOnFile | null; method: string | null } | null {
  if (!method || typeof method === "string") return null;
  if (method.type === "card" && method.card) {
    return { card: { brand: method.card.display_brand ?? method.card.brand, last4: method.card.last4, expMonth: method.card.exp_month, expYear: method.card.exp_year }, method: null };
  }
  return { card: null, method: METHOD_WORDS[method.type] ?? "Another payment method" };
}

/**
 * The newest invoices and the card on file for one clinic's own Stripe
 * customer (and its subscription, when there is one), read from Stripe at
 * the moment of asking. Never stored. The ids come from the clinic's own
 * billing record, never from a request. Throws when Stripe cannot be reached
 * (or is not set up); the page then says so in a calm sentence.
 *
 * The card is the subscription's own default payment method (Stripe
 * Checkout puts it there), or else the customer's default for invoices.
 */
/**
 * The time limit for the read-only calls behind Billing's payment method and
 * history: short, and never tried a second time. Billing is the page a closed
 * or past-due clinic must reach, so a slow Stripe must not hold it up; the
 * page says calmly that Stripe could not be reached instead. (Calls that
 * change something keep the client's longer limit and its one retry.)
 */
export const QUICK_READ = { timeout: 3000, maxNetworkRetries: 0 } as const;

export async function readBillingRecord(ids: { customerId: string; subscriptionId: string | null }): Promise<BillingRecord> {
  const stripe = getStripe();
  const [invoices, subscription] = await Promise.all([
    stripe.invoices.list({ customer: ids.customerId, limit: BILLING_HISTORY_LIMIT }, QUICK_READ),
    ids.subscriptionId
      ? stripe.subscriptions.retrieve(ids.subscriptionId, { expand: ["default_payment_method"] }, QUICK_READ).catch((error: unknown) => {
          if (isStripeRequestError(error, "resource_missing")) return null;
          throw error;
        })
      : Promise.resolve(null),
  ]);
  let facts = subscription && !subscription.livemode ? paymentMethodFacts(subscription.default_payment_method) : null;
  if (!facts) {
    const customer = await stripe.customers.retrieve(ids.customerId, { expand: ["invoice_settings.default_payment_method"] }, QUICK_READ);
    if (!customer.deleted && !customer.livemode) facts = paymentMethodFacts(customer.invoice_settings?.default_payment_method);
  }
  return { card: facts?.card ?? null, method: facts?.method ?? null, history: historyFromInvoices(invoices.data) };
}
