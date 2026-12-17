import type { Category } from "./categories";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SubscriptionSnapshot } from "./billing-state";
import { CHECKOUT_CLOSED_MESSAGE, checkPayment, startCheckout, type CheckoutDeps } from "./checkout";
import type { PlanSelection } from "./checkout-rules";
import { clinicIsOpen } from "./clinic-status";
import { handleStripeEvent } from "./billing-events";
import { prisma } from "./db/client";
import { setClinicManagedByPulse, setClinicStatusByStaff } from "./db/clinics";
import { listSellableCategories } from "./db/category-config";
import { createPricingVersion, getActivePricing, type CurrentPricing } from "./db/pricing";
import { OLD_SHAPE_PRICING } from "./pricing.fixtures";
import { DEFAULT_PRICING_CONFIG, type PricingConfig } from "./pricing";
import { checkoutIdempotencyKey, checkoutSessionParams, type CheckoutGateway, type CheckoutSessionArgs, type CheckoutSessionInfo } from "./stripe";

/**
 * Self-serve checkout, end to end on the server side, against the real test
 * database and an in-memory stand-in for Stripe.
 *
 * Nothing here talks to Stripe, and no real id or key is used. "Stripe" is a
 * small object that behaves the way the real one is documented to where it
 * matters to these rules: asking for a customer twice for one clinic gives
 * one customer, asking for a payment page twice for one plan gives one page
 * (and gives back the FIRST answer, even if the page has since closed),
 * closed pages stay closed, and a paid page becomes a subscription that
 * carries the plan id on its own metadata.
 *
 * The prices are a pricing version this file saves and NEVER makes active
 * (only one version can be active in the whole shared table). What "the
 * active version" is, and which categories are for sale, are handed to the
 * flow by stand-ins, so every number below is known.
 */

vi.mock("./db/pricing", async (original) => ({ ...(await original<typeof import("./db/pricing")>()), getActivePricing: vi.fn() }));
vi.mock("./db/category-config", async (original) => ({ ...(await original<typeof import("./db/category-config")>()), listSellableCategories: vi.fn() }));

const tag = randomBytes(5).toString("hex");
const ALL: Category[] = ["SPINE", "COMPLEX_SPINE", "KNEE", "SHOULDER", "HIP", "FOOT_ANKLE"];
const ORIGIN = "https://checkout-test.example";
const actor = { id: "user_vitest_admin", name: "Vitest Admin" };

const createdClinicIds: string[] = [];
const createdVersionIds: string[] = [];
const createdEventIds: string[] = [];
let versionA = "";
let versionB = "";

/** Version B costs more than A: $64 for one category instead of $59. */
const CONFIG_B: PricingConfig = { ...OLD_SHAPE_PRICING, perSeatByCountCents: [6400, 9400, 11400, 13000, 14400, 14400] };

function activeIs(versionId: string, config: PricingConfig) {
  const pricing: CurrentPricing = {
    source: { kind: "version", pinned: false, version: { id: versionId, version: 1, note: "", createdAt: new Date(), createdBy: "", createdByName: "", active: true } },
    config,
  };
  vi.mocked(getActivePricing).mockResolvedValue(pricing);
}

// ---------------------------------------------------------------------------
// The stand-in for Stripe
// ---------------------------------------------------------------------------

/** One counter for the whole file, so no two made-up ids are ever the same (customer ids are unique in the database). */
let serial = 0;

function fakeStripe() {
  const customers = new Map<string, string>();
  const sessions: (CheckoutSessionInfo & { customerId: string; args: CheckoutSessionArgs })[] = [];
  const firstAnswers = new Map<string, CheckoutSessionInfo>();
  const subscriptions = new Map<string, SubscriptionSnapshot>();
  const calls = { createCustomer: 0, createSession: 0, expireSession: 0 };

  const gateway: CheckoutGateway = {
    async createCustomer({ clinicId }) {
      calls.createCustomer += 1;
      if (!customers.has(clinicId)) customers.set(clinicId, `cus_vitest${tag}${(serial += 1)}`);
      return customers.get(clinicId) as string;
    },
    async listOpenSessions(customerId) {
      return sessions
        .filter((session) => session.customerId === customerId && session.status === "open")
        .map(({ id, url, status, planId, embedded, clientSecret }) => ({ id, url, status, planId, embedded, clientSecret }));
    },
    async expireSession(sessionId) {
      calls.expireSession += 1;
      const session = sessions.find((candidate) => candidate.id === sessionId);
      if (session && session.status === "open") {
        session.status = "expired";
        session.url = null;
        session.clientSecret = null;
      }
    },
    async createSession(args) {
      calls.createSession += 1;
      // The same key (one per plan and kind of page) gets the first answer again, as Stripe does.
      const key = checkoutIdempotencyKey(args.planId, args.flow);
      const before = firstAnswers.get(key);
      if (before) return { ...before };
      const id = `cs_test_vitest${tag}${(serial += 1)}`;
      // The card form on our own page ("signup-card") has no address, only the value Stripe's script draws it from.
      const embedded = args.flow === "signup-card";
      const info: CheckoutSessionInfo = embedded
        ? { id, url: null, status: "open", planId: args.planId, embedded, clientSecret: `${id}_secret_madeup` }
        : { id, url: `https://checkout.stripe.com/c/pay/${id}`, status: "open", planId: args.planId, embedded, clientSecret: null };
      sessions.push({ ...info, customerId: args.customerId, args });
      firstAnswers.set(key, { ...info });
      return { ...info };
    },
    async getSession(sessionId) {
      const session = sessions.find((candidate) => candidate.id === sessionId);
      return session
        ? { id: session.id, url: session.url, status: session.status, planId: session.planId, embedded: session.embedded, clientSecret: session.clientSecret }
        : null;
    },
    async listSubscriptions(customerId) {
      return [...subscriptions.values()].filter((sub) => sub.customerId === customerId).map((sub) => ({ id: sub.subscriptionId, planId: sub.planId, status: sub.status }));
    },
  };

  /** What happens at Stripe when the admin pays on a page: the page completes and a subscription exists, carrying the plan id. */
  function pay(sessionId: string, how: "paid" | "unconfirmed" = "paid") {
    const session = sessions.find((candidate) => candidate.id === sessionId);
    if (!session || session.status !== "open") throw new Error("That page cannot be paid.");
    session.status = "complete";
    session.url = null;
    // Stripe keeps a finished card form's value, but it can no longer pay anything.
    const subscriptionId = `sub_vitest${tag}${(serial += 1)}`;
    subscriptions.set(subscriptionId, {
      subscriptionId,
      customerId: session.customerId,
      status: how === "paid" ? "active" : "incomplete",
      latestInvoicePaid: how === "paid",
      currentPeriodEnd: new Date("2026-11-01T00:00:00.000Z"),
      cancelAt: null,
      planId: session.planId,
    });
    return subscriptionId;
  }

  const fetchSubscription = async (id: string) => subscriptions.get(id) ?? null;
  return { gateway, sessions, subscriptions, calls, pay, fetchSubscription };
}

