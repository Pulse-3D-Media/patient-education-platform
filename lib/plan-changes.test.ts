import type { Category } from "./categories";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as billingDb from "./db/billing";
import { reconcileSubscription } from "./db/billing";
import { listSellableCategories } from "./db/category-config";
import { prisma } from "./db/client";
import { setClinicManagedByPulse, setClinicPracticeType, setClinicStatusByStaff } from "./db/clinics";
import { createPricingVersion, getActivePricing, type CurrentPricing } from "./db/pricing";
import { OLD_SHAPE_PRICING } from "./pricing.fixtures";
import { reserveSeat } from "./db/seats";
import type { ChangeRequest, ChangeSeen } from "./plan-change";
import { cancelWaitingChange, confirmAddSeat, confirmPlanChange, findInvoiceToPay, openBillingPortal, reviewAddSeat, reviewPlanChange, type ConfirmResult, type PlanChangeDeps } from "./plan-changes";
import { DEFAULT_PRICING_CONFIG, quote, type PricingConfig } from "./pricing";
import { clinicIsOpen } from "./clinic-status";
import { PULSE_CONTACT_WORDS } from "./brand";
import { fakePlanStripe, type FakePlanStripe } from "./testing/fake-stripe-plans";

/**
 * Changing a plan that is being paid for, end to end on the server side,
 * against the real test database and an in-memory stand-in for Stripe
 * (lib/testing/fake-stripe-plans.ts, which behaves the way real Stripe test
 * mode was seen to behave).
 *
 * Nothing here talks to Stripe, and no real id or key is used. The prices
 * are two pricing versions this file saves and NEVER makes active (only one
 * version can be active in the whole shared table); which one "is active",
 * and which categories are for sale, are handed to the flow by stand-ins.
 *
 * A clinic "that is paying" is written straight into the tables the way a
 * confirmed first checkout leaves them, so each test starts from a known plan.
 */

vi.setConfig({ testTimeout: 40_000 });

vi.mock("./db/pricing", async (original) => ({ ...(await original<typeof import("./db/pricing")>()), getActivePricing: vi.fn() }));
vi.mock("./db/category-config", async (original) => ({ ...(await original<typeof import("./db/category-config")>()), listSellableCategories: vi.fn() }));
// The real lock, wrapped so one test (the control) can take it away and show what it prevents.
vi.mock("./db/billing", async (original) => {
  const actual = await original<typeof import("./db/billing")>();
  return { ...actual, withPlanChangeLock: vi.fn(actual.withPlanChangeLock) };
});

const tag = randomBytes(5).toString("hex");
const ALL: Category[] = ["SPINE", "COMPLEX_SPINE", "KNEE", "SHOULDER", "HIP", "FOOT_ANKLE"];
const ORIGIN = "https://billing-test.example";
const owner = { id: "user_vitest_owner", name: "Vitest Owner" };

/** "Now" for every test: ten days into a thirty-day period, so two thirds of the period is left to charge for. */
const NOW = new Date("2026-10-11T12:00:00.000Z");
const PERIOD_START = new Date("2026-10-01T12:00:00.000Z");
const PERIOD_END = new Date("2026-10-31T12:00:00.000Z");

/** Version B costs more than A: $64 for one category instead of $59. */
const CONFIG_B: PricingConfig = { ...OLD_SHAPE_PRICING, perSeatByCountCents: [6400, 9400, 11400, 13000, 14400, 14400] };

const createdClinicIds: string[] = [];
const createdVersionIds: string[] = [];
let versionA = "";
let versionB = "";
/** Version C has the seat price shape: the rung price for the first seat, $20 for each seat after it. */
let versionC = "";
/** Version D: the seat price shape with extra seats at $0 (an allowed setting on /pulse/pricing). */
let versionD = "";
const CONFIG_D: PricingConfig = { ...DEFAULT_PRICING_CONFIG, extraSeatCents: 0 };

function activeIs(versionId: string, config: PricingConfig) {
  const pricing: CurrentPricing = {
    source: { kind: "version", pinned: false, version: { id: versionId, version: 1, note: "", createdAt: new Date(), createdBy: "", createdByName: "", active: true } },
    config,
  };
  vi.mocked(getActivePricing).mockResolvedValue(pricing);
}

type Fixture = { clinicId: string; customerId: string; subscriptionId: string; planId: string; fake: FakePlanStripe };

/** A clinic with a paid subscription on version A's prices, as a confirmed first checkout leaves it. */
async function makePayingClinic(
  label: string,
  plan: { categories: Category[]; seats: number; interval?: "MONTH" | "YEAR"; seatPrice?: boolean; version?: { id: string; config: PricingConfig } },
  fake: FakePlanStripe = fakePlanStripe(tag),
): Promise<Fixture> {
  const interval = plan.interval ?? "MONTH";
  // `seatPrice`: on version C's prices (the seat price shape, two lines in Stripe) instead of version A's.
  const config = plan.version?.config ?? (plan.seatPrice ? DEFAULT_PRICING_CONFIG : OLD_SHAPE_PRICING);
  const versionId = plan.version?.id ?? (plan.seatPrice ? versionC : versionA);
  const quoted = quote(config, { seats: plan.seats, categories: plan.categories, interval: interval === "YEAR" ? "year" : "month", founding: false, practiceType: "clinic", sellable: ALL });
  if (!quoted.ok || !quoted.quote.amounts) throw new Error("The fixture plan cannot be quoted.");
  const { perSeatCents, extraSeatCents, totalCents } = quoted.quote.amounts;
  const entitled = quoted.quote.entitledCategories;

  const clinic = await prisma.clinic.create({
    data: { name: `Vitest plan change ${label} ${tag}`, practiceType: "CLINIC", status: "ACTIVE", categories: entitled, surgeonSeats: plan.seats, pricingVersionId: versionId },
    select: { id: true },
  });
  createdClinicIds.push(clinic.id);
  const row = await prisma.billingPlan.create({
    data: { clinicId: clinic.id, pricingVersionId: versionId, categories: plan.categories, entitledCategories: entitled, surgeonSeats: plan.seats, interval, perSeatCents, extraSeatCents, totalCents, acceptedById: owner.id, acceptedByName: owner.name },
    select: { id: true },
  });
  const customerId = fake.newCustomerId();
  const subscriptionId = fake.start({ customerId, planId: row.id, perSeatCents, extraSeatCents, seats: plan.seats, interval, periodStart: PERIOD_START });
  await prisma.clinicBilling.create({
    data: { clinicId: clinic.id, stripeCustomerId: customerId, stripeSubscriptionId: subscriptionId, status: "ACTIVE", currentPlanId: row.id, currentPeriodEnd: fake.subscriptions.get(subscriptionId)?.periodEnd },
  });
  return { clinicId: clinic.id, customerId, subscriptionId, planId: row.id, fake };
}

const depsFor = (fake: FakePlanStripe, more: Partial<PlanChangeDeps> = {}): PlanChangeDeps => ({ gateway: fake.gateway, fetchSubscription: fake.fetchSubscription, isOpen: true, now: NOW, ...more });

/** What the form would send for these picks: the picks, and the total it was showing. */
function ask(categories: Category[], seats: number, interval: "MONTH" | "YEAR", seenTotalCents: number, more: { move?: boolean; version?: string } = {}): ChangeRequest {
  return { selection: { categories, seats, interval, seenVersionId: more.version ?? versionA, seenTotalCents }, moveToCurrentPricing: more.move ?? false };
}

/** Review a change and confirm exactly what the review showed, as the owner pressing both buttons does. */
async function change(f: Fixture, request: ChangeRequest, deps: PlanChangeDeps = depsFor(f.fake)): Promise<ConfirmResult> {
  const review = await reviewPlanChange({ clinicId: f.clinicId, request, deps });
  if (review.kind !== "review") throw new Error(`The review was not offered: ${review.kind}, ${"message" in review ? review.message : ""}`);
  const seen: ChangeSeen = review.now
    ? { timing: "now", at: review.now.at, dueNowCents: review.now.dueNowCents }
    : { timing: "renewal", at: null, dueNowCents: null, waiting: review.renewal?.waiting };
  return confirmPlanChange({ clinicId: f.clinicId, request, seen, actor: owner, deps });
}

/** What Stripe's notification does when it arrives: the same reconcile, from what "Stripe" says now. */
const notify = (f: Fixture) => reconcileSubscription({ clinicId: f.clinicId, subscriptionId: f.subscriptionId, fetchSubscription: f.fake.fetchSubscription, now: NOW });

const clinicOf = (clinicId: string) => prisma.clinic.findUniqueOrThrow({ where: { id: clinicId } });
const billingOf = (clinicId: string) => prisma.clinicBilling.findUniqueOrThrow({ where: { clinicId } });
const plansOf = (clinicId: string) => prisma.billingPlan.findMany({ where: { clinicId }, orderBy: { createdAt: "asc" } });
const logOf = async (clinicId: string) => (await prisma.clinicNote.findMany({ where: { clinicId }, orderBy: { createdAt: "asc" } })).map((note) => note.body);
const sorted = (categories: Category[]) => [...categories].sort();

beforeAll(async () => {
  const staff = { userId: "user_vitest", name: "Vitest" };
  versionA = (await createPricingVersion(OLD_SHAPE_PRICING, "Vitest plan change fixtures A. Never active.", staff)).id;
  versionB = (await createPricingVersion(CONFIG_B, "Vitest plan change fixtures B. Never active.", staff)).id;
  versionC = (await createPricingVersion(DEFAULT_PRICING_CONFIG, "Vitest plan change fixtures C, the seat price shape. Never active.", staff)).id;
  versionD = (await createPricingVersion(CONFIG_D, "Vitest plan change fixtures D, extra seats at $0. Never active.", staff)).id;
  createdVersionIds.push(versionA, versionB, versionC, versionD);
});

beforeEach(() => {
  activeIs(versionA, OLD_SHAPE_PRICING);
  vi.mocked(listSellableCategories).mockResolvedValue(ALL);
});

