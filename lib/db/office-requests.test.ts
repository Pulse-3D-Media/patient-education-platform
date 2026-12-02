import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as access from "./access";
import { prisma } from "./client";
import { addDays } from "../expiry";
import { OFFICE_REQUEST_EMAILS_PER_DAY, OFFICE_REQUEST_OPEN_CAP, OFFICE_REQUEST_REPEAT_MS } from "../office-request-rules";
import { createOfficeRequest, dismissOfficeRequest, listOpenOfficeRequests, makeLinkFromOfficeRequest } from "./office-requests";
import { SenderRefusedError, ShareRefusedError } from "./shares";

/**
 * "Ask the office to send it" against the real database: who may ask, the
 * double tap, the open cap, the daily email count, the seven-day drop-off,
 * one clinic never reaching another's requests, and the two-admin overlap
 * on Make the link, forced so it would fail without the row lock.
 */

vi.mock("./access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./access")>();
  return { ...actual, lockClinicAccess: vi.fn(actual.lockClinicAccess) };
});
const real = await vi.importActual<typeof import("./access")>("./access");

const tag = () => randomBytes(6).toString("hex");
const clinics: string[] = [];
let video = "";
let hipVideo = "";

beforeAll(async () => {
  video = (await prisma.video.create({ data: { title: `Vitest office video ${tag()}`, category: "KNEE", videoUrl: "https://example.com/v.mp4", isPublished: true }, select: { id: true } })).id;
  hipVideo = (await prisma.video.create({ data: { title: `Vitest office hip ${tag()}`, category: "HIP", videoUrl: "https://example.com/v.mp4", isPublished: true }, select: { id: true } })).id;
});

afterAll(async () => {
  await prisma.share.deleteMany({ where: { clinicId: { in: clinics } } });
  await prisma.clinic.deleteMany({ where: { id: { in: clinics } } });
  await prisma.video.deleteMany({ where: { id: { in: [video, hipVideo] } } });
  await prisma.$disconnect();
});

async function clinic(status: "ACTIVE" | "PENDING" = "ACTIVE") {
  const surgeon = `user_office${tag()}`;
  const row = await prisma.clinic.create({
    data: {
      name: `Vitest office clinic ${tag()}`,
      status,
      categories: ["KNEE"],
      surgeonSeats: 3,
      seatAllocations: { create: { clerkUserId: surgeon, syncState: "SYNCED", displayName: "Dr. Jane Smith" } },
    },
    select: { id: true },
  });
  clinics.push(row.id);
  return { id: row.id, surgeon, sender: { clerkUserId: surgeon, fallbackName: null } };
}

describe("asking", () => {
  it("records one request from a seat holder, with the name patients see, and says to email the office", async () => {
    const c = await clinic();
    const outcome = await createOfficeRequest(c.id, video, c.sender);
    expect(outcome.kind).toBe("made");
    if (outcome.kind !== "made") return;
    expect(outcome.emailOffice).toBe(true);
    expect(outcome.facts.requesterName).toBe("Dr. Jane Smith");
    const list = await listOpenOfficeRequests(c.id, 10);
    expect(list.open).toBe(1);
    expect(list.rows[0].requesterName).toBe("Dr. Jane Smith");
  });

  it("refuses someone without a seat, a closed clinic, and a video off the plan, writing nothing", async () => {
    const c = await clinic();
    await expect(createOfficeRequest(c.id, video, { clerkUserId: `user_noseat${tag()}`, fallbackName: null })).rejects.toBeInstanceOf(SenderRefusedError);
    await expect(createOfficeRequest(c.id, hipVideo, c.sender)).rejects.toBeInstanceOf(ShareRefusedError);
    const closed = await clinic("PENDING");
    await expect(createOfficeRequest(closed.id, video, closed.sender)).rejects.toBeInstanceOf(ShareRefusedError);
    expect(await prisma.officeSendRequest.count({ where: { clinicId: { in: [c.id, closed.id] } } })).toBe(0);
  });

  it("treats a double tap, even two at once, as one request; a tap later is a new one", async () => {
    const c = await clinic();
    const now = new Date();
    const both = await Promise.all([createOfficeRequest(c.id, video, c.sender, now), createOfficeRequest(c.id, video, c.sender, now)]);
    expect(both.map((o) => o.kind).sort()).toEqual(["made", "repeat"]);
    const later = await createOfficeRequest(c.id, video, c.sender, new Date(now.getTime() + OFFICE_REQUEST_REPEAT_MS + 1000));
    expect(later.kind).toBe("made");
    expect(await prisma.officeSendRequest.count({ where: { clinicId: c.id } })).toBe(2);
  });

  it("emails at most the daily limit, and stops at the open cap", async () => {
    const c = await clinic();
    const start = new Date();
    start.setUTCHours(1, 0, 0, 0);
    const rows = Array.from({ length: OFFICE_REQUEST_OPEN_CAP }, (_, i) => ({ clinicId: c.id, videoId: video, requesterUserId: c.surgeon, createdAt: new Date(start.getTime() + i * 60_000) }));
    await prisma.officeSendRequest.createMany({ data: rows.slice(0, OFFICE_REQUEST_EMAILS_PER_DAY) });
    const at = new Date(start.getTime() + 3 * 3600_000);
    const over = await createOfficeRequest(c.id, video, c.sender, at);
    expect(over.kind === "made" && over.emailOffice).toBe(false);
    await prisma.officeSendRequest.createMany({ data: rows.slice(OFFICE_REQUEST_EMAILS_PER_DAY + 1) });
    expect((await createOfficeRequest(c.id, video, c.sender, new Date(at.getTime() + 60_000))).kind).toBe("full");
  });
});

