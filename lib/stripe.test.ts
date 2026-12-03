import Stripe from "stripe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { isTestPublishableKey } from "./stripe-pages";
import {
  STRIPE_API_VERSION,
  StripeConfigError,
  addPaidEvidence,
  checkStripeIds,
  checkoutIsOpen,
  checkoutIdempotencyKey,
  checkoutSessionParams,
  eventRefs,
  getStripe,
  readBillingRecord,
  getWebhookSecret,
  historyFromInvoices,
  isHandledEventType,
  paymentMethodFacts,
  isTestSecretKey,
  snapshotFromSubscription,
  stateFromSubscription,
  subscriptionItemsFor,
  verifyWebhook,
} from "./stripe";

/**
 * The Stripe wrapper, without Stripe: no network, no real key, no real
 * notification. Signatures are made with Stripe's own test helper and a
 * made-up secret, which is real arithmetic over the body, so the check here
 * is the same check production runs. Objects are cut down to the fields the
 * app reads, with made-up ids.
 */

const SECRET = "whsec_madeup_for_vitest_only";

function signed(body: string, secret = SECRET, timestamp = Math.floor(Date.now() / 1000)) {
  return new Stripe("sk_test_madeup").webhooks.generateTestHeaderString({ payload: body, secret, timestamp });
}

const BODY = JSON.stringify({ id: "evt_madeup_1", object: "event", type: "invoice.paid", livemode: false, data: { object: { id: "in_madeup", customer: "cus_madeup" } } });

describe("verifyWebhook", () => {
  it("accepts a body signed with the endpoint's secret and returns the event", () => {
    const event = verifyWebhook(BODY, signed(BODY), SECRET);
    expect(event.id).toBe("evt_madeup_1");
    expect(event.type).toBe("invoice.paid");
  });

  it("refuses a missing header, a wrong secret, and a header that is not a signature", () => {
    expect(() => verifyWebhook(BODY, null, SECRET)).toThrow();
    expect(() => verifyWebhook(BODY, signed(BODY, "whsec_a_different_secret"), SECRET)).toThrow();
    expect(() => verifyWebhook(BODY, "t=1,v1=deadbeef", SECRET)).toThrow();
    expect(() => verifyWebhook(BODY, "nonsense", SECRET)).toThrow();
  });

  it("refuses a body that was changed after it was signed, even by one character", () => {
    const header = signed(BODY);
    expect(() => verifyWebhook(BODY.replace("cus_madeup", "cus_madeuq"), header, SECRET)).toThrow();
    // Re-serialising the same JSON is a change too: the signature is over the exact bytes.
    expect(() => verifyWebhook(JSON.stringify(JSON.parse(BODY), null, 2), header, SECRET)).toThrow();
  });

  it("refuses a correctly signed body that is older than the tolerance (a replay)", () => {
    const tenMinutesAgo = Math.floor(Date.now() / 1000) - 600;
    expect(() => verifyWebhook(BODY, signed(BODY, SECRET, tenMinutesAgo), SECRET)).toThrow();
  });
});

describe("keys and secrets", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("only test keys are keys", () => {
    expect(isTestSecretKey("sk_test_madeup")).toBe(true);
    expect(isTestSecretKey("rk_test_madeup")).toBe(true);
    expect(isTestSecretKey("sk_live_madeup")).toBe(false);
    expect(isTestSecretKey("rk_live_madeup")).toBe(false);
    expect(isTestSecretKey("pk_test_madeup")).toBe(false);
    expect(isTestSecretKey("")).toBe(false);
    expect(isTestSecretKey(undefined)).toBe(false);
  });

  it("a missing or malformed signing secret is a configuration error whose message holds no value", () => {
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
    expect(() => getWebhookSecret()).toThrow(StripeConfigError);
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "not_a_signing_secret_value");
    try {
      getWebhookSecret();
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(StripeConfigError);
      expect((error as Error).message).not.toContain("not_a_signing_secret_value");
    }
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", SECRET);
    expect(getWebhookSecret()).toBe(SECRET);
  });
});