afterAll(async () => {
  await prisma.clinicNote.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.seatAllocation.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.clinicBilling.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.clinic.updateMany({ where: { id: { in: createdClinicIds } }, data: { pricingVersionId: null } });
  await prisma.billingPlan.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.clinic.deleteMany({ where: { id: { in: createdClinicIds } } });
  await prisma.pricingVersion.deleteMany({ where: { id: { in: createdVersionIds } } });
  await prisma.$disconnect();
});

// ---------------------------------------------------------------------------

describe("an upgrade starts now, once it is paid for", () => {
  it("more seats: the review shows what Stripe will charge today, and confirming it changes the plan", async () => {
    const f = await makePayingClinic("more seats", { categories: ["KNEE"], seats: 2 });

    // Two seats at $59 become four: $236 a month. Two thirds of the period is left.
    const review = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 4, "MONTH", 23600), deps: depsFor(f.fake) });
    expect(review).toMatchObject({ kind: "review", renewal: null, now: { dueNowCents: 7866, at: NOW, renewsAt: PERIOD_END }, summary: { seats: 4, perSeatCents: 5900, totalCents: 23600, interval: "MONTH" } });
    // Reviewing changed nothing anywhere.
    expect(await plansOf(f.clinicId)).toHaveLength(1);
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ quantity: 2, planId: f.planId });

    const result = await change(f, ask(["KNEE"], 4, "MONTH", 23600));
    expect(result.kind).toBe("changed");

    // Stripe: the same per-seat price, four seats, on a price made for the new plan.
    const plans = await plansOf(f.clinicId);
    expect(plans).toHaveLength(2);
    expect(plans[1]).toMatchObject({ pricingVersionId: versionA, surgeonSeats: 4, perSeatCents: 5900, totalCents: 23600, acceptedById: owner.id, acceptedByName: owner.name });
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ unitAmount: 5900, quantity: 4, planId: plans[1].id, pending: false });

    // The clinic: the new plan is the one in force, the old row is untouched history.
    expect(await billingOf(f.clinicId)).toMatchObject({ status: "ACTIVE", currentPlanId: plans[1].id, pendingPlanId: null, scheduledPlanId: null });
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 4, categories: ["KNEE"], pricingVersionId: versionA, status: "ACTIVE" });
    expect(plans[0]).toMatchObject({ id: f.planId, surgeonSeats: 2 });
    const log = await logOf(f.clinicId);
    expect(log).toHaveLength(1);
    expect(log[0]).toContain("The plan change took effect.");
    expect(log[0]).toContain("The plan is now 1 category, 4 seats.");
  });

  it("one more category: the library opens it as soon as the payment is confirmed, and not before", async () => {
    const f = await makePayingClinic("more categories", { categories: ["KNEE"], seats: 1 });

    // One category is $59, two are $89.
    const result = await change(f, ask(["KNEE", "HIP"], 1, "MONTH", 8900));

    expect(result.kind).toBe("changed");
    expect(sorted((await clinicOf(f.clinicId)).categories)).toEqual(["HIP", "KNEE"]);
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ unitAmount: 8900, quantity: 1 });
  });

  it("a declined card changes NOTHING: the clinic keeps what it had, and can pay on Stripe's page or cancel", async () => {
    const f = await makePayingClinic("declined", { categories: ["KNEE"], seats: 1 });
    f.fake.setCard(f.customerId, "declined");

    const result = await change(f, ask(["KNEE", "HIP"], 1, "MONTH", 8900));

    expect(result).toMatchObject({ kind: "payment-needed", payUrl: expect.stringMatching(/^https:\/\/invoice\.stripe\.com\//) });
    const [, attempted] = await plansOf(f.clinicId);
    // Nothing granted: the plan in force and the library are as they were.
    expect(await billingOf(f.clinicId)).toMatchObject({ status: "ACTIVE", currentPlanId: f.planId, pendingPlanId: attempted.id });
    expect(await clinicOf(f.clinicId)).toMatchObject({ categories: ["KNEE"], surgeonSeats: 1, status: "ACTIVE" });
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ unitAmount: 5900, planId: f.planId, pending: true });
    expect((await logOf(f.clinicId)).at(-1)).toContain("waiting for its payment");

    // A second change is refused while that one waits.
    const second = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 2, "MONTH", 11800), deps: depsFor(f.fake) });
    expect(second).toMatchObject({ kind: "refused", message: expect.stringContaining("waiting for its payment") });

    // The owner cancels it: the unpaid invoice is voided and nothing is left waiting.
    const cancelled = await cancelWaitingChange({ clinicId: f.clinicId, which: "payment", deps: depsFor(f.fake) });
    expect(cancelled).toMatchObject({ ok: true, message: expect.stringContaining("nothing was charged") });
    expect(await billingOf(f.clinicId)).toMatchObject({ currentPlanId: f.planId, pendingPlanId: null });
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ pending: false, planId: f.planId });
    expect((await logOf(f.clinicId)).at(-1)).toContain("was not paid, so the plan stays as it was");
    // Pressing cancel again finds nothing waiting, and says so.
    expect(await cancelWaitingChange({ clinicId: f.clinicId, which: "payment", deps: depsFor(f.fake) })).toMatchObject({ ok: true, message: expect.stringContaining("no change waiting") });
  });

  it("cancelling an upgrade whose payment goes through at that moment does not say nothing was charged (audit M10)", async () => {
    const f = await makePayingClinic("paid while cancelling", { categories: ["KNEE"], seats: 1 });
    f.fake.setCard(f.customerId, "declined");
    expect((await change(f, ask(["KNEE", "HIP"], 1, "MONTH", 8900))).kind).toBe("payment-needed");
    const [, attempted] = await plansOf(f.clinicId);

    // The admin pays on Stripe's page in one tab while pressing Cancel in another: the payment lands just before the void.
    const deps = depsFor(f.fake);
    const voidAfterPaying: typeof deps.gateway.voidInvoice = async (invoiceId) => {
      f.fake.payOpenInvoice(f.subscriptionId);
      return f.fake.gateway.voidInvoice(invoiceId);
    };
    const result = await cancelWaitingChange({ clinicId: f.clinicId, which: "payment", deps: { ...deps, gateway: { ...deps.gateway, voidInvoice: voidAfterPaying } } });

    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("already gone through") });
    expect(result.message).not.toContain("nothing was charged");
    // The page is brought into line with what Stripe says: the change is in force.
    expect(await billingOf(f.clinicId)).toMatchObject({ currentPlanId: attempted.id, pendingPlanId: null });
  });

  it("a card whose bank wants the charge approved: nothing changes until the owner pays on Stripe's page, and then it does", async () => {
    const f = await makePayingClinic("approval", { categories: ["KNEE"], seats: 1 });
    f.fake.setCard(f.customerId, "needs-approval");

    const result = await change(f, ask(["KNEE", "HIP", "SHOULDER"], 1, "MONTH", 10900));
    expect(result.kind).toBe("payment-needed");
    expect((await clinicOf(f.clinicId)).categories).toEqual(["KNEE"]);

    // Where to pay is found from the clinic's own subscription.
    expect(await findInvoiceToPay({ clinicId: f.clinicId, deps: depsFor(f.fake) })).toMatchObject({ ok: true, url: expect.stringMatching(/^https:\/\/invoice\.stripe\.com\//) });

    // The owner approves and pays at Stripe; Stripe's notification arrives.
    f.fake.payOpenInvoice(f.subscriptionId);
    await notify(f);

    const [, paid] = await plansOf(f.clinicId);
    expect(await billingOf(f.clinicId)).toMatchObject({ currentPlanId: paid.id, pendingPlanId: null });
    expect(sorted((await clinicOf(f.clinicId)).categories)).toEqual(["HIP", "KNEE", "SHOULDER"]);
    expect((await logOf(f.clinicId)).at(-1)).toContain("The payment for the plan change was confirmed");
    // The notification arriving again changes nothing and logs nothing.
    const before = (await logOf(f.clinicId)).length;
    await notify(f);
    expect(await logOf(f.clinicId)).toHaveLength(before);
  });

  it("an upgrade nobody pays for is dropped by Stripe after about a day, and the clinic is as it was", async () => {
    const f = await makePayingClinic("expired", { categories: ["KNEE"], seats: 1 });
    f.fake.setCard(f.customerId, "declined");
    await change(f, ask(["KNEE"], 3, "MONTH", 17700));

    f.fake.expirePending(f.subscriptionId);
    await notify(f);

    expect(await billingOf(f.clinicId)).toMatchObject({ currentPlanId: f.planId, pendingPlanId: null, status: "ACTIVE" });
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 1 });
  });
});

