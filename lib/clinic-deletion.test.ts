import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteClinic, finishClinicDeletion, type DeletionServices } from "./clinic-deletion";
import { prisma } from "./db/client";
import { getQrCodeByCode } from "./db/qr-codes";
import { getClinicReport } from "./db/reports";
import { getShareByCode, requestShareRenewal } from "./db/shares";
import { upsertClinicForClerkOrg } from "./db/clinics";
import { handleClerkEvent } from "./clerk-webhook";
import { listNeedingAttention } from "./db/attention";

/**
 * Deleting a clinic, against the real test database, with Stripe and Clerk
 * replaced by stand-ins that record what they were asked and can be made to
 * fail. Each test makes its own clinics.
 */

vi.mock("@clerk/nextjs/server", async () => (await import("@/lib/testing/fake-clerk")).clerkServerModule());
vi.setConfig({ testTimeout: 30_000 });

const TOKEN = `zzdel${randomBytes(4).toString("hex")}`;
const clinicIds: string[] = [];
const videoIds: string[] = [];
const STAFF = { staffUserId: "user_vitest_pulse_staff", staffName: "Evan Miller" };

function services(fail: { stripe?: boolean; clerk?: boolean } = {}) {
  const calls = { cancel: [] as string[], deleteOrg: [] as string[] };
  const stand: DeletionServices = {
    async cancelSubscription(subscriptionId) {
      if (fail.stripe) throw Object.assign(new Error("stripe down"), { name: "StripeConnectionError" });
      calls.cancel.push(subscriptionId);
    },
    async deleteOrganization(orgId) {
      if (fail.clerk) throw Object.assign(new Error("clerk down"), { name: "ClerkAPIResponseError" });
      calls.deleteOrg.push(orgId);
    },
  };
  return { stand, calls };
}

async function video() {
  if (videoIds[0]) return videoIds[0];
  const v = await prisma.video.create({ data: { title: `${TOKEN} Knee`, category: "KNEE", videoUrl: "https://example.com/v.mp4", isPublished: true }, select: { id: true } });
  videoIds.push(v.id);
  return v.id;
}

/** A clinic with everything a real one has: a played link, a printed code, a seat, an invitation, a heart, a request, a note, billing ids. */
async function makeClinic(label: string, options: { staffAccess?: "PAUSED" | "CANCELED" | "OPEN" | null; subscription?: boolean } = {}) {
  const videoId = await video();
  const n = `${TOKEN}${label}${clinicIds.length}`;
  const clinic = await prisma.clinic.create({
    data: {
      name: `${n} Ortho`,
      clerkOrgId: `org_${n}`,
      phone: "8015550100",
      logoUrl: "https://example.com/logo.png",
      brandColor: "#123456",
      noticeText: "Closed Friday",
      ownerClerkUserId: `user_${n}_owner`,
      staffAccess: options.staffAccess === undefined ? "PAUSED" : options.staffAccess,
      status: options.staffAccess === "OPEN" ? "ACTIVE" : "PAUSED",
      surgeonSeats: 2,
      categories: ["KNEE"],
    },
    select: { id: true, name: true },
  });
  clinicIds.push(clinic.id);
  const surgeon = `user_${n}_surgeon`;
  const code = `dl${randomBytes(5).toString("hex")}`;
  const qr = await prisma.qrCode.create({
    data: { code: `qd${randomBytes(12).toString("hex")}`, clinicId: clinic.id, videoId, senderUserId: surgeon, senderFallbackName: "Dr. Jane Smith", label: "Front desk", liveKey: `${clinic.id}:${videoId}:${surgeon}` },
    select: { id: true, code: true },
  });
  const played = new Date(Date.now() - 86_400_000);
  await prisma.share.create({
    data: { code, clinicId: clinic.id, videoId, expiresAt: new Date(Date.now() + 5 * 86_400_000), viewCount: 3, expiryPolicy: "FIRST_PLAY", firstPlayedAt: played, daysAfterFirstPlay: 7, senderUserId: surgeon, senderName: "Dr. Jane Smith, DO", qrCodeId: qr.id },
  });
  // A paused link a patient could ask about.
  const pausedCode = `dp${randomBytes(5).toString("hex")}`;
  await prisma.share.create({
    data: { code: pausedCode, clinicId: clinic.id, videoId, expiresAt: new Date(Date.now() - 3600_000), viewCount: 1, expiryPolicy: "FIRST_PLAY", firstPlayedAt: played, daysAfterFirstPlay: 7, senderName: "Dr. Jane Smith, DO" },
  });
  await prisma.seatAllocation.create({ data: { clinicId: clinic.id, clerkUserId: surgeon, displayName: "Jane Smith, PA-C" } });
  await prisma.seatInvitation.create({ data: { clinicId: clinic.id, clerkInvitationId: `orginv_${n}` } });
  await prisma.personalVideo.create({ data: { clinicId: clinic.id, clerkUserId: surgeon, videoId, playCount: 2 } });
  await prisma.officeSendRequest.create({ data: { clinicId: clinic.id, videoId, requesterUserId: surgeon, requesterName: "Dr. Jane Smith" } });
  await prisma.clinicNote.create({ data: { clinicId: clinic.id, body: `${n} private note`, authorName: "Evan" } });
  await prisma.clinicBilling.create({
    data: {
      clinicId: clinic.id,
      stripeCustomerId: `cus_${n}`,
      stripeSubscriptionId: options.subscription === false ? null : `sub_${n}`,
      status: options.subscription === false ? "NONE" : "ACTIVE",
    },
  });
  await prisma.billingEvent.create({ data: { stripeEventId: `evt_${randomBytes(8).toString("hex")}`, type: "invoice.paid", clinicId: clinic.id, stripeCustomerId: `cus_${n}`, status: "FAILED", outcome: `Needs a look: ${n} Ortho` } });
  return { id: clinic.id, name: clinic.name, n, code, pausedCode, qrCode: qr.code };
}