describe("eventRefs: the only two facts taken from a notification", () => {
  it("reads a subscription notification", () => {
    expect(eventRefs({ type: "customer.subscription.updated", data: { object: { id: "sub_1", customer: "cus_1", metadata: { clinicId: "ignored" } } } })).toEqual({
      customerId: "cus_1",
      subscriptionId: "sub_1",
    });
  });

  it("reads an invoice in the current shape and in the shape before 2025", () => {
    const current = { type: "invoice.paid", data: { object: { id: "in_1", customer: "cus_1", parent: { subscription_details: { subscription: "sub_1" } } } } };
    const older = { type: "invoice.payment_failed", data: { object: { id: "in_1", customer: "cus_1", subscription: "sub_1" } } };
    expect(eventRefs(current)).toEqual({ customerId: "cus_1", subscriptionId: "sub_1" });
    expect(eventRefs(older)).toEqual({ customerId: "cus_1", subscriptionId: "sub_1" });
  });

  it("reads a checkout session, and ids given as expanded objects", () => {
    expect(eventRefs({ type: "checkout.session.completed", data: { object: { id: "cs_1", customer: { id: "cus_1" }, subscription: { id: "sub_1" } } } })).toEqual({
      customerId: "cus_1",
      subscriptionId: "sub_1",
    });
  });

  it("gives nulls, never a guess, for a one-off invoice, a payment-mode checkout, or junk", () => {
    expect(eventRefs({ type: "invoice.paid", data: { object: { id: "in_1", customer: "cus_1", parent: null } } })).toEqual({ customerId: "cus_1", subscriptionId: null });
    expect(eventRefs({ type: "checkout.session.completed", data: { object: { id: "cs_1", customer: null, subscription: null } } })).toEqual({ customerId: null, subscriptionId: null });
    expect(eventRefs({ type: "invoice.paid", data: { object: null } })).toEqual({ customerId: null, subscriptionId: null });
    expect(eventRefs({ type: "invoice.paid", data: { object: { customer: 42, subscription: {} } } })).toEqual({ customerId: null, subscriptionId: null });
  });

  it("finds the subscription a schedule notification is about, including one the schedule has let go of", () => {
    expect(eventRefs({ type: "subscription_schedule.updated", data: { object: { id: "sub_sched_1", customer: "cus_1", subscription: "sub_1" } } })).toEqual({ customerId: "cus_1", subscriptionId: "sub_1" });
    expect(
      eventRefs({ type: "subscription_schedule.released", data: { object: { id: "sub_sched_1", customer: "cus_1", subscription: null, released_subscription: "sub_1" } } }),
    ).toEqual({ customerId: "cus_1", subscriptionId: "sub_1" });
  });

  it("uses the notifications a plan change sends", () => {
    for (const type of [
      "customer.subscription.pending_update_applied",
      "customer.subscription.pending_update_expired",
      "invoice.voided",
      "subscription_schedule.updated",
      "subscription_schedule.released",
    ]) {
      expect(isHandledEventType(type)).toBe(true);
    }
  });

  it("knows which kinds of notification the app uses", () => {
    expect(isHandledEventType("invoice.paid")).toBe(true);
    expect(isHandledEventType("customer.subscription.deleted")).toBe(true);
    expect(isHandledEventType("customer.updated")).toBe(false);
    expect(isHandledEventType("charge.succeeded")).toBe(false);
  });
});

describe("subscriptionItemsFor: the exact lines a plan change sends", () => {
  const plan = { kind: "plan" as const, quantity: 1, price: "price_p2" };
  const extra = { kind: "extra" as const, quantity: 3, price: "price_e2" };

  it("adds the extra-seat line when the subscription has none (one seat to four, or an old-shape plan moving to the seat price shape)", () => {
    expect(subscriptionItemsFor({ itemId: "si_p", extraItem: null }, [plan, extra])).toEqual([
      { id: "si_p", price: "price_p2", quantity: 1 },
      { price: "price_e2", quantity: 3 },
    ]);
  });

  it("changes the extra-seat line in place when there is one", () => {
    expect(subscriptionItemsFor({ itemId: "si_p", extraItem: { id: "si_e", quantity: 1 } }, [plan, extra])).toEqual([
      { id: "si_p", price: "price_p2", quantity: 1 },
      { id: "si_e", price: "price_e2", quantity: 3 },
    ]);
  });

  it("never deletes the extra-seat line: an upgrade only adds, and taking the line away happens at a renewal through a schedule", () => {
    expect(() => subscriptionItemsFor({ itemId: "si_p", extraItem: { id: "si_e", quantity: 2 } }, [{ kind: "plan", quantity: 3, price: "price_old" }])).toThrow("never removes");
  });

  it("leaves an old-shape plan as the one line it always was", () => {
    expect(subscriptionItemsFor({ itemId: "si_p", extraItem: null }, [{ kind: "plan", quantity: 4, price: "price_x" }])).toEqual([{ id: "si_p", price: "price_x", quantity: 4 }]);
  });
});

