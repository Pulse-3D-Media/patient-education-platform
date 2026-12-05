import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db/client";
import { fakeClerk } from "@/lib/testing/fake-clerk";
import { deleteClinicAction, retryClinicDeletionAction } from "./delete-actions";

/**
 * Delete this clinic and Try again, as the /pulse page sends them, against
 * the real test database with Clerk replaced by the in-memory stand-in. The
 * clinic here has no Stripe subscription, so nothing is asked of Stripe.
 */

vi.mock("@clerk/nextjs/server", async () => (await import("@/lib/testing/fake-clerk")).clerkServerModule());
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.setConfig({ testTimeout: 30_000 });

const STAFF = "user_vitest_pulse_staff";
const TOKEN = `zzdla${randomBytes(4).toString("hex")}`;
const ORG = `org_${TOKEN}`;
const clinicIds: string[] = [];

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

async function makeClinic(org: string) {
  const clinic = await prisma.clinic.create({ data: { name: `${TOKEN} Ortho`, clerkOrgId: org, staffAccess: "PAUSED", status: "PAUSED" }, select: { id: true, name: true } });
  clinicIds.push(clinic.id);
  return clinic;
}

beforeEach(() => {
  fakeClerk.reset();
  fakeClerk.addStaff(STAFF);
});

afterAll(async () => {
  await prisma.clinicDeletion.deleteMany({ where: { clinicId: { in: clinicIds } } });
  await prisma.clinic.deleteMany({ where: { id: { in: clinicIds } } });
  await prisma.$disconnect();
});

describe("who may delete", () => {
  it("gives signed out, a member, an admin and another clinic's admin not-found, and changes nothing", async () => {
    const clinic = await makeClinic(ORG);
    fakeClerk.addOrg(ORG, "Ortho", [
      { userId: `user_${TOKEN}_member`, role: "org:member" },
      { userId: `user_${TOKEN}_admin`, role: "org:admin" },
    ]);
    fakeClerk.addOrg(`${ORG}_other`, "Other", [{ userId: `user_${TOKEN}_other`, role: "org:admin" }]);
    const visitors: [string | null, string | null][] = [
      [null, null],
      [`user_${TOKEN}_member`, ORG],
      [`user_${TOKEN}_admin`, ORG],
      [`user_${TOKEN}_other`, `${ORG}_other`],
    ];
    for (const [userId, orgId] of visitors) {
      fakeClerk.signIn(userId, orgId);
      await expect(deleteClinicAction(null, form({ clinicId: clinic.id, typedName: clinic.name, reason: "asked" }))).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
      await expect(retryClinicDeletionAction(null, form({ clinicId: clinic.id }))).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
    }
    expect((await prisma.clinic.findUniqueOrThrow({ where: { id: clinic.id } })).deletedAt).toBeNull();
    expect(await prisma.clinicDeletion.count({ where: { clinicId: clinic.id } })).toBe(0);
  });
});

describe("Pulse staff", () => {
  it("are told plainly when the name is wrong, and then delete the clinic and its Clerk organization", async () => {
    const clinic = await makeClinic(`${ORG}_b`);
    fakeClerk.addOrg(`${ORG}_b`, "Ortho", []);
    fakeClerk.signIn(STAFF, null);

    expect(await deleteClinicAction(null, form({ clinicId: clinic.id, typedName: "Somebody else", reason: "asked" }))).toEqual({
      error: "The name typed does not match the clinic's name, so nothing was deleted.",
    });
    expect(await deleteClinicAction(null, form({ clinicId: clinic.id, typedName: clinic.name, reason: "asked" }))).toEqual({ ok: "Clinic deleted. Stripe and Clerk are done too." });
    expect(await prisma.clinicDeletion.count({ where: { clinicId: clinic.id } })).toBe(1);
    expect(await deleteClinicAction(null, form({ clinicId: clinic.id, typedName: clinic.name, reason: "asked" }))).toEqual({ error: "This clinic has already been deleted." });
    expect(await retryClinicDeletionAction(null, form({ clinicId: clinic.id }))).toEqual({ ok: "Done: Stripe and Clerk are finished." });
  });
});
