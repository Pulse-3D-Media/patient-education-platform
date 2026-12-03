import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SubscriptionSnapshot } from "./billing-state";
import { recordAcceptedPlan, setStripeCustomer, type AcceptedPlanInput, type PaymentFailure } from "./db/billing";
import { prisma } from "./db/client";
import { createPricingVersion } from "./db/pricing";
import { DEFAULT_PRICING_CONFIG } from "./pricing";

/**
 * A failed renewal emails the clinic's admins exactly once (audit finding
 * C7, 2026-12-03), however many times Stripe repeats, reorders or retries,
 * and two looks at Stripe that overlap send one between them. Against the
 * database, with stand-ins for Stripe and for the email itself.
 */

// Count the emails without sending any: the real sender is replaced here.
const sent = vi.hoisted(() => [] as PaymentFailure[]);
vi.mock("./payment-failed-email", () => ({
  notifyClinicOfFailedPayment: async (failure: PaymentFailure) => {
    sent.push(failure);
    return { told: true, recipients: 1 };
  },
}));

const { reconcileAndTellPulse } = await import("./billing-gone-alert");
const { handleStripeEvent } = await import("./billing-events");
const { checkPayment } = await import("./checkout");
const { stripeGateway } = await import("./stripe");

const tag = randomBytes(5).toString("hex");
let serial = 0;
const unique = (prefix: string) => `${prefix}_vitest${tag}${(serial += 1)}`;
const createdClinicIds: string[] = [];
let pricingVersionId = "";

beforeAll(async () => {
  pricingVersionId = (await createPricingVersion(DEFAULT_PRICING_CONFIG, "Vitest payment-failed fixtures. Never active.", { userId: "user_vitest", name: "Vitest" })).id;
});

beforeEach(() => {
  sent.length = 0;
});

afterAll(async () => {
  await prisma.billingEvent.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.clinicNote.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.clinicBilling.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.billingPlan.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.clinic.deleteMany({ where: { id: { in: createdClinicIds } } });
  if (pricingVersionId) await prisma.pricingVersion.deleteMany({ where: { id: pricingVersionId } });
  await prisma.$disconnect();
});

function planInput(): AcceptedPlanInput {
  return {
    pricingVersionId,
    categories: ["KNEE"],
    entitledCategories: ["KNEE"],
    surgeonSeats: 2,
    interval: "MONTH",
    perSeatCents: 5900,
    totalCents: 11800,
    acceptedById: "user_vitest_admin",
    acceptedByName: "Vitest Admin",
  };
}

/** A clinic with a subscription; `paid` false leaves its first payment unfinished. */
async function makeClinic(paid = true) {
  const clinic = await prisma.clinic.create({
    data: { name: `Vitest payment failed ${tag}`, practiceType: "CLINIC", clerkOrgId: unique("org") },
    select: { id: true, clerkOrgId: true },
  });
  createdClinicIds.push(clinic.id);
  const customerId = unique("cus");
  const subscriptionId = unique("sub");
  await setStripeCustomer(clinic.id, customerId);
  const plan = await recordAcceptedPlan(clinic.id, planInput());
  const snap = (status: string, latestInvoicePaid: boolean): SubscriptionSnapshot => ({
    subscriptionId,
    customerId,
    status,
    latestInvoicePaid,
    currentPeriodEnd: new Date("2026-12-01T00:00:00.000Z"),
    cancelAt: null,
    planId: plan.id,
  });
  const look = (status: string, latestInvoicePaid: boolean) =>
    reconcileAndTellPulse({ clinicId: clinic.id, subscriptionId, fetchSubscription: async () => snap(status, latestInvoicePaid) });
  await look(paid ? "active" : "incomplete", paid);
  return { clinicId: clinic.id, clerkOrgId: clinic.clerkOrgId, customerId, subscriptionId, look, snap };
}