describe("snapshotFromSubscription", () => {
  function subscription(overrides: Record<string, unknown> = {}) {
    return {
      id: "sub_1",
      customer: "cus_1",
      status: "active",
      cancel_at: null,
      cancel_at_period_end: false,
      latest_invoice: { id: "in_1", status: "paid" },
      items: { data: [{ current_period_end: 1_793_491_200 }] },
      metadata: { billingPlanId: "plan_1" },
      ...overrides,
    } as unknown as Stripe.Subscription;
  }

  it("reduces a subscription to the facts the rules read", () => {
    expect(snapshotFromSubscription(subscription())).toEqual({
      subscriptionId: "sub_1",
      customerId: "cus_1",
      status: "active",
      latestInvoicePaid: true,
      currentPeriodEnd: new Date(1_793_491_200 * 1000),
      cancelAt: null,
      planId: "plan_1",
      // A subscription that has never had a plan change names no other plan.
      itemPlanId: null,
      pendingPlanId: null,
      scheduledPlanId: null,
      scheduledAt: null,
    });
  });

  it("reads a plan change off the subscription: the plan its price was made for, one waiting for payment, one scheduled", () => {
    const price = (plan: string) => ({ id: `price_${plan}`, metadata: { billingPlanId: plan } });
    const renewal = 1_793_491_200;
    const changed = snapshotFromSubscription(
      subscription({
        items: { data: [{ id: "si_1", current_period_end: renewal, price: price("plan_2") }] },
        pending_update: { subscription_items: [{ id: "si_1", price: price("plan_3") }] },
        schedule: {
          id: "sub_sched_1",
          status: "active",
          current_phase: { start_date: renewal - 2_592_000, end_date: renewal },
          phases: [
            { start_date: renewal - 2_592_000, end_date: renewal, metadata: {}, items: [] },
            { start_date: renewal, end_date: renewal + 2_592_000, metadata: { billingPlanId: "plan_4" }, items: [] },
          ],
        },
      }),
    );
    expect(changed).toMatchObject({ planId: "plan_1", itemPlanId: "plan_2", pendingPlanId: "plan_3", scheduledPlanId: "plan_4", scheduledAt: new Date(renewal * 1000) });
  });

  it("reads a two-line subscription back (the seat price shape): the plan from either line, and the earliest period end", () => {
    const renewal = 1_793_491_200;
    const two = snapshotFromSubscription(
      subscription({
        items: {
          data: [
            { id: "si_e", current_period_end: renewal, price: { id: "price_e", product: "p3d_patient_education_extra_seats", metadata: { billingPlanId: "plan_2" } } },
            { id: "si_p", current_period_end: renewal, price: { id: "price_p", product: "p3d_patient_education_library", metadata: { billingPlanId: "plan_2" } } },
          ],
        },
        pending_update: { subscription_items: [{ id: "si_new", price: { id: "price_e3", metadata: { billingPlanId: "plan_3" } } }] },
      }),
    );
    expect(two).toMatchObject({ planId: "plan_1", itemPlanId: "plan_2", pendingPlanId: "plan_3", currentPeriodEnd: new Date(renewal * 1000), latestInvoicePaid: true });
    // A first checkout's two lines carry no mark: the plan is the one on the subscription itself.
    const first = snapshotFromSubscription(subscription({ items: { data: [{ current_period_end: renewal, price: { metadata: {} } }, { current_period_end: renewal, price: { metadata: {} } }] } }));
    expect(first).toMatchObject({ planId: "plan_1", itemPlanId: null });
  });

  it("a schedule with nothing left to change, one that is over, or one that was not expanded schedules nothing", () => {
    const renewal = 1_793_491_200;
    const spent = {
      id: "sub_sched_1",
      status: "active",
      current_phase: { start_date: renewal - 2_592_000, end_date: renewal },
      // The only phases are a finished one and the one running now.
      phases: [
        { start_date: renewal - 5_184_000, end_date: renewal - 2_592_000, metadata: {}, items: [] },
        { start_date: renewal - 2_592_000, end_date: renewal, metadata: { billingPlanId: "plan_2" }, items: [] },
      ],
    };
    for (const schedule of [spent, { ...spent, status: "released" }, { ...spent, status: "canceled" }, "sub_sched_not_expanded", null]) {
      expect(snapshotFromSubscription(subscription({ schedule }))).toMatchObject({ scheduledPlanId: null, scheduledAt: null });
    }
    // A next phase this server did not mark with a plan is not a scheduled plan (and carries no date).
    const unmarked = { ...spent, phases: [spent.phases[1], { start_date: renewal, end_date: renewal + 2_592_000, metadata: {}, items: [] }] };
    expect(snapshotFromSubscription(subscription({ schedule: unmarked }))).toMatchObject({ scheduledPlanId: null, scheduledAt: null });
  });

  it("an invoice that is open, written off, void, missing or not expanded is not 'paid'", () => {
    for (const latest_invoice of [{ status: "open" }, { status: "uncollectible" }, { status: "void" }, { status: "draft" }, null, "in_not_expanded"]) {
      expect(snapshotFromSubscription(subscription({ latest_invoice }))?.latestInvoicePaid).toBe(false);
    }
  });

  it("asks for a paid invoice only for a failing subscription, and passes on the answer", async () => {
    const base = snapshotFromSubscription(subscription())!;
    const asked: string[] = [];
    const ask = (answer: boolean) => async (id: string) => {
      asked.push(id);
      return answer;
    };

    expect(await addPaidEvidence(base, ask(true))).toEqual(base);
    expect(await addPaidEvidence({ ...base, status: "incomplete" }, ask(true))).not.toHaveProperty("everPaid");
    expect(asked).toEqual([]);

    expect((await addPaidEvidence({ ...base, status: "past_due" }, ask(true))).everPaid).toBe(true);
    expect((await addPaidEvidence({ ...base, status: "unpaid" }, ask(false))).everPaid).toBe(false);
    expect(asked).toEqual(["sub_1", "sub_1"]);

    await expect(
      addPaidEvidence({ ...base, status: "past_due" }, async () => {
        throw new Error("Stripe is down");
      }),
    ).rejects.toThrow();
  });

  it("reads a scheduled cancellation from either way Stripe expresses it", () => {
    expect(snapshotFromSubscription(subscription({ cancel_at: 1_800_000_000 }))?.cancelAt).toEqual(new Date(1_800_000_000 * 1000));
    expect(snapshotFromSubscription(subscription({ cancel_at_period_end: true }))?.cancelAt).toEqual(new Date(1_793_491_200 * 1000));
  });

  it("metadata from the checkout SESSION is not assumed: no plan id on the subscription means none", () => {
    expect(snapshotFromSubscription(subscription({ metadata: {} }))?.planId).toBeNull();
    expect(snapshotFromSubscription(subscription({ metadata: undefined }))?.planId).toBeNull();
  });

  it("a subscription with no customer cannot be used", () => {
    expect(snapshotFromSubscription(subscription({ customer: null }))).toBeNull();
  });
});

