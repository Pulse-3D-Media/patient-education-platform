import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { accessFromClinic, decideVideoAccess } from "../access";
import { prisma } from "./client";
import { createShare, getShareByCode } from "./shares";
import { playAfterTick } from "@/lib/testing/ticked-play";
import { getCategoryList } from "./category-config";
import { labelOf } from "../categories";
import {
  countPublishedVideosByCategory,
  countPublishedVideosByKind,
  createVideo,
  getVideoForPlayback,
  getUsableVideo,
  getVideoForPulse,
  listPublishedVideos,
  listPublishedVideosByCategory,
  listUsableVideos,
  listUsableVideosInCategory,
  listHomeVideos,
  listMoreInCategory,
  searchUsableVideos,
  listVideosForPulse,
  updateVideo,
  usableClause,
  type VideoInput,
} from "./videos";

/**
 * The catalogue against the real test database: editing a video keeps its
 * id and the share links pointing at it, an unpublished video never reaches
 * the clinic-side lists, and the per-category count leaves out what is not
 * published. Videos and clinics made here are deleted afterwards (shares
 * first, since a share points at both).
 */

const createdVideoIds: string[] = [];
const createdClinicIds: string[] = [];

function tag() {
  return randomBytes(4).toString("hex");
}

function input(overrides: Partial<VideoInput> = {}): VideoInput {
  return {
    title: `Vitest video ${tag()}`,
    category: "KNEE",
    videoUrl: "https://cdn.prod.website-files.com/test/vitest.mp4",
    durationSeconds: 110,
    posterUrl: null,
    isPlaceholder: true,
    isPublished: true,
    notes: null,
    muxPlaybackId: null,
    muxAssetId: null,
    ...overrides,
  };
}

async function makeVideo(overrides: Partial<VideoInput> = {}) {
  const video = await createVideo(input(overrides));
  createdVideoIds.push(video.id);
  return video;
}

/** An open clinic with Knee and Hip on its plan, so createShare lets it share the videos made here. */
async function makeClinic(data: Partial<Parameters<typeof prisma.clinic.create>[0]["data"]> = {}) {
  const clinic = await prisma.clinic.create({
    data: { name: `Vitest videos clinic ${tag()}`, status: "ACTIVE", categories: ["KNEE", "HIP"], ...data },
    select: { id: true },
  });
  createdClinicIds.push(clinic.id);
  return clinic.id;
}

/** The access facts for a clinic made here, the way getClinicAccess() would read them. */
async function accessOf(clinicId: string) {
  const clinic = await prisma.clinic.findUniqueOrThrow({ where: { id: clinicId }, select: { id: true, status: true, graceEndsAt: true, categories: true, showPlaceholders: true } });
  return accessFromClinic(clinic);
}

afterAll(async () => {
  await prisma.share.deleteMany({ where: { videoId: { in: createdVideoIds } } });
  await prisma.video.deleteMany({ where: { id: { in: createdVideoIds } } });
  await prisma.clinic.deleteMany({ where: { id: { in: createdClinicIds } } });
  await prisma.$disconnect();
});

describe("updateVideo", () => {
  it("keeps the same id, and the shares pointing at it, when a placeholder becomes the real animation", async () => {
    const video = await makeVideo({ isPlaceholder: true });
    const clinicId = await makeClinic();
    const share = await createShare(clinicId, video.id);

    const updated = await updateVideo(video.id, {
      ...input(),
      title: video.title,
      videoUrl: "https://cdn.prod.website-files.com/test/finished.mp4",
      isPlaceholder: false,
      posterUrl: "https://cdn.prod.website-files.com/test/poster.jpg",
      notes: "Swapped in the finished file.",
    });

    expect(updated.id).toBe(video.id);
    expect(updated.isPlaceholder).toBe(false);
    expect(updated.videoUrl).toBe("https://cdn.prod.website-files.com/test/finished.mp4");
    expect(updated.posterUrl).toBe("https://cdn.prod.website-files.com/test/poster.jpg");

    // The share still points at the same row and now sees the new file.
    const stillThere = await prisma.share.findUnique({ where: { id: share.id }, include: { video: true } });
    expect(stillThere?.videoId).toBe(video.id);
    expect(stillThere?.video.videoUrl).toBe("https://cdn.prod.website-files.com/test/finished.mp4");

    // And the Pulse view counts that link.
    expect((await getVideoForPulse(video.id))?._count.shares).toBe(1);
  });

  it("throws for an id that does not exist", async () => {
    await expect(updateVideo("no-such-video", input())).rejects.toThrow();
  });
});

