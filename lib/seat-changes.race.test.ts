import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as adminLock from "./db/admin-change-lock";
import { prisma } from "./db/client";
import * as clinicsDb from "./db/clinics";
import { listNotesForClinic } from "./db/notes";
import { handOffOwner, removePerson, setAdmin, setOwnerByStaff, takeSeatAway, type Outcome } from "./seat-changes";
import { fakeClerk } from "./testing/fake-clerk";
import { TimeoutError } from "./timeout";

/**
 * The edges of lib/seat-changes.ts found by the second security audit:
 *
 *   1. Two admins switching each other's admin off, or removing each other,
 *      at the same moment. Each one's checks passed before the other's write
 *      landed, so both went through and the clinic could be left with no
 *      admin. Now the checks and the Clerk write take turns per clinic
 *      (lib/db/admin-change-lock.ts). The forced overlap: the first change is
 *      held just before its Clerk write while the second is started. With the
 *      lock the second waits, checks again, and is refused. The control takes
 *      the lock away and shows both getting through, so the test would catch
 *      the lock's removal.
 *   3. (audit, 2026-12-16, Codex H1) The account owner changing hands while
 *      an admin switches the new owner's admin off, removes them or takes
 *      their seat. The admin change read "who is the owner?" before waiting
 *      for its turn, and the handover (and Pulse staff's "Make account
 *      owner") did not take turns at all, so the clinic could end with an
 *      owner who is a plain member, or an owner who has left. Now every owner
 *      change runs under the same lock, and the admin changes read the owner
 *      again once it is their turn. Forced both ways: the owner change landing
 *      after the admin change read the owner but before its turn, and the
 *      owner change started while the admin change is about to write.
 *   2. Pulse staff setting the owner is two steps (admin on in Clerk, then the
 *      owner here). When the second failed after the first, staff were told
 *      "Nothing was changed". Now the answer says admin was switched on, and a
 *      Clerk that timed out gets "we cannot be sure".
 *
 * The database is real (the local test database or the testing branch);
 * Clerk is the in-memory stand-in. A stand-in is not Clerk.
 */

vi.mock("@clerk/nextjs/server", async () => (await import("@/lib/testing/fake-clerk")).clerkServerModule());
vi.setConfig({ testTimeout: 30_000 });

// The real lock and owner write, each wrapped so one test can take the lock away or make the write fail.
vi.mock("./db/admin-change-lock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./db/admin-change-lock")>();
  return { ...actual, withAdminChangeLock: vi.fn(actual.withAdminChangeLock) };
});
vi.mock("./db/clinics", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./db/clinics")>();
  return { ...actual, setClinicOwner: vi.fn(actual.setClinicOwner) };
});

const createdClinicIds: string[] = [];
const id = () => randomBytes(6).toString("hex");
const user = () => `user_vitest${id()}`;