describe("checkoutIsOpen: test-mode checkout is never offered on the production deployment", () => {
  const key = "sk_test_made_up_for_vitest";
  // Made-up hosts only. The "production" one stands in for PRODUCTION_DATABASE_HOST.
  const PROD_HOST = "ep-madeup-prod-123456.us-east-2.aws.neon.tech";
  const prodUrl = "postgresql://user:pw@ep-madeup-prod-123456-pooler.us-east-2.aws.neon.tech/db?sslmode=require";
  const testUrl = "postgresql://user:pw@ep-madeup-test-654321-pooler.us-east-2.aws.neon.tech/db?sslmode=require";
  /** A computer running against a database that is clearly not production. */
  const notProd = { DATABASE_URL: testUrl, PRODUCTION_DATABASE_HOST: PROD_HOST };

  it("is off unless BILLING_CHECKOUT is exactly test", () => {
    expect(checkoutIsOpen({ ...notProd, STRIPE_SECRET_KEY: key })).toBe(false);
    for (const value of ["", "on", "true", "1", "TEST", "live"]) expect(checkoutIsOpen({ ...notProd, BILLING_CHECKOUT: value, STRIPE_SECRET_KEY: key })).toBe(false);
    expect(checkoutIsOpen({ ...notProd, BILLING_CHECKOUT: "test", STRIPE_SECRET_KEY: key })).toBe(true);
  });

  it("needs a test key: no key, or a live key, keeps it shut", () => {
    expect(checkoutIsOpen({ ...notProd, BILLING_CHECKOUT: "test" })).toBe(false);
    expect(checkoutIsOpen({ ...notProd, BILLING_CHECKOUT: "test", STRIPE_SECRET_KEY: "sk_live_made_up_for_vitest" })).toBe(false);
  });

  it("stays shut on Vercel's production deployment even when the switch was set there by mistake", () => {
    expect(checkoutIsOpen({ ...notProd, BILLING_CHECKOUT: "test", STRIPE_SECRET_KEY: key, VERCEL_ENV: "production" })).toBe(false);
    expect(checkoutIsOpen({ ...notProd, BILLING_CHECKOUT: "test", STRIPE_SECRET_KEY: key, VERCEL_ENV: "preview" })).toBe(true);
    expect(checkoutIsOpen({ ...notProd, BILLING_CHECKOUT: "test", STRIPE_SECRET_KEY: key, VERCEL_ENV: "development" })).toBe(true);
    // Production with no database settings at all is still shut.
    expect(checkoutIsOpen({ BILLING_CHECKOUT: "test", STRIPE_SECRET_KEY: key, VERCEL_ENV: "production" })).toBe(false);
  });

  it("stays shut when the database is production's, pooled or direct, however the host is written", () => {
    const on = { BILLING_CHECKOUT: "test", STRIPE_SECRET_KEY: key, PRODUCTION_DATABASE_HOST: PROD_HOST };
    expect(checkoutIsOpen({ ...on, DATABASE_URL: prodUrl })).toBe(false);
    expect(checkoutIsOpen({ ...on, DATABASE_URL: "postgresql://user:pw@ep-madeup-prod-123456.us-east-2.aws.neon.tech:5432/db" })).toBe(false);
    expect(checkoutIsOpen({ ...on, DATABASE_URL: "postgresql://user:pw@EP-MADEUP-PROD-123456.us-east-2.aws.neon.tech./db" })).toBe(false);
    // Even on a preview: a preview pointed at production by mistake is refused when it can tell.
    expect(checkoutIsOpen({ ...on, DATABASE_URL: prodUrl, VERCEL_ENV: "preview" })).toBe(false);
  });

  it("fails closed on a computer that cannot tell its database from production", () => {
    const on = { BILLING_CHECKOUT: "test", STRIPE_SECRET_KEY: key };
    expect(checkoutIsOpen({ ...on, DATABASE_URL: testUrl })).toBe(false); // no PRODUCTION_DATABASE_HOST
    expect(checkoutIsOpen({ ...on, DATABASE_URL: testUrl, PRODUCTION_DATABASE_HOST: "  " })).toBe(false);
    expect(checkoutIsOpen({ ...on, DATABASE_URL: testUrl, PRODUCTION_DATABASE_HOST: "not a host at all" })).toBe(false);
    expect(checkoutIsOpen({ ...on, PRODUCTION_DATABASE_HOST: PROD_HOST })).toBe(false); // no DATABASE_URL
    expect(checkoutIsOpen({ ...on, DATABASE_URL: "nonsense", PRODUCTION_DATABASE_HOST: PROD_HOST })).toBe(false);
    expect(checkoutIsOpen({ ...on, DATABASE_URL: testUrl, VERCEL_ENV: "development" })).toBe(false);
  });

  it("stays open on a Vercel preview, which has no PRODUCTION_DATABASE_HOST to compare with", () => {
    expect(checkoutIsOpen({ BILLING_CHECKOUT: "test", STRIPE_SECRET_KEY: key, DATABASE_URL: testUrl, VERCEL_ENV: "preview" })).toBe(true);
  });
});