describe("everything else starts at the next renewal", () => {
  it("fewer seats: scheduled, nothing charged, nothing changed until the renewal, then applied", async () => {
    const f = await makePayingClinic("fewer seats", { categories: ["KNEE", "HIP"], seats: 4 });

    const review = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE", "HIP"], 2, "MONTH", 17800), deps: depsFor(f.fake) });
    expect(review).toMatchObject({ kind: "review", now: null, renewal: { at: PERIOD_END, why: "reduction", replaces: false } });

    const result = await change(f, ask(["KNEE", "HIP"], 2, "MONTH", 17800));
    expect(result).toMatchObject({ kind: "scheduled", at: PERIOD_END });

    const [, later] = await plansOf(f.clinicId);
    // Scheduled, and nothing else: the plan in force, the seats and what Stripe charges are untouched.
    expect(await billingOf(f.clinicId)).toMatchObject({ currentPlanId: f.planId, scheduledPlanId: later.id, scheduledChangeAt: PERIOD_END });
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 4 });
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ quantity: 4, planId: f.planId, scheduled: { quantity: 2, planId: later.id } });
    expect(f.fake.calls.applyUpgrade).toBe(0);
    expect((await logOf(f.clinicId)).at(-1)).toContain("A plan change is scheduled for 2026-10-31 12:00 UTC");

    // Notifications before the renewal, however many, grant nothing early.
    await notify(f);
    await notify(f);
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 4 });
    expect(await logOf(f.clinicId)).toHaveLength(1);

    // The renewal: Stripe moves the subscription, and tells us.
    f.fake.renew(f.subscriptionId);
    await notify(f);
    expect(await billingOf(f.clinicId)).toMatchObject({ currentPlanId: later.id, scheduledPlanId: null, scheduledChangeAt: null, status: "ACTIVE" });
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 2, status: "ACTIVE" });
    expect((await logOf(f.clinicId)).at(-1)).toContain("The scheduled plan change took effect.");
  });

  it("a mixed change (one category added, another removed) is scheduled whole: the added category is NOT granted early", async () => {
    const f = await makePayingClinic("mixed", { categories: ["KNEE", "HIP"], seats: 2 });

    // Swap HIP for SHOULDER and add a seat: adds and takes away, so it all waits.
    const review = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE", "SHOULDER"], 3, "MONTH", 26700), deps: depsFor(f.fake) });
    expect(review).toMatchObject({ kind: "review", now: null, renewal: { why: "mixed" } });
    expect((await change(f, ask(["KNEE", "SHOULDER"], 3, "MONTH", 26700))).kind).toBe("scheduled");

    await notify(f);
    expect(sorted((await clinicOf(f.clinicId)).categories)).toEqual(["HIP", "KNEE"]);
    expect((await clinicOf(f.clinicId)).surgeonSeats).toBe(2);

    f.fake.renew(f.subscriptionId);
    await notify(f);
    expect(sorted((await clinicOf(f.clinicId)).categories)).toEqual(["KNEE", "SHOULDER"]);
    expect((await clinicOf(f.clinicId)).surgeonSeats).toBe(3);
  });

  it("monthly to yearly waits for the renewal, and Stripe is then charging the whole year's price on a yearly interval", async () => {
    const f = await makePayingClinic("to yearly", { categories: ["KNEE"], seats: 3 });

    // $59 a month; a year is charged as 10 months: $590 a seat, $1,770 for three.
    const review = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 3, "YEAR", 177000), deps: depsFor(f.fake) });
    expect(review).toMatchObject({ kind: "review", renewal: { why: "interval" }, summary: { interval: "YEAR", perSeatCents: 59000, totalCents: 177000 } });
    expect((await change(f, ask(["KNEE"], 3, "YEAR", 177000))).kind).toBe("scheduled");
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ unitAmount: 5900, interval: "MONTH" });

    f.fake.renew(f.subscriptionId);
    await notify(f);
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ unitAmount: 59000, interval: "YEAR", quantity: 3 });
    const [, yearly] = await plansOf(f.clinicId);
    expect(yearly).toMatchObject({ interval: "YEAR", perSeatCents: 59000, totalCents: 177000 });
    expect((await billingOf(f.clinicId)).currentPlanId).toBe(yearly.id);
  });

  it("a yearly plan can be upgraded now too, charged for the rest of the year", async () => {
    const f = await makePayingClinic("yearly upgrade", { categories: ["KNEE"], seats: 1, interval: "YEAR" });

    // $590 a seat a year; two seats is $1,180. 355 of 365 days are left.
    const review = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 2, "YEAR", 118000), deps: depsFor(f.fake) });
    expect(review).toMatchObject({ kind: "review", now: { dueNowCents: Math.round((118000 * 355) / 365) - Math.round((59000 * 355) / 365) } });
    expect((await change(f, ask(["KNEE"], 2, "YEAR", 118000))).kind).toBe("changed");
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ unitAmount: 59000, interval: "YEAR", quantity: 2 });
  });

  it("a scheduled change can be cancelled, and replaced, with never more than one schedule", async () => {
    const f = await makePayingClinic("replace", { categories: ["KNEE", "HIP"], seats: 4 });

    await change(f, ask(["KNEE", "HIP"], 3, "MONTH", 26700));
    const first = (await billingOf(f.clinicId)).scheduledPlanId;

    // A different change takes its place, in the same schedule; the review says so.
    const review = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 4, "MONTH", 23600), deps: depsFor(f.fake) });
    expect(review).toMatchObject({ kind: "review", renewal: { why: "reduction", replaces: true } });
    await change(f, ask(["KNEE"], 4, "MONTH", 23600));
    const second = (await billingOf(f.clinicId)).scheduledPlanId;
    expect(second).not.toBe(first);
    expect(f.fake.onStripe(f.subscriptionId).scheduled).toMatchObject({ planId: second, quantity: 4 });
    expect(f.fake.calls.scheduleChange).toBe(2);

    // An upgrade is refused while a change is scheduled: one change at a time.
    const upgrade = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE", "HIP"], 5, "MONTH", 44500), deps: depsFor(f.fake) });
    expect(upgrade).toMatchObject({ kind: "refused", message: expect.stringContaining("already scheduled") });

    // Cancelled: nothing is scheduled, and the renewal changes nothing.
    expect(await cancelWaitingChange({ clinicId: f.clinicId, which: "scheduled", deps: depsFor(f.fake) })).toMatchObject({ ok: true, message: expect.stringContaining("Your plan stays as it is") });
    expect(await billingOf(f.clinicId)).toMatchObject({ scheduledPlanId: null, scheduledChangeAt: null, currentPlanId: f.planId });
    expect((await logOf(f.clinicId)).at(-1)).toContain("The scheduled plan change was cancelled.");
    f.fake.renew(f.subscriptionId);
    await notify(f);
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 4 });
    expect(sorted((await clinicOf(f.clinicId)).categories)).toEqual(["HIP", "KNEE"]);
  });

  it("the same scheduled change asked for twice is one change", async () => {
    const f = await makePayingClinic("twice", { categories: ["KNEE"], seats: 3 });
    const request = ask(["KNEE"], 2, "MONTH", 11800);
    const seen: ChangeSeen = { timing: "renewal", at: null, dueNowCents: null };

    const [a, b] = await Promise.all([
      confirmPlanChange({ clinicId: f.clinicId, request, seen, actor: owner, deps: depsFor(f.fake) }),
      confirmPlanChange({ clinicId: f.clinicId, request, seen, actor: owner, deps: depsFor(f.fake) }),
    ]);

    expect([a.kind, b.kind].sort()).toEqual(["changed", "scheduled"]); // one scheduled it, the other was told it is already done
    expect(f.fake.calls.scheduleChange).toBe(1);
    expect(f.fake.onStripe(f.subscriptionId).scheduled).toMatchObject({ quantity: 2 });
  });

  it("a confirmation from an old review does not replace a change scheduled after that review (audit M11)", async () => {
    const f = await makePayingClinic("old review", { categories: ["KNEE", "HIP"], seats: 4 });

    // Admin A reviews "three seats" while nothing is waiting, and leaves the page open.
    const requestA = ask(["KNEE", "HIP"], 3, "MONTH", 26700);
    const reviewA = await reviewPlanChange({ clinicId: f.clinicId, request: requestA, deps: depsFor(f.fake) });
    if (reviewA.kind !== "review" || !reviewA.renewal) throw new Error("expected a renewal review");
    expect(reviewA.renewal).toMatchObject({ replaces: false, waiting: "" });

    // Admin B schedules a different change in the meantime.
    expect((await change(f, ask(["KNEE"], 4, "MONTH", 23600))).kind).toBe("scheduled");
    const fromB = (await billingOf(f.clinicId)).scheduledPlanId;

    // A presses Confirm on the old review: refused as out of date, and B's change stays.
    const late = await confirmPlanChange({ clinicId: f.clinicId, request: requestA, seen: { timing: "renewal", at: null, dueNowCents: null, waiting: reviewA.renewal.waiting }, actor: owner, deps: depsFor(f.fake) });
    expect(late).toMatchObject({ kind: "stale" });
    expect(f.fake.calls.scheduleChange).toBe(1);
    expect((await billingOf(f.clinicId)).scheduledPlanId).toBe(fromB);
    expect(f.fake.onStripe(f.subscriptionId).scheduled).toMatchObject({ planId: fromB });
  });

  it("cancelling the change a page showed does not cancel a newer one that took its place (audit M11)", async () => {
    const f = await makePayingClinic("old cancel", { categories: ["KNEE", "HIP"], seats: 4 });
    await change(f, ask(["KNEE", "HIP"], 3, "MONTH", 26700));
    const shown = (await billingOf(f.clinicId)).scheduledPlanId as string;

    // Another admin replaces it before the Cancel button on the first page is pressed.
    await change(f, ask(["KNEE"], 4, "MONTH", 23600));
    const newer = (await billingOf(f.clinicId)).scheduledPlanId;

    const cancelled = await cancelWaitingChange({ clinicId: f.clinicId, which: "scheduled", expected: shown, deps: depsFor(f.fake) });
    expect(cancelled).toMatchObject({ ok: false, message: expect.stringContaining("changed since this page") });
    expect((await billingOf(f.clinicId)).scheduledPlanId).toBe(newer);
    expect(f.fake.onStripe(f.subscriptionId).scheduled).toMatchObject({ planId: newer });

    // Cancelling the one that is actually waiting still works.
    expect(await cancelWaitingChange({ clinicId: f.clinicId, which: "scheduled", expected: newer as string, deps: depsFor(f.fake) })).toMatchObject({ ok: true });
    expect((await billingOf(f.clinicId)).scheduledPlanId).toBeNull();
  });

  it("after a scheduled change has happened, the spent schedule is let go before the next change or a visit to Stripe's billing page", async () => {
    const f = await makePayingClinic("spent", { categories: ["KNEE"], seats: 3 });
    await change(f, ask(["KNEE"], 2, "MONTH", 11800));
    f.fake.renew(f.subscriptionId);
    await notify(f);
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ hasSchedule: true, scheduled: null });
    // With the schedule still attached, Stripe would refuse a cancellation.
    expect(() => f.fake.cancelAtPeriodEnd(f.subscriptionId)).toThrow();

    const visit = await openBillingPortal({ clinicId: f.clinicId, origin: ORIGIN, deps: depsFor(f.fake) });
    expect(visit.ok).toBe(true);
    expect(f.fake.onStripe(f.subscriptionId).hasSchedule).toBe(false);
    expect(() => f.fake.cancelAtPeriodEnd(f.subscriptionId)).not.toThrow();
  });
});

