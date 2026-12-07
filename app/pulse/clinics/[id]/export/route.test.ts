import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db/client";
import * as clinicExport from "@/lib/db/clinic-export";
import { fakeClerk } from "@/lib/testing/fake-clerk";
import { GET } from "./route";

/**
 * "Download clinic data", against the real test database with Clerk replaced
 * by the in-memory stand-in. Two clinics are made, each with a link, a
 * printed QR code, a seat and a note, so the file can be checked to hold one
 * clinic's rows and nothing of the other's.
 */

vi.mock("@clerk/nextjs/server", async () => (await import("@/lib/testing/fake-clerk")).clerkServerModule());
vi.setConfig({ testTimeout: 30_000 });

const STAFF = "user_vitest_pulse_staff";
const TOKEN = `zzcdx${randomBytes(4).toString("hex")}`;
const videoIds: string[] = [];
const clinicIds: string[] = [];
const secrets: string[] = []; // every share and QR code made here: none may appear in a file
let mine = "";
let other = "";

const get = (id: string) => GET(new Request(`http://localhost/pulse/clinics/${id}/export`), { params: Promise.resolve({ id }) });

async function makeClinic(name: string, orgId: string, videoId: string) {
  const clinic = await prisma.clinic.create({ data: { name, clerkOrgId: orgId, status: "ACTIVE", surgeonSeats: 2 }, select: { id: true } });
  clinicIds.push(clinic.id);
  const surgeon = `user_${TOKEN}_${name.length}_${clinicIds.length}`;
  const qr = await prisma.qrCode.create({
    data: { code: `qr${randomBytes(12).toString("hex")}`, clinicId: clinic.id, videoId, senderUserId: surgeon, liveKey: `${clinic.id}:${videoId}:${surgeon}` },
    select: { id: true, code: true },
  });
  const code = `cx${randomBytes(5).toString("hex")}`;
  secrets.push(qr.code, code);
  await prisma.share.create({ data: { code, clinicId: clinic.id, videoId, expiresAt: new Date(Date.now() + 86_400_000), senderName: `${name} surgeon`, qrCodeId: qr.id } });
  await prisma.seatAllocation.create({ data: { clinicId: clinic.id, clerkUserId: surgeon, displayName: `${name} surgeon` } });
  await prisma.clinicNote.create({ data: { clinicId: clinic.id, body: `${name} note`, authorName: "Evan" } });
  return clinic.id;
}

beforeAll(async () => {
  const video = await prisma.video.create({ data: { title: `${TOKEN} Knee`, category: "KNEE", videoUrl: "https://example.com/v.mp4" }, select: { id: true } });
  videoIds.push(video.id);
  mine = await makeClinic(`${TOKEN} Mine`, `org_${TOKEN}_mine`, video.id);
  other = await makeClinic(`${TOKEN} Other`, `org_${TOKEN}_other`, video.id);
});

beforeEach(() => {
  fakeClerk.reset();
  fakeClerk.addStaff(STAFF);
  vi.restoreAllMocks();
});

afterAll(async () => {
  const where = { clinicId: { in: clinicIds } };
  await prisma.share.deleteMany({ where });
  await prisma.qrCode.deleteMany({ where });
  await prisma.seatAllocation.deleteMany({ where });
  await prisma.clinicNote.deleteMany({ where });
  await prisma.clinic.deleteMany({ where: { id: { in: clinicIds } } });
  await prisma.video.deleteMany({ where: { id: { in: videoIds } } });
  await prisma.$disconnect();
});

describe("who may download", () => {
  it("gives signed out, a member, an admin and another clinic's admin a plain 404, and reads nothing", async () => {
    const read = vi.spyOn(clinicExport, "exportClinicData");
    const member = `user_${TOKEN}_member`;
    const admin = `user_${TOKEN}_admin`;
    const otherAdmin = `user_${TOKEN}_otheradmin`;
    fakeClerk.addOrg(`org_${TOKEN}_mine`, "Mine", [
      { userId: member, role: "org:member" },
      { userId: admin, role: "org:admin" },
    ]);
    fakeClerk.addOrg(`org_${TOKEN}_other`, "Other", [{ userId: otherAdmin, role: "org:admin" }]);

    const visitors: [string | null, string | null][] = [
      [null, null],
      [member, `org_${TOKEN}_mine`],
      [admin, `org_${TOKEN}_mine`],
      [otherAdmin, `org_${TOKEN}_other`],
    ];
    for (const [userId, orgId] of visitors) {
      fakeClerk.signIn(userId, orgId);
      const response = await get(mine);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("Not found.");
    }
    expect(read).not.toHaveBeenCalled();
    expect(await prisma.clinicNote.count({ where: { clinicId: mine, body: { startsWith: "Clinic data downloaded" } } })).toBe(0);
  });

  it("gives Pulse staff a 404 for a clinic that does not exist or a hand-made address", async () => {
    fakeClerk.signIn(STAFF, null);
    expect((await get("nosuchclinic000")).status).toBe(404);
    expect((await get("../etc")).status).toBe(404);
  });
});

describe("a download", () => {
  it("is one clinic's rows only, as an uncached attachment with no name in the file name, and with no working code", async () => {
    fakeClerk.signIn(STAFF, null);
    const response = await get(mine);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const disposition = response.headers.get("Content-Disposition") ?? "";
    expect(disposition).toMatch(/^attachment; filename="clinic-data-[a-z0-9]{8}-\d{4}-\d{2}-\d{2}\.json"$/);
    expect(disposition).not.toContain(TOKEN);

    const text = await response.text();
    const data = JSON.parse(text);
    expect(data.clinic.id).toBe(mine);
    expect(data.links.rows).toHaveLength(1);
    expect(data.printedQrCodes.rows).toHaveLength(1);
    expect(data.seats.rows[0].displayName).toBe(`${TOKEN} Mine surgeon`);
    expect(data.links.truncated).toBe(false);
    // Pulse's internal Notes stay out of the file (Evan, 2026-12-07).
    expect(data).not.toHaveProperty("notes");
    expect(text).not.toContain(`${TOKEN} Mine note`);

    // Nothing of the other clinic, and no share or QR code at all (neither clinic's).
    expect(text).not.toContain(other);
    expect(text).not.toContain("Other");
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(text).not.toContain("liveKey");
    expect(text).not.toMatch(/stripe|token=|sk_|whsec_/i);
  });

  it("writes one Notes entry naming the staff member, however often it is pressed that day", async () => {
    fakeClerk.signIn(STAFF, null);
    await get(other);
    await Promise.all([get(other), get(other)]);
    const entries = await prisma.clinicNote.findMany({ where: { clinicId: other, body: { startsWith: "Clinic data downloaded" } } });
    expect(entries).toHaveLength(1);
    expect(entries[0].body).toContain("Evan Miller");
    expect(entries[0].kind).toBe("STATUS");
  });
});