describe("checkoutSessionParams: exactly what Stripe is asked to charge", () => {
  const args = {
    customerId: "cus_made_up",
    clinicId: "clinic_made_up",
    planId: "plan_made_up",
    perSeatCents: 8900,
    seats: 4,
    interval: "MONTH" as const,
    description: "Knee, Hip; 4 surgeon seats",
    origin: "https://app.example.com",
    expiresAt: new Date("2026-09-19T13:00:00.000Z"),
  };

  it("monthly: the per-seat amount is the unit price, the seats are the quantity, in US dollars, every month", () => {
    const params = checkoutSessionParams(args);
    expect(params.line_items).toEqual([
      { quantity: 4, price_data: { currency: "usd", product: "p3d_patient_education_library", unit_amount: 8900, recurring: { interval: "month", interval_count: 1 } } },
    ]);
  });

  it("the seat price shape: the plan line once at the first-seat amount and the extra-seat line, its own product, for the other seats", () => {
    const month = { interval: "month", interval_count: 1 };
    expect(checkoutSessionParams({ ...args, extraSeatCents: 2000 }).line_items).toEqual([
      { quantity: 1, price_data: { currency: "usd", product: "p3d_patient_education_library", unit_amount: 8900, recurring: month } },
      { quantity: 3, price_data: { currency: "usd", product: "p3d_patient_education_extra_seats", unit_amount: 2000, recurring: month } },
    ]);
    // One seat: one line. Null: the old shape, one line times the seats.
    expect(checkoutSessionParams({ ...args, seats: 1, extraSeatCents: 2000 }).line_items).toHaveLength(1);
    expect(checkoutSessionParams({ ...args, extraSeatCents: null }).line_items).toEqual(checkoutSessionParams(args).line_items);
  });

  it("yearly: a yearly price of the whole year's amount, once a year", () => {
    const params = checkoutSessionParams({ ...args, interval: "YEAR", perSeatCents: 89000 });
    expect(params.line_items?.[0].price_data).toMatchObject({ unit_amount: 89000, recurring: { interval: "year", interval_count: 1 } });
  });

  it("is a subscription for the clinic's own customer, asking for the card payment type only, with nothing the customer can change and no trial, discount or tax added", () => {
    const params = checkoutSessionParams(args);
    expect(params).toMatchObject({ mode: "subscription", customer: "cus_made_up", client_reference_id: "clinic_made_up", payment_method_types: ["card"] });
    for (const absent of ["allow_promotion_codes", "discounts", "automatic_tax", "customer_email", "payment_method_collection"] as const) {
      expect(params[absent]).toBeUndefined();
    }
    expect(params.line_items?.[0].adjustable_quantity).toBeUndefined();
    expect(params.subscription_data?.trial_period_days).toBeUndefined();
    expect(params.subscription_data?.trial_end).toBeUndefined();
  });

  it("puts the plan id on the subscription itself, which is the only place the webhook looks", () => {
    const params = checkoutSessionParams(args);
    expect(params.subscription_data?.metadata).toEqual({ billingPlanId: "plan_made_up", clinicId: "clinic_made_up" });
    expect(params.metadata).toEqual({ billingPlanId: "plan_made_up", clinicId: "clinic_made_up" });
  });

  it("comes back to this site's own Billing pages, and expires when it is told to", () => {
    const params = checkoutSessionParams(args);
    expect(params.success_url).toBe("https://app.example.com/admin/billing/return");
    expect(params.cancel_url).toBe("https://app.example.com/admin/billing?checkout=cancelled");
    expect(params.expires_at).toBe(Date.parse("2026-09-19T13:00:00.000Z") / 1000);
  });
});

describe("stateFromSubscription: what a plan change reads", () => {
  const renewal = 1_793_491_200;
  function subscription(overrides: Record<string, unknown> = {}) {
    return {
      id: "sub_1",
      customer: "cus_1",
      status: "active",
      cancel_at: null,
      cancel_at_period_end: false,
      latest_invoice: { id: "in_1", status: "paid", amount_due: 5900, hosted_invoice_url: "https://invoice.stripe.com/i/made_up" },
      items: { data: [{ id: "si_1", quantity: 3, current_period_start: renewal - 2_592_000, current_period_end: renewal, price: { id: "price_1", metadata: {} } }] },
      metadata: { billingPlanId: "plan_1" },
      pending_update: null,
      schedule: null,
      ...overrides,
    } as unknown as Stripe.Subscription;
  }

  it("a subscription that was never changed is on the plan checkout wrote on it", () => {
    expect(stateFromSubscription(subscription())).toEqual({
      subscriptionId: "sub_1",
      customerId: "cus_1",
      status: "active",
      itemId: "si_1",
      quantity: 3,
      extraItem: null,
      oddLines: false,
      planId: "plan_1",
      periodStart: new Date((renewal - 2_592_000) * 1000),
      periodEnd: new Date(renewal * 1000),
      cancelAt: null,
      pending: null,
      schedule: null,
      openInvoice: null,
    });
  });

  it("the plan a price was made for wins over the older mark on the subscription", () => {
    const changed = subscription({ items: { data: [{ id: "si_2", quantity: 4, current_period_start: 1, current_period_end: renewal, price: { id: "price_2", metadata: { billingPlanId: "plan_2" } } }] } });
    expect(stateFromSubscription(changed)).toMatchObject({ planId: "plan_2", itemId: "si_2", quantity: 4 });
  });

  it("an unpaid latest invoice is the one to pay, but only with an address that is really Stripe's invoice page", () => {
    const open = (url: string | null) => subscription({ latest_invoice: { id: "in_2", status: "open", amount_due: 7866, hosted_invoice_url: url } });
    expect(stateFromSubscription(open("https://invoice.stripe.com/i/made_up"))?.openInvoice).toEqual({ id: "in_2", payUrl: "https://invoice.stripe.com/i/made_up", dueCents: 7866 });
    expect(stateFromSubscription(open("https://invoice.stripe.com.evil.example/i/x"))?.openInvoice).toEqual({ id: "in_2", payUrl: null, dueCents: 7866 });
    expect(stateFromSubscription(open(null))?.openInvoice?.payUrl).toBeNull();
    // Paid, void or not expanded: nothing to pay.
    for (const latest_invoice of [{ id: "in_3", status: "paid" }, { id: "in_3", status: "void" }, "in_not_expanded", null]) {
      expect(stateFromSubscription(subscription({ latest_invoice }))?.openInvoice).toBeNull();
    }
  });

  it("reads an upgrade waiting for payment, a scheduled change, a spent schedule, and a cancellation", () => {
    const waiting = subscription({ pending_update: { subscription_items: [{ id: "si_1", price: { id: "price_2", metadata: { billingPlanId: "plan_2" } } }] } });
    expect(stateFromSubscription(waiting)?.pending).toEqual({ planId: "plan_2" });

    const schedule = {
      id: "sub_sched_1",
      status: "active",
      current_phase: { start_date: renewal - 2_592_000, end_date: renewal },
      phases: [
        { start_date: renewal - 2_592_000, end_date: renewal, metadata: {}, items: [] },
        { start_date: renewal, end_date: renewal + 2_592_000, metadata: { billingPlanId: "plan_3" }, items: [] },
      ],
    };
    expect(stateFromSubscription(subscription({ schedule }))?.schedule).toEqual({ id: "sub_sched_1", next: { planId: "plan_3", at: new Date(renewal * 1000) } });
    // Spent: still attached (so it still blocks a cancellation at Stripe), with nothing next.
    expect(stateFromSubscription(subscription({ schedule: { ...schedule, phases: [schedule.phases[0]] } }))?.schedule).toEqual({ id: "sub_sched_1", next: null });
    // Not expanded: we know one is attached, and no more.
    expect(stateFromSubscription(subscription({ schedule: "sub_sched_9" }))?.schedule).toEqual({ id: "sub_sched_9", next: null });

    expect(stateFromSubscription(subscription({ cancel_at_period_end: true }))?.cancelAt).toEqual(new Date(renewal * 1000));
  });

  it("reads a two-line subscription (the seat price shape): the plan line and the extra-seat line, told apart by product, in either order", () => {
    const lines = [
      { id: "si_extra", quantity: 4, current_period_start: renewal - 2_592_000, current_period_end: renewal, price: { id: "price_e", product: "p3d_patient_education_extra_seats", metadata: {} } },
      { id: "si_plan", quantity: 1, current_period_start: renewal - 2_592_000, current_period_end: renewal, price: { id: "price_p", product: { id: "p3d_patient_education_library" }, metadata: {} } },
    ];
    expect(stateFromSubscription(subscription({ items: { data: lines } }))).toMatchObject({ itemId: "si_plan", quantity: 1, extraItem: { id: "si_extra", quantity: 4 }, planId: "plan_1" });
    // After a change, both prices carry the plan's mark; either line names it.
    const marked = lines.map((line, index) => ({ ...line, price: { ...line.price, metadata: index === 0 ? { billingPlanId: "plan_2" } : {} } }));
    expect(stateFromSubscription(subscription({ items: { data: marked } }))?.planId).toBe("plan_2");
    // An extra-seat line alone is not a plan.
    expect(stateFromSubscription(subscription({ items: { data: [lines[0]] } }))).toBeNull();
    expect(stateFromSubscription(subscription({ items: { data: lines } }))?.oddLines).toBe(false);
  });

  it("marks a subscription with lines this app did not put there: a third line, two plan lines, or two extra-seat lines", () => {
    const line = (id: string, product: string) => ({ id, quantity: 1, current_period_start: renewal - 2_592_000, current_period_end: renewal, price: { id: `price_${id}`, product, metadata: {} } });
    const P = "p3d_patient_education_library";
    const E = "p3d_patient_education_extra_seats";
    const odd = (data: ReturnType<typeof line>[]) => stateFromSubscription(subscription({ items: { data } }))?.oddLines;
    expect(odd([line("a", P)])).toBe(false);
    expect(odd([line("a", P), line("b", E)])).toBe(false);
    expect(odd([line("a", P), line("b", E), line("c", "prod_someone_added")])).toBe(true);
    expect(odd([line("a", P), line("b", P)])).toBe(true);
    expect(odd([line("a", P), line("b", E), line("c", E)])).toBe(true);
    expect(odd([line("a", P), line("b", "prod_someone_added")])).toBe(true);
  });

  it("gives null, never a guess, for a subscription with no customer or no line", () => {
    expect(stateFromSubscription(subscription({ customer: null }))).toBeNull();
    expect(stateFromSubscription(subscription({ items: { data: [] } }))).toBeNull();
  });
});

