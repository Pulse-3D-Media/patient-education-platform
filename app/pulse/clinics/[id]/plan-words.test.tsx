import { randomBytes } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db/client";
import { createPricingVersion } from "@/lib/db/pricing";
import { DEFAULT_PRICING_CONFIG } from "@/lib/pricing";
import { fakeClerk } from "@/lib/testing/fake-clerk";
import PulseClinicPage from "./page";

/**
 * A clinic's /pulse page with a stored plan on the seat price shape: "Plan in force" says the price the way every
 * screen does (seatPriceWords), the first seat and each extra seat apart, then the total. Drawn on the server with
 * Clerk replaced by the in-memory stand-in and the real test database.
 */

vi.mock("@clerk/nextjs/server", async () => (await import("@/lib/testing/fake-clerk")).clerkServerModule());
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: () => {}, push: () => {}, replace: () => {} }),
  usePathname: () => "/pulse",
  useSearchParams: () => new URLSearchParams(),
}));
vi.setConfig({ testTimeout: 30_000 });

const STAFF = "user_vitest_pulse_staff_planwords";
const TOKEN = `zzplanwords${randomBytes(4).toString("hex")}`;
let clinicId = "";
let versionId = "";

const page = (id: string) => PulseClinicPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never);

beforeAll(async () => {
  versionId = (await createPricingVersion(DEFAULT_PRICING_CONFIG, `${TOKEN} fixture, never active`, { userId: "user_vitest", name: "Vitest" })).id;
  clinicId = (await prisma.clinic.create({ data: { name: `${TOKEN} clinic`, status: "ACTIVE", categories: ["KNEE", "HIP"], surgeonSeats: 3 }, select: { id: true } })).id;
  const plan = await prisma.billingPlan.create({
    data: { clinicId, pricingVersionId: versionId, categories: ["KNEE", "HIP"], entitledCategories: ["KNEE", "HIP"], surgeonSeats: 3, interval: "MONTH", perSeatCents: 8900, extraSeatCents: 2000, totalCents: 12900, acceptedById: "user_vitest", acceptedByName: "Jane Smith" },
    select: { id: true },
  });
  await prisma.clinicBilling.create({ data: { clinicId, stripeCustomerId: `cus_${TOKEN}`, stripeSubscriptionId: `sub_${TOKEN}`, status: "ACTIVE", currentPlanId: plan.id } });
});

beforeEach(() => {
  fakeClerk.reset();
  fakeClerk.addStaff(STAFF);
});

afterAll(async () => {
  await prisma.clinicBilling.deleteMany({ where: { clinicId } });
  await prisma.billingPlan.deleteMany({ where: { clinicId } });
  await prisma.clinicNote.deleteMany({ where: { clinicId } });
  await prisma.clinic.deleteMany({ where: { id: clinicId } });
  await prisma.pricingVersion.deleteMany({ where: { id: versionId } });
  await prisma.$disconnect();
});

describe("/pulse clinic page: a stored seat price shape plan", () => {
  it("'Plan in force' names the categories with the first seat, then the extra seats, then the total", async () => {
    fakeClerk.signIn(STAFF, null);
    const html = renderToStaticMarkup(await page(clinicId));
    expect(html).toContain("Knee, Hip, first seat: $89.00 a month. 2 extra seats at $20.00 each: $40.00 a month; $129.00 a month");
    expect(html).not.toContain("per seat a month");
  });
});