describe("prices: a clinic keeps the prices it signed up at unless its owner chooses to move", () => {
  it("with newer, dearer prices active, a change is still quoted at the clinic's own prices", async () => {
    const f = await makePayingClinic("pinned", { categories: ["KNEE"], seats: 1 });
    activeIs(versionB, CONFIG_B);

    // The clinic's own version: $59 a seat. Not the active $64.
    expect((await change(f, ask(["KNEE"], 2, "MONTH", 11800))).kind).toBe("changed");
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ unitAmount: 5900, quantity: 2 });
    expect((await clinicOf(f.clinicId)).pricingVersionId).toBe(versionA);

    // A form claiming the active version without asking to move is out of date, and nothing is made.
    const forged = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 3, "MONTH", 19200, { version: versionB }), deps: depsFor(f.fake) });
    expect(forged.kind).toBe("stale");
    // No notification and no page load ever moves the clinic to the active prices.
    await notify(f);
    expect((await clinicOf(f.clinicId)).pricingVersionId).toBe(versionA);
    expect(f.fake.onStripe(f.subscriptionId).unitAmount).toBe(5900);
  });

  it("'move to current pricing' is a renewal change with its new total shown first, and it re-pins the clinic only when it takes effect", async () => {
    const f = await makePayingClinic("move", { categories: ["KNEE"], seats: 2 });
    activeIs(versionB, CONFIG_B);

    // The same plan at version B: $64 a seat, $128 for two.
    const request = ask(["KNEE"], 2, "MONTH", 12800, { move: true, version: versionB });
    const review = await reviewPlanChange({ clinicId: f.clinicId, request, deps: depsFor(f.fake) });
    expect(review).toMatchObject({ kind: "review", now: null, renewal: { why: "pricing" }, summary: { perSeatCents: 6400, totalCents: 12800, versionId: versionB } });

    // Adding a seat at the same time is still one renewal change, never part now and part later.
    const both = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 3, "MONTH", 19200, { move: true, version: versionB }), deps: depsFor(f.fake) });
    expect(both).toMatchObject({ kind: "review", now: null, renewal: { why: "pricing" } });

    expect((await change(f, request)).kind).toBe("scheduled");
    expect((await clinicOf(f.clinicId)).pricingVersionId).toBe(versionA);
    expect(f.fake.onStripe(f.subscriptionId).unitAmount).toBe(5900);

    f.fake.renew(f.subscriptionId);
    await notify(f);
    expect((await clinicOf(f.clinicId)).pricingVersionId).toBe(versionB);
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ unitAmount: 6400, quantity: 2 });
  });

  it("no founding discount is ever applied to a change, whatever the prices say", async () => {
    const f = await makePayingClinic("founding", { categories: ["KNEE"], seats: 1 });
    const withOffer = { ...CONFIG_B, foundingDiscountBp: 2000 };
    activeIs(versionB, withOffer);

    const review = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 1, "MONTH", 6400, { move: true, version: versionB }), deps: depsFor(f.fake) });
    expect(review).toMatchObject({ kind: "review", summary: { perSeatCents: 6400 } });
  });
});

describe("nobody pays an amount they did not see", () => {
  it("a total that is not the server's, a different amount due, an old review, or the wrong kind of change: nothing is done", async () => {
    const f = await makePayingClinic("stale", { categories: ["KNEE"], seats: 2 });
    const request = ask(["KNEE"], 4, "MONTH", 23600);
    const confirm = (seen: ChangeSeen, r = request, now = NOW) => confirmPlanChange({ clinicId: f.clinicId, request: r, seen, actor: owner, deps: depsFor(f.fake, { now }) });

    // A forged total on the form.
    expect((await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 4, "MONTH", 100), deps: depsFor(f.fake) })).kind).toBe("stale");
    expect((await confirm({ timing: "now", at: NOW, dueNowCents: 7866 }, ask(["KNEE"], 4, "MONTH", 100))).kind).toBe("stale");
    // A forged amount due today.
    expect((await confirm({ timing: "now", at: NOW, dueNowCents: 1 })).kind).toBe("stale");
    // A review from yesterday, and one from the future.
    expect((await confirm({ timing: "now", at: new Date(NOW.getTime() - 24 * 3600_000), dueNowCents: 7866 })).kind).toBe("stale");
    expect((await confirm({ timing: "now", at: new Date(NOW.getTime() + 3600_000), dueNowCents: 7866 })).kind).toBe("stale");
    // An upgrade confirmed as if it had been reviewed as a renewal change.
    expect((await confirm({ timing: "renewal", at: null, dueNowCents: null })).kind).toBe("stale");

    expect(await plansOf(f.clinicId)).toHaveLength(1);
    expect(f.fake.calls).toMatchObject({ applyUpgrade: 0, scheduleChange: 0, ensurePrice: 0 });
    expect(await logOf(f.clinicId)).toHaveLength(0);

    // The amount for the moment that was reviewed is the amount charged, even confirmed a few minutes later.
    const later = new Date(NOW.getTime() + 5 * 60_000);
    expect((await confirm({ timing: "now", at: NOW, dueNowCents: 7866 }, request, later)).kind).toBe("changed");
  });

  it("picking the plan the clinic already has is not a change", async () => {
    const f = await makePayingClinic("same", { categories: ["KNEE", "HIP"], seats: 2 });
    const review = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["HIP", "KNEE"], 2, "MONTH", 17800), deps: depsFor(f.fake) });
    expect(review).toMatchObject({ kind: "same" });
    expect(await plansOf(f.clinicId)).toHaveLength(1);
  });
});

describe("the seat floor", () => {
  const seat = (clinicId: string, n: number) => prisma.seatAllocation.create({ data: { clinicId, clerkUserId: `user_vitest${tag}x${n}`, syncState: "SYNCED" } });

  it("seats cannot be scheduled below the number taken; the refusal says what to do and nothing is made", async () => {
    const f = await makePayingClinic("floor", { categories: ["KNEE"], seats: 3 });
    for (const n of [1, 2, 3]) await seat(f.clinicId, n);

    const result = await confirmPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 2, "MONTH", 11800), seen: { timing: "renewal", at: null, dueNowCents: null }, actor: owner, deps: depsFor(f.fake) });

    expect(result).toMatchObject({ kind: "refused", message: expect.stringContaining("3 seats are taken") });
    expect(await plansOf(f.clinicId)).toHaveLength(1);
    expect(f.fake.calls.scheduleChange).toBe(0);
    expect((await billingOf(f.clinicId)).scheduledPlanId).toBeNull();
  });

  it("while a reduction is scheduled, nobody can be seated past the lower number; cancelling the change lifts that", async () => {
    const f = await makePayingClinic("floor held", { categories: ["KNEE"], seats: 4 });
    for (const n of [1, 2]) await seat(f.clinicId, n);
    expect((await change(f, ask(["KNEE"], 2, "MONTH", 11800))).kind).toBe("scheduled");

    // Two of four seats are taken, so the plan has room; the scheduled drop to two is what stops a third.
    const refused = await reserveSeat(f.clinicId, `user_vitest${tag}x3`);
    expect(refused).toMatchObject({ held: false, scheduledSeats: 2 });
    expect(await prisma.seatAllocation.count({ where: { clinicId: f.clinicId } })).toBe(2);

    await cancelWaitingChange({ clinicId: f.clinicId, which: "scheduled", deps: depsFor(f.fake) });
    expect(await reserveSeat(f.clinicId, `user_vitest${tag}x3`)).toMatchObject({ held: true, fresh: true });
  });

  it("asked again when the change takes effect: a plan that lands short of the seats taken is applied, and the log says so", async () => {
    const f = await makePayingClinic("floor effect", { categories: ["KNEE"], seats: 4 });
    for (const n of [1, 2]) await seat(f.clinicId, n);
    await change(f, ask(["KNEE"], 2, "MONTH", 11800));
    // A third seat appears anyway (written straight to the table, as nothing in the app can now do).
    await seat(f.clinicId, 3);

    f.fake.renew(f.subscriptionId);
    await notify(f);

    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 2 });
    expect(await prisma.seatAllocation.count({ where: { clinicId: f.clinicId } })).toBe(3); // nobody was removed
    expect((await logOf(f.clinicId)).at(-1)).toContain("1 more than the 2 the plan now pays for");
  });
});

