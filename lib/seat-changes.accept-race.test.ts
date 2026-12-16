import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "./db/client";
import * as people from "./people";
import { checkSeats, inviteSomeone } from "./seat-changes";
import { fakeClerk } from "./testing/fake-clerk";

/**
 * An invitation accepted WHILE the seat check is reading Clerk (audit,
 * 2026-12-16, Codex M2). The check reads two things from Clerk: the clinic's
 * members and its invitations. If the member list is read first and the
 * invitation is accepted before the invitations are read, the invitation looks
 * "closed, and nobody arrived with it", so its seat hold is dropped and the
 * person who just joined is left with no seat.
 *
 * The gap is forced: whichever of the two Clerk reads the check makes FIRST,
 * the invitation is accepted the moment that read has answered. With the reads
 * in the safe order (invitations, then members) the person arrives seated.
 *
 * The database is real (the local test database or the testing branch);
 * Clerk is the in-memory stand-in. A stand-in is not Clerk.
 */

vi.mock("@clerk/nextjs/server", async () => (await import("@/lib/testing/fake-clerk")).clerkServerModule());
vi.setConfig({ testTimeout: 30_000 });

vi.mock("./people", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./people")>();
  return { ...actual, listPeople: vi.fn(actual.listPeople), listOpenInvitations: vi.fn(actual.listOpenInvitations) };
});

const createdClinicIds: string[] = [];
const id = () => randomBytes(6).toString("hex");
const user = () => `user_vitest${id()}`;

beforeEach(() => {
  fakeClerk.reset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterAll(async () => {
  await prisma.clinic.deleteMany({ where: { id: { in: createdClinicIds } } });
  await prisma.$disconnect();
});

/** Run `during` straight after the first of the two Clerk reads the next seat check makes has answered. */
function afterFirstClerkRead(during: () => void) {
  let done = false;
  const once = <T>(read: (...args: never[]) => Promise<T>) =>
    (async (...args: never[]) => {
      const answer = await read(...args);
      if (!done) {
        done = true;
        during();
      }
      return answer;
    }) as never;
  const actualPeople = vi.mocked(people.listPeople).getMockImplementation()!;
  const actualInvitations = vi.mocked(people.listOpenInvitations).getMockImplementation()!;
  vi.mocked(people.listPeople).mockImplementationOnce(once(actualPeople));
  vi.mocked(people.listOpenInvitations).mockImplementationOnce(once(actualInvitations));
}

describe("an invitation accepted while the seat check is reading Clerk", () => {
  it("keeps its seat: the person who just joined arrives holding the seat the invitation held", async () => {
    const orgId = `org_test_${id()}`;
    const owner = user();
    const clinic = await prisma.clinic.create({
      data: { name: `Vitest accept race ${id()}`, status: "ACTIVE", clerkOrgId: orgId, surgeonSeats: 2, ownerClerkUserId: owner },
      select: { id: true },
    });
    createdClinicIds.push(clinic.id);
    fakeClerk.addOrg(orgId, "Vitest accept race", [{ userId: owner, firstName: "Olive", lastName: "Owner", role: "org:admin" }], owner);
    expect(await inviteSomeone({ clinicId: clinic.id, email: "new@example.test", role: "member", actor: { userId: owner, name: "Olive Owner" } })).toMatchObject({ ok: true });
    const [invitation] = fakeClerk.invitations(orgId);
    // The invitation's id is on its hold already (the normal case), so the check asks Clerk about it by id.
    expect(await prisma.seatInvitation.findFirst({ where: { clinicId: clinic.id }, select: { clerkInvitationId: true } })).toEqual({ clerkInvitationId: invitation.id });

    const newcomer = user();
    afterFirstClerkRead(() => fakeClerk.acceptInvitation(orgId, invitation.id, newcomer));
    const board = await checkSeats(clinic.id);

    // The hold became the newcomer's seat: nothing was let go, and nobody is left waiting.
    const seated = await prisma.seatAllocation.count({ where: { clinicId: clinic.id, clerkUserId: newcomer } });
    const held = await prisma.seatInvitation.count({ where: { clinicId: clinic.id } });
    expect({ seated, held }).toEqual({ seated: 1, held: 0 });
    expect(board.people.find((person) => person.userId === newcomer)?.seat).toBe("held");
  });
});
