import { randomBytes } from "node:crypto";
import { renderToString } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db/client";
import { CREATED_ON_PULSE } from "@/lib/db/clinics";
import { fakeClerk } from "@/lib/testing/fake-clerk";
import { NEW_CLINIC_WINDOW_MS } from "@/lib/new-clinic";
import { PULSE_MADE_KEY } from "@/lib/people";
import { checkSeats } from "@/lib/seat-changes";
import { createClinicAction, inviteOwnerAction, setPlanAction } from "./actions";
import ClinicSetupPage from "./clinics/[id]/setup/page";

/**
 * "New clinic" on /pulse: Pulse staff start a clinic from nothing. Clerk is the in-memory stand-in; the database is
 * real (the local test database).
 */

vi.mock("@clerk/nextjs/server", async () => (await import("@/lib/testing/fake-clerk")).clerkServerModule());
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Headers({ host: "localhost:3000" })) }));
vi.setConfig({ testTimeout: 30_000 });

const STAFF = "user_vitest_pulse_staff_new";
const OTHER_STAFF = "user_vitest_pulse_staff_other";
const made: string[] = [];
const id = () => randomBytes(6).toString("hex");
const user = () => `user_vitest${id()}`;
const name = () => `Vitest new clinic ${id()}`;

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  return data;
}

/** Press "Create clinic". Returns the clinic id it landed on (from the redirect), or the error it said. */
async function press(clinicName: string): Promise<{ clinicId?: string; error?: string }> {
  try {
    const outcome = await createClinicAction(null, form({ name: clinicName }));
    return { error: outcome?.error };
  } catch (thrown) {
    const digest = String((thrown as { digest?: unknown }).digest ?? "");
    const match = digest.match(/\/pulse\/clinics\/([^/;]+)\/setup/);
    if (!match) throw thrown;
    made.push(match[1]);
    return { clinicId: match[1] };
  }
}

const clinicsNamed = (clinicName: string) => prisma.clinic.findMany({ where: { name: clinicName }, select: { id: true, clerkOrgId: true, status: true, ownerClerkUserId: true, surgeonSeats: true, categories: true } });
const createdNotes = (clinicId: string) => prisma.clinicNote.findMany({ where: { clinicId, body: { startsWith: CREATED_ON_PULSE } }, select: { body: true, authorName: true } });
const orgsNamed = (clinicName: string) => fakeClerk.orgList().filter((org) => org.name === clinicName);