describe("one change at a time", () => {
  it("two different upgrades at once: one happens, the other is told the plan has moved", async () => {
    const f = await makePayingClinic("two tabs", { categories: ["KNEE"], seats: 1 });
    const a = ask(["KNEE"], 2, "MONTH", 11800);
    const b = ask(["KNEE"], 3, "MONTH", 17700);
    const dueFor = (seats: number) => Math.round((5900 * seats * 2) / 3) - Math.round((5900 * 2) / 3);

    const results = await Promise.all([
      confirmPlanChange({ clinicId: f.clinicId, request: a, seen: { timing: "now", at: NOW, dueNowCents: dueFor(2) }, actor: owner, deps: depsFor(f.fake) }),
      confirmPlanChange({ clinicId: f.clinicId, request: b, seen: { timing: "now", at: NOW, dueNowCents: dueFor(3) }, actor: owner, deps: depsFor(f.fake) }),
    ]);

    expect(results.map((result) => result.kind).sort()).toEqual(["changed", "refused"]);
    expect(f.fake.calls.applyUpgrade).toBe(1);
    const stripe = f.fake.onStripe(f.subscriptionId);
    expect([2, 3]).toContain(stripe.quantity);
    // What the clinic has is what Stripe charges for.
    expect((await clinicOf(f.clinicId)).surgeonSeats).toBe(stripe.quantity);
    expect((await billingOf(f.clinicId)).currentPlanId).toBe(stripe.planId);
  });

  /** Start `second` while `first` is in the middle of its Stripe call, and report whether `second` got to Stripe before `first` finished. */
  async function overlap(f: Fixture) {
    const dueFor = (seats: number) => Math.round((5900 * seats * 2) / 3) - Math.round((5900 * 2) / 3);
    let second: Promise<ConfirmResult> | null = null;
    let secondReachedStripeFirst = false;
    f.fake.beforeNextChange(async () => {
      second = confirmPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 3, "MONTH", 17700), seen: { timing: "now", at: NOW, dueNowCents: dueFor(3) }, actor: owner, deps: depsFor(f.fake) });
      // Long enough for an unblocked request to finish several times over.
      await Promise.race([second.then(() => undefined), new Promise((resolve) => setTimeout(resolve, 4000))]);
      secondReachedStripeFirst = f.fake.calls.applyUpgrade > 1;
    });
    const first = await confirmPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 2, "MONTH", 11800), seen: { timing: "now", at: NOW, dueNowCents: dueFor(2) }, actor: owner, deps: depsFor(f.fake) });
    const secondResult = await (second as unknown as Promise<ConfirmResult>);
    return { first, second: secondResult, secondReachedStripeFirst };
  }

  it("forced overlap: a second change started while the first is at Stripe waits for it, and is then refused", async () => {
    const f = await makePayingClinic("overlap", { categories: ["KNEE"], seats: 1 });

    const { first, second, secondReachedStripeFirst } = await overlap(f);

    expect(secondReachedStripeFirst).toBe(false);
    expect(first.kind).toBe("changed");
    expect(second.kind).toBe("refused");
    expect(f.fake.calls.applyUpgrade).toBe(1);
    expect(f.fake.onStripe(f.subscriptionId).quantity).toBe(2);
    expect((await clinicOf(f.clinicId)).surgeonSeats).toBe(2);
  });

  it("control: without the plan change lock around the Stripe call, both changes reach Stripe", async () => {
    const f = await makePayingClinic("overlap control", { categories: ["KNEE"], seats: 1 });
    // Take the lock away for this test only, and let the plan row be written without it too.
    const noLock = async <T,>(_clinicId: string, work: (ensureHeld?: () => void) => Promise<T>) => work();
    vi.mocked(billingDb.withPlanChangeLock).mockImplementation(noLock as typeof billingDb.withPlanChangeLock);
    try {
      const { secondReachedStripeFirst } = await overlap(f);
      // This is what the lock prevents: the second change got in while the first was still at Stripe.
      expect(secondReachedStripeFirst).toBe(true);
      expect(f.fake.calls.applyUpgrade).toBe(2);
    } finally {
      const actual = await vi.importActual<typeof import("./db/billing")>("./db/billing");
      vi.mocked(billingDb.withPlanChangeLock).mockImplementation(actual.withPlanChangeLock);
    }
  });
});

describe("who may change a plan here", () => {
  it("refuses a managed clinic, a hospital, a clinic paused by hand, and a deployment where card payment is shut, with nothing made", async () => {
    const request = ask(["KNEE"], 2, "MONTH", 11800);
    const staff = "Vitest Staff";

    const managed = await makePayingClinic("managed", { categories: ["KNEE"], seats: 1 });
    await setClinicManagedByPulse(managed.clinicId, true, staff);
    const hospital = await makePayingClinic("hospital", { categories: ["KNEE"], seats: 1 });
    await setClinicPracticeType(hospital.clinicId, "HOSPITAL", staff);
    const paused = await makePayingClinic("paused", { categories: ["KNEE"], seats: 1 });
    await setClinicStatusByStaff(paused.clinicId, "PAUSED", "Vitest", staff);
    const shut = await makePayingClinic("shut", { categories: ["KNEE"], seats: 1 });

    for (const [f, deps, words] of [
      [managed, depsFor(managed.fake), "managed by Pulse 3D"],
      [hospital, depsFor(hospital.fake), "Hospitals"],
      [paused, depsFor(paused.fake), "paused this clinic by hand"],
      [shut, depsFor(shut.fake, { isOpen: false }), "not open yet"],
    ] as const) {
      expect(await reviewPlanChange({ clinicId: f.clinicId, request, deps })).toMatchObject({ kind: "refused", message: expect.stringContaining(words) });
      const confirmed = await confirmPlanChange({ clinicId: f.clinicId, request, seen: { timing: "now", at: NOW, dueNowCents: 3933 }, actor: owner, deps });
      expect(confirmed).toMatchObject({ kind: "refused", message: expect.stringContaining(words) });
      expect(await plansOf(f.clinicId)).toHaveLength(1);
      expect(f.fake.calls).toMatchObject({ applyUpgrade: 0, scheduleChange: 0, ensurePrice: 0 });
    }

    // A managed clinic gets no billing page and no cancel button either.
    expect(await openBillingPortal({ clinicId: managed.clinicId, origin: ORIGIN, deps: depsFor(managed.fake) })).toMatchObject({ ok: false });
    expect(await cancelWaitingChange({ clinicId: managed.clinicId, which: "scheduled", deps: depsFor(managed.fake) })).toMatchObject({ ok: false });
    expect(managed.fake.calls.createPortalSession).toBe(0);
  });

  it("a clinic Pulse staff never marked (UNKNOWN) changes its plan like any clinic", async () => {
    const f = await makePayingClinic("unknown", { categories: ["KNEE"], seats: 1 });
    await prisma.clinic.update({ where: { id: f.clinicId }, data: { practiceType: "UNKNOWN" } });

    expect((await change(f, ask(["KNEE"], 2, "MONTH", 11800))).kind).toBe("changed");
    expect((await clinicOf(f.clinicId)).practiceType).toBe("UNKNOWN");
  });

  it("refuses more seats than the Clinic maximum, a category that is not for sale, and a subscription that is set to end", async () => {
    const f = await makePayingClinic("limits", { categories: ["KNEE"], seats: 2 });

    const big = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 11, "MONTH", 64900), deps: depsFor(f.fake) });
    expect(big).toMatchObject({ kind: "refused", message: expect.stringContaining("More than 10 seats") });

    vi.mocked(listSellableCategories).mockResolvedValue(ALL.filter((category) => category !== "HIP"));
    const offSale = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE", "HIP"], 2, "MONTH", 17800), deps: depsFor(f.fake) });
    expect(offSale).toMatchObject({ kind: "refused", message: expect.stringContaining("Not for sale") });

    await prisma.clinicBilling.update({ where: { clinicId: f.clinicId }, data: { cancelAt: PERIOD_END } });
    const ending = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 3, "MONTH", 17700), deps: depsFor(f.fake) });
    expect(ending).toMatchObject({ kind: "refused", message: expect.stringContaining("set to end") });
    expect(await plansOf(f.clinicId)).toHaveLength(1);
  });

  it("a category the clinic already has can be kept through a change after it comes off sale", async () => {
    const f = await makePayingClinic("off sale kept", { categories: ["KNEE", "HIP"], seats: 1 });
    vi.mocked(listSellableCategories).mockResolvedValue(ALL.filter((category) => category !== "HIP"));

    expect((await change(f, ask(["KNEE", "HIP"], 2, "MONTH", 17800))).kind).toBe("changed");
    expect(sorted((await clinicOf(f.clinicId)).categories)).toEqual(["HIP", "KNEE"]);
  });

  it("one clinic's change never touches another clinic", async () => {
    const fake = fakePlanStripe(tag);
    const mine = await makePayingClinic("mine", { categories: ["KNEE"], seats: 1 }, fake);
    const theirs = await makePayingClinic("theirs", { categories: ["KNEE"], seats: 1 }, fake);

    await change(mine, ask(["KNEE", "HIP"], 3, "MONTH", 26700));

    expect(await clinicOf(theirs.clinicId)).toMatchObject({ surgeonSeats: 1, categories: ["KNEE"] });
    expect(await billingOf(theirs.clinicId)).toMatchObject({ currentPlanId: theirs.planId, pendingPlanId: null, scheduledPlanId: null });
    expect(fake.onStripe(theirs.subscriptionId)).toMatchObject({ quantity: 1, planId: theirs.planId });
    expect(await logOf(theirs.clinicId)).toHaveLength(0);
  });
});

describe("when Stripe or the server fails partway", () => {
  it("Stripe not answering for the change: nothing is changed, and trying again works", async () => {
    const f = await makePayingClinic("outage", { categories: ["KNEE"], seats: 1 });
    f.fake.failNext.applyUpgrade = true;

    await expect(change(f, ask(["KNEE"], 2, "MONTH", 11800))).rejects.toThrow();
    expect(await billingOf(f.clinicId)).toMatchObject({ currentPlanId: f.planId, pendingPlanId: null });
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 1 });
    expect(f.fake.onStripe(f.subscriptionId).quantity).toBe(1);

    expect((await change(f, ask(["KNEE"], 2, "MONTH", 11800))).kind).toBe("changed");
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 2 });
  });

  it("the server stopping after Stripe made the change loses nothing: Stripe's notification applies it", async () => {
    const f = await makePayingClinic("lost", { categories: ["KNEE"], seats: 1 });
    // The reconcile straight after the change cannot ask Stripe; the change itself went through.
    let asked = 0;
    const flaky = async (id: string) => {
      asked += 1;
      if (asked === 1) throw new Error("made-up outage");
      return f.fake.fetchSubscription(id);
    };

    await expect(change(f, ask(["KNEE"], 2, "MONTH", 11800), depsFor(f.fake, { fetchSubscription: flaky }))).rejects.toThrow();
    expect(f.fake.onStripe(f.subscriptionId).quantity).toBe(2); // Stripe charged and changed it
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 1 }); // we have not caught up yet

    await notify(f);
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 2 });
    expect((await billingOf(f.clinicId)).currentPlanId).toBe(f.fake.onStripe(f.subscriptionId).planId);
  });

  it("a price in Stripe marked with a plan that is not this clinic's is not acted on, and is flagged for a person", async () => {
    const fake = fakePlanStripe(tag);
    const f = await makePayingClinic("strange", { categories: ["KNEE"], seats: 1 }, fake);
    const other = await makePayingClinic("strange other", { categories: ["KNEE", "HIP"], seats: 5 }, fake);
    // By hand in "Stripe": this clinic's subscription is moved to a price made for the OTHER clinic's plan.
    const sub = fake.subscriptions.get(f.subscriptionId);
    if (!sub) throw new Error("fixture");
    sub.priceId = (await fake.gateway.ensurePrice({ planId: other.planId, charge: { perSeatCents: 8900, extraSeatCents: null, seats: 5 }, interval: "MONTH" })).planPriceId;
    sub.quantity = 5;

    const result = await notify(f);

    expect(result.outcome).toContain("Needs a look");
    expect(await billingOf(f.clinicId)).toMatchObject({ currentPlanId: f.planId });
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 1, categories: ["KNEE"] });
  });
});