describe("the Stripe API version is pinned (audit finding E6)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is the version the installed stripe package was built for, so a package update that moves it fails here", () => {
    const file = readFileSync(path.join(process.cwd(), "node_modules", "stripe", "cjs", "apiVersion.js"), "utf8");
    const built = /exports\.ApiVersion = '([^']+)'/.exec(file)?.[1];
    expect(built).toBeTruthy();
    expect(STRIPE_API_VERSION).toBe(built);
  });

  it("is passed to the client explicitly, not left to the package's default", () => {
    const source = readFileSync(path.join(process.cwd(), "lib", "stripe.ts"), "utf8");
    const start = source.indexOf("client = new Stripe(key, {");
    const made = source.slice(start, source.indexOf("return client;", start));
    expect(made).toContain("apiVersion: STRIPE_API_VERSION");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_madeup_for_vitest_only");
    expect((getStripe() as unknown as { getApiField(key: string): unknown }).getApiField("version")).toBe(STRIPE_API_VERSION);
  });
});

describe("checkStripeIds: may the staff reset clear these ids?", () => {
  const snapshot = (status: string) => ({ subscriptionId: "sub_madeup", customerId: "cus_madeup", status, latestInvoicePaid: true, currentPeriodEnd: null, cancelAt: null, planId: null });
  const deps = (more: { sub?: string | null; subs?: string[]; open?: number } = {}) => ({
    fetchSubscription: async () => (more.sub ? snapshot(more.sub) : null),
    listSubscriptions: async () => (more.subs ?? []).map((status, i) => ({ id: `sub_madeup_${i}`, planId: null, status })),
    listOpenSessions: async () => Array.from({ length: more.open ?? 0 }, (_, i) => ({ id: `cs_madeup_${i}` }) as never),
  });
  const ids = { customerId: "cus_madeup", subscriptionId: "sub_madeup" };

  it("live while the recorded subscription, or any on the customer, has not ended (a first payment under way included)", async () => {
    expect(await checkStripeIds(ids, deps({ sub: "active" }))).toBe("live");
    expect(await checkStripeIds(ids, deps({ sub: "incomplete" }))).toBe("live");
    expect(await checkStripeIds(ids, deps({ sub: null, subs: ["canceled", "past_due"] }))).toBe("live");
  });

  it("checkout-open while the customer has a payment page that can still be paid, even with no subscription yet", async () => {
    expect(await checkStripeIds({ customerId: "cus_madeup", subscriptionId: null }, deps({ open: 1 }))).toBe("checkout-open");
    expect(await checkStripeIds(ids, deps({ sub: "canceled", subs: ["incomplete_expired"], open: 1 }))).toBe("checkout-open");
  });

  it("gone only when nothing is alive and no page is open", async () => {
    expect(await checkStripeIds(ids, deps({ sub: null }))).toBe("gone");
    expect(await checkStripeIds(ids, deps({ sub: "canceled", subs: ["canceled", "incomplete_expired"] }))).toBe("gone");
  });

  it("a failure to ask is thrown, never read as gone", async () => {
    const failing = { ...deps(), listOpenSessions: async () => Promise.reject(new Error("Stripe unreachable")) };
    await expect(checkStripeIds(ids, failing)).rejects.toThrow();
  });
});

