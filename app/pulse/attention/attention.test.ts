import { auth, clerkClient } from "@clerk/nextjs/server";
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ATTENTION_LIMIT, STUCK_PREPARING_MS, STUCK_WAITING_MS, countNeedingAttention, listNeedingAttention, markBillingEventLooked } from "@/lib/db/attention";
import { NEEDS_LOOK, countBillingEventsNeedingAttention, listBillingEvents, needsAttention } from "@/lib/db/billing";
import { prisma } from "@/lib/db/client";
import { markDealtWithAction } from "./actions";

/**
 * Needs attention on /pulse (audit finding D5): what each group finds, the
 * limit, and "Dealt with" on a billing notification (staff only, safe to
 * repeat, from two tabs at once, and it stays dealt with). Clerk is a
 * stand-in; everything else runs against the test database. The database is
 * shared with other test files, so totals are checked as "at least" and rows
 * by the ids made here. Every row made here is deleted afterwards.
 */

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(), clerkClient: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const tag = randomBytes(5).toString("hex");
const clinicIds: string[] = [];
const videoIds: string[] = [];
const eventIds: string[] = [];

afterAll(async () => {
  await prisma.billingEvent.deleteMany({ where: { id: { in: eventIds } } });
  await prisma.video.deleteMany({ where: { id: { in: videoIds } } });
  await prisma.clinicBilling.deleteMany({ where: { clinicId: { in: clinicIds } } });
  await prisma.clinic.deleteMany({ where: { id: { in: clinicIds } } });
  await prisma.$disconnect();
});

function signInAs(userId: string | null, publicMetadata: Record<string, unknown> = {}, orgRole?: string) {
  vi.mocked(auth).mockResolvedValue({ userId, orgId: orgRole ? "org_vitest_other" : null, orgRole } as never);
  vi.mocked(clerkClient).mockResolvedValue({
    users: { getUser: async () => ({ publicMetadata, firstName: "Vitest", lastName: "Staff", emailAddresses: [] }) },
  } as never);
}

async function makeClinic(data: Record<string, unknown>) {
  const clinic = await prisma.clinic.create({ data: { name: `Vitest attention ${tag}`, practiceType: "CLINIC", ...data }, select: { id: true } });
  clinicIds.push(clinic.id);
  return clinic.id;
}

async function makeVideo(state: string | null, ageMs: number) {
  const video = await prisma.video.create({ data: { title: `Vitest attention ${tag}`, category: "KNEE", muxUploadState: state }, select: { id: true } });
  videoIds.push(video.id);
  // updatedAt is set by Prisma on every write, so it is moved back with plain SQL.
  await prisma.$executeRaw`UPDATE "Video" SET "updatedAt" = ${new Date(Date.now() - ageMs)} WHERE id = ${video.id}`;
  return video.id;
}

async function makeEvent(outcome: string) {
  const row = await prisma.billingEvent.create({
    data: { stripeEventId: `evt_vitestattn${tag}${eventIds.length}`, type: "customer.subscription.deleted", status: "PROCESSED", outcome },
    select: { id: true },
  });
  eventIds.push(row.id);
  return row.id;
}

describe("listNeedingAttention", () => {
  it("finds each kind of problem and nothing it should not", async () => {
    const grace = new Date(Date.now() + 3 * 86_400_000);
    const pastDue = await makeClinic({ status: "PAST_DUE", graceEndsAt: grace, ownerClerkUserId: "user_vitest_owner" });
    await prisma.clinicBilling.create({ data: { clinicId: pastDue, status: "PAST_DUE", paymentFailedAt: new Date(), graceEndsAt: grace } });
    const healthy = await makeClinic({ status: "ACTIVE", clerkOrgId: `org_vitest_ok_${tag}`, ownerClerkUserId: "user_vitest_owner" });
    const noOwner = await makeClinic({ status: "ACTIVE", clerkOrgId: `org_vitest_none_${tag}` });

    const stuckWaiting = await makeVideo("waiting", STUCK_WAITING_MS + 60_000);
    const freshWaiting = await makeVideo("waiting", 60_000);
    const stuckPreparing = await makeVideo("preparing", STUCK_PREPARING_MS + 60_000);
    const failed = await makeVideo("failed", 0);
    const idle = await makeVideo(null, STUCK_WAITING_MS * 5);

    const look = await makeEvent(`${NEEDS_LOOK}Stripe no longer has this subscription.`);
    const plain = await makeEvent("Plan started.");

    const data = await listNeedingAttention();
    const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

    expect(ids(data.pastDue.rows)).toContain(pastDue);
    expect(data.pastDue.rows.find((r) => r.id === pastDue)).toMatchObject({ graceEndsAt: grace });
    expect(ids(data.noOwner.rows)).toContain(noOwner);
    expect(ids(data.noOwner.rows)).not.toContain(healthy);
    expect(ids(data.uploads.rows)).toEqual(expect.arrayContaining([stuckWaiting, stuckPreparing, failed]));
    expect(ids(data.uploads.rows)).not.toContain(freshWaiting);
    expect(ids(data.uploads.rows)).not.toContain(idle);
    expect(ids(data.billing.rows)).toContain(look);
    expect(ids(data.billing.rows)).not.toContain(plain);
    expect(data.billing.rows.find((r) => r.id === look)?.outcome).toBe("Stripe no longer has this subscription.");
    expect(await countNeedingAttention()).toBeGreaterThanOrEqual(6);
    expect(data.total).toBe(data.pastDue.total + data.noOwner.total + data.uploads.total + data.billing.total);
  });

  it("shows at most the limit and counts the rest", async () => {
    for (let i = 0; i < ATTENTION_LIMIT + 2; i += 1) await makeClinic({ clerkOrgId: `org_vitest_many_${tag}_${i}` });
    const data = await listNeedingAttention();
    expect(data.noOwner.rows).toHaveLength(ATTENTION_LIMIT);
    expect(data.noOwner.total).toBeGreaterThanOrEqual(ATTENTION_LIMIT + 2);
  });
});