describe("Stripe's billing page, and recovering from a failed payment", () => {
  it("opens for the clinic's own Stripe customer and nobody else's, and comes back to a trusted address", async () => {
    const fake = fakePlanStripe(tag);
    const mine = await makePayingClinic("portal mine", { categories: ["KNEE"], seats: 1 }, fake);
    const theirs = await makePayingClinic("portal theirs", { categories: ["KNEE"], seats: 1 }, fake);

    const visit = await openBillingPortal({ clinicId: mine.clinicId, origin: ORIGIN, deps: depsFor(fake) });

    expect(visit).toMatchObject({ ok: true, url: expect.stringMatching(/^https:\/\/billing\.stripe\.com\//) });
    // The flow takes a clinic id from the server and nothing else: there is no customer id to forge.
    expect(fake.portalVisits).toEqual([{ customerId: mine.customerId, returnUrl: `${ORIGIN}/admin/billing?from=stripe` }]);
    expect(fake.portalVisits[0].customerId).not.toBe(theirs.customerId);
  });

  it("is refused for a clinic that never paid by card, and where card payment is shut", async () => {
    const fake = fakePlanStripe(tag);
    const clinic = await prisma.clinic.create({ data: { name: `Vitest plan change never paid ${tag}`, status: "PENDING" }, select: { id: true } });
    createdClinicIds.push(clinic.id);
    expect(await openBillingPortal({ clinicId: clinic.id, origin: ORIGIN, deps: depsFor(fake) })).toMatchObject({ ok: false, message: expect.stringContaining("not paid by card") });

    const f = await makePayingClinic("portal shut", { categories: ["KNEE"], seats: 1 }, fake);
    expect(await openBillingPortal({ clinicId: f.clinicId, origin: ORIGIN, deps: depsFor(fake, { isOpen: false }) })).toMatchObject({ ok: false });
    expect(fake.calls.createPortalSession).toBe(0);
  });

  it("a failed renewal: the clinic is in grace, can find the invoice to pay, is refused a plan change, and recovers once Stripe says it is paid", async () => {
    const f = await makePayingClinic("recover", { categories: ["KNEE"], seats: 2 });
    f.fake.setCard(f.customerId, "declined");
    f.fake.renew(f.subscriptionId);
    await notify(f);

    const pastDue = await clinicOf(f.clinicId);
    expect(pastDue.status).toBe("PAST_DUE");
    expect(clinicIsOpen({ status: pastDue.status, graceEndsAt: pastDue.graceEndsAt }, NOW)).toBe(true);

    // A plan change has to wait until the missed payment is settled.
    const blocked = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 3, "MONTH", 17700), deps: depsFor(f.fake) });
    expect(blocked).toMatchObject({ kind: "refused", message: expect.stringContaining("did not go through") });

    // The way out: Stripe's page for that invoice, and Stripe's billing page to change the card. Both reachable.
    expect(await findInvoiceToPay({ clinicId: f.clinicId, deps: depsFor(f.fake) })).toMatchObject({ ok: true, url: expect.stringMatching(/^https:\/\/invoice\.stripe\.com\//) });
    expect((await openBillingPortal({ clinicId: f.clinicId, origin: ORIGIN, deps: depsFor(f.fake) })).ok).toBe(true);

    // Coming back from Stripe proves nothing; only Stripe saying "paid" recovers the clinic.
    expect((await clinicOf(f.clinicId)).status).toBe("PAST_DUE");
    f.fake.payOpenInvoice(f.subscriptionId);
    await notify(f);
    expect(await clinicOf(f.clinicId)).toMatchObject({ status: "ACTIVE", graceEndsAt: null });
    expect(await findInvoiceToPay({ clinicId: f.clinicId, deps: depsFor(f.fake) })).toMatchObject({ ok: false, message: expect.stringContaining("Nothing is waiting") });
  });

  it("a first payment still under way: neither 'Pay now' nor Stripe's billing page is handed out, though Stripe has an open invoice (rule 8)", async () => {
    const f = await makePayingClinic("first payment", { categories: ["KNEE"], seats: 1 });
    // Stripe holds an unpaid invoice for the subscription; the record says its first payment is not confirmed.
    f.fake.setCard(f.customerId, "declined");
    f.fake.renew(f.subscriptionId);
    for (const status of ["INCOMPLETE", "NONE"] as const) {
      await prisma.clinicBilling.update({ where: { clinicId: f.clinicId }, data: { status, currentPlanId: null, pendingPlanId: f.planId } });

      expect(await findInvoiceToPay({ clinicId: f.clinicId, deps: depsFor(f.fake) })).toEqual({ ok: false, message: "Nothing is waiting to be paid." });
      expect(await openBillingPortal({ clinicId: f.clinicId, origin: ORIGIN, deps: depsFor(f.fake) })).toMatchObject({ ok: false, message: expect.stringContaining("not paid by card") });
    }
    expect(f.fake.calls.createPortalSession).toBe(0);

    // A paid-up subscription with no upgrade waiting has nothing to pay either, whatever Stripe holds.
    await prisma.clinicBilling.update({ where: { clinicId: f.clinicId }, data: { status: "ACTIVE", currentPlanId: f.planId, pendingPlanId: null } });
    expect(await findInvoiceToPay({ clinicId: f.clinicId, deps: depsFor(f.fake) })).toEqual({ ok: false, message: "Nothing is waiting to be paid." });
  });

  it("a clinic whose subscription has ended can still reach Stripe's billing page for its invoices", async () => {
    const f = await makePayingClinic("ended", { categories: ["KNEE"], seats: 1 });
    const sub = f.fake.subscriptions.get(f.subscriptionId);
    if (!sub) throw new Error("fixture");
    sub.status = "canceled";
    await notify(f);
    expect((await clinicOf(f.clinicId)).status).toBe("CANCELED");

    expect((await openBillingPortal({ clinicId: f.clinicId, origin: ORIGIN, deps: depsFor(f.fake) })).ok).toBe(true);
    // Its plan cannot be changed; starting again is a new checkout.
    expect(await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 2, "MONTH", 11800), deps: depsFor(f.fake) })).toMatchObject({ kind: "refused" });
  });

  it("a subscription ending drops a change that was scheduled, and says so", async () => {
    const f = await makePayingClinic("ended scheduled", { categories: ["KNEE"], seats: 3 });
    await change(f, ask(["KNEE"], 2, "MONTH", 11800));
    const sub = f.fake.subscriptions.get(f.subscriptionId);
    if (!sub) throw new Error("fixture");
    sub.status = "canceled";
    sub.schedule = null;

    await notify(f);

    expect(await billingOf(f.clinicId)).toMatchObject({ status: "CANCELED", scheduledPlanId: null, scheduledChangeAt: null });
    expect((await logOf(f.clinicId)).at(-1)).toContain("The plan change that was scheduled will not happen.");
  });
});