const WINDOW = { since: new Date(Date.now() - 30 * 86_400_000), until: new Date(Date.now() + 86_400_000) };

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterAll(async () => {
  const where = { clinicId: { in: clinicIds } };
  await prisma.clinicDeletion.deleteMany({ where });
  await prisma.share.deleteMany({ where });
  await prisma.qrCode.deleteMany({ where });
  await prisma.seatAllocation.deleteMany({ where });
  await prisma.seatInvitation.deleteMany({ where });
  await prisma.personalVideo.deleteMany({ where });
  await prisma.officeSendRequest.deleteMany({ where });
  await prisma.clinicNote.deleteMany({ where });
  await prisma.billingEvent.deleteMany({ where });
  await prisma.clinicBilling.deleteMany({ where });
  await prisma.clinic.deleteMany({ where: { id: { in: clinicIds } } });
  await prisma.video.deleteMany({ where: { id: { in: videoIds } } });
  await prisma.$disconnect();
});

describe("what is refused, with nothing changed", () => {
  it("refuses an open clinic, a clinic with nothing set by hand, a wrong name, no reason and an unknown id", async () => {
    const { stand, calls } = services();
    const open = await makeClinic("open", { staffAccess: "OPEN" });
    const unset = await makeClinic("unset", { staffAccess: null });
    const paused = await makeClinic("paused");

    expect(await deleteClinic(open.id, { typedName: open.name, reason: "asked", ...STAFF }, stand)).toEqual({ kind: "refused", reason: "not-closed" });
    expect(await deleteClinic(unset.id, { typedName: unset.name, reason: "asked", ...STAFF }, stand)).toEqual({ kind: "refused", reason: "not-closed" });
    expect(await deleteClinic(paused.id, { typedName: `${paused.name}x`, reason: "asked", ...STAFF }, stand)).toEqual({ kind: "refused", reason: "wrong-name" });
    expect(await deleteClinic(paused.id, { typedName: paused.name, reason: "   ", ...STAFF }, stand)).toEqual({ kind: "refused", reason: "no-reason" });
    expect(await deleteClinic("nosuchclinic", { typedName: "x", reason: "asked", ...STAFF }, stand)).toEqual({ kind: "refused", reason: "not-found" });

    for (const c of [open, unset, paused]) {
      const row = await prisma.clinic.findUniqueOrThrow({ where: { id: c.id }, select: { name: true, deletedAt: true } });
      expect(row).toEqual({ name: c.name, deletedAt: null });
    }
    expect(await prisma.clinicDeletion.count({ where: { clinicId: { in: [open.id, unset.id, paused.id] } } })).toBe(0);
    expect(calls).toEqual({ cancel: [], deleteOrg: [] });
  });
});