/** An open clinic with NO account owner and two admins, Ann and Bob: the case where nobody else keeps admin. */
async function twoAdminClinic() {
  const orgId = `org_test_${id()}`;
  const [ann, bob] = [user(), user()];
  const clinic = await prisma.clinic.create({
    data: { name: `Vitest admin race ${id()}`, status: "ACTIVE", clerkOrgId: orgId, surgeonSeats: 3, ownerClerkUserId: null },
    select: { id: true },
  });
  createdClinicIds.push(clinic.id);
  fakeClerk.addOrg(orgId, "Vitest admin race", [
    { userId: ann, firstName: "Ann", lastName: "Admin", role: "org:admin" },
    { userId: bob, firstName: "Bob", lastName: "Admin", role: "org:admin" },
  ]);
  return { clinicId: clinic.id, orgId, ann: { userId: ann, name: "Ann Admin" }, bob: { userId: bob, name: "Bob Admin" } };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Start `first`, and at the moment its Clerk write is about to land, start `second` and give it two seconds
 * (many times what an unblocked change takes here) to get as far as it can before the first write lands.
 */
async function overlap(first: () => Promise<Outcome>, second: () => Promise<Outcome>) {
  let secondRun: Promise<Outcome> | null = null;
  fakeClerk.beforeWrite = async () => {
    if (secondRun) return;
    secondRun = second();
    await pause(2_000);
  };
  const firstResult = await first();
  const secondResult = await secondRun!;
  return [firstResult, secondResult] as const;
}

const adminsOf = (orgId: string, ...userIds: string[]) => userIds.filter((userId) => fakeClerk.roleOf(orgId, userId) === "org:admin");

beforeEach(() => {
  fakeClerk.reset();
  vi.mocked(adminLock.withAdminChangeLock).mockClear();
  vi.mocked(clinicsDb.setClinicOwner).mockClear();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterAll(async () => {
  await prisma.clinic.deleteMany({ where: { id: { in: createdClinicIds } } });
  await prisma.$disconnect();
});

describe("two admins acting on each other at the same moment", () => {
  it("switching each other's admin off: the second waits, is refused, and the clinic keeps an admin", async () => {
    const { clinicId, orgId, ann, bob } = await twoAdminClinic();
    const [first, second] = await overlap(
      () => setAdmin({ clinicId, targetUserId: bob.userId, admin: false, actor: ann }),
      () => setAdmin({ clinicId, targetUserId: ann.userId, admin: false, actor: bob }),
    );
    expect(first).toEqual({ ok: true });
    expect(second).toMatchObject({ ok: false, message: expect.stringContaining("You are no longer an admin of this clinic") });
    expect(adminsOf(orgId, ann.userId, bob.userId)).toEqual([ann.userId]);
    expect(fakeClerk.writes.filter((write) => !write.failed)).toHaveLength(1);
    expect((await listNotesForClinic(clinicId)).map((note) => note.body)).toEqual(["Admin switched off for Bob Admin. Seats were not changed."]);
  });

  it("removing each other: the second waits, is refused, and the clinic keeps an admin", async () => {
    const { clinicId, orgId, ann, bob } = await twoAdminClinic();
    const [first, second] = await overlap(
      () => removePerson({ clinicId, targetUserId: bob.userId, actor: ann }),
      () => removePerson({ clinicId, targetUserId: ann.userId, actor: bob }),
    );
    expect(first).toMatchObject({ ok: true });
    expect(second).toMatchObject({ ok: false, message: expect.stringContaining("You are no longer an admin of this clinic") });
    expect(fakeClerk.isMember(orgId, ann.userId)).toBe(true);
    expect(fakeClerk.isMember(orgId, bob.userId)).toBe(false);
    expect(adminsOf(orgId, ann.userId)).toEqual([ann.userId]);
  });

  it("one switching admin off while the other removes them: still one admin left", async () => {
    const { clinicId, orgId, ann, bob } = await twoAdminClinic();
    const [first, second] = await overlap(
      () => removePerson({ clinicId, targetUserId: bob.userId, actor: ann }),
      () => setAdmin({ clinicId, targetUserId: ann.userId, admin: false, actor: bob }),
    );
    expect(first).toMatchObject({ ok: true });
    expect(second).toMatchObject({ ok: false });
    expect(adminsOf(orgId, ann.userId)).toEqual([ann.userId]);
  });

  it("CONTROL: without the lock, both switch-offs get through and the clinic is left with no admin", async () => {
    vi.mocked(adminLock.withAdminChangeLock).mockImplementation(async (_clinicId, work) => work());
    try {
      const { clinicId, orgId, ann, bob } = await twoAdminClinic();
      const [first, second] = await overlap(
        () => setAdmin({ clinicId, targetUserId: bob.userId, admin: false, actor: ann }),
        () => setAdmin({ clinicId, targetUserId: ann.userId, admin: false, actor: bob }),
      );
      expect(first).toEqual({ ok: true });
      expect(second).toEqual({ ok: true });
      expect(adminsOf(orgId, ann.userId, bob.userId)).toEqual([]);
    } finally {
      vi.mocked(adminLock.withAdminChangeLock).mockReset();
      const actual = await vi.importActual<typeof import("./db/admin-change-lock")>("./db/admin-change-lock");
      vi.mocked(adminLock.withAdminChangeLock).mockImplementation(actual.withAdminChangeLock);
    }
  });

  it("changes at two different clinics never wait for each other", async () => {
    const one = await twoAdminClinic();
    const two = await twoAdminClinic();
    const started = Date.now();
    const [first, second] = await overlap(
      () => setAdmin({ clinicId: one.clinicId, targetUserId: one.bob.userId, admin: false, actor: one.ann }),
      async () => {
        const result = await setAdmin({ clinicId: two.clinicId, targetUserId: two.bob.userId, admin: false, actor: two.ann });
        // It finished while the first was still held before its write.
        expect(Date.now() - started).toBeLessThan(2_000);
        return result;
      },
    );
    expect(first).toEqual({ ok: true });
    expect(second).toEqual({ ok: true });
  });

  it("an admin whose own admin was switched off just before is refused, with nothing written", async () => {
    const { clinicId, orgId, ann, bob } = await twoAdminClinic();
    fakeClerk.setRoleOutsideTheApp(orgId, ann.userId, "org:member");
    expect(await removePerson({ clinicId, targetUserId: bob.userId, actor: ann })).toMatchObject({ ok: false });
    expect(await setAdmin({ clinicId, targetUserId: bob.userId, admin: false, actor: ann })).toMatchObject({ ok: false });
    expect(fakeClerk.writes).toEqual([]);
    expect(fakeClerk.isMember(orgId, bob.userId)).toBe(true);
  });

  it("if the lock fails once the Clerk write is under way, the answer is 'we cannot be sure', not 'nothing was changed'", async () => {
    const { clinicId, ann, bob } = await twoAdminClinic();
    vi.mocked(adminLock.withAdminChangeLock).mockImplementationOnce(async (_clinicId, work) => {
      await work();
      throw new Error("the transaction ran out of time");
    });
    expect(await setAdmin({ clinicId, targetUserId: bob.userId, admin: false, actor: ann })).toMatchObject({
      ok: false,
      message: expect.stringContaining("we cannot be sure"),
    });

    // And before any write: honest that nothing was changed.
    vi.mocked(adminLock.withAdminChangeLock).mockImplementationOnce(async () => {
      throw new Error("the database could not be reached");
    });
    expect(await removePerson({ clinicId, targetUserId: bob.userId, actor: ann })).toMatchObject({
      ok: false,
      message: expect.stringContaining("Nothing was changed"),
    });
  });
});

describe("the account owner changing hands while an admin acts on the new owner (audit 2026-12-16, H1)", () => {
  /** An open clinic owned by Olga (an admin), with two more admins, Bea (about to be the owner) and Cy (acting on her). */
  async function ownedClinic() {
    const orgId = `org_test_${id()}`;
    const [olga, bea, cy] = [user(), user(), user()];
    const clinic = await prisma.clinic.create({
      data: {
        name: `Vitest owner race ${id()}`,
        status: "ACTIVE",
        clerkOrgId: orgId,
        surgeonSeats: 3,
        ownerClerkUserId: olga,
        seatAllocations: { create: [{ clerkUserId: bea, syncState: "SYNCED" }, { clerkUserId: cy, syncState: "SYNCED" }] },
      },
      select: { id: true },
    });
    createdClinicIds.push(clinic.id);
    fakeClerk.addOrg(orgId, "Vitest owner race", [
      { userId: olga, firstName: "Olga", lastName: "Owner", role: "org:admin" },
      { userId: bea, firstName: "Bea", lastName: "Next", role: "org:admin" },
      { userId: cy, firstName: "Cy", lastName: "Admin", role: "org:admin" },
    ]);
    return {
      clinicId: clinic.id,
      orgId,
      olga: { userId: olga, name: "Olga Owner" },
      bea: { userId: bea, name: "Bea Next" },
      cy: { userId: cy, name: "Cy Admin" },
    };
  }
  const ownerOf = async (clinicId: string) => (await prisma.clinic.findUnique({ where: { id: clinicId }, select: { ownerClerkUserId: true } }))?.ownerClerkUserId;

  /**
   * Run `adminChange`, and hand the account over (`ownerChange`) in the gap after it has read the clinic and
   * before it takes its turn under the admin-change lock: the next call to the lock is wrapped once to do that.
   */
  async function ownerChangesBeforeTurn(adminChange: () => Promise<Outcome>, ownerChange: () => Promise<Outcome>) {
    let handed: Outcome | null = null;
    const actual = await vi.importActual<typeof import("./db/admin-change-lock")>("./db/admin-change-lock");
    vi.mocked(adminLock.withAdminChangeLock).mockImplementationOnce(async (clinicId, work) => {
      handed = await ownerChange();
      return actual.withAdminChangeLock(clinicId, work);
    });
    const changed = await adminChange();
    return [handed as Outcome | null, changed] as const;
  }

  it("admin switched off for someone who became the owner while the switch-off waited its turn: refused, and the owner keeps admin", async () => {
    const { clinicId, orgId, olga, bea, cy } = await ownedClinic();
    const [handed, switched] = await ownerChangesBeforeTurn(
      () => setAdmin({ clinicId, targetUserId: bea.userId, admin: false, actor: cy }),
      () => handOffOwner({ clinicId, toUserId: bea.userId, actor: olga }),
    );
    expect(handed).toMatchObject({ ok: true });
    expect(switched).toMatchObject({ ok: false, message: expect.stringContaining("The account owner always has admin") });
    expect(await ownerOf(clinicId)).toBe(bea.userId);
    expect(fakeClerk.roleOf(orgId, bea.userId)).toBe("org:admin");
  });

  it("someone removed who became the owner while the removal waited its turn: refused, and the owner stays in the clinic", async () => {
    const { clinicId, orgId, olga, bea, cy } = await ownedClinic();
    const [handed, removed] = await ownerChangesBeforeTurn(
      () => removePerson({ clinicId, targetUserId: bea.userId, actor: cy }),
      () => handOffOwner({ clinicId, toUserId: bea.userId, actor: olga }),
    );
    expect(handed).toMatchObject({ ok: true });
    expect(removed).toMatchObject({ ok: false, message: expect.stringContaining("The account owner cannot be removed") });
    expect(await ownerOf(clinicId)).toBe(bea.userId);
    expect(fakeClerk.isMember(orgId, bea.userId)).toBe(true);
  });

  it("a seat taken from someone who became the owner while it waited its turn: refused, and the owner keeps the seat", async () => {
    const { clinicId, olga, bea, cy } = await ownedClinic();
    const [handed, taken] = await ownerChangesBeforeTurn(
      () => takeSeatAway({ clinicId, targetUserId: bea.userId, actor: cy }),
      () => handOffOwner({ clinicId, toUserId: bea.userId, actor: olga }),
    );
    expect(handed).toMatchObject({ ok: true });
    expect(taken).toMatchObject({ ok: false, message: expect.stringContaining("The account owner's seat cannot be taken away") });
    expect(await prisma.seatAllocation.count({ where: { clinicId, clerkUserId: bea.userId } })).toBe(1);
  });

  it("a handover started while an admin is switching the new owner's admin off: the handover waits, then is refused", async () => {
    const { clinicId, orgId, olga, bea, cy } = await ownedClinic();
    const [switched, handed] = await overlap(
      () => setAdmin({ clinicId, targetUserId: bea.userId, admin: false, actor: cy }),
      () => handOffOwner({ clinicId, toUserId: bea.userId, actor: olga }),
    );
    expect(switched).toEqual({ ok: true });
    expect(handed).toMatchObject({ ok: false, message: expect.stringContaining("Switch admin on for Bea Next first") });
    expect(await ownerOf(clinicId)).toBe(olga.userId);
    expect(fakeClerk.roleOf(orgId, bea.userId)).toBe("org:member");
  });

  it("a handover started while an admin is removing the new owner: the handover waits, then is refused", async () => {
    const { clinicId, olga, bea, cy } = await ownedClinic();
    const [removed, handed] = await overlap(
      () => removePerson({ clinicId, targetUserId: bea.userId, actor: cy }),
      () => handOffOwner({ clinicId, toUserId: bea.userId, actor: olga }),
    );
    expect(removed).toMatchObject({ ok: true });
    expect(handed).toMatchObject({ ok: false });
    expect(await ownerOf(clinicId)).toBe(olga.userId);
  });

  it("Pulse staff making someone the owner while an admin switches their admin off: they end up the owner AND an admin", async () => {
    const { clinicId, orgId, bea, cy } = await ownedClinic();
    const [switched, set] = await overlap(
      () => setAdmin({ clinicId, targetUserId: bea.userId, admin: false, actor: cy }),
      () => setOwnerByStaff({ clinicId, toUserId: bea.userId, staffName: "Evan Miller" }),
    );
    expect(switched).toEqual({ ok: true });
    expect(set).toMatchObject({ ok: true });
    expect(await ownerOf(clinicId)).toBe(bea.userId);
    // The owner is always an admin: staff's change waited, saw a plain member, and switched admin back on.
    expect(fakeClerk.roleOf(orgId, bea.userId)).toBe("org:admin");
  });

  /** The lock does its work, then fails as it lets go (its time ran out, the database dropped). */
  function lockFailsAfterWork() {
    vi.mocked(adminLock.withAdminChangeLock).mockImplementationOnce(async (_clinicId, work) => {
      await work();
      throw new Error("the transaction ran out of time");
    });
  }

  it("a handover whose lock fails after the owner was written: 'we cannot be sure', never 'Nothing was changed' (Codex review, #165)", async () => {
    const { clinicId, olga, bea } = await ownedClinic();
    lockFailsAfterWork();
    const outcome = await handOffOwner({ clinicId, toUserId: bea.userId, actor: olga });
    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining("we cannot be sure") });
    expect(outcome.ok === false && outcome.message).not.toContain("Nothing was changed");
    // The owner's row committed on its own connection: the handover did happen.
    expect(await ownerOf(clinicId)).toBe(bea.userId);
  });

  it("Pulse staff setting an owner who is already an admin, the lock failing after the write: 'we cannot be sure' too", async () => {
    const { clinicId, bea } = await ownedClinic();
    lockFailsAfterWork();
    const outcome = await setOwnerByStaff({ clinicId, toUserId: bea.userId, staffName: "Evan Miller" });
    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining("we cannot be sure") });
    expect(await ownerOf(clinicId)).toBe(bea.userId);
  });

  it("control: a handover whose lock fails before anything is written still says 'Nothing was changed'", async () => {
    const { clinicId, olga, bea } = await ownedClinic();
    vi.mocked(adminLock.withAdminChangeLock).mockImplementationOnce(async () => {
      throw new Error("the database could not be reached");
    });
    expect(await handOffOwner({ clinicId, toUserId: bea.userId, actor: olga })).toMatchObject({ ok: false, message: expect.stringContaining("Nothing was changed") });
    expect(await ownerOf(clinicId)).toBe(olga.userId);
  });
});