describe("one email per failed renewal", () => {
  it("is sent when a renewal first fails, and not again for repeats", async () => {
    const c = await makeClinic();
    expect(sent).toHaveLength(0);
    const first = await c.look("past_due", false);
    expect(first.paymentFailure).toMatchObject({ clinicId: c.clinicId, clerkOrgId: c.clerkOrgId, inGrace: true });
    await c.look("past_due", false);
    await c.look("past_due", false);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ clinicId: c.clinicId, inGrace: true });
    expect((await prisma.clinic.findUniqueOrThrow({ where: { id: c.clinicId }, select: { status: true } })).status).toBe("PAST_DUE");
  });

  it("sends nothing for a late notification after recovery (Stripe is asked where things stand now), and once more for the next failed renewal", async () => {
    const c = await makeClinic();
    await c.look("past_due", false);
    await c.look("active", true);
    // A late copy of the old failure: the look asks Stripe, which says active.
    await c.look("active", true);
    expect(sent).toHaveLength(1);
    await c.look("past_due", false);
    expect(sent).toHaveLength(2);
    expect(sent[1].at.getTime()).not.toBe(sent[0].at.getTime());
  });

  it("sends one between two looks at Stripe that overlap", async () => {
    const c = await makeClinic();
    await Promise.all([c.look("past_due", false), c.look("past_due", false), c.look("past_due", false)]);
    expect(sent).toHaveLength(1);
  });

  it("sends nothing when a first payment fails (the clinic was never open)", async () => {
    const c = await makeClinic(false);
    await c.look("incomplete", false);
    await c.look("past_due", false);
    expect(sent).toHaveLength(0);
  });

  it("sends nothing for a clinic Pulse manages", async () => {
    const c = await makeClinic();
    await prisma.clinic.update({ where: { id: c.clinicId }, data: { managedByPulse: true, staffAccess: "OPEN" } });
    await c.look("past_due", false);
    expect(sent).toHaveLength(0);
    expect((await prisma.clinicBilling.findUniqueOrThrow({ where: { clinicId: c.clinicId }, select: { status: true } })).status).toBe("PAST_DUE");
  });
});

describe("the look an admin's return to a past-due page starts (Check with Stripe)", () => {
  it("sends no second email while the clinic is still past due", async () => {
    const c = await makeClinic();
    await c.look("past_due", false);
    expect(sent).toHaveLength(1);
    // The return check on Billing runs checkPayment, as Check with Stripe does. Stripe stand-ins only.
    const gateway = { ...stripeGateway, listSubscriptions: async () => [{ id: c.subscriptionId, planId: null, status: "past_due" }] };
    for (let i = 0; i < 3; i += 1) {
      const result = await checkPayment({ clinicId: c.clinicId, gateway, fetchSubscription: async () => c.snap("past_due", false) });
      expect(result.status).toBe("PAST_DUE");
    }
    expect(sent).toHaveLength(1);
  });
});

describe("through the webhook", () => {
  it("sends one email when the same invoice.payment_failed notification arrives twice, and for a second notification about the same failure", async () => {
    const c = await makeClinic();
    const fetchSubscription = async () => c.snap("past_due", false);
    const event = (id: string) => ({
      id,
      type: "invoice.payment_failed",
      livemode: false,
      data: { object: { customer: c.customerId, parent: { subscription_details: { subscription: c.subscriptionId } } } },
    });
    const id = unique("evt");
    const first = await handleStripeEvent(event(id), { fetchSubscription });
    const again = await handleStripeEvent(event(id), { fetchSubscription });
    expect(first.status).toBe("processed");
    expect(again.status).toBe("duplicate");
    // Stripe also sends customer.subscription.updated about the same failure, in any order.
    await handleStripeEvent({ ...event(unique("evt")), type: "customer.subscription.updated", data: { object: { id: c.subscriptionId, customer: c.customerId } } }, { fetchSubscription });
    expect(sent).toHaveLength(1);
  });
});