type Fake = ReturnType<typeof fakeStripe>;

function depsFor(fake: Fake, more: Partial<CheckoutDeps> = {}): CheckoutDeps {
  return { gateway: fake.gateway, fetchSubscription: fake.fetchSubscription, isOpen: true, ...more };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

async function makeClinic(label: string, data: { practiceType?: "UNKNOWN" | "CLINIC" | "HOSPITAL"; status?: "PENDING" | "CANCELED" | "PAUSED" | "ACTIVE" } = {}) {
  const clinic = await prisma.clinic.create({
    data: { name: `Vitest checkout ${label} ${tag}`, practiceType: data.practiceType ?? "CLINIC", status: data.status ?? "PENDING" },
    select: { id: true },
  });
  createdClinicIds.push(clinic.id);
  return clinic.id;
}

/** What the picker would send for these picks at version A's prices. */
function pick(categories: Category[], seats: number, interval: "MONTH" | "YEAR", seenTotalCents: number, seenVersionId = versionA): PlanSelection {
  return { categories, seats, interval, seenVersionId, seenTotalCents };
}

const plansOf = (clinicId: string) => prisma.billingPlan.findMany({ where: { clinicId }, orderBy: { createdAt: "asc" } });
const billingOf = (clinicId: string) => prisma.clinicBilling.findUnique({ where: { clinicId } });
const clinicOf = (clinicId: string) => prisma.clinic.findUniqueOrThrow({ where: { id: clinicId } });

beforeAll(async () => {
  const staff = { userId: "user_vitest", name: "Vitest" };
  versionA = (await createPricingVersion(OLD_SHAPE_PRICING, "Vitest checkout fixtures A. Never active.", staff)).id;
  versionB = (await createPricingVersion(CONFIG_B, "Vitest checkout fixtures B. Never active.", staff)).id;
  createdVersionIds.push(versionA, versionB);
});

beforeEach(() => {
  activeIs(versionA, OLD_SHAPE_PRICING);
  vi.mocked(listSellableCategories).mockResolvedValue(ALL);
});

afterAll(async () => {
  await prisma.billingEvent.deleteMany({ where: { stripeEventId: { in: createdEventIds } } });
  await prisma.clinicNote.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.clinicBilling.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.billingPlan.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.clinic.deleteMany({ where: { id: { in: createdClinicIds } } });
  await prisma.pricingVersion.deleteMany({ where: { id: { in: createdVersionIds } } });
  await prisma.$disconnect();
});

// ---------------------------------------------------------------------------

describe("startCheckout: the amounts", () => {
  it("monthly: Stripe is given the engine's per-seat price as the unit amount and the seats as the quantity", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("monthly");

    // Two categories is $89 a seat a month; four seats is $356.
    const result = await startCheckout({ clinicId, selection: pick(["KNEE", "HIP"], 4, "MONTH", 35600), actor, origin: ORIGIN, deps: depsFor(fake) });

    expect(result.kind).toBe("redirect");
    expect(fake.sessions).toHaveLength(1);
    const params = checkoutSessionParams(fake.sessions[0].args);
    expect(params.line_items).toEqual([
      { quantity: 4, price_data: { currency: "usd", product: "p3d_patient_education_library", unit_amount: 8900, recurring: { interval: "month", interval_count: 1 } } },
    ]);

    const [plan] = await plansOf(clinicId);
    expect(plan).toMatchObject({ pricingVersionId: versionA, categories: ["KNEE", "HIP"], entitledCategories: ["KNEE", "HIP"], surgeonSeats: 4, interval: "MONTH", perSeatCents: 8900, totalCents: 35600, acceptedById: actor.id, acceptedByName: actor.name });
    expect((await billingOf(clinicId))?.pendingPlanId).toBe(plan.id);
  });

  it("yearly: the unit amount is the WHOLE YEAR's per-seat price on a yearly interval, never the monthly price relabelled", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("yearly");

    // One category: $59 a month, a year charged as 10 months = $590 a seat; three seats = $1,770.
    const result = await startCheckout({ clinicId, selection: pick(["KNEE"], 3, "YEAR", 177000), actor, origin: ORIGIN, deps: depsFor(fake) });

    expect(result.kind).toBe("redirect");
    const params = checkoutSessionParams(fake.sessions[0].args);
    expect(params.line_items?.[0]).toMatchObject({ quantity: 3, price_data: { unit_amount: 59000, recurring: { interval: "year" } } });
    expect(params.line_items?.[0].price_data?.unit_amount).not.toBe(5900);
    expect((await plansOf(clinicId))[0]).toMatchObject({ interval: "YEAR", perSeatCents: 59000, totalCents: 177000 });
  });

  it("the full library: five picks are charged at the five-category price and every category is included", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("full library");
    const five: Category[] = ["SPINE", "KNEE", "SHOULDER", "HIP", "FOOT_ANKLE"];

    const result = await startCheckout({ clinicId, selection: pick(five, 2, "MONTH", 27800), actor, origin: ORIGIN, deps: depsFor(fake) });

    expect(result.kind).toBe("redirect");
    const [plan] = await plansOf(clinicId);
    expect(plan.perSeatCents).toBe(13900);
    expect(plan.categories).toHaveLength(5);
    expect([...plan.entitledCategories].sort()).toEqual([...ALL].sort());
  });

  it("no founding discount is ever applied, even when the active version carries one: nobody has approved who gets it", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("founding");
    activeIs(versionA, { ...OLD_SHAPE_PRICING, foundingDiscountBp: 3000 });

    const result = await startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(fake) });

    expect(result.kind).toBe("redirect");
    expect(fake.sessions[0].args.perSeatCents).toBe(5900);
  });

  it("the plan id and the clinic id go on the SUBSCRIPTION's metadata, cards only, a fixed quantity, and the return addresses are on the trusted origin", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("params");
    await startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(fake) });

    const [plan] = await plansOf(clinicId);
    const params = checkoutSessionParams(fake.sessions[0].args);
    expect(params.mode).toBe("subscription");
    expect(params.subscription_data?.metadata).toEqual({ billingPlanId: plan.id, clinicId });
    expect(params.client_reference_id).toBe(clinicId);
    expect(params.payment_method_types).toEqual(["card"]);
    expect(params.line_items?.[0].adjustable_quantity).toBeUndefined();
    expect(params.allow_promotion_codes).toBeUndefined();
    expect(params.subscription_data?.trial_period_days).toBeUndefined();
    expect(params.success_url).toBe(`${ORIGIN}/admin/billing/return`);
    expect(params.cancel_url).toBe(`${ORIGIN}/admin/billing?checkout=cancelled`);
    // The page stops being payable an hour after the attempt was written.
    expect(params.expires_at).toBe(Math.floor(plan.createdAt.getTime() / 1000) + 3600);
  });
});