describe("historyFromInvoices and paymentMethodFacts (the Billing page's history and card, read only)", () => {
  const invoice = (over: Record<string, unknown>) =>
    ({
      id: "in_madeup",
      livemode: false,
      created: Date.UTC(2026, 9, 5, 18) / 1000,
      billing_reason: "subscription_cycle",
      status: "paid",
      amount_paid: 26700,
      amount_due: 26700,
      currency: "usd",
      hosted_invoice_url: "https://invoice.stripe.com/i/madeup",
      ...over,
    }) as unknown as Stripe.Invoice;

  it("keeps Stripe's amounts and dates, says what each invoice was for, and keeps only Stripe's own invoice page", () => {
    const [renewal, first, change, other, foreign] = historyFromInvoices([
      invoice({}),
      invoice({ id: "in_2", billing_reason: "subscription_create" }),
      invoice({ id: "in_3", billing_reason: "subscription_update", status: "open", amount_paid: 0, amount_due: 5000 }),
      invoice({ id: "in_4", billing_reason: "manual", status: "something_new" }),
      invoice({ id: "in_5", hosted_invoice_url: "https://evil.example.com/pay" }),
    ]);
    expect(renewal).toEqual({ id: "in_madeup", date: new Date(Date.UTC(2026, 9, 5, 18)), what: "Renewal", amountCents: 26700, currency: "usd", status: "paid", pageUrl: "https://invoice.stripe.com/i/madeup" });
    expect(first.what).toBe("First payment");
    // An unpaid invoice shows what is due, not the nothing that was paid.
    expect(change).toMatchObject({ what: "Plan change", status: "open", amountCents: 5000 });
    expect(other).toMatchObject({ what: "Invoice", status: "other" });
    expect(foreign.pageUrl).toBeNull();
  });

  it("drops a live-mode invoice, as everywhere in the app", () => {
    expect(historyFromInvoices([invoice({ livemode: true })])).toEqual([]);
  });

  it("reads a card's brand, last four digits and expiry, names other methods, and gives nothing for a bare id or none", () => {
    expect(paymentMethodFacts({ type: "card", card: { brand: "visa", display_brand: "visa", last4: "4242", exp_month: 8, exp_year: 2029 } } as unknown as Stripe.PaymentMethod)).toEqual({
      card: { brand: "visa", last4: "4242", expMonth: 8, expYear: 2029 },
      method: null,
    });
    expect(paymentMethodFacts({ type: "us_bank_account" } as unknown as Stripe.PaymentMethod)).toEqual({ card: null, method: "Bank account" });
    expect(paymentMethodFacts({ type: "something_new" } as unknown as Stripe.PaymentMethod)).toEqual({ card: null, method: "Another payment method" });
    expect(paymentMethodFacts("pm_madeup")).toBeNull();
    expect(paymentMethodFacts(null)).toBeNull();
  });
});

describe("where Stripe sends the person back to (the sign-up steps or Billing)", () => {
  const args = {
    customerId: "cus_made_up",
    clinicId: "clinic_made_up",
    planId: "plan_made_up",
    perSeatCents: 8900,
    seats: 4,
    interval: "MONTH" as const,
    description: "Knee, Hip; 4 surgeon seats",
    origin: "https://app.example.com",
    expiresAt: new Date("2026-09-19T13:00:00.000Z"),
  };

  it("Billing, left out or named: the return page and Billing, exactly as before, with the same idempotency key as before", () => {
    for (const params of [checkoutSessionParams(args), checkoutSessionParams({ ...args, flow: "billing" })]) {
      expect(params.success_url).toBe("https://app.example.com/admin/billing/return");
      expect(params.cancel_url).toBe("https://app.example.com/admin/billing?checkout=cancelled");
    }
    expect(checkoutIdempotencyKey("plan_made_up")).toBe("p3d:checkout:plan_made_up");
  });

  it("the sign-up steps: the sign-up return page, and the payment step with the not-finished state; its own idempotency key", () => {
    const params = checkoutSessionParams({ ...args, flow: "signup" });
    expect(params.success_url).toBe("https://app.example.com/onboarding/done");
    expect(params.cancel_url).toBe("https://app.example.com/onboarding/payment?stopped=1");
    expect(checkoutIdempotencyKey("plan_made_up", "signup")).toBe("p3d:checkout:plan_made_up:signup");
  });

  it("changes nothing about what is charged", () => {
    const billing = checkoutSessionParams(args);
    const signup = checkoutSessionParams({ ...args, flow: "signup" });
    expect({ ...signup, success_url: "", cancel_url: "" }).toEqual({ ...billing, success_url: "", cancel_url: "" });
  });

  it("the card form on our own page: Stripe's embedded mode, one return address, a card payment ends on our page, its own idempotency key", () => {
    const params = checkoutSessionParams({ ...args, flow: "signup-card" });
    expect(params.ui_mode).toBe("embedded_page");
    expect(params.return_url).toBe("https://app.example.com/onboarding/done");
    expect(params.redirect_on_completion).toBe("if_required");
    expect(params).not.toHaveProperty("success_url");
    expect(params).not.toHaveProperty("cancel_url");
    expect(checkoutIdempotencyKey("plan_made_up", "signup-card")).toBe("p3d:checkout:plan_made_up:signup-card");
    // Every key is different, because Stripe refuses one key with two different requests.
    expect(new Set(["billing", "signup", "signup-card"].map((flow) => checkoutIdempotencyKey("p", flow as never))).size).toBe(3);
  });

  it("the card form changes nothing about what is charged either", () => {
    const billing: Record<string, unknown> = { ...checkoutSessionParams(args) };
    const card: Record<string, unknown> = { ...checkoutSessionParams({ ...args, flow: "signup-card" }) };
    for (const where of ["success_url", "cancel_url"]) delete billing[where];
    for (const where of ["ui_mode", "return_url", "redirect_on_completion"]) delete card[where];
    expect(card).toEqual(billing);
  });

  it("Billing's and the hosted sign-up's requests never ask for the embedded mode", () => {
    expect(checkoutSessionParams(args)).not.toHaveProperty("ui_mode");
    expect(checkoutSessionParams({ ...args, flow: "signup" })).not.toHaveProperty("ui_mode");
  });
});

