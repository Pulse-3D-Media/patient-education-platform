import { auth, clerkClient } from "@clerk/nextjs/server";
import type { BillingStatus, ClinicStatus, PracticeType } from "@prisma/client";
import type { Category } from "@/lib/categories";
import { randomBytes } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { prerender } from "react-dom/static.edge";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db/client";
import { getCategoryAvailability } from "@/lib/db/category-config";
import { createPricingVersion, getActivePricing } from "@/lib/db/pricing";
import { OLD_SHAPE_PRICING } from "@/lib/pricing.fixtures";
import { checkoutIsOpen, readBillingRecord } from "@/lib/stripe";
import BillingPage from "./page";
import ReturnPage from "./return/page";

/**
 * /admin/billing and /admin/billing/return rendered on the server, the way
 * a request renders them, with Clerk replaced by a stand-in and the
 * database real. What each kind of person, and each kind of clinic, is
 * shown. Clicking through to Stripe needs a browser and is checked
 * separately.
 *
 * Whether checkout is switched on, which pricing version is active and
 * which categories are for sale are handed in by stand-ins, so the pages
 * can be drawn in every state without touching the one shared "active
 * version" in the test database.
 */

vi.mock("@clerk/nextjs/server", () => ({ auth: Object.assign(vi.fn(), { protect: vi.fn() }), clerkClient: vi.fn() }));
vi.mock("@clerk/nextjs", () => ({
  UserButton: () => <span data-testid="user-button" />,
  SignOutButton: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  OrganizationProfile: () => <span />,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/billing",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  notFound: () => {
    throw new Error("notFound");
  },
}));
vi.mock("next/headers", () => ({ headers: async () => new Map([["host", "localhost:3000"]]) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/stripe", async (original) => ({ ...(await original<typeof import("@/lib/stripe")>()), checkoutIsOpen: vi.fn(), readBillingRecord: vi.fn() }));
vi.mock("@/lib/db/pricing", async (original) => ({ ...(await original<typeof import("@/lib/db/pricing")>()), getActivePricing: vi.fn() }));
vi.mock("@/lib/db/category-config", async (original) => ({ ...(await original<typeof import("@/lib/db/category-config")>()), getCategoryAvailability: vi.fn() }));

const tag = randomBytes(4).toString("hex");
const createdClinicIds: string[] = [];
let versionId = "";

/**
 * Sign in with a session token that says `role`. Clerk itself (the membership lookup the live admin check makes)
 * says `clerkSays`, which is the same unless a test is about the minute before a demoted admin's token refreshes.
 */
function signInAs(orgId: string, role: "admin" | "member", clerkSays: "admin" | "member" | "unreachable" = role) {
  let calls = 0;
  vi.mocked(auth).mockResolvedValue({
    userId: "user_vitest",
    orgId,
    has: ({ role: wanted }: { role: string }) => role === "admin" && wanted === "org:admin",
  } as never);
  vi.mocked(auth.protect).mockResolvedValue(undefined as never);
  vi.mocked(clerkClient).mockResolvedValue({
    organizations: {
      // One membership, as Clerk returns it: the clinic lookup reads its organization, the live admin check
      // (getMember in lib/people.ts) its person and role. The page's first call is the clinic lookup; for
      // "unreachable" every later call fails, as a Clerk that stopped answering would.
      getOrganizationMembershipList: async () => {
        calls += 1;
        if (clerkSays === "unreachable" && calls > 1) throw new Error("Clerk is not answering");
        const roleNow = clerkSays === "unreachable" ? role : clerkSays;
        return {
          data: [
            {
              organization: { name: `Vitest checkout page ${tag}`, hasImage: false, imageUrl: "" },
              publicUserData: { userId: "user_vitest", firstName: "Vi", lastName: "Test", identifier: "vitest@example.com", imageUrl: "" },
              publicMetadata: { kind: "staff" },
              role: calls > 1 ? (roleNow === "admin" ? "org:admin" : "org:member") : role === "admin" ? "org:admin" : "org:member",
              createdAt: 0,
            },
          ],
        };
      },
    },
  } as never);
}

type ClinicSetup = {
  status?: ClinicStatus;
  practiceType?: PracticeType;
  managedByPulse?: boolean;
  staffAccess?: "OPEN" | "PAUSED" | "CANCELED";
  categories?: Category[];
  surgeonSeats?: number;
  /** A billing record, with an accepted plan that is either waiting or in force. */
  billing?: { status: BillingStatus; plan: "pending" | "current"; seatPrice?: boolean };
  /** Make the person the tests sign in as (user_vitest) this clinic's account owner. */
  owner?: boolean;
};

async function makeClinic(setup: ClinicSetup = {}) {
  const orgId = `org_test_${randomBytes(8).toString("hex")}`;
  const clinic = await prisma.clinic.create({
    data: {
      name: `Vitest checkout page ${tag}`,
      clerkOrgId: orgId,
      status: setup.status ?? "PENDING",
      practiceType: setup.practiceType ?? "CLINIC",
      managedByPulse: setup.managedByPulse ?? false,
      staffAccess: setup.staffAccess ?? null,
      categories: setup.categories ?? [],
      surgeonSeats: setup.surgeonSeats ?? 0,
      ownerClerkUserId: setup.owner ? "user_vitest" : null,
    },
    select: { id: true },
  });
  createdClinicIds.push(clinic.id);

  if (setup.billing) {
    const plan = await prisma.billingPlan.create({
      data: {
        clinicId: clinic.id,
        pricingVersionId: versionId,
        categories: ["KNEE", "HIP"],
        entitledCategories: ["KNEE", "HIP"],
        surgeonSeats: 3,
        interval: "MONTH",
        perSeatCents: 8900,
        // `seatPrice`: the seat price shape, $89 for the first seat and $20 for each of the other two.
        ...(setup.billing.seatPrice ? { extraSeatCents: 2000, totalCents: 12900 } : { totalCents: 26700 }),
        acceptedById: "user_vitest",
        acceptedByName: "Jane Smith",
      },
      select: { id: true },
    });
    await prisma.clinicBilling.create({
      data: {
        clinicId: clinic.id,
        stripeCustomerId: `cus_vitestpage${tag}${createdClinicIds.length}`,
        status: setup.billing.status,
        currentPeriodEnd: new Date("2026-11-01T18:00:00.000Z"),
        ...(setup.billing.plan === "pending" ? { pendingPlanId: plan.id } : { currentPlanId: plan.id, stripeSubscriptionId: `sub_vitestpage${tag}${createdClinicIds.length}` }),
      },
    });
  }
  return orgId;
}

/**
 * The whole Billing page, waiting for every part that is read separately
 * (the payment method and history come in their own section once Stripe
 * answers, so a plain one-pass render would show only the placeholder).
 */
const renderBilling = async (searchParams?: Record<string, string>) => {
  const { prelude } = await prerender(await BillingPage(searchParams ? { searchParams: Promise.resolve(searchParams) } : undefined));
  // The streaming renderer marks where two pieces of text meet with an empty comment; the one-pass renderer does not.
  return (await new Response(prelude).text()).replaceAll("<!-- -->", "");
};
/** The page as first sent, before Stripe has answered: what a closed or past-due clinic sees at once. */
const renderBillingFirstPass = async (searchParams?: Record<string, string>) =>
  renderToStaticMarkup(await BillingPage(searchParams ? { searchParams: Promise.resolve(searchParams) } : undefined));
const renderReturn = async () => renderToStaticMarkup(await ReturnPage());

/** A page's HTML after the shell's top bar (which holds the library search box), so "no form" is about the page's own content. */
function pageContent(html: string): string {
  const end = html.indexOf("</header>");
  expect(end).toBeGreaterThan(-1);
  return html.slice(end);
}

function showsAnAmount(html: string) {
  return /\$\d/.test(html);
}

beforeAll(async () => {
  versionId = (await createPricingVersion(OLD_SHAPE_PRICING, "Vitest checkout page fixtures. Never active.", { userId: "user_vitest", name: "Vitest" })).id;
});

beforeEach(() => {
  vi.mocked(checkoutIsOpen).mockReturnValue(true);
  vi.mocked(readBillingRecord).mockResolvedValue({
    card: { brand: "visa", last4: "4242", expMonth: 8, expYear: 2029 },
    method: null,
    history: [
      { id: "in_vitest_1", date: new Date("2026-10-05T18:00:00.000Z"), what: "First payment", amountCents: 26700, currency: "usd", status: "paid", pageUrl: "https://invoice.stripe.com/i/vitest_madeup" },
    ],
  });
  vi.mocked(getActivePricing).mockResolvedValue({
    source: { kind: "version", pinned: false, version: { id: versionId, version: 7, note: "", createdAt: new Date(), createdBy: "", createdByName: "", active: true } },
    config: { ...OLD_SHAPE_PRICING, foundingDiscountBp: 2500 },
  });
  vi.mocked(getCategoryAvailability).mockResolvedValue({ SPINE: "sellable", COMPLEX_SPINE: "coming-soon", KNEE: "sellable", SHOULDER: "sellable", HIP: "sellable", FOOT_ANKLE: "not-for-sale" });
});

afterAll(async () => {
  await prisma.clinicBilling.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.billingPlan.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.clinic.deleteMany({ where: { id: { in: createdClinicIds } } });
  if (versionId) await prisma.pricingVersion.deleteMany({ where: { id: versionId } });
  await prisma.$disconnect();
});

describe("/admin/billing: who is offered the plan picker", () => {
  it("an admin of a PENDING clinic that said it is a clinic gets the picker, marked as test mode, and is told the clinic opens once Stripe confirms", async () => {
    signInAs(await makeClinic(), "admin");
    const html = await renderBilling();

    expect(html).toContain("Choose a plan");
    expect(html).toContain("Continue to payment");
    expect(html).toContain("Test mode.");
    expect(html).toContain("Choose a plan below and they open as soon as Stripe confirms the payment.");
    expect(html).toContain('name="seats"');
    expect(html.match(/name="categories"/g)).toHaveLength(6);
  });

  it("a CANCELED clinic's admin reaches the page and can start again", async () => {
    signInAs(await makeClinic({ status: "CANCELED" }), "admin");
    const html = await renderBilling();
    expect(html).toContain("Ended");
    expect(html).toContain("Choose a plan below to start again.");
    expect(html).toContain("Continue to payment");
  });

  it("a category that cannot be bought is shown, labelled, and cannot be ticked", async () => {
    signInAs(await makeClinic(), "admin");
    const html = await renderBilling();
    expect(html).toContain("Coming soon");
    expect(html).toContain("Not for sale");
    expect(html).toMatch(/<input[^>]*disabled=""[^>]*value="COMPLEX_SPINE"|<input[^>]*value="COMPLEX_SPINE"[^>]*disabled=""/);
    expect(html).not.toMatch(/<input[^>]*disabled=""[^>]*value="KNEE"|<input[^>]*value="KNEE"[^>]*disabled=""/);
  });

  it("the founding number on the active version never reaches the browser: no founding terms are approved", async () => {
    signInAs(await makeClinic(), "admin");
    const html = await renderBilling();
    expect(html).not.toContain("2500");
    expect(html.toLowerCase()).not.toContain("founding");
  });

  it("opens with the plan on file, less anything that cannot be bought, and never more seats than a card plan covers", async () => {
    signInAs(await makeClinic({ categories: ["KNEE", "FOOT_ANKLE"], surgeonSeats: 40 }), "admin");
    const html = await renderBilling();
    expect(html).toMatch(/<input[^>]*checked=""[^>]*value="KNEE"|<input[^>]*value="KNEE"[^>]*checked=""/);
    expect(html).not.toMatch(/<input[^>]*checked=""[^>]*value="FOOT_ANKLE"|<input[^>]*value="FOOT_ANKLE"[^>]*checked=""/);
    expect(html).toMatch(/name="seats"[^>]*value="10"|value="10"[^>]*name="seats"/);
  });

  it("a clinic Pulse staff never marked (UNKNOWN) gets the picker like a clinic, and there is no practice question anywhere on the page", async () => {
    signInAs(await makeClinic({ practiceType: "UNKNOWN" }), "admin");
    const html = await renderBilling();
    expect(html).toContain("Choose a plan");
    expect(html).toContain("Continue to payment");
    expect(html).not.toContain("Which describes your practice?");
    expect(html).not.toContain("Your practice");
    expect(html).not.toContain("Answer the question");
    expect(html).not.toContain('name="practiceType"');
  });

  it("a hospital is pointed at Pulse 3D, with no picker, no amount and no way to say it is a clinic", async () => {
    signInAs(await makeClinic({ practiceType: "HOSPITAL" }), "admin");
    const html = await renderBilling();
    expect(html).toContain("Set up by Pulse 3D");
    expect(html).toContain("Schedule a call with Pulse 3D");
    expect(html).toContain("https://www.pulse3dmedia.com/schedulecall");
    expect(html).not.toContain("Continue to payment");
    expect(html).not.toContain('name="practiceType"');
    expect(showsAnAmount(html)).toBe(false);
  });

  it("a clinic managed by Pulse sees its managed message and nothing to pay with", async () => {
    signInAs(await makeClinic({ managedByPulse: true, status: "ACTIVE", staffAccess: "OPEN", categories: ["KNEE"], surgeonSeats: 2 }), "admin");
    const html = await renderBilling();
    expect(html).toContain("managed by Pulse 3D");
    expect(html).not.toContain("Continue to payment");
    expect(pageContent(html)).not.toContain("<form");
  });

  it("a clinic Pulse staff paused by hand is told to talk to Pulse first", async () => {
    signInAs(await makeClinic({ status: "PAUSED", staffAccess: "PAUSED" }), "admin");
    const html = await renderBilling();
    expect(html).toContain("Talk to Pulse 3D first");
    expect(html).not.toContain("Continue to payment");
  });

  it("with checkout not switched on for the deployment, or no published prices, there is no picker and the page says so", async () => {
    const orgId = await makeClinic();
    signInAs(orgId, "admin");

    vi.mocked(checkoutIsOpen).mockReturnValue(false);
    const shut = await renderBilling();
    expect(shut).toContain("not open yet");
    expect(shut).toContain("Get in touch with Pulse 3D and we will turn yours on.");
    expect(shut).not.toContain("Continue to payment");
    // Not a dead end (audit C1): a plain heading and the way to Pulse 3D, never the old "Coming here" with nothing to do.
    expect(shut).toContain("Getting your clinic open");
    expect(shut).not.toContain("Coming here");
    expect(shut).toContain('href="https://www.pulse3dmedia.com/schedulecall"');
    expect(shut).toContain(">Schedule a call with Pulse 3D</a>");

    vi.mocked(checkoutIsOpen).mockReturnValue(true);
    vi.mocked(getActivePricing).mockResolvedValue({ source: { kind: "estimate" }, config: OLD_SHAPE_PRICING });
    const noPrices = await renderBilling();
    expect(noPrices).toContain("not open yet");
    expect(noPrices).toContain(">Schedule a call with Pulse 3D</a>");
    expect(noPrices).not.toContain("Continue to payment");
  });

  it("a member sees who handles billing, and none of it: no picker, no plan, no amount", async () => {
    signInAs(await makeClinic({ categories: ["KNEE"], surgeonSeats: 2 }), "member");
    const html = await renderBilling();
    expect(html).toContain("This page is for your clinic");
    expect(html).toContain("handled by its office admins");
    expect(html).not.toContain("browse the library");
    expect(html).not.toContain("Continue to payment");
    expect(html).not.toContain("Your plan");
    expect(showsAnAmount(html)).toBe(false);
  });
});

describe("/admin/billing: a clinic that already has a subscription", () => {
  it("shows the plan it accepted with the real amounts, no estimate, and no second checkout", async () => {
    signInAs(await makeClinic({ status: "ACTIVE", categories: ["KNEE", "HIP"], surgeonSeats: 3, billing: { status: "ACTIVE", plan: "current" } }), "admin");
    const html = await renderBilling();

    expect(html).toContain("Your plan");
    expect(html).toContain("$267.00");
    expect(html).toContain("Knee, Hip: $89.00 per seat a month, times 3 seats. In US dollars.");
    expect(html).toContain("Knee, Hip");
    expect(html).toContain("Accepted by Jane Smith");
    expect(html).toContain("Next payment");
    expect(html).toContain("on November 1, 2026");
    expect(html).toContain("Active · next payment November 1");
    // No estimate card for the plan in force: the card above has the real amounts. (The change form's running total
    // is labelled an estimate, but that is about a change, not the plan being paid for.)
    expect(html).not.toContain('id="estimate-heading"');
    expect(html).not.toContain("What it comes to");
    expect(html).not.toContain("Continue to payment");
    // The change form opens from "Change plan"; until then the page stays short.
    expect(html).toContain('href="/admin/billing?change=1#change"');
    expect(html).not.toContain("Review change");
    expect(html).not.toContain("Keep my current plan");
  });

  it("a seat price shape plan: the card names the categories with the first seat, then the extra seats, and the total they make", async () => {
    signInAs(await makeClinic({ status: "ACTIVE", categories: ["KNEE", "HIP"], surgeonSeats: 3, billing: { status: "ACTIVE", plan: "current", seatPrice: true } }), "admin");
    const html = await renderBilling();
    expect(html).toContain("Knee, Hip, first seat: $89.00 a month. 2 extra seats at $20.00 each: $40.00 a month. In US dollars.");
    expect(html).toContain("$129.00");
    expect(html).not.toContain("per seat a month");
  });

  it("past due: the same plan, and that the payment did not go through", async () => {
    signInAs(await makeClinic({ status: "PAST_DUE", categories: ["KNEE", "HIP"], surgeonSeats: 3, billing: { status: "PAST_DUE", plan: "current" } }), "admin");
    const html = await renderBilling();
    expect(html).toContain("Your plan");
    expect(html).toContain("did not go through");
    expect(html).not.toContain("Continue to payment");
  });
});

describe("/admin/billing: coming back from Stripe without paying", () => {
  it("says nothing was charged and opens the picker with what was picked", async () => {
    signInAs(await makeClinic({ billing: { status: "NONE", plan: "pending" } }), "admin");
    const html = await renderBilling({ checkout: "cancelled" });

    expect(html).toContain("nothing was charged");
    expect(html).toMatch(/<input[^>]*checked=""[^>]*value="HIP"|<input[^>]*value="HIP"[^>]*checked=""/);
    expect(html).toMatch(/name="seats"[^>]*value="3"|value="3"[^>]*name="seats"/);
    // The address alone changes no state: the clinic is as closed as it was.
    expect(html).toContain("Pending");
  });

  it("without that, a checkout that was started and not confirmed offers a way to check on it", async () => {
    signInAs(await makeClinic({ billing: { status: "NONE", plan: "pending" } }), "admin");
    const html = await renderBilling();
    expect(html).toContain('href="/admin/billing/return"');
    expect(html).toContain("Check on your payment");
  });
});

describe("/admin/billing: a first payment still under way", () => {
  it("says so, with a way to check on it, and offers no plan picker, no pay button and no Stripe billing page: checkout would refuse a new plan", async () => {
    signInAs(await makeClinic({ billing: { status: "INCOMPLETE", plan: "pending" } }), "admin");
    const html = await renderBilling();

    expect(html).toContain("Your first payment is under way");
    expect(html).toContain("They open as soon as Stripe confirms your first payment.");
    expect(html).toContain('href="/admin/billing/return"');
    // Audit finding E2: a first payment that failed after Stripe started the subscription. The admin always
    // has a working action on this page itself, and is told how long Stripe takes to drop it.
    expect(html).toContain("Check with Stripe");
    expect(html).toContain("23 hours");
    expect(html).not.toContain("Continue to payment");
    expect(html).not.toContain("Get in touch with Pulse 3D and we will turn yours on.");
    expect(html).not.toContain("Update on Stripe");
    expect(html).not.toContain("Billing history");
    expect(html).not.toContain("Pay now");
    // Said once, not twice.
    expect(html).not.toContain("A checkout was started for your clinic");
  });
});

describe("/admin/billing/return", () => {
  it("cannot grant anything: for a clinic with a checkout waiting it only says it is confirming, and the clinic stays closed", async () => {
    const orgId = await makeClinic({ billing: { status: "NONE", plan: "pending" } });
    signInAs(orgId, "admin");

    const html = await renderReturn();

    expect(html).toContain("Confirming your payment");
    expect(html).toContain("Waiting for Stripe to confirm the payment.");
    expect(html).not.toContain("Payment confirmed");
    const clinic = await prisma.clinic.findFirstOrThrow({ where: { clerkOrgId: orgId }, select: { status: true, categories: true } });
    expect(clinic).toEqual({ status: "PENDING", categories: [] });
  });

  it("says confirmed only when the billing record says paid, with the way into the library", async () => {
    signInAs(await makeClinic({ status: "ACTIVE", categories: ["KNEE", "HIP"], surgeonSeats: 3, billing: { status: "ACTIVE", plan: "current" } }), "admin");
    const html = await renderReturn();
    expect(html).toContain("Payment confirmed");
    expect(html).toContain('href="/library"');
    expect(html).not.toContain("Confirming your payment");
  });

  it("with no checkout at all, says there is nothing to confirm and that nothing was charged", async () => {
    signInAs(await makeClinic(), "admin");
    const html = await renderReturn();
    expect(html).toContain("Nothing to confirm");
    expect(html).toContain("Nothing has been charged");
  });

  it("a failed payment is sent back to Billing", async () => {
    signInAs(await makeClinic({ status: "PAST_DUE", billing: { status: "PAST_DUE", plan: "current" } }), "admin");
    expect(await renderReturn()).toContain("did not go through");
  });

  it("is an admin page: a member sees none of it", async () => {
    signInAs(await makeClinic({ billing: { status: "NONE", plan: "pending" } }), "member");
    const html = await renderReturn();
    expect(html).toContain("This page is for your clinic");
    expect(html).not.toContain("Confirming your payment");
  });
});

describe("/admin/billing: a clinic that is paying, whose billing any office admin may change", () => {
  /** Add a second accepted plan to a paying clinic, as a change scheduled for the renewal or an upgrade waiting for its payment. */
  async function addWaitingPlan(orgId: string, as: "scheduled" | "unpaid", plan: { categories: Category[]; seats: number; perSeatCents: number }) {
    const clinic = await prisma.clinic.findUniqueOrThrow({ where: { clerkOrgId: orgId }, select: { id: true } });
    const row = await prisma.billingPlan.create({
      data: {
        clinicId: clinic.id,
        pricingVersionId: versionId,
        categories: plan.categories,
        entitledCategories: plan.categories,
        surgeonSeats: plan.seats,
        interval: "MONTH",
        perSeatCents: plan.perSeatCents,
        totalCents: plan.perSeatCents * plan.seats,
        acceptedById: "user_vitest",
        acceptedByName: "Jane Smith",
      },
      select: { id: true },
    });
    await prisma.clinicBilling.update({
      where: { clinicId: clinic.id },
      data: as === "scheduled" ? { scheduledPlanId: row.id, scheduledChangeAt: new Date("2026-11-01T18:00:00.000Z") } : { pendingPlanId: row.id },
    });
  }
  const paying = (more: ClinicSetup = {}) => makeClinic({ status: "ACTIVE", categories: ["KNEE", "HIP"], surgeonSeats: 3, billing: { status: "ACTIVE", plan: "current" }, ...more });

  it("the account owner gets the change form, opened on the plan they have, and the way to Stripe's billing page", async () => {
    signInAs(await paying({ owner: true }), "admin");
    const html = await renderBilling({ change: "1" });

    expect(html).toContain("Change your plan");
    expect(html).toContain("Review change");
    expect(html).toContain("Nothing changes until you confirm on the next step.");
    // The way out without changing anything: back to Billing as it was, no ?change=1.
    expect(html).toContain("Keep my current plan");
    expect(html).toContain('href="/admin/billing"');
    // Opened on what the clinic has: its two categories ticked, three seats, and nothing else ticked.
    expect(html).toMatch(/<input[^>]*checked=""[^>]*value="KNEE"|<input[^>]*value="KNEE"[^>]*checked=""/);
    expect(html).toMatch(/<input[^>]*checked=""[^>]*value="HIP"|<input[^>]*value="HIP"[^>]*checked=""/);
    expect(html).not.toMatch(/<input[^>]*checked=""[^>]*value="SPINE"|<input[^>]*value="SPINE"[^>]*checked=""/);
    expect(html).toMatch(/name="seats"[^>]*value="3"|value="3"[^>]*name="seats"/);
    expect(html).toContain("On your plan");
    expect(html).toContain("This is the plan you have now.");
    // The card on file, the newest invoices, Stripe's own page, and a way to ask Stripe where things stand.
    expect(html).toContain("Payment method");
    expect(html).toContain("Visa ending 4242 · expires 08/29");
    expect(html).toContain("Update on Stripe");
    expect(html).toContain("If you cancel, your plan stays on until the end of the period you have already paid for");
    expect(html).toContain("Billing history");
    expect(html).toContain("Check with Stripe");
    expect(html).toContain("Test mode.");
    // It is not a second checkout, and no founding number reaches the browser.
    expect(html).not.toContain("Continue to payment");
    expect(html).not.toContain("2500");
    expect(html.toLowerCase()).not.toContain("founding");
  });

  it("an office admin who is NOT the account owner gets exactly the same: the form, the Stripe button and the cancel button", async () => {
    const orgId = await paying();
    await addWaitingPlan(orgId, "scheduled", { categories: ["KNEE"], seats: 3, perSeatCents: 5900 });
    signInAs(orgId, "admin");
    const html = await renderBilling({ change: "1" });

    expect(html).toContain("Your plan");
    expect(html).toContain("$267.00");
    expect(html).toContain("Change your plan");
    expect(html).toContain("Review change");
    expect(html).toContain("Update on Stripe");
    expect(html).toContain("A change that is waiting");
    expect(html).toContain("Cancel this change");
    expect(html).toContain("Check with Stripe");
    // Nothing on the page sends them to the account owner.
    expect(html).not.toContain("account owner can");
    expect(html).not.toContain("made by your clinic");
  });

  it("a member sees none of it", async () => {
    signInAs(await paying({ owner: true }), "member");
    const html = await renderBilling();
    expect(html).not.toContain("Review change");
    expect(html).not.toContain("Update on Stripe");
    expect(html).not.toContain("Billing history");
    expect(showsAnAmount(html)).toBe(false);
  });

  it("a change scheduled for the renewal is shown with its date and what it will be, and says nothing has changed or been charged", async () => {
    const orgId = await paying({ owner: true });
    await addWaitingPlan(orgId, "scheduled", { categories: ["KNEE"], seats: 2, perSeatCents: 5900 });
    signInAs(orgId, "admin");
    const html = await renderBilling();

    expect(html).toContain("A change that is waiting");
    expect(html).toContain("Starts on November 1, 2026:");
    expect(html).toContain("Knee; 2 seats; $118.00 per month");
    expect(html).toContain("Until that day your plan and what you pay stay as they are above. Nothing has been charged for this change.");
    expect(html).toContain("Because it lowers your seats to 2, nobody can be given a seat past that number until then.");
    expect(html).toContain("Cancel this change");
    // The plan in force is still the one shown as the subscription.
    expect(html).toContain("$267.00");
    // The change starts on the renewal date, so that date is shown with no amount: $267.00 is not what will be charged then.
    expect(html).toMatch(/<dt[^>]*>Renews on<\/dt><dd[^>]*>November 1, 2026<\/dd>/);
    expect(html).not.toContain(">Next payment<");
    // The waiting card sits below the plan, as its words ("the one above") say.
    expect(html.indexOf('id="plan-heading"')).toBeLessThan(html.indexOf('id="waiting-heading"'));
  });

  it("an upgrade whose payment did not go through is shown as waiting, with nothing changed, a way to pay and a way to cancel; the form is closed meanwhile", async () => {
    const orgId = await paying({ owner: true });
    await addWaitingPlan(orgId, "unpaid", { categories: ["KNEE", "HIP"], seats: 5, perSeatCents: 8900 });
    signInAs(orgId, "admin");
    const html = await renderBilling({ change: "1" });

    expect(html).toContain("Waiting for its payment:");
    expect(html).toContain("5 seats; $445.00 per month");
    expect(html).toContain("so nothing has changed: your plan is still the one above");
    expect(html.indexOf('id="plan-heading"')).toBeLessThan(html.indexOf('id="waiting-heading"'));
    expect(html).toContain("Pay now on Stripe’s page");
    expect(html).toContain("Cancel this change");
    expect(html).not.toContain("Review change");
    expect(html).toContain("A plan change is waiting for its payment. Pay for it or cancel it first.");
  });

  it("past due: the owner is offered the missed payment and Stripe's billing page, and no plan change until it is settled", async () => {
    signInAs(await paying({ owner: true, status: "PAST_DUE", billing: { status: "PAST_DUE", plan: "current" } }), "admin");
    const html = await renderBilling({ change: "1" });

    expect(html).toContain("Settle the missed payment");
    expect(html).toContain("Pay the missed payment");
    expect(html).toContain("Update on Stripe");
    expect(html).not.toContain("Review change");
    expect(html).toContain("Your last payment did not go through. Settle that first, then change your plan.");
    expect(html).not.toContain("is coming");
  });

  it("past due, for an admin who is not the owner: the same way out, with the pay button", async () => {
    signInAs(await paying({ status: "PAST_DUE", billing: { status: "PAST_DUE", plan: "current" } }), "admin");
    const html = await renderBilling();
    expect(html).toContain("Settle it below.");
    expect(html).toContain("Pay the missed payment");
    expect(html).toContain("Update on Stripe");
  });

  it("an ended subscription: the owner can still reach Stripe's billing page for invoices, and starts again with the picker", async () => {
    signInAs(await paying({ owner: true, status: "CANCELED", billing: { status: "CANCELED", plan: "current" } }), "admin");
    const html = await renderBilling();
    expect(html).toContain("You paid $267.00 per month");
    expect(html).toContain("Update on Stripe");
    expect(html).toContain("Billing history");
    expect(html).toContain("Continue to payment");
    expect(html).not.toContain("Review change");
  });

  it("where card payment is shut for the deployment, or the clinic is managed by Pulse, there is no form and no Stripe button", async () => {
    vi.mocked(checkoutIsOpen).mockReturnValue(false);
    signInAs(await paying({ owner: true }), "admin");
    let html = await renderBilling();
    expect(html).toContain("Changing a plan here is not open yet.");
    expect(html).not.toContain("Review change");
    expect(html).not.toContain("Update on Stripe");
    // Nothing is asked of Stripe where its pages are not offered.
    expect(html).not.toContain("Billing history");
    expect(readBillingRecord).not.toHaveBeenCalled();

    vi.mocked(checkoutIsOpen).mockReturnValue(true);
    signInAs(await paying({ owner: true, managedByPulse: true }), "admin");
    html = await renderBilling();
    expect(html).toContain("Pulse 3D manages this plan");
    expect(html).not.toContain("Review change");
    expect(html).not.toContain("Update on Stripe");
    expect(html).not.toContain("Billing history");
  });

  it("'Move to current pricing' is offered only when the prices on offer are a different version from the clinic's own", async () => {
    signInAs(await paying({ owner: true }), "admin");
    expect(await renderBilling({ change: "1" })).not.toContain("Move to current pricing");

    vi.mocked(getActivePricing).mockResolvedValue({
      source: { kind: "version", pinned: false, version: { id: "cmversionnewer00000000001", version: 8, note: "", createdAt: new Date(), createdBy: "", createdByName: "", active: true } },
      config: { ...OLD_SHAPE_PRICING, perSeatByCountCents: [6400, 9400, 11400, 13000, 14400, 14400] },
    });
    const html = await renderBilling({ change: "1" });
    expect(html).toContain("Move to current pricing");
    expect(html).toContain("it stays on them unless you tick this");
    // Unticked, the form still shows the clinic's own prices: three seats of two categories at $89.
    expect(html).toContain("$267.00");
    expect(html).not.toContain("$282.00");
  });

  it("coming back from Stripe's billing page says how to bring this page up to date", async () => {
    signInAs(await paying({ owner: true }), "admin");
    expect(await renderBilling({ from: "stripe" })).toContain("You are back from Stripe.");
  });
});

describe("/admin/billing: the payment method and billing history, read from Stripe", () => {
  const paying = () => makeClinic({ status: "ACTIVE", categories: ["KNEE", "HIP"], surgeonSeats: 3, billing: { status: "ACTIVE", plan: "current" }, owner: true });

  it("shows no card and no invoices to an admin demoted within the session token's minute, and never asks Stripe (audit item 10)", async () => {
    signInAs(await paying(), "admin", "member");
    vi.mocked(readBillingRecord).mockClear();
    const html = await renderBilling();
    expect(html).toContain("The card on file and the invoices are for your clinic&#x27;s office admins.");
    expect(html).not.toContain("Visa ending 4242");
    expect(html).not.toContain("Oct 5, 2026");
    expect(vi.mocked(readBillingRecord)).not.toHaveBeenCalled();
  });

  it("says so calmly when Clerk cannot be asked, and shows no card or invoices (audit item 10)", async () => {
    signInAs(await paying(), "admin", "unreachable");
    vi.mocked(readBillingRecord).mockClear();
    const html = await renderBilling();
    expect(html).toContain("We could not reach sign-in just now to confirm you are still an office admin");
    expect(html).not.toContain("Visa ending 4242");
    expect(vi.mocked(readBillingRecord)).not.toHaveBeenCalled();
  });

  it("lists the newest invoices as Stripe reports them: date, what, amount, status and Stripe's own page", async () => {
    signInAs(await paying(), "admin");
    const html = await renderBilling();
    expect(html).toContain("Billing history");
    expect(html).toContain("Oct 5, 2026");
    expect(html).toContain("First payment");
    expect(html).toContain("$267.00");
    expect(html).toContain(">Paid<");
    expect(html).toContain('href="https://invoice.stripe.com/i/vitest_madeup"');
    expect(html).toContain(">Receipt<");
    // Asked once, with the clinic's own customer and subscription, never anything from the request.
    expect(readBillingRecord).toHaveBeenCalledTimes(1);
    expect(vi.mocked(readBillingRecord).mock.calls[0][0]).toMatchObject({ customerId: expect.stringMatching(/^cus_vitestpage/), subscriptionId: expect.stringMatching(/^sub_vitestpage/) });
  });

  it("says so plainly when there are no invoices yet, or no card on file", async () => {
    vi.mocked(readBillingRecord).mockResolvedValue({ card: null, method: null, history: [] });
    signInAs(await paying(), "admin");
    const html = await renderBilling();
    expect(html).toContain("No invoices yet.");
    expect(html).toContain("No payment method on file. Add one on Stripe.");
  });

  it("names a method that is not a card without inventing details", async () => {
    vi.mocked(readBillingRecord).mockResolvedValue({ card: null, method: "Bank account", history: [] });
    signInAs(await paying(), "admin");
    expect(await renderBilling()).toContain("Bank account. Its details are on Stripe.");
  });

  it("when Stripe cannot be reached, says so calmly, keeps the rest of the page, and logs only the kind of failure", async () => {
    vi.mocked(readBillingRecord).mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED sk_test_madeup"), { name: "StripeConnectionError" }));
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      signInAs(await paying(), "admin");
      const html = await renderBilling();
      expect(html).toContain("We could not reach Stripe just now, so your billing history is not shown.");
      expect(html).toContain("We could not reach Stripe just now, so the card on file is not shown.");
      expect(html).toContain("Your plan");
      expect(html).toContain("$267.00");
      expect(html).not.toContain("ECONNREFUSED");
      const logged = quiet.mock.calls.flat().join(" ");
      expect(logged).toContain("StripeConnectionError");
      expect(logged).not.toContain("ECONNREFUSED");
      expect(logged).not.toContain("sk_test_");
    } finally {
      quiet.mockRestore();
    }
  });

  it("never waits on Stripe: the page is drawn first, with a placeholder where the card and history will be", async () => {
    // A Stripe that never answers. Before, the whole page waited on it.
    vi.mocked(readBillingRecord).mockReturnValue(new Promise(() => {}));
    signInAs(await paying(), "admin");
    const html = await renderBillingFirstPass();
    expect(html).toContain("Your plan");
    expect(html).toContain("$267.00");
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Billing history");
    expect(html).not.toContain("Visa ending 4242");
  });
});

describe("/admin/billing: the running total, kept in view and headed Total", () => {
  const runningTotal = (html: string) => {
    const start = html.indexOf("data-running-total");
    expect(start).toBeGreaterThan(-1);
    // Up to the end of the bar: its own closing tags, then the next form field or section.
    const end = html.indexOf('<input type="hidden" name="interval"', start);
    expect(end).toBeGreaterThan(start);
    return html.slice(start, end);
  };

  it("the first-plan picker: the total and the price per seat, pinned to the bottom of the screen, with no estimate wording", async () => {
    signInAs(await makeClinic({ categories: ["KNEE", "HIP"], surgeonSeats: 3 }), "admin");
    const html = await renderBilling();
    const bar = runningTotal(html);

    expect(html).toMatch(/data-running-total=""[^>]*class="sticky bottom-0/);
    expect(bar).not.toContain("Estimate");
    expect(bar).not.toContain("estimate");
    expect(bar).toContain("Total");
    // Two categories at $89 a seat, three seats.
    expect(bar).toContain("$267.00");
    expect(bar).toContain("Knee, Hip: $89.00 per seat a month, times 3 seats.");
    expect(bar).not.toContain("until you pay on Stripe’s page");
    // The words Evan took off on 2026-11-30, and the box under the total.
    expect(html).not.toContain("Pick what you need, check the total");
    expect(html).not.toContain("The price depends on how many you take");
    expect(html).not.toContain("What this plan comes to");
    expect(html).not.toContain("Charged to your card by Stripe every");
    expect(html).not.toContain("An estimate from the plan Pulse 3D put on file for you");
    // The legend is kept for screen readers only.
    expect(html).toContain('<legend class="sr-only">Categories</legend>');
    // The test-mode notice is unchanged.
    expect(html).toContain("To try it, pay");
  });

  it("the change form: the new total beside what the plan comes to now, with no estimate wording", async () => {
    signInAs(await makeClinic({ status: "ACTIVE", categories: ["KNEE", "HIP"], surgeonSeats: 3, billing: { status: "ACTIVE", plan: "current" } }), "admin");
    const bar = runningTotal(await renderBilling({ add: "shoulder" }));

    expect(bar).not.toContain("Estimate");
    expect(bar).toContain("New total");
    expect(bar).toContain("$327.00");
    expect(bar).toContain("Knee, Shoulder, Hip: $109.00 per seat a month, times 3 seats.");
    expect(bar).not.toContain("until you review the change");
    expect(bar).toContain("Your plan now: $267.00 per month.");
  });

  it("with nothing picked, or more seats than a card plan covers, it says so instead of an amount", async () => {
    signInAs(await makeClinic({ categories: [], surgeonSeats: 0 }), "admin");
    const bar = runningTotal(await renderBilling());
    expect(bar).toContain("Pick at least one category and one seat to see the total.");
    expect(showsAnAmount(bar)).toBe(false);
  });
});

describe("/admin/billing: arriving from the library's \"Add to your plan\" link (?add=<category>)", () => {
  const paying = (more: ClinicSetup = {}) => makeClinic({ status: "ACTIVE", categories: ["KNEE", "HIP"], surgeonSeats: 3, billing: { status: "ACTIVE", plan: "current" }, ...more });
  const ticked = (html: string, category: Category) => new RegExp(`<input[^>]*checked=""[^>]*value="${category}"|<input[^>]*value="${category}"[^>]*checked=""`).test(html);

  it("opens the change form with that category ticked beside the plan the clinic has, and shows the new price before anything is charged", async () => {
    signInAs(await paying(), "admin");
    const html = await renderBilling({ add: "shoulder" });

    expect(html).toContain('id="change"');
    expect(html).toContain("Shoulder is ticked below because you chose it in the library. Nothing changes, and nothing is charged, until you review and confirm.");
    expect(ticked(html, "SHOULDER")).toBe(true);
    expect(ticked(html, "KNEE")).toBe(true);
    expect(ticked(html, "HIP")).toBe(true);
    expect(ticked(html, "SPINE")).toBe(false);
    // Three categories at $109 a seat, three seats: what the changed plan would come to. The plan in force is still $267.
    expect(html).toContain("$327.00");
    expect(html).toContain("$267.00");
    expect(html).toContain("This only adds to your plan");
    // Still a review first: nothing on the page confirms or pays by itself.
    expect(html).toContain("Review change");
    expect(html).toContain("Nothing changes until you confirm on the next step.");
  });

  // One paying clinic for the forged addresses below: each is one render of the same page.
  let forgedOrg = "";
  beforeAll(async () => {
    forgedOrg = await paying();
  });

  // Not a category, the enum's spelling, markup, not for sale, coming soon, already on the plan.
  it.each(["elbow", "SHOULDER", "<script>", "foot-ankle", "complex-spine", "knee"])("ignores '%s' in the address: nothing extra is ticked", async (add) => {
    signInAs(forgedOrg, "admin");
    // The page as first sent: the full render adds React's own scripts for the part that follows, which would hide what this checks.
    const html = await renderBillingFirstPass({ add });
    expect(html).not.toContain("is ticked below");
    expect(html).not.toContain("<script>");
    expect(ticked(html, "KNEE")).toBe(true);
    expect(ticked(html, "HIP")).toBe(true);
    for (const other of ["SPINE", "COMPLEX_SPINE", "SHOULDER", "FOOT_ANKLE"] as const) expect(ticked(html, other)).toBe(false);
    expect(html).toContain("This is the plan you have now.");
  });

  // A clinic that cannot change its plan by card gets the words Billing already has for its case, and no form.
  it("a clinic managed by Pulse gets its managed words", async () => {
    signInAs(await paying({ managedByPulse: true }), "admin");
    const html = await renderBilling({ add: "shoulder" });
    expect(html).toContain("Pulse 3D manages this plan");
    expect(html).not.toContain("is ticked below");
    expect(html).not.toContain("Review change");
  });

  it("a hospital is pointed at Pulse 3D", async () => {
    signInAs(await makeClinic({ practiceType: "HOSPITAL", status: "ACTIVE", staffAccess: "OPEN", categories: ["KNEE"], surgeonSeats: 2 }), "admin");
    const html = await renderBilling({ add: "shoulder" });
    expect(html).toContain("Set up by Pulse 3D");
    expect(html).not.toContain("is ticked below");
    expect(pageContent(html)).not.toContain("<form");
  });

  it("a paying clinic on a deployment where card payment is shut is told plan changes are not open", async () => {
    vi.mocked(checkoutIsOpen).mockReturnValue(false);
    signInAs(await paying(), "admin");
    const html = await renderBilling({ add: "shoulder" });
    expect(html).toContain("Changing a plan here is not open yet.");
    expect(html).not.toContain("is ticked below");
    expect(html).not.toContain("Review change");
  });

  it("a clinic with no subscription, where card payment is shut, is told plans are not open, right where the link lands", async () => {
    vi.mocked(checkoutIsOpen).mockReturnValue(false);
    signInAs(await makeClinic({ status: "ACTIVE", staffAccess: "OPEN", categories: ["KNEE"], surgeonSeats: 2 }), "admin");
    const html = await renderBilling({ add: "shoulder" });
    expect(html).toContain("not open yet");
    expect(html).not.toContain("is ticked below");
    expect(pageContent(html)).not.toContain("<form");
    expect(html).toContain('id="change"');
  });

  it("a clinic with no subscription yet, where a first plan can be chosen, gets the picker with the category ticked beside the plan on file", async () => {
    signInAs(await makeClinic({ status: "ACTIVE", staffAccess: "OPEN", categories: ["KNEE"], surgeonSeats: 2 }), "admin");
    const html = await renderBilling({ add: "shoulder" });
    expect(html).toContain("Continue to payment");
    expect(html).toContain("Shoulder is ticked below because you chose it in the library.");
    expect(ticked(html, "SHOULDER")).toBe(true);
    expect(ticked(html, "KNEE")).toBe(true);
    expect(ticked(html, "HIP")).toBe(false);
    expect(html).not.toContain("Review change");
  });

  // Prompt H (2026-10-08 huddle): arriving from the link, the form shows the plan the clinic has plus the one category
  // chosen, and nothing else. The paid plan (Knee and Hip, made by makeClinic) and the clinic's own list, which the
  // library opens and Pulse staff can edit by hand, are two records; these clinics have them disagree.

  it("the paid plan and the library disagree (Hip paid for, turned off by staff): Shoulder from the link is the only extra tick, and the page says why Hip is ticked", async () => {
    signInAs(await paying({ categories: ["KNEE"] }), "admin");
    const html = await renderBilling({ add: "shoulder" });

    expect(html).toContain("Shoulder is ticked below because you chose it in the library.");
    expect(ticked(html, "SHOULDER")).toBe(true);
    expect(ticked(html, "KNEE")).toBe(true);
    // Hip is part of what is paid for, so the form starts with it, and says so beside its box and above the form.
    expect(ticked(html, "HIP")).toBe(true);
    expect(html).toContain("Paid for, off in your library");
    expect(html).toContain("Your plan pays for Hip, but it is turned off in your library right now. Pulse 3D set that by hand");
    expect(html).toContain("untick one to stop paying for it from your next renewal");
    for (const other of ["SPINE", "COMPLEX_SPINE", "FOOT_ANKLE"] as const) expect(ticked(html, other)).toBe(false);
    // Measured against the paid plan, adding Shoulder only adds: it still starts now, at three categories' price.
    expect(html).toContain("This only adds to your plan");
    expect(html).toContain("$327.00");
  });

  it("the link asks for a category that is paid for but turned off: nothing extra is ticked, and the page says there is nothing to add", async () => {
    signInAs(await paying({ categories: ["KNEE"] }), "admin");
    const html = await renderBilling({ add: "hip" });

    expect(html).not.toContain("is ticked below because you chose it");
    expect(html).toContain("Hip is already part of the plan you pay for, so there is nothing to add here, and it stays ticked below.");
    // Said once: the general sentence about what Pulse turned off leaves Hip out, since the line above already covers it.
    expect(html).not.toContain("Your plan pays for Hip");
    expect(html).toContain("Get in touch with Pulse 3D to turn it back on.");
    expect(ticked(html, "KNEE")).toBe(true);
    expect(ticked(html, "HIP")).toBe(true);
    for (const other of ["SPINE", "COMPLEX_SPINE", "SHOULDER", "FOOT_ANKLE"] as const) expect(ticked(html, other)).toBe(false);
    expect(html).toContain("This is the plan you have now.");
  });

  it("the library has a category that is not paid for (granted by staff): it is not ticked, and the page says a change would take it off unless it is ticked", async () => {
    signInAs(await paying({ categories: ["KNEE", "HIP", "SHOULDER"] }), "admin");
    const html = await renderBilling({ add: "orthopedic-spine" });

    expect(ticked(html, "SPINE")).toBe(true);
    expect(ticked(html, "KNEE")).toBe(true);
    expect(ticked(html, "HIP")).toBe(true);
    expect(ticked(html, "SHOULDER")).toBe(false);
    expect(html).toContain("In your library, not paid for");
    expect(html).toContain("Your library also has Shoulder, which Pulse 3D added outside what you pay for.");
    expect(html).not.toContain("Paid for, off in your library");
  });

  it("when the two agree, the page says nothing about them", async () => {
    signInAs(await paying(), "admin");
    const html = await renderBilling({ add: "shoulder" });
    expect(html).not.toContain("Paid for, off in your library");
    expect(html).not.toContain("In your library, not paid for");
    expect(html).not.toContain("turned off in your library");
  });

  it("the first-plan picker with a checkout started and not paid: the link opens on the plan on file plus the category, not on the unpaid picks", async () => {
    // Plan on file: Knee, two seats. The unpaid checkout (makeClinic's plan): Knee and Hip, three seats.
    const orgId = await makeClinic({ status: "ACTIVE", staffAccess: "OPEN", categories: ["KNEE"], surgeonSeats: 2, billing: { status: "NONE", plan: "pending" } });
    signInAs(orgId, "admin");
    let html = await renderBilling({ add: "shoulder" });

    expect(html).toContain("Continue to payment");
    expect(html).toContain("Shoulder is ticked below because you chose it in the library.");
    expect(ticked(html, "KNEE")).toBe(true);
    expect(ticked(html, "SHOULDER")).toBe(true);
    expect(ticked(html, "HIP")).toBe(false);
    expect(html).toMatch(/name="seats"[^>]*value="2"|value="2"[^>]*name="seats"/);

    // Without the link, the picker still reopens on what was picked last time, as before.
    html = await renderBilling();
    expect(ticked(html, "HIP")).toBe(true);
    expect(html).toMatch(/name="seats"[^>]*value="3"|value="3"[^>]*name="seats"/);
  });

  it("a member who follows the address sees none of it", async () => {
    signInAs(await paying(), "member");
    const html = await renderBilling({ add: "shoulder" });
    expect(html).toContain("handled by its office admins");
    expect(html).not.toContain("is ticked below");
    expect(html).not.toContain("Review change");
    expect(showsAnAmount(html)).toBe(false);
  });
});
