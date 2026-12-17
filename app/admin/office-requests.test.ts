import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db/client";
import { fakeClerk } from "@/lib/testing/fake-clerk";
import { notifyOfficeOfRequest, officeRequestEmail } from "@/lib/office-request-email";
import { askOfficeAction } from "../library/[category]/actions";
import { ADMIN_CHECK_UNREACHABLE } from "@/lib/clinic";
import { dismissOfficeRequestAction, makeOfficeLinkAction } from "./office-actions";

/**
 * "Ask the office to send it" from both ends, through the real Server
 * Actions with Clerk replaced by the in-memory stand-in and the database
 * real: signed out, a member without a seat, a seat holder, an office
 * admin, an admin of a different clinic, a closed clinic, and the email
 * failing (the request still stands).
 */

vi.mock("@clerk/nextjs/server", async () => (await import("@/lib/testing/fake-clerk")).clerkServerModule());
vi.mock("next/headers", () => ({ headers: async () => new Map([["host", "localhost:3000"]]) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// The email runs after the answer in the app; here it runs straight away so the test can see it.
const afterTasks: Promise<unknown>[] = [];
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => Promise<unknown>) => afterTasks.push(task()),
}));
vi.mock("@/lib/office-request-email", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/office-request-email")>();
  return { ...real, notifyOfficeOfRequest: vi.fn(async () => ({ told: false, reason: "unreachable" })) };
});

const tag = () => randomBytes(6).toString("hex");
const clinics: string[] = [];
let video = "";

type Org = { org: string; clinic: string; surgeon: string; admin: string; noSeat: string };

async function makeOrg(status: "ACTIVE" | "PENDING" = "ACTIVE"): Promise<Org> {
  const org = `org_test_${tag()}`;
  const surgeon = `user_surgeon${tag()}`;
  const admin = `user_admin${tag()}`;
  const noSeat = `user_noseat${tag()}`;
  fakeClerk.addOrg(org, "Vitest office clinic", [
    { userId: surgeon, firstName: "Jane", lastName: "Smith", role: "org:member" },
    { userId: admin, firstName: "Office", lastName: "Admin", role: "org:admin" },
    { userId: noSeat, firstName: "No", lastName: "Seat", role: "org:member" },
  ]);
  const row = await prisma.clinic.create({
    data: { name: `Vitest office clinic ${tag()}`, clerkOrgId: org, status, categories: ["KNEE"], surgeonSeats: 3, seatAllocations: { create: { clerkUserId: surgeon, syncState: "SYNCED", displayName: "Dr. Jane Smith" } } },
    select: { id: true },
  });
  clinics.push(row.id);
  return { org, clinic: row.id, surgeon, admin, noSeat };
}

let a: Org;
let b: Org;

beforeAll(async () => {
  fakeClerk.reset();
  video = (await prisma.video.create({ data: { title: `Vitest office action video ${tag()}`, category: "KNEE", videoUrl: "https://example.com/v.mp4", isPublished: true }, select: { id: true } })).id;
  a = await makeOrg();
  b = await makeOrg();
});

beforeEach(() => {
  afterTasks.length = 0;
});

afterAll(async () => {
  await prisma.share.deleteMany({ where: { clinicId: { in: clinics } } });
  await prisma.clinic.deleteMany({ where: { id: { in: clinics } } });
  await prisma.video.deleteMany({ where: { id: video } });
  fakeClerk.reset();
  await prisma.$disconnect();
});

const openFor = (clinicId: string) => prisma.officeSendRequest.findMany({ where: { clinicId, linkMadeAt: null, dismissedAt: null } });

describe("asking, from the library", () => {
  it("refuses someone signed out and a member without a seat, writing nothing", async () => {
    fakeClerk.signIn(null, null);
    expect((await askOfficeAction(video)).ok).toBe(false);
    fakeClerk.signIn(a.noSeat, a.org);
    const refused = await askOfficeAction(video);
    expect(refused).toEqual({ ok: false, error: expect.stringContaining("needs a seat") });
    expect(await openFor(a.clinic)).toHaveLength(0);
  });

  it("records a seat holder's request even when the email fails, and says so in one sentence", async () => {
    fakeClerk.signIn(a.surgeon, a.org);
    expect(await askOfficeAction(video)).toEqual({ ok: true, message: "Your office has been asked to send this." });
    await Promise.all(afterTasks);
    expect(vi.mocked(notifyOfficeOfRequest)).toHaveBeenCalledTimes(1);
    expect(await openFor(a.clinic)).toHaveLength(1);
  });

  it("is refused at a closed clinic", async () => {
    const closed = await makeOrg("PENDING");
    fakeClerk.signIn(closed.surgeon, closed.org);
    expect((await askOfficeAction(video)).ok).toBe(false);
    expect(await openFor(closed.clinic)).toHaveLength(0);
  });
});

