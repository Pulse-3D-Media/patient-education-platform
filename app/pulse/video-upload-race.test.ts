import { auth, clerkClient } from "@clerk/nextjs/server";
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { chaptersKey } from "@/lib/chapters";
import { applyReadyUpload, getVideoForPulse, markUploadStarted } from "@/lib/db/videos";
import { prisma } from "@/lib/db/client";
import { shownBoxesFor, type GuardedVideoValues } from "@/lib/video-form-guard";
import { saveVideoAction } from "./actions";

/**
 * A title edit saved while a replacement upload finishes (audit, 2026-12-16,
 * Codex H2). The video form's save reads the row first (to know which boxes
 * the staff member left alone), then saves under a row lock. If the
 * replacement upload's new file landed in between, the save used to write
 * the OLD playback id, asset id, length and chapters back from that first
 * read: the title was fixed, and every patient link played the old video
 * again. Now the boxes left alone take the row's values under the lock.
 *
 * The gap is forced: the action's first read (getVideoForPulse) is wrapped
 * for one call, and the upload is applied the moment it has answered.
 * Clerk is a stand-in that says "Pulse staff"; Mux is never asked (the
 * playback id box was left as shown). The database is real.
 */

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(), clerkClient: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/mux", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mux")>();
  return { ...actual, checkPlaybackId: vi.fn(async () => ({ ok: false, message: "Mux should not be asked in this test." })) };
});
vi.mock("@/lib/db/videos", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/videos")>();
  return { ...actual, getVideoForPulse: vi.fn(actual.getVideoForPulse) };
});

const createdVideoIds: string[] = [];
const hex = () => randomBytes(6).toString("hex");

afterAll(async () => {
  await prisma.video.deleteMany({ where: { id: { in: createdVideoIds } } });
  await prisma.$disconnect();
});

function signInAsStaff() {
  vi.mocked(auth).mockResolvedValue({ userId: "user_staff" } as never);
  vi.mocked(clerkClient).mockResolvedValue({
    users: { getUser: async () => ({ publicMetadata: { pulseStaff: true }, firstName: "Evan", lastName: "Miller", emailAddresses: [] }) },
  } as never);
}