describe("a deletion", () => {
  it("blanks every detail, stops links and codes, keeps the report counts, and leaves another clinic alone", async () => {
    const { stand, calls } = services();
    const target = await makeClinic("target");
    const other = await makeClinic("other");
    const before = await getClinicReport(target.id, WINDOW);
    const otherBefore = await getClinicReport(other.id, WINDOW);

    const result = await deleteClinic(target.id, { typedName: `  ${target.name} `, reason: "The clinic asked by email.", ...STAFF }, stand);
    expect(result).toEqual({ kind: "deleted", stripeDone: true, clerkDone: true });
    expect(calls).toEqual({ cancel: [`sub_${target.n}`], deleteOrg: [`org_${target.n}`] });

    const clinic = await prisma.clinic.findUniqueOrThrow({ where: { id: target.id } });
    expect(clinic).toMatchObject({ name: "Deleted clinic", phone: null, logoUrl: null, brandColor: null, noticeText: null, ownerClerkUserId: null, clerkOrgId: null, staffAccess: "CANCELED", status: "CANCELED" });
    expect(clinic.deletedAt).not.toBeNull();

    // Nothing that named the clinic or a person survives in its rows.
    const where = { clinicId: target.id };
    const dump = JSON.stringify({
      clinic,
      shares: await prisma.share.findMany({ where }),
      qr: await prisma.qrCode.findMany({ where }),
      seats: await prisma.seatAllocation.findMany({ where }),
      invitations: await prisma.seatInvitation.findMany({ where }),
      hearts: await prisma.personalVideo.findMany({ where }),
      requests: await prisma.officeSendRequest.findMany({ where }),
      notes: await prisma.clinicNote.findMany({ where }),
      billing: await prisma.clinicBilling.findMany({ where }),
      events: await prisma.billingEvent.findMany({ where }),
    });
    for (const gone of [target.n, "Jane", "8015550100", "logo.png", "Front desk", "Closed Friday", "private note"]) expect(dump).not.toContain(gone);
    const record = await prisma.clinicDeletion.findUniqueOrThrow({ where });
    expect(record).toMatchObject({ reason: "The clinic asked by email.", deletedByName: "Evan Miller", stripeSubscriptionId: null, clerkOrgId: null });
    expect(record.stripeDoneAt).not.toBeNull();
    expect(record.clerkDoneAt).not.toBeNull();

    // The patient's link, the paused link and the printed code: answered like a code nobody has, and no renewal request is taken.
    expect(await getShareByCode(target.code)).toBeNull();
    expect(await getShareByCode(target.pausedCode)).toBeNull();
    expect(await getQrCodeByCode(target.qrCode)).toBeNull();
    expect((await requestShareRenewal(target.pausedCode)).kind).toBe("refused");
    const shares = await prisma.share.findMany({ where, select: { expiresAt: true, viewCount: true } });
    expect(shares.every((s) => s.expiresAt.getTime() <= Date.now())).toBe(true);
    expect((await prisma.qrCode.findFirstOrThrow({ where })).retiredAt).not.toBeNull();

    // The report's link counts and procedures are the same; only the name and the surgeons' names are gone.
    const after = await getClinicReport(target.id, WINDOW);
    expect(after?.links).toEqual(before?.links);
    expect(after?.procedures).toEqual(before?.procedures);
    expect(after?.clinic.name).toBe("Deleted clinic");

    // The other clinic is untouched.
    expect(await getClinicReport(other.id, WINDOW)).toEqual(otherBefore);
    expect(await getShareByCode(other.code)).not.toBeNull();
    expect(await prisma.clinicNote.count({ where: { clinicId: other.id } })).toBe(1);
    expect(await prisma.seatAllocation.count({ where: { clinicId: other.id } })).toBe(1);
  });

  it("ends in one deletion and one record when two staff press at once", async () => {
    const { stand, calls } = services();
    const target = await makeClinic("race", { staffAccess: "CANCELED" });
    const input = { typedName: target.name, reason: "asked", ...STAFF };
    const results = await Promise.all([deleteClinic(target.id, input, stand), deleteClinic(target.id, input, stand)]);
    expect(results.map((r) => r.kind).sort()).toEqual(["deleted", "refused"]);
    expect(results.find((r) => r.kind === "refused")).toEqual({ kind: "refused", reason: "already-deleted" });
    expect(await prisma.clinicDeletion.count({ where: { clinicId: target.id } })).toBe(1);
    expect(calls.cancel).toHaveLength(1);
    expect(calls.deleteOrg).toHaveLength(1);
  });

  it("keeps Stripe on the list when it fails, still deletes in Clerk, and finishes on Try again", async () => {
    const target = await makeClinic("stripefail");
    const failing = services({ stripe: true });
    expect(await deleteClinic(target.id, { typedName: target.name, reason: "asked", ...STAFF }, failing.stand)).toEqual({ kind: "deleted", stripeDone: false, clerkDone: true });
    let record = await prisma.clinicDeletion.findUniqueOrThrow({ where: { clinicId: target.id } });
    expect(record).toMatchObject({ stripeSubscriptionId: `sub_${target.n}`, stripeDoneAt: null, stripeErrorKind: "StripeConnectionError", clerkOrgId: null });

    // Our side no longer points at Stripe, so a late notification finds no clinic.
    expect(await prisma.clinicBilling.findUnique({ where: { stripeCustomerId: `cus_${target.n}` } })).toBeNull();
    const attention = await listNeedingAttention();
    expect(attention.deletions.rows.map((d) => d.clinicId)).toContain(target.id);

    const working = services();
    expect(await finishClinicDeletion(target.id, working.stand)).toEqual({ stripeDone: true, clerkDone: true });
    expect(working.calls).toEqual({ cancel: [`sub_${target.n}`], deleteOrg: [] });
    record = await prisma.clinicDeletion.findUniqueOrThrow({ where: { clinicId: target.id } });
    expect(record).toMatchObject({ stripeSubscriptionId: null, stripeErrorKind: null });
    expect((await listNeedingAttention()).deletions.rows.map((d) => d.clinicId)).not.toContain(target.id);

    // A third try does nothing.
    const again = services();
    await finishClinicDeletion(target.id, again.stand);
    expect(again.calls).toEqual({ cancel: [], deleteOrg: [] });
  });

  it("keeps Clerk on the list when it fails; meanwhile a former member's visit and a Clerk notification change nothing", async () => {
    const target = await makeClinic("clerkfail", { subscription: false });
    const failing = services({ clerk: true });
    expect(await deleteClinic(target.id, { typedName: target.name, reason: "asked", ...STAFF }, failing.stand)).toEqual({ kind: "deleted", stripeDone: true, clerkDone: false });
    expect(failing.calls.cancel).toEqual([]); // no subscription: nothing to cancel

    // Still linked to the organization until Clerk deletes it, so a former member lands on this closed clinic, and nothing is copied back.
    const visit = await upsertClinicForClerkOrg(`org_${target.n}`, { name: "Renamed in Clerk", logoUrl: "https://img.clerk.com/x", creatorClerkUserId: null });
    expect(visit).toMatchObject({ id: target.id, name: "Deleted clinic", logoUrl: null, status: "CANCELED" });
    expect(await prisma.clinic.count({ where: { clerkOrgId: `org_${target.n}` } })).toBe(1);
    expect(await handleClerkEvent({ kind: "membership", orgId: `org_${target.n}`, userId: "user_x" } as never, null)).toBe("no-clinic");
    expect(await prisma.clinicNote.count({ where: { clinicId: target.id } })).toBe(0);

    const working = services();
    expect(await finishClinicDeletion(target.id, working.stand)).toEqual({ stripeDone: true, clerkDone: true });
    expect(working.calls.deleteOrg).toEqual([`org_${target.n}`]);
    expect((await prisma.clinic.findUniqueOrThrow({ where: { id: target.id } })).clerkOrgId).toBeNull();
  });

  it("cannot be changed or reopened afterwards: a save through the clinic lock finds no clinic", async () => {
    const { stand } = services();
    const target = await makeClinic("locked");
    await deleteClinic(target.id, { typedName: target.name, reason: "asked", ...STAFF }, stand);
    const { readClinicLocked } = await import("./db/clinic-lock");
    const seen = await prisma.$transaction((tx) => readClinicLocked(tx, target.id, { id: true }));
    expect(seen).toBeNull();
  });
});