describe("startCheckout: the seat price shape is charged as two lines (pricing part 2)", () => {
  const PLAN = "p3d_patient_education_library";
  const EXTRA = "p3d_patient_education_extra_seats";
  const line = (product: string, unit: number, quantity: number, interval: "month" | "year" = "month") => ({
    quantity,
    price_data: { currency: "usd", product, unit_amount: unit, recurring: { interval, interval_count: 1 } },
  });

  async function buy(label: string, config: PricingConfig, selection: PlanSelection, flow?: "billing" | "signup" | "signup-card") {
    activeIs(versionA, config);
    const fake = fakeStripe();
    const clinicId = await makeClinic(label);
    const result = await startCheckout({ clinicId, selection, actor, origin: ORIGIN, flow, deps: depsFor(fake) });
    return { fake, clinicId, result, plans: await plansOf(clinicId) };
  }

  it("three seats: the plan line once at the rung price and the extra-seat line for the other two, adding up to the total shown", async () => {
    // $59 for the first seat and $20 for each of the other two is $99.
    const { fake, result, plans } = await buy("seat price, three seats", DEFAULT_PRICING_CONFIG, pick(["KNEE"], 3, "MONTH", 9900));
    expect(result.kind).toBe("redirect");
    expect(checkoutSessionParams(fake.sessions[0].args).line_items).toEqual([line(PLAN, 5900, 1), line(EXTRA, 2000, 2)]);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ surgeonSeats: 3, perSeatCents: 5900, extraSeatCents: 2000, totalCents: 9900 });
  });

  it("one seat: one line, no extra-seat line", async () => {
    const { fake, plans } = await buy("seat price, one seat", DEFAULT_PRICING_CONFIG, pick(["KNEE"], 1, "MONTH", 5900));
    expect(checkoutSessionParams(fake.sessions[0].args).line_items).toEqual([line(PLAN, 5900, 1)]);
    expect(plans[0]).toMatchObject({ surgeonSeats: 1, perSeatCents: 5900, extraSeatCents: 2000, totalCents: 5900 });
  });

  it("twenty seats checks out; twenty-one is refused as self-serve before anything is made", async () => {
    // Two categories: $89 plus 19 times $20 is $469.
    const { fake, plans } = await buy("seat price, twenty", DEFAULT_PRICING_CONFIG, pick(["KNEE", "HIP"], 20, "MONTH", 46900));
    expect(checkoutSessionParams(fake.sessions[0].args).line_items).toEqual([line(PLAN, 8900, 1), line(EXTRA, 2000, 19)]);
    expect(plans[0]).toMatchObject({ totalCents: 46900 });

    const over = await buy("seat price, twenty-one", DEFAULT_PRICING_CONFIG, pick(["KNEE", "HIP"], 21, "MONTH", 48900));
    expect(over.result).toMatchObject({ kind: "refused", message: expect.stringContaining("More than 20 seats") });
    expect(over.fake.calls).toEqual({ createCustomer: 0, createSession: 0, expireSession: 0 });
    expect(over.plans).toHaveLength(0);
  });

  it("yearly: both lines are yearly prices of ten months each", async () => {
    // $590 for the first seat's year and $200 for each other seat's year: $590 + 4 x $200 = $1,390.
    const { fake, plans } = await buy("seat price, yearly", DEFAULT_PRICING_CONFIG, pick(["KNEE"], 5, "YEAR", 139000));
    expect(checkoutSessionParams(fake.sessions[0].args).line_items).toEqual([line(PLAN, 59000, 1, "year"), line(EXTRA, 20000, 4, "year")]);
    expect(plans[0]).toMatchObject({ interval: "YEAR", perSeatCents: 59000, extraSeatCents: 20000, totalCents: 139000 });
  });

  it("the card form inside sign-up gets the same two lines", async () => {
    const { fake, result } = await buy("seat price, card form", DEFAULT_PRICING_CONFIG, pick(["KNEE"], 2, "MONTH", 7900), "signup-card");
    expect(result.kind).toBe("embedded");
    const params = checkoutSessionParams(fake.sessions[0].args);
    expect(params.ui_mode).toBe("embedded_page");
    expect(params.line_items).toEqual([line(PLAN, 5900, 1), line(EXTRA, 2000, 1)]);
  });

  it("an old version is unchanged to the cent: one line, the per-seat price times the seats, and no extra-seat amount stored", async () => {
    const { fake, plans } = await buy("old shape, three seats", OLD_SHAPE_PRICING, pick(["KNEE"], 3, "MONTH", 17700));
    expect(checkoutSessionParams(fake.sessions[0].args).line_items).toEqual([line(PLAN, 5900, 3)]);
    expect(plans[0]).toMatchObject({ perSeatCents: 5900, extraSeatCents: null, totalCents: 17700 });
  });

  it("a stored config with extraSeatCents null prices the old way", async () => {
    const { fake, plans } = await buy("null extra, two seats", { ...OLD_SHAPE_PRICING, extraSeatCents: null }, pick(["KNEE"], 2, "MONTH", 11800));
    expect(checkoutSessionParams(fake.sessions[0].args).line_items).toEqual([line(PLAN, 5900, 2)]);
    expect(plans[0]).toMatchObject({ extraSeatCents: null, totalCents: 11800 });
  });

  it("an extra-seat price of 0: the extra seats are on the invoice at $0.00, and the total is the first seat alone", async () => {
    const { fake, plans } = await buy("zero extra", { ...DEFAULT_PRICING_CONFIG, extraSeatCents: 0 }, pick(["KNEE"], 4, "MONTH", 5900));
    expect(checkoutSessionParams(fake.sessions[0].args).line_items).toEqual([line(PLAN, 5900, 1), line(EXTRA, 0, 3)]);
    expect(plans[0]).toMatchObject({ extraSeatCents: 0, totalCents: 5900 });
  });

  it("a total the admin did not see is answered with the server's own, and nothing is made", async () => {
    // The browser believed three seats were three times $59.
    const { fake, result, plans } = await buy("seat price, stale", DEFAULT_PRICING_CONFIG, pick(["KNEE"], 3, "MONTH", 17700));
    expect(result).toEqual({ kind: "changed", message: expect.stringContaining("$99.00 per month") });
    expect(fake.calls.createSession).toBe(0);
    expect(plans).toHaveLength(0);
  });

  it("a repeated press finds the same attempt and the same page; a different seat count is a different attempt with its own page key", async () => {
    activeIs(versionA, DEFAULT_PRICING_CONFIG);
    const fake = fakeStripe();
    const clinicId = await makeClinic("seat price, repeat");
    const first = await startCheckout({ clinicId, selection: pick(["KNEE"], 3, "MONTH", 9900), actor, origin: ORIGIN, deps: depsFor(fake) });
    const again = await startCheckout({ clinicId, selection: pick(["KNEE"], 3, "MONTH", 9900), actor, origin: ORIGIN, deps: depsFor(fake) });
    expect(again).toEqual(first);
    expect(await plansOf(clinicId)).toHaveLength(1);
    await startCheckout({ clinicId, selection: pick(["KNEE"], 2, "MONTH", 7900), actor, origin: ORIGIN, deps: depsFor(fake) });
    const plans = await plansOf(clinicId);
    expect(plans).toHaveLength(2);
    expect(new Set(plans.map((plan) => checkoutIdempotencyKey(plan.id))).size).toBe(2);
  });
});

