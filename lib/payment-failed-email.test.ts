import { describe, expect, it, vi } from "vitest";
import type { PaymentFailure } from "./db/billing";
import { billingLink, notifyClinicOfFailedPayment, paymentFailedEmail, paymentFailedKey } from "./payment-failed-email";
import type { Person } from "./people";

/**
 * The words and the sending of the failed-payment email (audit finding C7,
 * 2026-12-03). No database: stand-ins for Clerk's people list and for
 * Resend. A stand-in proves the logic, not that Resend delivers.
 */

const ENV = { RESEND_API_KEY: "re_madeup_for_vitest_only", EMAIL_FROM: "billing@example.com", APP_ORIGINS: "https://app.example.com" };

const failure = (over: Partial<PaymentFailure> = {}): PaymentFailure => ({
  clinicId: "clinic_vitest_1",
  clinicName: "Summit  Orthopedics\n",
  clerkOrgId: "org_vitest_1",
  inGrace: true,
  at: new Date("2026-12-03T10:00:00.000Z"),
  ...over,
});

const person = (role: "admin" | "member", email: string): Person => ({ userId: `user_${email}`, name: email, email, imageUrl: "", role, joinedAt: 1, seatHoldId: null });

/** A stand-in for Resend that records what it was asked to send. */
function resend(status = 200) {
  const bodies: Record<string, unknown>[] = [];
  const fetchFn = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (Array.isArray(body)) bodies.push(...body);
    else bodies.push(body);
    return new Response(JSON.stringify({ id: "email_1", data: [] }), { status });
  });
  return { fetchFn: fetchFn as unknown as typeof fetch, bodies, calls: fetchFn };
}

describe("the failed-payment email's words", () => {
  it("says the payment did not go through, that the library still works, and where Billing is, with nothing else", () => {
    const message = paymentFailedEmail(failure(), ["owner@example.com"], "https://app.example.com");
    expect(message.subject).toBe("Your Pulse 3D payment did not go through");
    expect(message.text).toContain("The last card payment for Summit Orthopedics did not go through.");
    expect(message.text).toContain("keep working for now");
    expect(message.text).toContain("https://app.example.com/admin/billing");
    expect(message.html).toContain('href="https://app.example.com/admin/billing"');
    // No amount, no card, no em dash.
    expect(message.text).not.toMatch(/\$|\d{4}|cents|—/);
    expect(message.separately).toBe(true);
    expect(message.idempotencyKey).toBe(paymentFailedKey("clinic_vitest_1", new Date("2026-12-03T10:00:00.000Z")));
    expect(message.idempotencyKey).not.toContain("clinic_vitest_1");
  });

  it("does not say the library still works when there is no grace period", () => {
    const message = paymentFailedEmail(failure({ inGrace: false }), ["owner@example.com"], "https://app.example.com");
    expect(message.text).not.toContain("for now");
    expect(message.text).toContain("are off until the payment goes through");
  });

  it("makes a clinic name harmless in the HTML", () => {
    const message = paymentFailedEmail(failure({ clinicName: "<b>Evil</b>" }), ["a@example.com"], "https://app.example.com");
    expect(message.html).not.toContain("<b>");
  });

  it("points at the Billing page", () => {
    expect(billingLink("https://app.example.com")).toBe("https://app.example.com/admin/billing");
  });
});

describe("sending it", () => {
  it("goes to every admin, the owner among them, each their own copy, and never to a member", async () => {
    const service = resend();
    const people = async () => [person("admin", "owner@example.com"), person("admin", "office@example.com"), person("member", "surgeon@example.com")];
    const outcome = await notifyClinicOfFailedPayment(failure(), { env: ENV, fetch: service.fetchFn, people });
    expect(outcome).toEqual({ told: true, recipients: 2 });
    const to = service.bodies.flatMap((body) => body.to as string[]);
    expect(to.sort()).toEqual(["office@example.com", "owner@example.com"]);
  });

  it("still tells the admins of a clinic with no owner, and tells nobody when there are no admins", async () => {
    const service = resend();
    expect(await notifyClinicOfFailedPayment(failure(), { env: ENV, fetch: service.fetchFn, people: async () => [person("admin", "office@example.com")] })).toEqual({ told: true, recipients: 1 });
    const none = resend();
    expect(await notifyClinicOfFailedPayment(failure(), { env: ENV, fetch: none.fetchFn, people: async () => [person("member", "s@example.com")] })).toEqual({ told: false, reason: "no-admins" });
    expect(none.calls).not.toHaveBeenCalled();
  });

  it("sends nothing without email set up, without a known address, or without an organization", async () => {
    const service = resend();
    const people = vi.fn(async () => [person("admin", "owner@example.com")]);
    expect(await notifyClinicOfFailedPayment(failure(), { env: { APP_ORIGINS: ENV.APP_ORIGINS }, fetch: service.fetchFn, people })).toEqual({ told: false, reason: "not-configured" });
    expect(await notifyClinicOfFailedPayment(failure(), { env: { RESEND_API_KEY: ENV.RESEND_API_KEY, EMAIL_FROM: ENV.EMAIL_FROM }, fetch: service.fetchFn, people })).toEqual({
      told: false,
      reason: "no-origin",
    });
    expect(await notifyClinicOfFailedPayment(failure({ clerkOrgId: null }), { env: ENV, fetch: service.fetchFn, people })).toEqual({ told: false, reason: "no-organization" });
    expect(service.calls).not.toHaveBeenCalled();
  });

  it("never throws when Clerk or the email service fails, and logs words only", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const people = async () => [person("admin", "owner@example.com")];
    expect(
      await notifyClinicOfFailedPayment(failure(), {
        env: ENV,
        fetch: resend().fetchFn,
        people: async () => {
          throw new Error("secret detail org_vitest_1");
        },
      }),
    ).toEqual({ told: false, reason: "people-unreadable" });
    expect((await notifyClinicOfFailedPayment(failure(), { env: ENV, fetch: resend(500).fetchFn, people })).told).toBe(false);
    const broken = (async () => {
      throw new TypeError("network down");
    }) as unknown as typeof fetch;
    expect((await notifyClinicOfFailedPayment(failure(), { env: ENV, fetch: broken, people })).told).toBe(false);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain("secret detail");
    expect(logged).not.toContain("owner@example.com");
    log.mockRestore();
  });
});