describe("the seat price shape: two lines in Stripe (pricing part 2)", () => {
  const plan = (unitAmount: number, quantity: number) => ({ kind: "plan", unitAmount, quantity });
  const extra = (unitAmount: number, quantity: number) => ({ kind: "extra", unitAmount, quantity });
  /** What the fake charges today for a move from `from` to `to` cents a period, with two thirds of the period left. */
  const dueFor = (from: number, to: number) => Math.round((to * 2) / 3) - Math.round((from * 2) / 3);

  it("more seats now: the plan line stays at one, the extra-seat line takes the rest, and the review showed what Stripe charged", async () => {
    // $59 + $20 = $79 for two seats; four seats are $59 + 3 x $20 = $119.
    const f = await makePayingClinic("seat price up", { categories: ["KNEE"], seats: 2, seatPrice: true });
    expect(f.fake.onStripe(f.subscriptionId).lines).toEqual([plan(5900, 1), extra(2000, 1)]);

    const review = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 4, "MONTH", 11900, { version: versionC }), deps: depsFor(f.fake) });
    expect(review).toMatchObject({ kind: "review", now: { dueNowCents: dueFor(7900, 11900) }, summary: { seats: 4, perSeatCents: 5900, extraSeatCents: 2000, totalCents: 11900 } });
    expect(f.fake.sent.at(-1)).toEqual({ call: "previewUpgrade", lines: [plan(5900, 1), extra(2000, 3)] });

    expect((await change(f, ask(["KNEE"], 4, "MONTH", 11900, { version: versionC }))).kind).toBe("changed");
    expect(f.fake.sent.at(-1)).toEqual({ call: "applyUpgrade", lines: [plan(5900, 1), extra(2000, 3)] });
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ lines: [plan(5900, 1), extra(2000, 3)], periodCents: 11900, pending: false });
    const plans = await plansOf(f.clinicId);
    expect(plans[1]).toMatchObject({ pricingVersionId: versionC, surgeonSeats: 4, perSeatCents: 5900, extraSeatCents: 2000, totalCents: 11900 });
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 4 });
    expect((await billingOf(f.clinicId)).currentPlanId).toBe(plans[1].id);
  });

  it("from one seat to two: the extra-seat line is added", async () => {
    const f = await makePayingClinic("seat price one to two", { categories: ["KNEE"], seats: 1, seatPrice: true });
    expect(f.fake.onStripe(f.subscriptionId).lines).toEqual([plan(5900, 1)]);
    expect((await change(f, ask(["KNEE"], 2, "MONTH", 7900, { version: versionC }))).kind).toBe("changed");
    expect(f.fake.onStripe(f.subscriptionId).lines).toEqual([plan(5900, 1), extra(2000, 1)]);
  });

  it("one more category now, with three seats: the plan line moves up a rung, the extra seats stay at $20", async () => {
    const f = await makePayingClinic("seat price category", { categories: ["KNEE"], seats: 3, seatPrice: true });
    expect((await change(f, ask(["KNEE", "HIP"], 3, "MONTH", 12900, { version: versionC }))).kind).toBe("changed");
    expect(f.fake.onStripe(f.subscriptionId).lines).toEqual([plan(8900, 1), extra(2000, 2)]);
  });

  it("fewer seats waits for the renewal; down to one seat, the extra-seat line goes", async () => {
    const f = await makePayingClinic("seat price down", { categories: ["KNEE"], seats: 3, seatPrice: true });
    expect((await change(f, ask(["KNEE"], 1, "MONTH", 5900, { version: versionC }))).kind).toBe("scheduled");
    expect(f.fake.sent.at(-1)).toEqual({ call: "scheduleChange", lines: [plan(5900, 1)] });
    // Nothing changes until the renewal.
    expect(f.fake.onStripe(f.subscriptionId).lines).toEqual([plan(5900, 1), extra(2000, 2)]);
    f.fake.renew(f.subscriptionId);
    expect(f.fake.onStripe(f.subscriptionId).lines).toEqual([plan(5900, 1)]);
    await notify(f);
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 1 });
  });

  it("monthly to yearly waits for the renewal, then both lines are yearly prices of ten months", async () => {
    const f = await makePayingClinic("seat price yearly", { categories: ["KNEE"], seats: 3, seatPrice: true });
    // $590 + 2 x $200 = $990 a year.
    expect((await change(f, ask(["KNEE"], 3, "YEAR", 99000, { version: versionC }))).kind).toBe("scheduled");
    expect(f.fake.sent.at(-1)).toEqual({ call: "scheduleChange", lines: [plan(59000, 1), extra(20000, 2)] });
    f.fake.renew(f.subscriptionId);
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ interval: "YEAR", lines: [plan(59000, 1), extra(20000, 2)], periodCents: 99000 });
  });

  it("an old-shape clinic moving to current prices with the seat price shape: at the renewal its one line becomes two", async () => {
    const f = await makePayingClinic("shape move to new", { categories: ["KNEE"], seats: 3 });
    expect(f.fake.onStripe(f.subscriptionId).lines).toEqual([plan(5900, 3)]);
    activeIs(versionC, DEFAULT_PRICING_CONFIG);

    const review = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 3, "MONTH", 9900, { move: true, version: versionC }), deps: depsFor(f.fake) });
    expect(review).toMatchObject({ kind: "review", now: null, renewal: { why: "pricing" }, summary: { totalCents: 9900, perSeatCents: 5900, extraSeatCents: 2000 } });
    expect((await change(f, ask(["KNEE"], 3, "MONTH", 9900, { move: true, version: versionC }))).kind).toBe("scheduled");
    expect(f.fake.sent.at(-1)).toEqual({ call: "scheduleChange", lines: [plan(5900, 1), extra(2000, 2)] });
    expect(f.fake.onStripe(f.subscriptionId).lines).toEqual([plan(5900, 3)]);

    f.fake.renew(f.subscriptionId);
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ lines: [plan(5900, 1), extra(2000, 2)], periodCents: 9900 });
    await notify(f);
    const current = await prisma.billingPlan.findUniqueOrThrow({ where: { id: (await billingOf(f.clinicId)).currentPlanId as string } });
    expect(current).toMatchObject({ pricingVersionId: versionC, extraSeatCents: 2000, totalCents: 9900 });
  });

  it("the reverse: a seat price shape clinic moving to a version without the field ends with one line", async () => {
    const f = await makePayingClinic("shape move to old", { categories: ["KNEE"], seats: 3, seatPrice: true });
    activeIs(versionB, CONFIG_B);
    // Version B: $64 a seat, three seats, $192.
    expect((await change(f, ask(["KNEE"], 3, "MONTH", 19200, { move: true, version: versionB }))).kind).toBe("scheduled");
    expect(f.fake.sent.at(-1)).toEqual({ call: "scheduleChange", lines: [plan(6400, 3)] });
    f.fake.renew(f.subscriptionId);
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ lines: [plan(6400, 3)], extra: null, periodCents: 19200 });
    await notify(f);
    const current = await prisma.billingPlan.findUniqueOrThrow({ where: { id: (await billingOf(f.clinicId)).currentPlanId as string } });
    expect(current).toMatchObject({ pricingVersionId: versionB, extraSeatCents: null, totalCents: 19200 });
  });

  it("Stripe fails at the change itself after both prices were made: nothing moves anywhere, and pressing again finishes it with the same prices", async () => {
    const f = await makePayingClinic("seat price failure", { categories: ["KNEE"], seats: 1 });
    activeIs(versionC, DEFAULT_PRICING_CONFIG);
    const request = ask(["KNEE"], 3, "MONTH", 9900, { move: true, version: versionC });
    f.fake.failNext.scheduleChange = true;
    await expect(change(f, request)).rejects.toThrow("Stripe is not answering");
    // Stripe is the source of truth for what is charged: it is unchanged, and so is what the clinic has.
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ lines: [plan(5900, 1)], hasSchedule: false });
    expect(await billingOf(f.clinicId)).toMatchObject({ currentPlanId: f.planId, scheduledPlanId: null });
    const pricesMade = f.fake.calls.ensurePrice;

    expect((await change(f, request)).kind).toBe("scheduled");
    expect(f.fake.calls.ensurePrice).toBe(pricesMade + 1);
    expect(f.fake.sent.at(-1)).toEqual({ call: "scheduleChange", lines: [plan(5900, 1), extra(2000, 2)] });
    expect((await billingOf(f.clinicId)).scheduledPlanId).not.toBeNull();
  });

  it("Stripe fails at the upgrade: the subscription keeps its lines, and the clinic keeps its plan", async () => {
    const f = await makePayingClinic("seat price upgrade failure", { categories: ["KNEE"], seats: 2, seatPrice: true });
    f.fake.failNext.applyUpgrade = true;
    await expect(change(f, ask(["KNEE"], 3, "MONTH", 9900, { version: versionC }))).rejects.toThrow("Stripe is not answering");
    expect(f.fake.onStripe(f.subscriptionId).lines).toEqual([plan(5900, 1), extra(2000, 1)]);
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 2 });
  });

  it("a declined card on a two-line upgrade changes nothing until the invoice is paid, then both lines move together", async () => {
    const f = await makePayingClinic("seat price declined", { categories: ["KNEE"], seats: 1, seatPrice: true });
    f.fake.setCard(f.customerId, "declined");
    expect((await change(f, ask(["KNEE"], 3, "MONTH", 9900, { version: versionC }))).kind).toBe("payment-needed");
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ lines: [plan(5900, 1)], pending: true });
    f.fake.payOpenInvoice(f.subscriptionId);
    expect(f.fake.onStripe(f.subscriptionId).lines).toEqual([plan(5900, 1), extra(2000, 2)]);
    await notify(f);
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 3 });
  });

  it("forced overlap: two seat changes at once on a two-line plan, one reaches Stripe, and what the clinic has is what Stripe charges", async () => {
    const f = await makePayingClinic("seat price overlap", { categories: ["KNEE"], seats: 1, seatPrice: true });
    let second: Promise<ConfirmResult> | null = null;
    f.fake.beforeNextChange(async () => {
      second = confirmPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 4, "MONTH", 11900, { version: versionC }), seen: { timing: "now", at: NOW, dueNowCents: dueFor(5900, 11900) }, actor: owner, deps: depsFor(f.fake) });
      await Promise.race([second.then(() => undefined), new Promise((resolve) => setTimeout(resolve, 3000))]);
    });
    const first = await confirmPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 3, "MONTH", 9900, { version: versionC }), seen: { timing: "now", at: NOW, dueNowCents: dueFor(5900, 9900) }, actor: owner, deps: depsFor(f.fake) });
    const secondResult = await (second as unknown as Promise<ConfirmResult>);
    expect(first.kind).toBe("changed");
    expect(secondResult.kind).toBe("refused");
    expect(f.fake.calls.applyUpgrade).toBe(1);
    expect(f.fake.onStripe(f.subscriptionId).lines).toEqual([plan(5900, 1), extra(2000, 2)]);
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 3 });
  });

  it("setup's Add a seat on a two-line plan: the true price for one more seat, and the extra-seat line goes up by one", async () => {
    const f = await makePayingClinic("seat price add seat", { categories: ["KNEE"], seats: 2, seatPrice: true });
    const review = await reviewAddSeat({ clinicId: f.clinicId, deps: depsFor(f.fake) });
    if (review.kind !== "review" || !review.now) throw new Error(`no review: ${review.kind}`);
    expect(review.summary).toMatchObject({ seats: 3, perSeatCents: 5900, extraSeatCents: 2000, totalCents: 9900, versionId: versionC });
    expect(review.now.dueNowCents).toBe(dueFor(7900, 9900));
    const seen = { timing: "now" as const, at: review.now.at, dueNowCents: review.now.dueNowCents, versionId: review.summary.versionId, totalCents: review.summary.totalCents };
    expect((await confirmAddSeat({ clinicId: f.clinicId, seen, actor: owner, deps: depsFor(f.fake) })).kind).toBe("changed");
    expect(f.fake.onStripe(f.subscriptionId).lines).toEqual([plan(5900, 1), extra(2000, 2)]);
  });

  it("two seats down to one waits for the renewal, and the next period has only the plan line", async () => {
    const f = await makePayingClinic("seat price two to one", { categories: ["KNEE"], seats: 2, seatPrice: true });
    expect((await change(f, ask(["KNEE"], 1, "MONTH", 5900, { version: versionC }))).kind).toBe("scheduled");
    expect(f.fake.sent.at(-1)).toEqual({ call: "scheduleChange", lines: [plan(5900, 1)] });
    expect(f.fake.onStripe(f.subscriptionId).scheduled).toMatchObject({ quantity: 1, extra: null });
    expect(f.fake.onStripe(f.subscriptionId).lines).toEqual([plan(5900, 1), extra(2000, 1)]);
    f.fake.renew(f.subscriptionId);
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ lines: [plan(5900, 1)], extra: null, periodCents: 5900 });
  });

  it("twenty seats, the most a card pays for: one plan line and nineteen extra seats", async () => {
    const f = await makePayingClinic("seat price twenty", { categories: ["KNEE"], seats: 2, seatPrice: true });
    // $59 + 19 x $20 = $439.
    expect((await change(f, ask(["KNEE"], 20, "MONTH", 43900, { version: versionC }))).kind).toBe("changed");
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ lines: [plan(5900, 1), extra(2000, 19)], periodCents: 43900 });
    expect((await plansOf(f.clinicId))[1]).toMatchObject({ surgeonSeats: 20, totalCents: 43900 });
  });

  it("an extra-seat price of $0: the extra seats are a $0 line, nothing is charged for them, and the plan still records them", async () => {
    const f = await makePayingClinic("seat price zero", { categories: ["KNEE"], seats: 1, version: { id: versionD, config: CONFIG_D } });
    const review = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 3, "MONTH", 5900, { version: versionD }), deps: depsFor(f.fake) });
    expect(review).toMatchObject({ kind: "review", now: { dueNowCents: 0 }, summary: { seats: 3, extraSeatCents: 0, totalCents: 5900 } });
    expect((await change(f, ask(["KNEE"], 3, "MONTH", 5900, { version: versionD }))).kind).toBe("changed");
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ lines: [plan(5900, 1), extra(0, 2)], periodCents: 5900 });
    expect((await plansOf(f.clinicId))[1]).toMatchObject({ surgeonSeats: 3, extraSeatCents: 0, totalCents: 5900 });
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 3 });
  });

  it("more seats now on a YEARLY plan: both lines are yearly prices, and the difference is charged at once", async () => {
    const f = await makePayingClinic("seat price yearly up", { categories: ["KNEE"], seats: 2, seatPrice: true, interval: "YEAR" });
    // Ten months a year: $590 + $200 = $790 a year for two seats; four seats are $590 + 3 x $200 = $1,190.
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ interval: "YEAR", lines: [plan(59000, 1), extra(20000, 1)] });
    const review = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 4, "YEAR", 119000, { version: versionC }), deps: depsFor(f.fake) });
    if (review.kind !== "review" || !review.now) throw new Error(`no immediate review: ${review.kind}`);
    expect(review.now.dueNowCents).toBeGreaterThan(0);
    expect((await change(f, ask(["KNEE"], 4, "YEAR", 119000, { version: versionC }))).kind).toBe("changed");
    expect(f.fake.sent.at(-1)).toEqual({ call: "applyUpgrade", lines: [plan(59000, 1), extra(20000, 3)] });
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ interval: "YEAR", lines: [plan(59000, 1), extra(20000, 3)], periodCents: 119000 });
  });

  it("a retry after a lost answer (Stripe made the upgrade, the reply never came back) stops before Stripe is asked again", async () => {
    const f = await makePayingClinic("seat price lost answer", { categories: ["KNEE"], seats: 1, seatPrice: true });
    const request = ask(["KNEE"], 3, "MONTH", 9900, { version: versionC });
    const review = await reviewPlanChange({ clinicId: f.clinicId, request, deps: depsFor(f.fake) });
    if (review.kind !== "review" || !review.now) throw new Error(`no immediate review: ${review.kind}`);
    const seen: ChangeSeen = { timing: "now", at: review.now.at, dueNowCents: review.now.dueNowCents };
    f.fake.loseNextAnswer.applyUpgrade = true;
    await expect(confirmPlanChange({ clinicId: f.clinicId, request, seen, actor: owner, deps: depsFor(f.fake) })).rejects.toThrow("dropped");
    // Stripe did it: the subscription now has the extra-seat line. Its request body would differ from the first one's
    // (the line now exists), so a second call under the same idempotency key would be refused by Stripe.
    expect(f.fake.onStripe(f.subscriptionId).lines).toEqual([plan(5900, 1), extra(2000, 2)]);
    const sentBefore = f.fake.sent.length;

    const again = await confirmPlanChange({ clinicId: f.clinicId, request, seen, actor: owner, deps: depsFor(f.fake) });
    expect(again).toEqual({ kind: "changed", message: "That change has already been made." });
    expect(f.fake.calls.applyUpgrade).toBe(1);
    expect(f.fake.sent.length).toBe(sentBefore);
    await notify(f);
    expect(await clinicOf(f.clinicId)).toMatchObject({ surgeonSeats: 3 });
  });

  it("a subscription with a line someone added in Stripe's dashboard is refused, with the Pulse 3D sentence, and nothing is sent", async () => {
    const f = await makePayingClinic("seat price stray line", { categories: ["KNEE"], seats: 2, seatPrice: true });
    f.fake.addStrayLine(f.subscriptionId);
    const review = await reviewPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 3, "MONTH", 9900, { version: versionC }), deps: depsFor(f.fake) });
    expect(review).toMatchObject({ kind: "refused" });
    expect("message" in review && review.message).toContain("lines this page does not recognise");
    expect("message" in review && review.message).toContain(PULSE_CONTACT_WORDS);
    const confirmed = await confirmPlanChange({ clinicId: f.clinicId, request: ask(["KNEE"], 3, "MONTH", 9900, { version: versionC }), seen: { timing: "now", at: NOW, dueNowCents: 0 }, actor: owner, deps: depsFor(f.fake) });
    expect(confirmed.kind).toBe("refused");
    expect(f.fake.calls.previewUpgrade + f.fake.calls.applyUpgrade + f.fake.calls.scheduleChange).toBe(0);
  });

  it("an old-shape clinic's upgrade is unchanged: one line, the per-seat price times the seats", async () => {
    const f = await makePayingClinic("old shape upgrade", { categories: ["KNEE"], seats: 2 });
    expect((await change(f, ask(["KNEE"], 3, "MONTH", 17700))).kind).toBe("changed");
    expect(f.fake.sent.at(-1)).toEqual({ call: "applyUpgrade", lines: [plan(5900, 3)] });
    expect(f.fake.onStripe(f.subscriptionId)).toMatchObject({ lines: [plan(5900, 3)], extra: null });
    expect((await plansOf(f.clinicId))[1]).toMatchObject({ extraSeatCents: null, totalCents: 17700 });
  });
});