describe("startCheckout: who may, and what is refused", () => {
  const knee = () => pick(["KNEE"], 1, "MONTH", 5900);

  async function refused(clinicId: string, selection = knee(), more: Partial<CheckoutDeps> = {}) {
    const fake = fakeStripe();
    const result = await startCheckout({ clinicId, selection, actor, origin: ORIGIN, deps: depsFor(fake, more) });
    // Refused means NOTHING was made: no customer, no page, no attempt.
    expect(fake.calls).toEqual({ createCustomer: 0, createSession: 0, expireSession: 0 });
    expect(await plansOf(clinicId)).toHaveLength(0);
    return result;
  }

  it("a hospital is refused, whatever seats it asks for", async () => {
    expect(await refused(await makeClinic("hospital", { practiceType: "HOSPITAL" }))).toMatchObject({ kind: "refused", message: expect.stringContaining("Hospitals") });
    expect(await refused(await makeClinic("hospital, more seats", { practiceType: "HOSPITAL" }), pick(["KNEE"], 4, "MONTH", 23600))).toMatchObject({ kind: "refused", message: expect.stringContaining("Hospitals") });
  });

  it("a clinic Pulse staff never marked (UNKNOWN) counts as a clinic and can check out: there is no practice question any more (decided 2026-09-25)", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("unknown", { practiceType: "UNKNOWN" });

    const result = await startCheckout({ clinicId, selection: knee(), actor, origin: ORIGIN, deps: depsFor(fake) });

    expect(result.kind).toBe("redirect");
    expect(fake.sessions).toHaveLength(1);
    expect(await plansOf(clinicId)).toHaveLength(1);
    // Checking out records nothing about what kind of practice it is: only Pulse staff set that.
    expect((await clinicOf(clinicId)).practiceType).toBe("UNKNOWN");
  });

  it("more seats than the Clinic limit is refused on the server and pointed at Pulse, even though the practice says it is a clinic", async () => {
    const clinicId = await makeClinic("eleven seats");
    const result = await refused(clinicId, pick(["KNEE"], 11, "MONTH", 64900));
    expect(result).toMatchObject({ kind: "refused", message: expect.stringContaining("More than 10 seats") });
    expect(result).toMatchObject({ message: expect.stringContaining("pulse3dmedia.com/schedulecall") });
  });

  it("zero seats is refused on the server with nothing made: every plan has at least one seat, so the owner alone never buys the library", async () => {
    const clinicId = await makeClinic("zero seats");
    expect(await refused(clinicId, pick(["KNEE"], 0, "MONTH", 0))).toMatchObject({ kind: "refused" });
  });

  it("a clinic managed by Pulse cannot start a checkout", async () => {
    const clinicId = await makeClinic("managed");
    await setClinicManagedByPulse(clinicId, true, "Vitest");
    expect(await refused(clinicId)).toMatchObject({ kind: "refused", message: expect.stringContaining("managed by Pulse 3D") });
  });

  it("a clinic Pulse staff paused by hand cannot pay for access it would not get", async () => {
    const clinicId = await makeClinic("staff paused");
    await setClinicStatusByStaff(clinicId, "PAUSED", "Vitest: paused by hand.", "Vitest");
    expect(await refused(clinicId)).toMatchObject({ kind: "refused", message: expect.stringContaining("paused this clinic by hand") });
  });

  it("a category that is not for sale is not a purchase option", async () => {
    vi.mocked(listSellableCategories).mockResolvedValue(["KNEE", "HIP"]);
    const clinicId = await makeClinic("not for sale");
    expect(await refused(clinicId, pick(["KNEE", "SHOULDER"], 1, "MONTH", 8900))).toMatchObject({ kind: "refused", message: expect.stringContaining("Not for sale right now: Shoulder") });
  });

  it("the built-in default prices are an estimate and are refused: checkout needs a saved, active version", async () => {
    vi.mocked(getActivePricing).mockResolvedValue({ source: { kind: "estimate" }, config: OLD_SHAPE_PRICING });
    expect(await refused(await makeClinic("estimate"))).toMatchObject({ kind: "refused", message: expect.stringContaining("not open yet") });
  });

  it("checkout that is not switched on for this deployment is refused before anything is read", async () => {
    expect(await refused(await makeClinic("closed deployment"), knee(), { isOpen: false })).toMatchObject({ kind: "refused", message: expect.stringContaining("not open yet") });
  });

  it("a forged total, and a forged pricing version, make nothing: the admin is shown the server's total to accept", async () => {
    const clinicId = await makeClinic("forged");
    // Claims to have seen one cent.
    expect(await refused(clinicId, pick(["KNEE"], 2, "MONTH", 1))).toEqual({ kind: "changed", message: expect.stringContaining("$118.00 per month") });
    // Claims to have seen another (real, cheaper-looking) version.
    expect(await refused(clinicId, pick(["KNEE"], 2, "MONTH", 11800, versionB))).toMatchObject({ kind: "changed" });
  });

  it("prices changed while the page was open: nothing is charged at either price until the admin accepts the new total", async () => {
    const clinicId = await makeClinic("repriced");
    activeIs(versionB, CONFIG_B);

    // The page still shows version A's $59.
    const stale = await refused(clinicId, pick(["KNEE"], 1, "MONTH", 5900, versionA));
    expect(stale).toEqual({ kind: "changed", message: expect.stringContaining("$64.00 per month") });

    // The admin presses again with the new total on screen.
    const fake = fakeStripe();
    const accepted = await startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 6400, versionB), actor, origin: ORIGIN, deps: depsFor(fake) });
    expect(accepted.kind).toBe("redirect");
    expect(fake.sessions[0].args.perSeatCents).toBe(6400);
    expect((await plansOf(clinicId))[0].pricingVersionId).toBe(versionB);
  });

  it("an attempt already written keeps its price when the active version changes afterwards", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("honoured");
    await startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(fake) });

    activeIs(versionB, CONFIG_B);

    // The page the admin is on at Stripe is still the $59 one, and paying it starts the $59 plan.
    expect(fake.sessions[0]).toMatchObject({ status: "open" });
    expect(fake.sessions[0].args.perSeatCents).toBe(5900);
    expect((await plansOf(clinicId))[0]).toMatchObject({ pricingVersionId: versionA, perSeatCents: 5900 });
  });
});