describe("the card form's publishable key: test keys only, matching the server's refusal of a live secret key", () => {
  it("accepts a pk_test_ key and nothing else", () => {
    expect(isTestPublishableKey("pk_test_madeUpExample123")).toBe(true);
    for (const key of ["pk_live_madeUpExample123", "sk_test_madeUpExample123", "rk_test_madeUp", "pk_test_", "pk_test_has space", "pk_test_x\"><script>", "", undefined, null]) {
      expect(isTestPublishableKey(key)).toBe(false);
    }
  });
});

describe("previewUpgrade makes sure the extra-seat product exists before naming it (review finding, #139)", () => {
  it("a clinic whose first purchase was one seat asks for a second: the product is made first, then the preview is asked for", async () => {
    // A fresh copy of the module, so its "both products are ready" memory starts empty, as on a new server.
    vi.resetModules();
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_madeup_for_vitest_only");
    const fresh = await import("./stripe");
    const stripe = fresh.getStripe();
    // A Stripe account where only the plan product exists, and which refuses a preview naming a product it does not have,
    // as real Stripe does ("No such product").
    const products = new Set(["p3d_patient_education_library"]);
    const order: string[] = [];
    const missing = () => Object.assign(new Error("No such product"), { type: "StripeInvalidRequestError", code: "resource_missing", rawType: "invalid_request_error" });
    const retrieve = vi.spyOn(stripe.products, "retrieve").mockImplementation((async (id: string) => {
      if (!products.has(id)) throw new Stripe.errors.StripeInvalidRequestError({ message: "No such product", code: "resource_missing", type: "invalid_request_error" });
      return { id } as never;
    }) as never);
    const create = vi.spyOn(stripe.products, "create").mockImplementation((async (params: { id: string }) => {
      order.push(`create ${params.id}`);
      products.add(params.id);
      return { id: params.id } as never;
    }) as never);
    const preview = vi.spyOn(stripe.invoices, "createPreview").mockImplementation((async (params: Stripe.InvoiceCreatePreviewParams) => {
      order.push("preview");
      for (const item of params.subscription_details?.items ?? []) {
        if (item.price_data && !products.has(item.price_data.product)) throw missing();
      }
      return { amount_due: 1333 } as never;
    }) as never);
    try {
      const state = {
        subscriptionId: "sub_madeup", customerId: "cus_madeup", status: "active", itemId: "si_plan", quantity: 1, extraItem: null, oddLines: false,
        planId: "plan_1", periodStart: null, periodEnd: null, cancelAt: null, pending: null, schedule: null, openInvoice: null,
      };
      const answer = await fresh.stripePlanGateway.previewUpgrade({ state, charge: { perSeatCents: 5900, extraSeatCents: 2000, seats: 2 }, interval: "MONTH", at: new Date("2026-12-02T12:00:00Z") });
      expect(answer).toEqual({ dueNowCents: 1333 });
      expect(order).toEqual(["create p3d_patient_education_extra_seats", "preview"]);
      expect(retrieve).toHaveBeenCalled();
    } finally {
      retrieve.mockRestore();
      create.mockRestore();
      preview.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

describe("readBillingRecord: Billing's payment method and history", () => {
  it("asks Stripe with a short time limit and no second try, so a slow Stripe never holds Billing up", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_madeup_for_vitest_only");
    const stripe = getStripe();
    const list = vi.spyOn(stripe.invoices, "list").mockResolvedValue({ data: [] } as never);
    const sub = vi.spyOn(stripe.subscriptions, "retrieve").mockResolvedValue({ livemode: false, default_payment_method: null } as never);
    const customer = vi.spyOn(stripe.customers, "retrieve").mockResolvedValue({ deleted: false, livemode: false, invoice_settings: { default_payment_method: null } } as never);
    try {
      await readBillingRecord({ customerId: "cus_madeup", subscriptionId: "sub_madeup" });
      for (const spy of [list, sub, customer]) {
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0].at(-1)).toEqual({ timeout: 3000, maxNetworkRetries: 0 });
      }
    } finally {
      list.mockRestore();
      sub.mockRestore();
      customer.mockRestore();
    }
  });
});