describe("published-only lists", () => {
  it("leave an unpublished video out, and include it once published", async () => {
    const hidden = await makeVideo({ isPublished: false, category: "HIP" });

    const ids = (videos: { id: string }[]) => videos.map((v) => v.id);
    expect(ids(await listPublishedVideos())).not.toContain(hidden.id);
    expect(ids(await listPublishedVideosByCategory("HIP"))).not.toContain(hidden.id);

    // The Pulse table sees everything.
    expect(ids(await listVideosForPulse())).toContain(hidden.id);
    expect(ids(await listVideosForPulse({ status: "unpublished" }))).toContain(hidden.id);
    expect(ids(await listVideosForPulse({ status: "published" }))).not.toContain(hidden.id);

    await updateVideo(hidden.id, { ...input({ category: "HIP" }), title: hidden.title, isPublished: true });
    expect(ids(await listPublishedVideos())).toContain(hidden.id);
    expect(ids(await listPublishedVideosByCategory("HIP"))).toContain(hidden.id);
  });

  it("an unpublished video does not count towards its category, so a category with nothing published reports as empty", async () => {
    const before = (await countPublishedVideosByCategory())["FOOT_ANKLE"] ?? 0;

    const hidden = await makeVideo({ isPublished: false, category: "FOOT_ANKLE" });
    expect((await countPublishedVideosByCategory())["FOOT_ANKLE"] ?? 0).toBe(before);

    await updateVideo(hidden.id, { ...input({ category: "FOOT_ANKLE" }), title: hidden.title, isPublished: true });
    expect((await countPublishedVideosByCategory())["FOOT_ANKLE"] ?? 0).toBe(before + 1);

    // A category is reported only when something is published in it: the
    // count is a partial record, and a missing key is what the library reads
    // as "Coming soon". Proven here on the count itself, since the shared
    // test database may already hold published videos in every category.
    const counts = await countPublishedVideosByCategory();
    for (const [category, count] of Object.entries(counts)) {
      expect(count).toBeGreaterThan(0);
      expect(await prisma.video.count({ where: { category: category as never, isPublished: true } })).toBe(count);
    }
  });

  it("a clinic shown no placeholders sees a placeholder-only category as empty", async () => {
    // A category holding only this placeholder (as far as this test can see):
    // with placeholders excluded, the placeholder itself never appears.
    const sample = await makeVideo({ isPlaceholder: true, category: "SHOULDER" });
    const ids = (videos: { id: string }[]) => videos.map((v) => v.id);
    expect(ids(await listPublishedVideosByCategory("SHOULDER", { includePlaceholders: true }))).toContain(sample.id);
    expect(ids(await listPublishedVideosByCategory("SHOULDER", { includePlaceholders: false }))).not.toContain(sample.id);
  });
});

describe("unpublishing a video", () => {
  it("stops the links already sent: the share reports the video unpublished and a view is not counted", async () => {
    const video = await makeVideo({ isPublished: true, category: "HIP" });
    const clinicId = await makeClinic();
    const share = await createShare(clinicId, video.id);

    // Published: the patient page plays it and a view counts.
    await playAfterTick(share.code);
    expect((await getShareByCode(share.code))?.viewCount).toBe(1);

    // Unpublished on /pulse/videos: the same link now reads as not available, and a view does not count.
    await updateVideo(video.id, { ...input({ category: "HIP" }), title: video.title, isPublished: false });
    const takenDown = await getShareByCode(share.code);
    expect(takenDown?.video.isPublished).toBe(false);
    await playAfterTick(share.code);
    expect((await getShareByCode(share.code))?.viewCount).toBe(1);

    // Published again: the old link works again.
    await updateVideo(video.id, { ...input({ category: "HIP" }), title: video.title, isPublished: true });
    await playAfterTick(share.code);
    expect((await getShareByCode(share.code))?.viewCount).toBe(2);
  });
});