describe("one more seat, from setup's team step (reviewAddSeat, confirmAddSeat)", () => {
  it("builds the plan in force plus one seat on the server, shows its true price, and buys it once", async () => {
    const f = await makePayingClinic("add seat", { categories: ["KNEE"], seats: 3 });
    const review = await reviewAddSeat({ clinicId: f.clinicId, deps: depsFor(f.fake) });
    if (review.kind !== "review" || !review.now) throw new Error(`no review: ${review.kind}`);
    expect(review.summary.seats).toBe(4);
    expect(review.summary.included).toEqual(["KNEE"]);
    expect(review.summary.versionId).toBe(versionA);
    expect(review.now.dueNowCents).toBeGreaterThan(0);

    const seen = { timing: "now" as const, at: review.now.at, dueNowCents: review.now.dueNowCents, versionId: review.summary.versionId, totalCents: review.summary.totalCents };
    expect((await confirmAddSeat({ clinicId: f.clinicId, seen, actor: owner, deps: depsFor(f.fake) })).kind).toBe("changed");
    expect((await clinicOf(f.clinicId)).surgeonSeats).toBe(4);

    // The same press again: the plan has moved, so the total it was shown is out of date and nothing more is bought.
    expect((await confirmAddSeat({ clinicId: f.clinicId, seen, actor: owner, deps: depsFor(f.fake) })).kind).toBe("stale");
    expect((await clinicOf(f.clinicId)).surgeonSeats).toBe(4);
  });

  it("buys nothing when the total sent back is not the one the server works out", async () => {
    const f = await makePayingClinic("add seat forged", { categories: ["KNEE"], seats: 2 });
    const review = await reviewAddSeat({ clinicId: f.clinicId, deps: depsFor(f.fake) });
    if (review.kind !== "review" || !review.now) throw new Error(`no review: ${review.kind}`);
    const seen = { timing: "now" as const, at: review.now.at, dueNowCents: review.now.dueNowCents, versionId: review.summary.versionId, totalCents: 100 };
    expect((await confirmAddSeat({ clinicId: f.clinicId, seen, actor: owner, deps: depsFor(f.fake) })).kind).toBe("stale");
    expect((await clinicOf(f.clinicId)).surgeonSeats).toBe(2);
  });

  it("is refused where plan changes are shut (test mode off, or the production deployment)", async () => {
    const f = await makePayingClinic("add seat shut", { categories: ["KNEE"], seats: 2 });
    expect((await reviewAddSeat({ clinicId: f.clinicId, deps: depsFor(f.fake, { isOpen: false }) })).kind).toBe("refused");
  });
});