describe("Pulse staff setting the owner, when a step fails", () => {
  async function clinicWithMember() {
    const orgId = `org_test_${id()}`;
    const member = user();
    const clinic = await prisma.clinic.create({
      data: { name: `Vitest staff owner ${id()}`, status: "ACTIVE", clerkOrgId: orgId, surgeonSeats: 2, ownerClerkUserId: null },
      select: { id: true },
    });
    createdClinicIds.push(clinic.id);
    fakeClerk.addOrg(orgId, "Vitest staff owner", [{ userId: member, firstName: "Mo", lastName: "Member" }]);
    return { clinicId: clinic.id, orgId, member };
  }
  const ownerOf = async (clinicId: string) => (await prisma.clinic.findUnique({ where: { id: clinicId }, select: { ownerClerkUserId: true } }))?.ownerClerkUserId;

  it("admin switched on, then the owner could not be saved: says admin was switched on, never 'Nothing was changed'", async () => {
    const { clinicId, orgId, member } = await clinicWithMember();
    vi.mocked(clinicsDb.setClinicOwner).mockRejectedValueOnce(new Error("the database could not be reached"));

    const outcome = await setOwnerByStaff({ clinicId, toUserId: member, staffName: "Evan Miller" });
    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining("Admin was switched on for Mo Member") });
    expect(outcome.ok === false && outcome.message).not.toContain("Nothing was changed");
    expect(fakeClerk.roleOf(orgId, member)).toBe("org:admin");
    expect(await ownerOf(clinicId)).toBeNull();
    // The log records the admin switch that did happen.
    expect((await listNotesForClinic(clinicId)).map((note) => note.body)).toEqual(["Admin switched on for Mo Member, to make them the account owner."]);

    // Trying again finishes the job.
    expect(await setOwnerByStaff({ clinicId, toUserId: member, staffName: "Evan Miller" })).toMatchObject({ ok: true });
    expect(await ownerOf(clinicId)).toBe(member);
  });

  it("someone already an admin, and the owner could not be saved: nothing was changed, truthfully", async () => {
    const { clinicId, orgId, member } = await clinicWithMember();
    fakeClerk.setRoleOutsideTheApp(orgId, member, "org:admin");
    vi.mocked(clinicsDb.setClinicOwner).mockRejectedValueOnce(new Error("the database could not be reached"));
    expect(await setOwnerByStaff({ clinicId, toUserId: member, staffName: "Evan Miller" })).toMatchObject({
      ok: false,
      message: expect.stringContaining("Nothing was changed"),
    });
    expect(fakeClerk.writes).toEqual([]);
  });

  it("Clerk timing out on the admin switch: 'we cannot be sure', and the owner is not touched", async () => {
    const { clinicId, member } = await clinicWithMember();
    fakeClerk.beforeWrite = () => {
      // What withTimeout throws when Clerk does not answer; askClerk wraps it as it would a real one.
      throw new TimeoutError("Clerk (changing a role)", 5_000);
    };
    const outcome = await setOwnerByStaff({ clinicId, toUserId: member, staffName: "Evan Miller" });
    expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining("we cannot be sure") });
    expect(outcome.ok === false && outcome.message).not.toContain("Nothing was changed");
    expect(vi.mocked(clinicsDb.setClinicOwner)).not.toHaveBeenCalled();
    expect(await ownerOf(clinicId)).toBeNull();
  });

  it("Clerk refusing the admin switch outright: nothing was changed", async () => {
    const { clinicId, member } = await clinicWithMember();
    fakeClerk.failNextWrites = 1;
    expect(await setOwnerByStaff({ clinicId, toUserId: member, staffName: "Evan Miller" })).toMatchObject({
      ok: false,
      message: expect.stringContaining("Nothing was changed"),
    });
    expect(await ownerOf(clinicId)).toBeNull();
  });
});