describe("startCheckout: doing it twice", () => {
  it("a double click: two identical requests at once end with one customer, one attempt and one payment page", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("double click");
    const go = () => startCheckout({ clinicId, selection: pick(["KNEE", "HIP"], 2, "MONTH", 17800), actor, origin: ORIGIN, deps: depsFor(fake) });

    const results = await Promise.all([go(), go(), go()]);

    expect(results.map((result) => result.kind)).toEqual(["redirect", "redirect", "redirect"]);
    expect(new Set(results.map((result) => (result.kind === "redirect" ? result.url : "")))).toHaveProperty("size", 1);
    expect(await plansOf(clinicId)).toHaveLength(1);
    expect(fake.sessions).toHaveLength(1);
    expect(new Set([...fake.sessions.map((session) => session.customerId)]).size).toBe(1);
    expect((await billingOf(clinicId))?.stripeCustomerId).toBe(fake.sessions[0].customerId);
  });

  it("pressing again a minute later finds the same attempt and the same page", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("again");
    const go = () => startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(fake) });

    const first = await go();
    const second = await go();

    expect(second).toEqual(first);
    expect(await plansOf(clinicId)).toHaveLength(1);
    expect(fake.sessions).toHaveLength(1);
    expect(fake.calls.createCustomer).toBe(1);
  });

  it("different picks in a second tab: a new attempt, and the first page is closed so it can never be paid", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("two tabs");
    await startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(fake) });
    await startCheckout({ clinicId, selection: pick(["KNEE", "HIP"], 1, "MONTH", 8900), actor, origin: ORIGIN, deps: depsFor(fake) });

    const plans = await plansOf(clinicId);
    expect(plans).toHaveLength(2);
    // The first attempt's row is history: never edited, just no longer pointed at.
    expect(plans[0]).toMatchObject({ perSeatCents: 5900 });
    expect((await billingOf(clinicId))?.pendingPlanId).toBe(plans[1].id);
    expect(fake.sessions.map((session) => session.status)).toEqual(["expired", "open"]);
    expect(() => fake.pay(fake.sessions[0].id)).toThrow();
  });

  it("two tabs with different picks overlapping: the later one keeps its page, and the earlier never closes it (audit 2026-12-16, M9)", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("overlapping tabs");
    // Tab A gets as far as closing the other pages: its own check has passed. Tab B, for a different plan, runs from
    // start to finish in that moment (and closes A's page). Then A carries on.
    const list = fake.gateway.listOpenSessions.bind(fake.gateway);
    let listed = 0;
    let second: Awaited<ReturnType<typeof startCheckout>> | null = null;
    const gateway = {
      ...fake.gateway,
      async listOpenSessions(customerId: string) {
        listed += 1;
        // Tab A's second look at the open pages is the one just before it closes the others.
        if (listed === 2) second = await startCheckout({ clinicId, selection: pick(["KNEE", "HIP"], 1, "MONTH", 8900), actor, origin: ORIGIN, deps: depsFor(fake) });
        return list(customerId);
      },
    };
    const first = await startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: { ...depsFor(fake), gateway } });

    expect(second).toMatchObject({ kind: "redirect" });
    expect(first).toMatchObject({ kind: "refused", message: expect.stringContaining("Another checkout was started") });
    const plans = await plansOf(clinicId);
    expect((await billingOf(clinicId))?.pendingPlanId).toBe(plans[1].id);
    // B's page, for the plan the clinic is waiting on, is still open and can be paid; A's is closed.
    const open = fake.sessions.filter((session) => session.status === "open");
    expect(open.map((session) => session.planId)).toEqual([plans[1].id]);
    expect(() => fake.pay(open[0].id)).not.toThrow();
  });

  it("an attempt older than its page's useful life is not reused", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("old attempt");
    const selection = pick(["KNEE"], 1, "MONTH", 5900);
    await startCheckout({ clinicId, selection, actor, origin: ORIGIN, deps: depsFor(fake) });

    const later = new Date(Date.now() + 55 * 60_000);
    await startCheckout({ clinicId, selection, actor, origin: ORIGIN, deps: depsFor(fake, { now: later }) });

    expect(await plansOf(clinicId)).toHaveLength(2);
    expect(fake.sessions.map((session) => session.status)).toEqual(["expired", "open"]);
  });

  it("the page was already paid and the notification is late: pressing again starts nothing new", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("paid, pressed again");
    const selection = pick(["KNEE"], 1, "MONTH", 5900);
    await startCheckout({ clinicId, selection, actor, origin: ORIGIN, deps: depsFor(fake) });
    fake.pay(fake.sessions[0].id);

    const again = await startCheckout({ clinicId, selection, actor, origin: ORIGIN, deps: depsFor(fake) });

    expect(again).toEqual({ kind: "confirming" });
    expect(fake.sessions).toHaveLength(1);
    expect(await plansOf(clinicId)).toHaveLength(1);
  });

  it("a page closed out from under its attempt: a fresh attempt and a fresh page, not a dead address", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("closed page");
    const selection = pick(["KNEE"], 1, "MONTH", 5900);
    await startCheckout({ clinicId, selection, actor, origin: ORIGIN, deps: depsFor(fake) });
    await fake.gateway.expireSession(fake.sessions[0].id);

    const again = await startCheckout({ clinicId, selection, actor, origin: ORIGIN, deps: depsFor(fake) });

    expect(again).toMatchObject({ kind: "redirect", url: expect.stringContaining(fake.sessions[1].id) });
    expect(fake.sessions.map((session) => session.status)).toEqual(["expired", "open"]);
  });

  it("a clinic that already has a subscription is refused a second one", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("subscribed");
    const selection = pick(["KNEE"], 1, "MONTH", 5900);
    await startCheckout({ clinicId, selection, actor, origin: ORIGIN, deps: depsFor(fake) });
    fake.pay(fake.sessions[0].id);
    await checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription });

    const again = await startCheckout({ clinicId, selection: pick(["KNEE", "HIP"], 1, "MONTH", 8900), actor, origin: ORIGIN, deps: depsFor(fake) });

    expect(again).toMatchObject({ kind: "refused", message: expect.stringContaining("already has a subscription") });
    expect(fake.sessions).toHaveLength(1);
    expect(await plansOf(clinicId)).toHaveLength(1);
  });

  it("one clinic's checkout never touches another's", async () => {
    const fake = fakeStripe();
    const mine = await makeClinic("mine");
    const theirs = await makeClinic("theirs");
    await startCheckout({ clinicId: theirs, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(fake) });
    await startCheckout({ clinicId: mine, selection: pick(["HIP"], 2, "MONTH", 11800), actor, origin: ORIGIN, deps: depsFor(fake) });

    // Their page is still open: closing "every other page" means every other page of MY customer.
    expect(fake.sessions.map((session) => session.status)).toEqual(["open", "open"]);
    expect((await billingOf(mine))?.stripeCustomerId).not.toBe((await billingOf(theirs))?.stripeCustomerId);
    expect(await plansOf(theirs)).toHaveLength(1);
  });
});