describe("Make the link and Dismiss, from the overview", () => {
  /** A fresh open request from this clinic's seated surgeon, written straight to the database, so no test leans on another's. */
  async function requestIn(org: Org) {
    const row = await prisma.officeSendRequest.create({ data: { clinicId: org.clinic, videoId: video, requesterUserId: org.surgeon, requesterName: "Dr. Jane Smith" } });
    return row.id;
  }
  const isOpen = async (id: string) => (await prisma.officeSendRequest.findUniqueOrThrow({ where: { id } })).linkMadeAt === null && (await prisma.officeSendRequest.findUniqueOrThrow({ where: { id } })).dismissedAt === null;

  it("are refused when signed out", async () => {
    const id = await requestIn(a);
    fakeClerk.signIn(null, null);
    expect((await makeOfficeLinkAction(id)).ok).toBe(false);
    expect((await dismissOfficeRequestAction(id)).ok).toBe(false);
    expect(await isOpen(id)).toBe(true);
  });

  it("are refused for the surgeon and for an admin of another clinic", async () => {
    const id = await requestIn(a);
    fakeClerk.signIn(a.surgeon, a.org);
    expect((await makeOfficeLinkAction(id)).ok).toBe(false);
    expect((await dismissOfficeRequestAction(id)).ok).toBe(false);
    fakeClerk.signIn(b.admin, b.org);
    expect((await makeOfficeLinkAction(id)).ok).toBe(false);
    expect((await dismissOfficeRequestAction(id)).ok).toBe(false);
    expect(await isOpen(id)).toBe(true);
    expect(await prisma.share.count({ where: { clinicId: { in: [a.clinic, b.clinic] } } })).toBe(0);
  });

  it("are refused for an admin of a closed clinic, on that clinic's own request", async () => {
    const closed = await makeOrg("PENDING");
    const id = await requestIn(closed);
    fakeClerk.signIn(closed.admin, closed.org);
    expect((await makeOfficeLinkAction(id)).ok).toBe(false);
    expect((await dismissOfficeRequestAction(id)).ok).toBe(false);
    expect(await isOpen(id)).toBe(true);
    expect(await prisma.share.count({ where: { clinicId: closed.clinic } })).toBe(0);
  });

  it("lets the office admin make the link from the surgeon who asked, which closes the request", async () => {
    const id = await requestIn(a);
    fakeClerk.signIn(a.admin, a.org);
    const made = await makeOfficeLinkAction(id);
    expect(made).toMatchObject({ ok: true, senderName: "Dr. Jane Smith" });
    expect(await isOpen(id)).toBe(false);
    expect(await makeOfficeLinkAction(id)).toEqual({ ok: false, error: expect.stringContaining("no longer waiting") });
    expect(await dismissOfficeRequestAction(id)).toEqual({ ok: false, error: expect.stringContaining("no longer waiting") });
  });

  it("Dismiss is refused for an admin demoted or removed while their session token still says admin (audit item 10)", async () => {
    const demoted = await makeOrg("ACTIVE");
    const id = await requestIn(demoted);
    fakeClerk.signIn(demoted.admin, demoted.org);
    fakeClerk.freezeToken();
    fakeClerk.setRoleOutsideTheApp(demoted.org, demoted.admin, "org:member");
    expect(await dismissOfficeRequestAction(id)).toEqual({ ok: false, error: expect.stringContaining("office admins") });
    expect(await isOpen(id)).toBe(true);

    const removed = await makeOrg("ACTIVE");
    const other = await requestIn(removed);
    fakeClerk.signIn(removed.admin, removed.org);
    fakeClerk.freezeToken();
    fakeClerk.removeMember(removed.org, removed.admin);
    expect((await dismissOfficeRequestAction(other)).ok).toBe(false);
    expect(await isOpen(other)).toBe(true);
  });

  it("Dismiss says so in plain words when Clerk does not answer, and dismisses nothing (audit item 10)", async () => {
    const id = await requestIn(a);
    fakeClerk.signIn(a.admin, a.org);
    fakeClerk.hangReads = true;
    try {
      expect(await dismissOfficeRequestAction(id)).toEqual({ ok: false, error: ADMIN_CHECK_UNREACHABLE });
    } finally {
      fakeClerk.hangReads = false;
    }
    expect(await isOpen(id)).toBe(true);
  }, 30_000);

  it("lets the office admin dismiss a request; a second Dismiss says it is no longer waiting", async () => {
    const id = await requestIn(a);
    fakeClerk.signIn(a.admin, a.org);
    expect(await dismissOfficeRequestAction(id)).toEqual({ ok: true });
    expect(await dismissOfficeRequestAction(id)).toEqual({ ok: false, error: expect.stringContaining("no longer waiting") });
    expect(await isOpen(id)).toBe(false);
  });
});

describe("the email to the office", () => {
  const facts = { requestId: "req_1", clinic: { name: "Example Orthopedics", clerkOrgId: "org_x" }, videoTitle: "Total Knee Replacement", requesterName: "Dr. Jane Smith", createdAt: new Date() };

  it("names the surgeon and the procedure, links to the overview, and has no em dash", () => {
    const mail = officeRequestEmail(facts, "https://example.com/admin?item=office-req_1");
    expect(mail.subject).toBe("Dr. Jane Smith asked for a link to Total Knee Replacement");
    expect(mail.text).toContain("https://example.com/admin?item=office-req_1");
    expect(mail.text + mail.html).not.toContain("—");
  });

  it("answers with a reason, never throws, when the service cannot be reached", async () => {
    const real = await vi.importActual<typeof import("@/lib/office-request-email")>("@/lib/office-request-email");
    const outcome = await real.notifyOfficeOfRequest(facts, "https://example.com", {
      env: { RESEND_API_KEY: "re_test_madeup", EMAIL_FROM: "Test <test@example.com>" },
      fetch: async () => {
        throw new Error("down");
      },
      people: async () => [{ role: "admin", email: "office@example.com" } as never],
    });
    expect(outcome).toEqual({ told: false, reason: "unreachable" });
  });
});