describe("the open list", () => {
  it("drops a request after seven days, and never shows one that was dismissed or made", async () => {
    const c = await clinic();
    const now = new Date();
    await prisma.officeSendRequest.create({ data: { clinicId: c.id, videoId: video, requesterUserId: c.surgeon, createdAt: addDays(now, -7.01) } });
    const fresh = await createOfficeRequest(c.id, video, c.sender, now);
    expect((await listOpenOfficeRequests(c.id, 10, now)).open).toBe(1);
    if (fresh.kind !== "made") throw new Error("not made");
    expect(await dismissOfficeRequest(c.id, fresh.facts.requestId)).toBe(true);
    expect(await dismissOfficeRequest(c.id, fresh.facts.requestId)).toBe(false);
    expect((await listOpenOfficeRequests(c.id, 10, now)).open).toBe(0);
  });

  it("is bounded by the limit while the count says how many are open", async () => {
    const c = await clinic();
    await prisma.officeSendRequest.createMany({ data: Array.from({ length: 4 }, () => ({ clinicId: c.id, videoId: video, requesterUserId: c.surgeon })) });
    const list = await listOpenOfficeRequests(c.id, 2);
    expect(list.rows).toHaveLength(2);
    expect(list.open).toBe(4);
  });
});

describe("Make the link", () => {
  it("makes the link from the surgeon who asked and closes the request with it; another clinic reaches nothing", async () => {
    const c = await clinic();
    const other = await clinic();
    const asked = await createOfficeRequest(c.id, video, c.sender);
    if (asked.kind !== "made") throw new Error("not made");
    const id = asked.facts.requestId;
    expect(await makeLinkFromOfficeRequest(other.id, id, c.sender)).toEqual({ ok: false, reason: "gone" });
    expect(await dismissOfficeRequest(other.id, id)).toBe(false);

    const made = await makeLinkFromOfficeRequest(c.id, id, c.sender);
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    const share = await prisma.share.findUniqueOrThrow({ where: { code: made.code } });
    expect(share).toMatchObject({ clinicId: c.id, videoId: video, senderUserId: c.surgeon, senderName: "Dr. Jane Smith" });
    expect((await listOpenOfficeRequests(c.id, 10)).open).toBe(0);
    expect(await makeLinkFromOfficeRequest(c.id, id, c.sender)).toEqual({ ok: false, reason: "gone" });
  });

  it("refuses when the surgeon no longer holds a seat, and the request stays open", async () => {
    const c = await clinic();
    const asked = await createOfficeRequest(c.id, video, c.sender);
    if (asked.kind !== "made") throw new Error("not made");
    await prisma.seatAllocation.deleteMany({ where: { clinicId: c.id } });
    await expect(makeLinkFromOfficeRequest(c.id, asked.facts.requestId, c.sender)).rejects.toBeInstanceOf(SenderRefusedError);
    expect((await listOpenOfficeRequests(c.id, 10)).open).toBe(1);
    expect(await prisma.share.count({ where: { clinicId: c.id } })).toBe(0);
  });

  it("makes ONE link when two admins press at once (the second waits on the request's row, then finds it closed)", async () => {
    const c = await clinic();
    const asked = await createOfficeRequest(c.id, video, c.sender);
    if (asked.kind !== "made") throw new Error("not made");
    // Hold the first press inside its transaction, after it has locked the request, long enough for the second to arrive.
    let first = true;
    vi.mocked(access.lockClinicAccess).mockImplementation(async (...args) => {
      if (first) {
        first = false;
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
      return real.lockClinicAccess(...args);
    });
    let results;
    try {
      results = await Promise.all([
        makeLinkFromOfficeRequest(c.id, asked.facts.requestId, c.sender),
        new Promise((resolve) => setTimeout(resolve, 200)).then(() => makeLinkFromOfficeRequest(c.id, asked.facts.requestId, c.sender)),
      ]);
    } finally {
      vi.mocked(access.lockClinicAccess).mockImplementation(real.lockClinicAccess);
    }
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: "gone" }]);
    expect(await prisma.share.count({ where: { clinicId: c.id } })).toBe(1);
  });
});