describe("what one clinic may use", () => {
  it("lists only the categories on the clinic's plan, and leaves out placeholders when the clinic is not shown them", async () => {
    const kneeFinished = await makeVideo({ category: "KNEE", isPlaceholder: false });
    const kneePlaceholder = await makeVideo({ category: "KNEE", isPlaceholder: true });
    const hipPlaceholder = await makeVideo({ category: "HIP", isPlaceholder: true });
    const unpublishedKnee = await makeVideo({ category: "KNEE", isPublished: false });
    const ids = (videos: { id: string }[]) => videos.map((v) => v.id);

    // Knee only, placeholders shown: both knee videos, nothing from hip, nothing unpublished.
    const kneeClinic = await accessOf(await makeClinic({ categories: ["KNEE"] }));
    const kneeList = ids(await listUsableVideos(kneeClinic));
    expect(kneeList).toContain(kneeFinished.id);
    expect(kneeList).toContain(kneePlaceholder.id);
    expect(kneeList).not.toContain(hipPlaceholder.id);
    expect(kneeList).not.toContain(unpublishedKnee.id);
    expect((await listUsableVideos(kneeClinic)).every((v) => v.category === "KNEE" && v.isPublished)).toBe(true);

    // Knee only, finished animations only: the placeholder drops out.
    const finishedOnly = await accessOf(await makeClinic({ categories: ["KNEE"], showPlaceholders: false }));
    const finishedList = ids(await listUsableVideos(finishedOnly));
    expect(finishedList).toContain(kneeFinished.id);
    expect(finishedList).not.toContain(kneePlaceholder.id);

    // The category page's list obeys the same rule, and is empty for a category off the plan.
    expect(ids(await listUsableVideosInCategory(kneeClinic, "KNEE"))).toContain(kneePlaceholder.id);
    expect(ids(await listUsableVideosInCategory(finishedOnly, "KNEE"))).not.toContain(kneePlaceholder.id);
    expect(await listUsableVideosInCategory(kneeClinic, "HIP")).toEqual([]);
  });

  it("lists nothing for a clinic with no plan, or one that is not open, without asking the database", async () => {
    const noPlan = await accessOf(await makeClinic({ categories: [] }));
    expect(await listUsableVideos(noPlan)).toEqual([]);
    expect(await listUsableVideosInCategory(noPlan, "KNEE")).toEqual([]);

    const paused = await accessOf(await makeClinic({ status: "PAUSED" }));
    expect(await listUsableVideos(paused)).toEqual([]);
    expect(await listUsableVideosInCategory(paused, "KNEE")).toEqual([]);
  });

  it("orders the picker by category as the library shows them, then by title", async () => {
    const clinic = await accessOf(await makeClinic({ categories: ["KNEE", "HIP", "SPINE"] }));
    const videos = await listUsableVideos(clinic);
    const order = ["SPINE", "KNEE", "HIP"];
    const positions = videos.map((v) => order.indexOf(v.category));
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});

/**
 * listHomeVideos() writes the access rule by hand in SQL, a copy of usableClause() (see the note on usableClause()).
 * These tests are what keeps the two copies in step: the clause is pinned to exactly the conditions the SQL copies,
 * and the SQL's answer is compared with the clause's own query and with the rule itself, for every kind of video.
 */
describe("the library home", () => {
  it("usableClause() is still exactly the three conditions listHomeVideos() copies in SQL", async () => {
    // If this fails, a condition was added to or changed in usableClause(): change listHomeVideos()'s SQL to match,
    // then update this test. The SQL is: "isPublished" AND category = ANY(plan) AND (showPlaceholders OR NOT "isPlaceholder").
    const access = await accessOf(await makeClinic());
    expect(usableClause({ ...access, showPlaceholders: true })).toEqual({ isPublished: true, category: { in: access.categories } });
    expect(usableClause({ ...access, showPlaceholders: false })).toEqual({ isPublished: true, category: { in: access.categories }, isPlaceholder: false });
  });

  it("agrees with the rule for every kind of video, filtering BEFORE the five are counted", async () => {
    const access = await accessOf(await makeClinic());
    // Per category, newest first: the three hidden kinds are the newest, so a query that counted the five before
    // filtering would give a short row. Spine is off this clinic's plan (Knee and Hip are on it).
    const kinds = [
      { isPublished: false, isPlaceholder: false },
      { isPublished: true, isPlaceholder: true },
      { isPublished: false, isPlaceholder: true },
      ...Array.from({ length: 6 }, () => ({ isPublished: true, isPlaceholder: false })),
    ];
    const made = new Map<string, { id: string; isPublished: boolean; isPlaceholder: boolean; category: string }[]>();
    for (const category of ["KNEE", "HIP", "SPINE"]) {
      const videos = [];
      for (const [i, kind] of kinds.entries()) {
        const video = await makeVideo({ category, ...kind });
        await prisma.video.update({ where: { id: video.id }, data: { createdAt: new Date(Date.UTC(2091, 0, 1, 0, 0, 59 - i)) } });
        videos.push({ id: video.id, category, ...kind });
      }
      made.set(category, videos);
    }

    for (const showPlaceholders of [false, true]) {
      const plan = { ...access, showPlaceholders };
      const rows = await listHomeVideos(plan);
      expect([...rows.keys()].sort()).toEqual(["HIP", "KNEE"]);
      for (const category of ["KNEE", "HIP"] as const) {
        const got = rows.get(category)!.map((v) => v.id);
        // The rule, asked about each video made here, newest first, then the first five it allows.
        const allowed = made.get(category)!.filter((v) => decideVideoAccess(plan, v).allowed).map((v) => v.id);
        expect(got).toEqual(allowed.slice(0, 5));
        // And the same five as the Prisma query built from usableClause().
        expect(got).toEqual((await listUsableVideosInCategory(plan, category, 5)).map((v) => v.id));
      }
    }
  });

  it("matches the individual top five in each category, filtering before the limit and breaking ties by id", async () => {
    const access = await accessOf(await makeClinic());
    for (const category of ["KNEE", "HIP", "SPINE"]) {
      const videos = await Promise.all(Array.from({ length: 8 }, (_, i) =>
        makeVideo({ category, isPlaceholder: i === 6, isPublished: i !== 7 })));
      await prisma.video.updateMany({
        where: { id: { in: videos.map((v) => v.id) } },
        data: { createdAt: new Date("2090-01-01") },
      });
    }
    for (const showPlaceholders of [false, true]) {
      const plan = { ...access, showPlaceholders };
      const rows = await listHomeVideos(plan);
      expect(rows.size).toBe(2);
      for (const category of plan.categories) {
        const expected = await listUsableVideosInCategory(plan, category, 5);
        expect(rows.get(category)?.map((v) => v.id)).toEqual(expected.map((v) => v.id));
        expect(rows.get(category)?.[0]).not.toHaveProperty("notes");
      }
    }
    expect((await listHomeVideos({ ...access, open: false })).size).toBe(0);
    expect((await listHomeVideos({ ...access, categories: [] })).size).toBe(0);
  });
});

describe("the library's watch page", () => {
  it("finds one video only when this clinic may use it, by the same rule as the lists", async () => {
    const knee = await makeVideo({ category: "KNEE", isPlaceholder: false });
    const kneePlaceholder = await makeVideo({ category: "KNEE", isPlaceholder: true });
    const hip = await makeVideo({ category: "HIP", isPlaceholder: false });
    const unpublished = await makeVideo({ category: "KNEE", isPublished: false });

    const kneeClinic = await accessOf(await makeClinic({ categories: ["KNEE"] }));
    expect((await getUsableVideo(kneeClinic, knee.id))?.id).toBe(knee.id);
    expect((await getUsableVideo(kneeClinic, kneePlaceholder.id))?.id).toBe(kneePlaceholder.id);
    // Off the plan, unpublished, unknown: nothing, the same for each.
    expect(await getUsableVideo(kneeClinic, hip.id)).toBeNull();
    expect(await getUsableVideo(kneeClinic, unpublished.id)).toBeNull();
    expect(await getUsableVideo(kneeClinic, "not-a-real-video-id")).toBeNull();

    // A clinic not shown placeholders, and one that is not open.
    const finishedOnly = await accessOf(await makeClinic({ categories: ["KNEE"], showPlaceholders: false }));
    expect(await getUsableVideo(finishedOnly, kneePlaceholder.id)).toBeNull();
    expect((await getUsableVideo(finishedOnly, knee.id))?.id).toBe(knee.id);
    const paused = await accessOf(await makeClinic({ categories: ["KNEE"], status: "PAUSED" }));
    expect(await getUsableVideo(paused, knee.id)).toBeNull();
  });

  it("lists more in the same category, without the one being watched, by the access rule and the limit", async () => {
    const watched = await makeVideo({ category: "KNEE", isPlaceholder: false });
    const other = await makeVideo({ category: "KNEE", isPlaceholder: false });
    const placeholder = await makeVideo({ category: "KNEE", isPlaceholder: true });
    const unpublished = await makeVideo({ category: "KNEE", isPublished: false });
    const hip = await makeVideo({ category: "HIP", isPlaceholder: false });
    const ids = (videos: { id: string }[]) => videos.map((v) => v.id);
    // Made one after the other, the two can share a creation time to the millisecond on a fast
    // database (the local copy), and then "newer" means nothing. So the placeholder is made one
    // second newer on purpose, for the "newest first" check below.
    await prisma.video.update({ where: { id: placeholder.id }, data: { createdAt: new Date(other.createdAt.getTime() + 1000) } });

    const clinic = await accessOf(await makeClinic({ categories: ["KNEE", "HIP"] }));
    const more = ids(await listMoreInCategory(clinic, "KNEE", watched.id, 500));
    expect(more).toContain(other.id);
    expect(more).toContain(placeholder.id);
    expect(more).not.toContain(watched.id);
    expect(more).not.toContain(unpublished.id);
    expect(more).not.toContain(hip.id);

    // Newest first: of the two made here, the later one comes first.
    expect(more.filter((id) => id === other.id || id === placeholder.id)).toEqual([placeholder.id, other.id]);

    expect(await listMoreInCategory(clinic, "KNEE", watched.id, 1)).toHaveLength(1);
    const finishedOnly = await accessOf(await makeClinic({ categories: ["KNEE"], showPlaceholders: false }));
    expect(ids(await listMoreInCategory(finishedOnly, "KNEE", watched.id, 500))).not.toContain(placeholder.id);
    // A category off the plan, and a clinic that is not open: nothing.
    expect(await listMoreInCategory(await accessOf(await makeClinic({ categories: ["HIP"] })), "KNEE", watched.id, 500)).toEqual([]);
    expect(await listMoreInCategory(await accessOf(await makeClinic({ status: "PAUSED" })), "KNEE", watched.id, 500)).toEqual([]);
  });
});

describe("countPublishedVideosByKind", () => {
  it("counts finished animations and placeholders separately, published only, and matches the database", async () => {
    const before = await countPublishedVideosByKind();
    const finished = await makeVideo({ category: "FOOT_ANKLE", isPlaceholder: false });
    const placeholder = await makeVideo({ category: "FOOT_ANKLE", isPlaceholder: true });
    await makeVideo({ category: "FOOT_ANKLE", isPlaceholder: false, isPublished: false });

    const after = await countPublishedVideosByKind();
    expect(after.FOOT_ANKLE?.real ?? 0).toBe((before.FOOT_ANKLE?.real ?? 0) + 1);
    expect(after.FOOT_ANKLE?.placeholder ?? 0).toBe((before.FOOT_ANKLE?.placeholder ?? 0) + 1);

    // Asked for one category, it answers for that one only.
    const one = await countPublishedVideosByKind("FOOT_ANKLE");
    expect(Object.keys(one)).toEqual(["FOOT_ANKLE"]);
    expect(one.FOOT_ANKLE).toEqual(after.FOOT_ANKLE);

    // Every number is a real count of published rows.
    for (const [category, counts] of Object.entries(after)) {
      expect(counts?.real).toBe(await prisma.video.count({ where: { category: category as never, isPublished: true, isPlaceholder: false } }));
      expect(counts?.placeholder).toBe(await prisma.video.count({ where: { category: category as never, isPublished: true, isPlaceholder: true } }));
    }
    expect([finished.id, placeholder.id]).toHaveLength(2);
  });
});

describe("the Mux fields and getVideoForPlayback", () => {
  it("stores a signed playback id and asset id, keeps the CDN address beside them, and hands a player only what it needs", async () => {
    const playbackId = `Vitest${randomBytes(6).toString("hex")}`;
    const video = await makeVideo({ muxPlaybackId: playbackId, muxAssetId: "AssetId00AbCdEf", isPublished: false });

    const facts = await getVideoForPlayback(video.id);
    expect(facts).toEqual({ id: video.id, videoUrl: "https://cdn.prod.website-files.com/test/vitest.mp4", muxPlaybackId: playbackId, durationSeconds: 110, isPublished: false });
    // Nothing a player has no business with: no notes, no asset id, no title.
    expect(facts).not.toHaveProperty("notes");
    expect(facts).not.toHaveProperty("muxAssetId");

    // Clearing the id goes back to the file, in place: same row, same id.
    await updateVideo(video.id, input({ title: video.title, muxPlaybackId: null, muxAssetId: null }));
    expect(await getVideoForPlayback(video.id)).toMatchObject({ id: video.id, muxPlaybackId: null });
    expect(await getVideoForPlayback("no-such-video")).toBeNull();
  });

  it("refuses a second video with the same playback id (the unique column), so one id is one video", async () => {
    const playbackId = `Vitest${randomBytes(6).toString("hex")}`;
    await makeVideo({ muxPlaybackId: playbackId });
    await expect(createVideo(input({ muxPlaybackId: playbackId }))).rejects.toMatchObject({ code: "P2002" });
  });
});

describe("the library search", () => {
  const ids = (videos: { id: string }[]) => videos.map((v) => v.id);

  it("finds a video by its title, ignoring capitals, and only within the clinic's plan", async () => {
    const word = `zq${tag()}`;
    const knee = await makeVideo({ category: "KNEE", title: `Vitest ${word} knee` });
    const hip = await makeVideo({ category: "HIP", title: `Vitest ${word} hip` });
    const hidden = await makeVideo({ category: "KNEE", title: `Vitest ${word} unpublished`, isPublished: false });
    const kneeOnly = await accessOf(await makeClinic({ categories: ["KNEE"] }));
    const found = ids(await searchUsableVideos(kneeOnly, word.toUpperCase(), 60));
    expect(found).toEqual([knee.id]);
    expect(found).not.toContain(hip.id);
    expect(found).not.toContain(hidden.id);
  });

  it("finds every video in a category by the category's name, but never a category off the plan", async () => {
    const list = await getCategoryList();
    const kneeName = labelOf(list, "KNEE");
    const hipName = labelOf(list, "HIP");
    // Titles that do not hold the category's name, sorted first so the limit cannot push them out.
    const knee = await makeVideo({ category: "KNEE", title: `!!! Vitest ${tag()}` });
    const hip = await makeVideo({ category: "HIP", title: `!!! Vitest ${tag()}` });
    const kneeOnly = await accessOf(await makeClinic({ categories: ["KNEE"] }));

    const byKnee = await searchUsableVideos(kneeOnly, kneeName.toLowerCase(), 60);
    expect(ids(byKnee)).toContain(knee.id);
    expect(byKnee.every((v) => v.category === "KNEE" && v.isPublished)).toBe(true);

    // The clinic does not have Hip: its name finds nothing from it.
    const byHip = await searchUsableVideos(kneeOnly, hipName, 60);
    expect(ids(byHip)).not.toContain(hip.id);
    expect(byHip.every((v) => v.category === "KNEE")).toBe(true);
  });

  it("stays bounded, reads % as itself, and finds nothing for a closed clinic or an empty search", async () => {
    const both = await accessOf(await makeClinic({ categories: ["KNEE", "HIP"] }));
    expect((await searchUsableVideos(both, "e", 3)).length).toBeLessThanOrEqual(3);
    expect(ids(await searchUsableVideos(both, `%${tag()}`, 60))).toEqual([]);
    expect(await searchUsableVideos(both, "", 60)).toEqual([]);
    const paused = await accessOf(await makeClinic({ status: "PAUSED" }));
    expect(await searchUsableVideos(paused, "knee", 60)).toEqual([]);
  });
});