describe("a title edit saved while a replacement upload finishes", () => {
  it("saves the new title AND keeps the new file: the upload is not undone", async () => {
    signInAsStaff();
    const [oldPlayback, newPlayback] = [`VitestOld${hex()}`, `VitestNew${hex()}`];
    const video = await prisma.video.create({
      data: {
        title: `Vitest upload race ${hex()}`,
        category: "KNEE",
        videoUrl: null,
        muxPlaybackId: oldPlayback,
        muxAssetId: "AssetOld000000",
        durationSeconds: 120,
        chapters: [{ startSeconds: 0, title: "Old start" }],
        isPublished: true,
      },
    });
    createdVideoIds.push(video.id);
    // A replacement upload is under way for it.
    const uploadId = `VitestUpload${hex()}`;
    await markUploadStarted(video.id, uploadId);

    // The staff member's page, drawn before the upload finished, with only the title changed.
    const shown = shownBoxesFor(video as unknown as GuardedVideoValues);
    const fields: Record<string, string> = {
      ...shown,
      id: video.id,
      title: `${video.title} (fixed)`,
      category: video.category,
      videoUrl: "",
      durationSeconds: "2:00",
      shownDurationSeconds: "2:00",
      posterUrl: "",
      notes: "",
      isPublished: "on",
      muxPlaybackId: oldPlayback,
      shownMuxPlaybackId: oldPlayback,
      muxAssetId: "AssetOld000000",
      shownMuxAssetId: "AssetOld000000",
      chapterStart: "0:00",
      chapterTitle: "Old start",
      shownChapters: chaptersKey([{ startSeconds: 0, title: "Old start" }]),
    };
    const data = new FormData();
    for (const [name, value] of Object.entries(fields)) data.append(name, value);

    // The upload finishes the moment the action has read the row, before its locked save.
    vi.mocked(getVideoForPulse).mockImplementationOnce(async (id) => {
      const actual = await vi.importActual<typeof import("@/lib/db/videos")>("@/lib/db/videos");
      const before = await actual.getVideoForPulse(id);
      expect(await applyReadyUpload(video.id, uploadId, { playbackId: newPlayback, assetId: "AssetNew000000", durationSeconds: 95 })).toBe(true);
      await prisma.video.update({ where: { id: video.id }, data: { durationSeconds: 95, chapters: [{ startSeconds: 0, title: "New start" }] } });
      return before;
    });

    expect(await saveVideoAction(null, data)).toMatchObject({ ok: expect.any(String) });
    expect(await prisma.video.findUniqueOrThrow({ where: { id: video.id } })).toMatchObject({
      title: `${video.title} (fixed)`,
      muxPlaybackId: newPlayback,
      muxAssetId: "AssetNew000000",
      durationSeconds: 95,
      chapters: [{ startSeconds: 0, title: "New start" }],
      isPublished: true,
    });
  });

  /**
   * Codex review of #171: a chapter typed on the page was checked against the
   * length the action read, but the length saved is the one under the lock.
   * A colleague shortening the video in between let a chapter past the new
   * end be saved, and that chapter then blocked every later save.
   */
  function editedChaptersForm(video: { id: string; title: string; category: string }, playback: string): FormData {
    const shown = shownBoxesFor(video as unknown as GuardedVideoValues);
    const fields: [string, string][] = [
      ...Object.entries(shown),
      ["id", video.id],
      ["title", video.title],
      ["category", video.category],
      ["videoUrl", ""],
      ["durationSeconds", "2:00"],
      ["shownDurationSeconds", "2:00"],
      ["posterUrl", ""],
      ["notes", ""],
      ["isPublished", "on"],
      ["muxPlaybackId", playback],
      ["shownMuxPlaybackId", playback],
      ["muxAssetId", ""],
      ["shownMuxAssetId", ""],
      // The staff member adds a chapter at 1:30, which fits the 2:00 their page showed.
      ["chapterStart", "0:00"],
      ["chapterTitle", "Start"],
      ["chapterStart", "1:30"],
      ["chapterTitle", "Later"],
      ["shownChapters", chaptersKey([{ startSeconds: 0, title: "Start" }])],
    ];
    const data = new FormData();
    for (const [name, value] of fields) data.append(name, value);
    return data;
  }

  async function makeTwoMinuteVideo() {
    const playback = `VitestLen${hex()}`;
    const video = await prisma.video.create({
      data: {
        title: `Vitest chapter length ${hex()}`,
        category: "KNEE",
        videoUrl: null,
        muxPlaybackId: playback,
        durationSeconds: 120,
        chapters: [{ startSeconds: 0, title: "Start" }],
        isPublished: true,
      },
    });
    createdVideoIds.push(video.id);
    return { video, playback };
  }

  it("refuses a typed chapter past the end when a colleague shortens the video before the save", async () => {
    signInAsStaff();
    const { video, playback } = await makeTwoMinuteVideo();

    // A colleague shortens the video to 1:00 the moment the action has read the row.
    vi.mocked(getVideoForPulse).mockImplementationOnce(async (id) => {
      const actual = await vi.importActual<typeof import("@/lib/db/videos")>("@/lib/db/videos");
      const before = await actual.getVideoForPulse(id);
      await prisma.video.update({ where: { id: video.id }, data: { durationSeconds: 60 } });
      return before;
    });

    const result = await saveVideoAction(null, editedChaptersForm(video, playback));
    expect(result).toMatchObject({ error: expect.stringContaining("starts after the video ends") });
    // Nothing written: the colleague's length stays, and no chapter past it was saved.
    expect(await prisma.video.findUniqueOrThrow({ where: { id: video.id } })).toMatchObject({
      durationSeconds: 60,
      chapters: [{ startSeconds: 0, title: "Start" }],
    });
  });

  it("control: with no colleague in between, the same typed chapter is saved", async () => {
    signInAsStaff();
    const { video, playback } = await makeTwoMinuteVideo();
    expect(await saveVideoAction(null, editedChaptersForm(video, playback))).toMatchObject({ ok: expect.any(String) });
    expect(await prisma.video.findUniqueOrThrow({ where: { id: video.id } })).toMatchObject({
      durationSeconds: 120,
      chapters: [
        { startSeconds: 0, title: "Start" },
        { startSeconds: 90, title: "Later" },
      ],
    });
  });
});