beforeEach(() => {
  fakeClerk.reset();
  fakeClerk.addStaff(STAFF, "Evan", "Miller");
  fakeClerk.addStaff(OTHER_STAFF, "Van", "Miller");
  fakeClerk.signIn(STAFF, null);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterAll(async () => {
  await prisma.clinic.deleteMany({ where: { OR: [{ id: { in: made } }, { name: { startsWith: "Vitest new clinic " } }] } });
  await prisma.$disconnect();
});

describe("New clinic", () => {
  it("makes an empty Clerk organization and a pending clinic with no owner, plan or seats, logs it, and lands on its set-up page", async () => {
    const clinicName = name();
    const { clinicId } = await press(`  ${clinicName}  `);
    expect(clinicId).toBeTruthy();

    const [clinic] = await clinicsNamed(clinicName);
    expect(clinic).toMatchObject({ id: clinicId, status: "PENDING", ownerClerkUserId: null, surgeonSeats: 0, categories: [] });
    const [org] = orgsNamed(clinicName);
    expect(clinic.clerkOrgId).toBe(org.id);
    // Nobody is in it: no creator recorded, Pulse staff not a member.
    expect(org).toMatchObject({ createdBy: null, memberCount: 0 });
    expect(org.privateMetadata[PULSE_MADE_KEY]).toBe(STAFF);
    expect(fakeClerk.isMember(org.id, STAFF)).toBe(false);
    expect(await createdNotes(clinicId!)).toEqual([{ body: `${CREATED_ON_PULSE} by Evan Miller, with no account owner yet.`, authorName: "Evan Miller" }]);
    // No seat is held by anyone, staff included.
    expect(await prisma.seatAllocation.count({ where: { clinicId } })).toBe(0);
  });

  it("refuses an empty, too long or two-line name, and makes nothing", async () => {
    expect((await press("   ")).error).toBe("The clinic needs a name.");
    expect((await press("x".repeat(101))).error).toContain("100 characters");
    expect((await press("One\nTwo")).error).toContain("one line");
    expect(fakeClerk.orgList()).toHaveLength(0);
  });

  it("pressed twice, or twice at the same moment, makes one organization and one clinic", async () => {
    const clinicName = name();
    const [a, b] = await Promise.all([press(clinicName), press(clinicName)]);
    const c = await press(clinicName.toUpperCase());
    expect(a.clinicId).toBe(b.clinicId);
    expect(c.clinicId).toBe(a.clinicId);
    expect(orgsNamed(clinicName)).toHaveLength(1);
    expect(await clinicsNamed(clinicName)).toHaveLength(1);
    expect(await createdNotes(a.clinicId!)).toHaveLength(1);
  });

  it("lets two clinics share a name: another staff member, or the same one after ten minutes, gets a new one", async () => {
    const clinicName = name();
    const first = await press(clinicName);
    fakeClerk.signIn(OTHER_STAFF, null);
    const second = await press(clinicName);
    expect(second.clinicId).not.toBe(first.clinicId);

    fakeClerk.signIn(STAFF, null);
    fakeClerk.ageOrg((await clinicsNamed(clinicName)).find((clinic) => clinic.id === first.clinicId)!.clerkOrgId!, NEW_CLINIC_WINDOW_MS + 1000);
    const third = await press(clinicName);
    expect(new Set([first.clinicId, second.clinicId, third.clinicId]).size).toBe(3);
  });

  it("when Clerk fails before making the organization, nothing exists anywhere, and pressing again works", async () => {
    const clinicName = name();
    fakeClerk.failNextWrites = 1;
    const failed = await press(clinicName);
    expect(failed.error).toContain("will not make a second one");
    expect(orgsNamed(clinicName)).toHaveLength(0);
    expect(await clinicsNamed(clinicName)).toHaveLength(0);

    const again = await press(clinicName);
    expect(again.clinicId).toBeTruthy();
    expect(orgsNamed(clinicName)).toHaveLength(1);
  });

  it("when Clerk makes the organization but we never hear back, the next press finds it and finishes, with no second organization", async () => {
    const clinicName = name();
    fakeClerk.failAfterNextWrites = 1;
    const failed = await press(clinicName);
    expect(failed.error).toBeTruthy();
    expect(orgsNamed(clinicName)).toHaveLength(1);
    expect(await clinicsNamed(clinicName)).toHaveLength(0);

    const again = await press(clinicName);
    expect(orgsNamed(clinicName)).toHaveLength(1);
    const [clinic] = await clinicsNamed(clinicName);
    expect(clinic.id).toBe(again.clinicId);
    expect(clinic.clerkOrgId).toBe(orgsNamed(clinicName)[0].id);
    expect(await createdNotes(clinic.id)).toHaveLength(1);
  });

  it("when Clerk cannot be asked whether it already made one, makes nothing", async () => {
    const clinicName = name();
    fakeClerk.failReads = true;
    expect((await press(clinicName)).error).toBeTruthy();
    expect(orgsNamed(clinicName)).toHaveLength(0);
    expect(await clinicsNamed(clinicName)).toHaveLength(0);
  });

  it("refuses anyone who is not Pulse staff with not-found, signed out, a clinic member or a clinic admin, and makes nothing", async () => {
    const orgId = `org_test_${id()}`;
    const admin = user();
    const member = user();
    fakeClerk.addOrg(orgId, "Vitest other clinic", [
      { userId: admin, role: "org:admin" },
      { userId: member, role: "org:member" },
    ]);
    for (const who of [null, member, admin]) {
      fakeClerk.signIn(who, who ? orgId : null);
      await expect(createClinicAction(null, form({ name: name() }))).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    }
    expect(fakeClerk.writes.filter((write) => write.op === "createOrg")).toHaveLength(0);
  });

  it("its set-up page says No account owner with the invite box; the invited person who accepts becomes the owner by themselves", async () => {
    const clinicName = name();
    const { clinicId } = await press(clinicName);
    const html = renderToString(await ClinicSetupPage({ params: Promise.resolve({ id: clinicId! }) } as never));
    expect(html).toContain("No account owner yet");
    expect(html).toContain("Send invitation with admin");

    // The plan first (an invitation needs a free seat), then the owner invitation.
    const category = (await prisma.categoryConfig.findFirstOrThrow({ select: { category: true } })).category;
    expect((await setPlanAction(null, form({ clinicId: clinicId!, categories: category, surgeonSeats: "25" })))?.error).toBeUndefined();
    const sent = await inviteOwnerAction(null, form({ clinicId: clinicId!, email: "boss@example.test" }));
    expect(sent?.error).toBeUndefined();

    const orgId = (await clinicsNamed(clinicName))[0].clerkOrgId!;
    const [invitation] = fakeClerk.invitations(orgId);
    const boss = user();
    fakeClerk.acceptInvitation(orgId, invitation.id, boss);
    const board = await checkSeats(clinicId!);
    expect(board.ownerUserId).toBe(boss);
    expect(fakeClerk.roleOf(orgId, boss)).toBe("org:admin");
    // Staff never became a person in the clinic.
    expect(board.people.map((person) => person.userId)).toEqual([boss]);
  });
});