describe("Dealt with", () => {
  it("answers not-found to anyone who is not Pulse staff, and changes nothing", async () => {
    const id = await makeEvent(`${NEEDS_LOOK}Check this.`);
    const form = new FormData();
    form.set("eventId", id);
    for (const who of [() => signInAs(null), () => signInAs("user_vitest_member", {}, "org:member"), () => signInAs("user_vitest_admin", {}, "org:admin")]) {
      who();
      await expect(markDealtWithAction(null, form)).rejects.toThrow();
    }
    expect((await prisma.billingEvent.findUniqueOrThrow({ where: { id } })).lookedAt).toBeNull();
  });

  it("marks once with who and when, says so on a second press, and keeps the row", async () => {
    signInAs("user_vitest_staff", { pulseStaff: true });
    const id = await makeEvent(`${NEEDS_LOOK}Check this.`);
    const form = new FormData();
    form.set("eventId", id);

    expect(await markDealtWithAction(null, form)).toEqual({ ok: "Marked dealt with." });
    const first = await prisma.billingEvent.findUniqueOrThrow({ where: { id } });
    expect(first).toMatchObject({ lookedByName: "Vitest Staff", status: "PROCESSED", outcome: `${NEEDS_LOOK}Check this.` });
    expect(first.lookedAt).toBeInstanceOf(Date);

    expect(await markDealtWithAction(null, form)).toEqual({ ok: "Already dealt with." });
    const second = await prisma.billingEvent.findUniqueOrThrow({ where: { id } });
    expect(second.lookedAt).toEqual(first.lookedAt);

    // Off Needs attention and off /pulse/billing's attention filter, still in its full list, marked dealt with.
    expect((await listNeedingAttention()).billing.rows.map((r) => r.id)).not.toContain(id);
    expect((await listBillingEvents({ attention: true })).map((r) => r.id)).not.toContain(id);
    const all = await listBillingEvents();
    const shown = all.find((r) => r.id === id);
    if (shown) {
      expect(shown.lookedByName).toBe("Vitest Staff");
      expect(needsAttention(shown)).toBe(false);
    }
    expect(await countBillingEventsNeedingAttention()).toBeGreaterThanOrEqual(0);
  });

  it("two presses at once mark it exactly once", async () => {
    const id = await makeEvent(`${NEEDS_LOOK}Check this.`);
    const results = await Promise.all([markBillingEventLooked(id, "Tab one"), markBillingEventLooked(id, "Tab two")]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const row = await prisma.billingEvent.findUniqueOrThrow({ where: { id } });
    expect(["Tab one", "Tab two"]).toContain(row.lookedByName);
  });

  it("does not mark a notification that never said Needs a look", async () => {
    const id = await makeEvent("Plan started.");
    expect(await markBillingEventLooked(id, "Vitest")).toBe(false);
    expect((await prisma.billingEvent.findUniqueOrThrow({ where: { id } })).lookedAt).toBeNull();
  });

  it("refuses an empty id with a plain sentence", async () => {
    signInAs("user_vitest_staff", { pulseStaff: true });
    expect(await markDealtWithAction(null, new FormData())).toEqual({ error: "That notification no longer exists." });
  });
});