describe("what opens the clinic", () => {
  it("starting a checkout opens nothing: the clinic is exactly as closed as it was", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("still closed");
    await startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(fake) });

    const clinic = await clinicOf(clinicId);
    expect(clinic.status).toBe("PENDING");
    expect(clinic.categories).toEqual([]);
    expect(clinicIsOpen(clinic)).toBe(false);
    expect((await billingOf(clinicId))?.status).toBe("NONE");
  });

  it("the WEBHOOK opens it: a notification about the paid subscription starts the accepted plan, with no browser involved", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("webhook");
    await startCheckout({ clinicId, selection: pick(["KNEE", "HIP"], 3, "YEAR", 267000), actor, origin: ORIGIN, deps: depsFor(fake) });
    const subscriptionId = fake.pay(fake.sessions[0].id);
    const customerId = fake.sessions[0].customerId;

    const eventId = `evt_vitest${tag}webhook`;
    createdEventIds.push(eventId);
    const handled = await handleStripeEvent(
      { id: eventId, type: "checkout.session.completed", livemode: false, data: { object: { customer: customerId, subscription: subscriptionId } } },
      { fetchSubscription: fake.fetchSubscription },
    );

    expect(handled.status).toBe("processed");
    const clinic = await clinicOf(clinicId);
    expect(clinic).toMatchObject({ status: "ACTIVE", categories: ["KNEE", "HIP"], surgeonSeats: 3, pricingVersionId: versionA });
    expect(clinicIsOpen(clinic)).toBe(true);
    const billing = await billingOf(clinicId);
    expect(billing).toMatchObject({ status: "ACTIVE", stripeSubscriptionId: subscriptionId, pendingPlanId: null });
    expect(billing?.currentPlanId).toBe((await plansOf(clinicId))[0].id);
  });

  it("Check again does the same through the same rules, and doing it twice changes and logs nothing more", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("check again");
    await startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(fake) });

    // Before paying: nothing to find.
    expect(await checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription })).toMatchObject({ status: "NONE" });
    expect((await clinicOf(clinicId)).status).toBe("PENDING");

    fake.pay(fake.sessions[0].id);
    expect(await checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription })).toEqual({ status: "ACTIVE", message: "Payment confirmed." });
    const notes = await prisma.clinicNote.count({ where: { clinicId } });

    expect(await checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription })).toMatchObject({ status: "ACTIVE" });
    expect(await prisma.clinicNote.count({ where: { clinicId } })).toBe(notes);
    expect((await clinicOf(clinicId)).status).toBe("ACTIVE");
  });

  it("the confirming screen's quick check and the webhook at the same moment: both run, the clinic opens once, with one log entry", async () => {
    // The control: the webhook alone, to count the log entries one opening makes.
    const alone = fakeStripe();
    const controlId = await makeClinic("overlap control");
    await startCheckout({ clinicId: controlId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(alone) });
    const before = await prisma.clinicNote.count({ where: { clinicId: controlId } });
    const controlSub = alone.pay(alone.sessions[0].id);
    const controlEvent = `evt_vitest${tag}overlapcontrol`;
    createdEventIds.push(controlEvent);
    await handleStripeEvent(
      { id: controlEvent, type: "checkout.session.completed", livemode: false, data: { object: { customer: alone.sessions[0].customerId, subscription: controlSub } } },
      { fetchSubscription: alone.fetchSubscription },
    );
    const oneOpening = (await prisma.clinicNote.count({ where: { clinicId: controlId } })) - before;
    expect(oneOpening).toBeGreaterThan(0);

    const fake = fakeStripe();
    const clinicId = await makeClinic("overlap");
    await startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(fake) });
    const notesBefore = await prisma.clinicNote.count({ where: { clinicId } });
    const subscriptionId = fake.pay(fake.sessions[0].id);
    const eventId = `evt_vitest${tag}overlap`;
    createdEventIds.push(eventId);

    const [checked, handled] = await Promise.all([
      checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription }),
      handleStripeEvent(
        { id: eventId, type: "checkout.session.completed", livemode: false, data: { object: { customer: fake.sessions[0].customerId, subscription: subscriptionId } } },
        { fetchSubscription: fake.fetchSubscription },
      ),
    ]);

    expect(checked.status).toBe("ACTIVE");
    expect(handled.status).toBe("processed");
    expect((await clinicOf(clinicId)).status).toBe("ACTIVE");
    expect(await plansOf(clinicId)).toHaveLength(1);
    expect((await prisma.clinicNote.count({ where: { clinicId } })) - notesBefore).toBe(oneOpening);
  });

  it("a payment Stripe has NOT confirmed opens nothing, however often it is checked", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("unconfirmed");
    await startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(fake) });
    fake.pay(fake.sessions[0].id, "unconfirmed");

    const result = await checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription });

    expect(result.status).toBe("INCOMPLETE");
    const clinic = await clinicOf(clinicId);
    expect(clinic.status).toBe("PENDING");
    expect(clinicIsOpen(clinic)).toBe(false);
  });

  it("a failed first attempt, then a second one that is paid: the late notice about the first cannot wipe the second", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("recovery");

    // Attempt one: the card needs confirming and the admin gives up.
    await startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(fake) });
    const firstSub = fake.pay(fake.sessions[0].id, "unconfirmed");
    await checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription });
    expect((await billingOf(clinicId))?.status).toBe("INCOMPLETE");

    // Stripe gives up on the first subscription. Its notification has not
    // arrived, so the record still says a first payment is under way.
    fake.subscriptions.set(firstSub, { ...(fake.subscriptions.get(firstSub) as SubscriptionSnapshot), status: "incomplete_expired" });

    // Attempt two, different picks: checkout asks Stripe first, finds the first payment is over, and goes ahead.
    const second = await startCheckout({ clinicId, selection: pick(["KNEE", "HIP"], 1, "MONTH", 8900), actor, origin: ORIGIN, deps: depsFor(fake) });
    expect(second.kind).toBe("redirect");
    const secondPlanId = (await billingOf(clinicId))?.pendingPlanId;
    expect(secondPlanId).not.toBe((await plansOf(clinicId))[0].id);

    // Then the late notice about the first arrives.
    const lateId = `evt_vitest${tag}late`;
    createdEventIds.push(lateId);
    await handleStripeEvent(
      { id: lateId, type: "customer.subscription.updated", livemode: false, data: { object: { id: firstSub, customer: fake.sessions[0].customerId } } },
      { fetchSubscription: fake.fetchSubscription },
    );

    // The second attempt is still the one waiting.
    expect((await billingOf(clinicId))?.pendingPlanId).toBe(secondPlanId);

    // And paying it opens the clinic on the SECOND plan.
    fake.pay(fake.sessions[1].id);
    expect(await checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription })).toMatchObject({ status: "ACTIVE" });
    expect(await clinicOf(clinicId)).toMatchObject({ status: "ACTIVE", categories: ["KNEE", "HIP"] });
  });

  it("a first payment still under way: a bigger second checkout is refused, and paying the first starts only what it was for (security audit, 2026-10-08)", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("paid late");
    await startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(fake) });
    const firstSub = fake.pay(fake.sessions[0].id, "unconfirmed");
    await checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription });
    expect((await billingOf(clinicId))?.status).toBe("INCOMPLETE");
    const firstPlanId = (await billingOf(clinicId))?.pendingPlanId;

    const second = await startCheckout({ clinicId, selection: pick(["KNEE", "HIP"], 3, "MONTH", 26700), actor, origin: ORIGIN, deps: depsFor(fake) });
    expect(second).toMatchObject({ kind: "refused", message: expect.stringContaining("still under way") });
    expect(fake.sessions).toHaveLength(1);
    expect(await plansOf(clinicId)).toHaveLength(1);
    expect((await billingOf(clinicId))?.pendingPlanId).toBe(firstPlanId);

    // The first subscription's payment then goes through.
    fake.subscriptions.set(firstSub, { ...(fake.subscriptions.get(firstSub) as SubscriptionSnapshot), status: "active", latestInvoicePaid: true });
    await checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription });

    expect(await clinicOf(clinicId)).toMatchObject({ status: "ACTIVE", categories: ["KNEE"], surgeonSeats: 1 });
    expect((await billingOf(clinicId))?.currentPlanId).toBe(firstPlanId);
  });

  it("a first payment under way that our record has not heard about yet still stops a second checkout, and the record is brought into line", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("not heard yet");
    await startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(fake) });
    fake.pay(fake.sessions[0].id, "unconfirmed");
    expect((await billingOf(clinicId))?.status).toBe("NONE");

    const second = await startCheckout({ clinicId, selection: pick(["HIP"], 2, "MONTH", 11800), actor, origin: ORIGIN, deps: depsFor(fake) });

    expect(second).toMatchObject({ kind: "refused", message: expect.stringContaining("still under way") });
    expect(fake.sessions).toHaveLength(1);
    expect(await plansOf(clinicId)).toHaveLength(1);
    expect((await billingOf(clinicId))?.status).toBe("INCOMPLETE");
    expect((await clinicOf(clinicId)).status).toBe("PENDING");
  });

  it("a clinic whose subscription ended can buy again, and the new plan replaces the old one", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("again after ending");
    await startCheckout({ clinicId, selection: pick(["KNEE"], 1, "MONTH", 5900), actor, origin: ORIGIN, deps: depsFor(fake) });
    const firstSub = fake.pay(fake.sessions[0].id);
    await checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription });
    fake.subscriptions.set(firstSub, { ...(fake.subscriptions.get(firstSub) as SubscriptionSnapshot), status: "canceled" });
    await checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription });
    expect((await clinicOf(clinicId)).status).toBe("CANCELED");

    const result = await startCheckout({ clinicId, selection: pick(["HIP", "SHOULDER"], 2, "MONTH", 17800), actor, origin: ORIGIN, deps: depsFor(fake) });
    expect(result.kind).toBe("redirect");
    fake.pay(fake.sessions[1].id);
    await checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription });

    expect(await clinicOf(clinicId)).toMatchObject({ status: "ACTIVE", categories: ["SHOULDER", "HIP"], surgeonSeats: 2 });
  });

  it("Check again for a clinic with no checkout, and for an unknown clinic, does nothing", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("never started");
    expect(await checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription })).toMatchObject({ status: "NONE", message: expect.stringContaining("No checkout has been started") });
    expect(await checkPayment({ clinicId: "clinic_that_does_not_exist", gateway: fake.gateway, fetchSubscription: fake.fetchSubscription })).toMatchObject({ status: "NONE" });
  });
});

describe("the card form on our own sign-up page (\"signup-card\", Evan 2026-11-20)", () => {
  const card = (fake: Fake, clinicId: string, selection = pick(["KNEE", "HIP"], 2, "MONTH", 17800), more: Partial<CheckoutDeps> = {}) =>
    startCheckout({ clinicId, selection, actor, origin: ORIGIN, flow: "signup-card", deps: depsFor(fake, more) });

  it("answers with the value Stripe's script draws the form from, never an address, for exactly the same amounts as the hosted page", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("card form");
    const result = await card(fake, clinicId);

    expect(result).toEqual({ kind: "embedded", clientSecret: `${fake.sessions[0].id}_secret_madeup` });
    const params = checkoutSessionParams(fake.sessions[0].args);
    expect(params).toMatchObject({
      ui_mode: "embedded_page",
      redirect_on_completion: "if_required",
      return_url: `${ORIGIN}/onboarding/done`,
      mode: "subscription",
      payment_method_types: ["card"],
      line_items: [{ quantity: 2, price_data: { unit_amount: 8900, recurring: { interval: "month" } } }],
    });
    // A card form has no hosted page's addresses (Stripe refuses them together).
    expect(params).not.toHaveProperty("success_url");
    expect(params).not.toHaveProperty("cancel_url");
    // The plan id still rides on the SUBSCRIPTION, where the webhook looks.
    expect(params.subscription_data?.metadata).toMatchObject({ billingPlanId: (await plansOf(clinicId))[0].id, clinicId });
  });

  it("opening the page three times at once, or again after a refresh: one attempt, one payment page, the same form", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("card form twice");
    const results = await Promise.all([card(fake, clinicId), card(fake, clinicId), card(fake, clinicId)]);
    const again = await card(fake, clinicId);

    expect(new Set([...results, again].map((result) => (result.kind === "embedded" ? result.clientSecret : result.kind)))).toHaveProperty("size", 1);
    expect(fake.sessions).toHaveLength(1);
    expect(await plansOf(clinicId)).toHaveLength(1);
    expect(fake.calls.createCustomer).toBeLessThanOrEqual(3);
    expect(new Set(fake.sessions.map((session) => session.customerId)).size).toBe(1);
  });

  it("a refresh after paying in the form starts nothing new: it goes to the page that confirms the payment", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("card form paid");
    await card(fake, clinicId);
    fake.pay(fake.sessions[0].id);

    expect(await card(fake, clinicId)).toEqual({ kind: "confirming" });
    expect(fake.sessions).toHaveLength(1);
    expect(await plansOf(clinicId)).toHaveLength(1);
  });

  it("the card form and Stripe's hosted page are never both payable: whichever came second closes the other", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("card and hosted");
    const selection = pick(["KNEE"], 1, "MONTH", 5900);
    const hosted = await startCheckout({ clinicId, selection, actor, origin: ORIGIN, deps: depsFor(fake) });
    expect(hosted.kind).toBe("redirect");

    // The same plan, now on the card form: a card form is made (a hosted address is never handed to it), and the hosted page is closed.
    expect((await card(fake, clinicId, selection)).kind).toBe("embedded");
    expect(fake.sessions.map((session) => [session.embedded, session.status])).toEqual([
      [false, "expired"],
      [true, "open"],
    ]);

    // And back to the hosted page (the fallback): the card form is closed in turn.
    expect((await startCheckout({ clinicId, selection, actor, origin: ORIGIN, deps: depsFor(fake) })).kind).toBe("redirect");
    expect(fake.sessions.filter((session) => session.status === "open")).toHaveLength(1);
    const stillOpen = fake.sessions.find((session) => session.status === "open");
    expect(stillOpen?.embedded).toBe(false);
    // Stripe answers the hosted page's key with its first, now closed, page, so a fresh attempt is written for it;
    // the clinic's record waits on the attempt whose page is the one still open.
    expect((await billingOf(clinicId))?.pendingPlanId).toBe(stillOpen?.planId);
  });

  it("a first payment still under way refuses the card form too, so a second subscription cannot start", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("card form under way");
    await card(fake, clinicId, pick(["KNEE"], 1, "MONTH", 5900));
    fake.pay(fake.sessions[0].id, "unconfirmed");
    await checkPayment({ clinicId, gateway: fake.gateway, fetchSubscription: fake.fetchSubscription });

    const second = await card(fake, clinicId, pick(["KNEE", "HIP"], 3, "MONTH", 26700));
    expect(second).toMatchObject({ kind: "refused", message: expect.stringContaining("still under way") });
    expect(fake.sessions).toHaveLength(1);
    expect(fake.subscriptions.size).toBe(1);
  });

  it("is refused before anything is read where checkout is not open, exactly like the hosted page", async () => {
    const fake = fakeStripe();
    const clinicId = await makeClinic("card form closed");
    expect(await card(fake, clinicId, undefined, { isOpen: false })).toEqual({ kind: "refused", message: CHECKOUT_CLOSED_MESSAGE });
    expect(fake.sessions).toHaveLength(0);
    expect(await plansOf(clinicId)).toHaveLength(0);
  });
});
