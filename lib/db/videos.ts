import type { Video } from "@prisma/client";
import type { Category } from "../categories";
import type { ClinicAccess, PublishedCounts } from "../access";
import type { CategoryDetails } from "../categories";
import { getCategoryList } from "./category-config";
import { CATEGORY_ROW_LIMIT, categoriesNamed } from "../library-rows";
import { checkChapters, readStoredChapters, type Chapter } from "../chapters";
import { hasPlayableSource } from "../video";
import { keepUnchangedFields, type GuardedVideoValues, type ShownVideoValues } from "../video-form-guard";
import { prisma } from "./client";
import { lockVideoForEdit } from "./video-lock";

/**
 * Queries for the Video table.
 *
 * Videos belong to Pulse 3D, not to a clinic, so these functions do not take a
 * clinicId (rule 1 only requires it for clinic-owned data such as shares).
 *
 * Everything here returns published videos only. Unpublished ones are Van's
 * staging area and must never reach a surgeon's screen.
 */

/**
 * Whether placeholder videos are wanted. A clinic whose showPlaceholders is
 * off (set by Pulse staff) sees only finished animations.
 */
export type VideoFilter = { includePlaceholders: boolean };

const ANY_VIDEO: VideoFilter = { includePlaceholders: true };

/** The extra where-clause that leaves placeholders out when they are not wanted. */
function placeholderClause(filter: VideoFilter) {
  return filter.includePlaceholders ? {} : { isPlaceholder: false };
}

/** The published videos in one category, newest first. */
export async function listPublishedVideosByCategory(category: Category, filter: VideoFilter = ANY_VIDEO) {
  return prisma.video.findMany({
    where: { category, isPublished: true, ...placeholderClause(filter) },
    orderBy: { createdAt: "desc" },
  });
}

/**
 * How many published videos each category has. Used by the library home so a
 * surgeon can see which categories have something in them before tapping.
 * Categories with nothing published are simply missing from the result.
 */
export async function countPublishedVideosByCategory(filter: VideoFilter = ANY_VIDEO) {
  const rows = await prisma.video.groupBy({
    by: ["category"],
    where: { isPublished: true, ...placeholderClause(filter) },
    _count: { _all: true },
  });

  const counts: Partial<Record<Category, number>> = {};
  for (const row of rows) {
    counts[row.category] = row._count._all;
  }
  return counts;
}

/**
 * How many published videos each category holds, split into finished
 * animations and placeholders. One query. The library needs both numbers
 * to tell "nothing is published here" (Coming soon) from "everything here
 * is a placeholder this clinic is not shown" (an honest empty state); the
 * rule that reads them is categoryState() in lib/access.ts. A category
 * with nothing published is missing from the result. Pass a category to
 * count just that one.
 */
export async function countPublishedVideosByKind(category?: Category): Promise<Partial<Record<Category, PublishedCounts>>> {
  const rows = await prisma.video.groupBy({
    by: ["category", "isPlaceholder"],
    where: { isPublished: true, ...(category ? { category } : {}) },
    _count: { _all: true },
  });

  const counts: Partial<Record<Category, PublishedCounts>> = {};
  for (const row of rows) {
    const entry = counts[row.category] ?? (counts[row.category] = { real: 0, placeholder: 0 });
    if (row.isPlaceholder) entry.placeholder += row._count._all;
    else entry.real += row._count._all;
  }
  return counts;
}

// ---------------------------------------------------------------------------
// What one clinic may use. The same rule createShare() applies when a link
// is made (lib/access.ts), applied here in the query itself: published, in
// a category on the clinic's plan, and a placeholder only while the clinic
// is shown placeholders. Filtering in the database, not after, is what
// keeps an off-plan video's address from ever leaving the server.
// ---------------------------------------------------------------------------

/**
 * The where-clause for "this clinic may use it". Callers have already checked the clinic is open and has categories.
 * Exported for lib/db/personal-videos.ts, which applies it to a person's favorites and plays through the relation.
 *
 * THIS RULE HAS ONE COPY IN PLAIN SQL: listHomeVideos() below writes the same three conditions by hand, because
 * Prisma cannot ask for "the newest five in each category" in one query. If a condition is added or changed here,
 * change listHomeVideos() the same way. lib/db/videos.test.ts fails until both agree: it checks this clause's
 * conditions are exactly the three the SQL copies, and that the two give the same videos.
 */
export function usableClause(access: ClinicAccess) {
  return {
    isPublished: true,
    category: { in: access.categories },
    ...placeholderClause({ includePlaceholders: access.showPlaceholders }),
  };
}

/** Just the fields a library card needs, before the server chooses its picture (app/library/items.ts). Never a video's notes. */
type CardRow = Pick<Video, "category" | "id" | "title" | "durationSeconds" | "isPlaceholder" | "posterUrl" | "videoUrl" | "muxPlaybackId">;

/**
 * The library home's category rows: for every category on the clinic's
 * plan, its newest CATEGORY_ROW_LIMIT (five) videos this clinic may use,
 * newest first, in ONE database query. Before, the home page asked once per
 * category. The result is a map from category to its videos; a category
 * with nothing to show is simply missing. Empty, without a query, when the
 * clinic is not open or has no categories.
 *
 * How the query works, in plain words:
 *   1. The inner part picks the videos this clinic may use (the same three
 *      conditions as usableClause() above: published, in a category on the
 *      plan, and not a placeholder unless the clinic is shown placeholders).
 *   2. Within each category it numbers them 1, 2, 3... newest first (ties
 *      broken by id, as on the category page), with Postgres's row_number().
 *   3. The outer part keeps numbers 1 to 5.
 * Filtering BEFORE numbering matters: numbering first would let a hidden
 * video take one of the five places and leave a row short.
 *
 * The three conditions are a hand-written copy of usableClause(); see the
 * note there. The values are passed as query parameters, never pasted into
 * the SQL text. Only the card fields are read, never a video's staff notes.
 */
export async function listHomeVideos(access: ClinicAccess) {
  const byCategory = new Map<Category, CardRow[]>();
  if (!access.open || !access.categories.length) return byCategory;

  const rows = await prisma.$queryRaw<CardRow[]>`
    SELECT category, id, title, "durationSeconds", "isPlaceholder", "posterUrl", "videoUrl", "muxPlaybackId"
    FROM (
      SELECT category, id, title, "durationSeconds", "isPlaceholder", "posterUrl", "videoUrl", "muxPlaybackId",
             row_number() OVER (PARTITION BY category ORDER BY "createdAt" DESC, id ASC) AS position
      FROM "Video"
      WHERE "isPublished" AND category = ANY(${access.categories}::text[])
        AND (${access.showPlaceholders} OR NOT "isPlaceholder")
    ) ranked
    WHERE position <= ${CATEGORY_ROW_LIMIT}
    ORDER BY category, position`;

  for (const video of rows) {
    const group = byCategory.get(video.category);
    if (group) group.push(video);
    else byCategory.set(video.category, [video]);
  }
  return byCategory;
}

/**
 * The videos in one category that this clinic may use, newest first, for
 * the category page. Empty, without a query, when the clinic is not open
 * or the category is not on its plan.
 */
export async function listUsableVideosInCategory(access: ClinicAccess, category: Category, limit?: number) {
  if (!access.open || !access.categories.includes(category)) return [];
  return prisma.video.findMany({
    where: { ...usableClause(access), category },
    // The id breaks a tie between videos added in the same instant, so a row of five is always the same five.
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    // The category page asks for all. A caller can also request a shorter list.
    ...(limit !== undefined ? { take: limit } : {}),
  });
}

/**
 * One video, for the library's watch page (/library/watch/<id>), but only
 * when this clinic may use it right now: the same rule as every list here,
 * in the query. Null for a video it may not use (off the plan, unpublished,
 * a hidden placeholder, unknown) and for a clinic that is not open, so the
 * page cannot tell those apart and shows the same not-found page for all.
 */
export async function getUsableVideo(access: ClinicAccess, videoId: string) {
  if (!access.open || access.categories.length === 0) return null;
  return prisma.video.findFirst({ where: { ...usableClause(access), id: videoId } });
}

/**
 * The watch page's "More in <category>" list: the other videos in the same
 * category this clinic may use, newest first like the category page, without
 * the one being watched, at most `limit`. Empty, without a query, when the
 * clinic is not open or the category is not on its plan.
 */
export async function listMoreInCategory(access: ClinicAccess, category: Category, exceptVideoId: string, limit: number) {
  if (!access.open || !access.categories.includes(category)) return [];
  return prisma.video.findMany({
    where: { ...usableClause(access), category, id: { not: exceptVideoId } },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: limit,
  });
}

/**
 * The search box in the library's top bar: the videos this clinic may use
 * whose title contains the words asked for, or whose category's name does
 * (searching "knee" finds every knee video), ignoring capitals, in the order
 * lib/categories lists the categories and then by title. Bounded by `limit`.
 * The same access rule as every other list, in the query, so a search never
 * finds a video off the plan, unpublished, or a hidden placeholder: a
 * category matched by name still has to be on the plan. Empty, without a
 * query, when the clinic is not open or has no categories.
 *
 * Nothing else is searched: a video has no description or other words of its
 * own, and its staff notes are never shown to a clinic.
 */
export async function searchUsableVideos(access: ClinicAccess, query: string, limit: number) {
  if (!access.open || access.categories.length === 0 || !query) return [];
  // The category list is cached for the request (the search page has already read it), so this costs no extra read.
  const list = await getCategoryList();
  const namedCategories = categoriesNamed(list, query);
  const videos = await prisma.video.findMany({
    where: {
      AND: [
        usableClause(access),
        {
          OR: [
            // Prisma hands `contains` to Postgres's LIKE as it is, where % and _ mean "anything"; escaped here so a search
            // for "%" finds a title with a % in it, not every title (the clinics search on /pulse does the same).
            { title: { contains: query.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" } },
            ...(namedCategories.length > 0 ? [{ category: { in: namedCategories } }] : []),
          ],
        },
      ],
    },
    orderBy: [{ title: "asc" }, { id: "asc" }],
    take: limit,
  });
  return sortByLibraryOrder(videos, list);
}

/**
 * Every video this clinic may use, across the categories on its plan, for
 * the procedure picker on /admin/links. Sorted by category in the order
 * lib/categories lists them, then by title. Empty, without a query, when
 * the clinic is not open or has no categories yet.
 */
export async function listUsableVideos(access: ClinicAccess) {
  if (!access.open || access.categories.length === 0) return [];
  const videos = await prisma.video.findMany({
    where: usableClause(access),
    orderBy: { title: "asc" },
  });
  return sortByLibraryOrder(videos, await getCategoryList());
}

/**
 * What a player needs to know about one video to be handed a source
 * (lib/playback-auth.ts): where its file lives, how long it runs, and
 * whether it is published. No clinic here. Null for an unknown id.
 *
 * No app code calls it since 2026-12-12: the library now reads its video
 * through the access rule (getUsableVideo()) and signs that same row
 * (playbackForLibraryRow()). Kept, like every field and function that looks
 * unused (rule 4); a caller must decide whether the clinic may play the
 * video before using it.
 */
export async function getVideoForPlayback(videoId: string) {
  return prisma.video.findUnique({
    where: { id: videoId },
    select: { id: true, videoUrl: true, muxPlaybackId: true, durationSeconds: true, isPublished: true },
  });
}

/**
 * Every published video across all categories, whichever clinic is asking.
 * Sorted by category in the order lib/categories lists them (the same order
 * as the library tiles and the drawer), then by title. The clinic-side
 * pages use listUsableVideos() instead, which also applies the clinic's
 * plan; this is the whole published catalogue.
 */
export async function listPublishedVideos() {
  const videos = await prisma.video.findMany({
    where: { isPublished: true },
    orderBy: { title: "asc" },
  });
  return sortByLibraryOrder(videos, await getCategoryList());
}

/**
 * Sort videos by category in the on-screen order (the place Pulse staff gave
 * each category on /pulse/videos), keeping the order they
 * arrived in within a category (the sort is stable). Done here rather than
 * in the database because Postgres keeps enum values in the order they
 * were added, so Complex Spine would land after Foot & Ankle instead of
 * next to Orthopedic Spine.
 */
function sortByLibraryOrder<T extends { category: Category }>(videos: T[], list: CategoryDetails[]): T[] {
  const position = new Map(list.map((c, index) => [c.value, index]));
  return videos.sort((a, b) => (position.get(a.category) ?? 99) - (position.get(b.category) ?? 99));
}

// ---------------------------------------------------------------------------
// The catalogue, as Pulse staff edit it on /pulse/videos. Staff only: every
// caller has already passed requirePulseStaff() in lib/pulse.ts. These see
// unpublished videos too, which nothing on the clinic side ever does.
// ---------------------------------------------------------------------------

/** How the Videos table on /pulse can be narrowed. */
export type PulseVideoFilter = {
  category?: Category;
  /** Published or not, placeholder or finished. Leave out for every video. */
  status?: "published" | "unpublished" | "placeholder" | "real";
};

/** The where-clause for one status choice. */
function statusClause(status: PulseVideoFilter["status"]) {
  switch (status) {
    case "published":
      return { isPublished: true };
    case "unpublished":
      return { isPublished: false };
    case "placeholder":
      return { isPlaceholder: true };
    case "real":
      return { isPlaceholder: false };
    default:
      return {};
  }
}

/**
 * Every video, published or not, for the Videos table on /pulse, each with
 * the number of share links pointing at it. Sorted the way the library
 * shows categories, then by title (see listPublishedVideos for why the sort
 * happens here and not in the database).
 */
export async function listVideosForPulse(filter: PulseVideoFilter = {}) {
  const videos = await prisma.video.findMany({
    where: { ...(filter.category ? { category: filter.category } : {}), ...statusClause(filter.status) },
    include: { _count: { select: { shares: true } } },
    orderBy: { title: "asc" },
  });
  return sortByLibraryOrder(videos, await getCategoryList());
}

/** One video with every field, plus how many share links point at it, or null for an unknown id. */
export async function getVideoForPulse(id: string) {
  return prisma.video.findUnique({
    where: { id },
    include: { _count: { select: { shares: true } } },
  });
}

/** Everything a staff member can set about a video. Callers check the values first (see saveVideoAction). */
export type VideoInput = {
  title: string;
  category: Category;
  /** The MP4 on the CDN, or null for a video that lives in Mux only (uploaded from the app, or about to be). */
  videoUrl: string | null;
  durationSeconds: number | null;
  posterUrl: string | null;
  isPlaceholder: boolean;
  isPublished: boolean;
  notes: string | null;
  /** The signed Mux playback id once the video has moved to Mux, checked with Mux before it gets here (see saveVideoAction). Null plays the file at videoUrl. */
  muxPlaybackId: string | null;
  /** The Mux asset the id belongs to, as a note for staff. */
  muxAssetId: string | null;
  /** The video's chapters for the library watch page, checked by lib/chapters.ts and sorted by time. Left out, the row's chapters are not touched; empty clears them. */
  chapters?: Chapter[];
};

/** Add a video to the catalogue. Returns the new row. */
export async function createVideo(input: VideoInput) {
  return prisma.video.create({ data: input });
}

/**
 * Change a video in place. The row keeps its id, so every share link and QR
 * code already pointing at it keeps working and simply plays whatever the
 * row now says. Swapping a placeholder for the finished animation is this
 * function with the new address and isPlaceholder false. Throws if the id
 * is unknown.
 */
export async function updateVideo(id: string, input: VideoInput) {
  return prisma.video.update({ where: { id }, data: input });
}

/** A save from the video form that cannot be made as the row now stands. The message is a plain sentence for the staff member. */
export class VideoSaveRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VideoSaveRefusedError";
  }
}

/** The guarded fields of a VideoInput (see lib/video-form-guard.ts). */
function guardedPart(input: VideoInput): GuardedVideoValues {
  return {
    title: input.title,
    category: input.category,
    posterUrl: input.posterUrl,
    notes: input.notes,
    isPublished: input.isPublished,
    isPlaceholder: input.isPlaceholder,
  };
}

/**
 * Save the video form from /pulse/videos/<id>, keeping a colleague's save
 * that this form did not see. One transaction:
 *
 *   1. lock the row (lockVideoForEdit), so a second save waits for this one;
 *   2. for each guarded field (title, category, poster, notes, Published,
 *      Placeholder), keep the row's current value when the staff member left
 *      it as their form showed it, and take theirs when they changed it
 *      (keepUnchangedFields in lib/video-form-guard.ts);
 *   3. refuse, writing nothing, a result that would be published with
 *      nothing to play (possible only when a colleague published it while
 *      this form cleared its file);
 *   4. write.
 *
 * Answers what Published was before and after, so the action can record a
 * publish or an unpublish under the staff member's name. Null for an
 * unknown id.
 */
export async function updateVideoKeepingOthers(
  id: string,
  input: VideoInput,
  shown: ShownVideoValues,
  keep: KeepAsItIs = {},
): Promise<{ before: { isPublished: boolean }; after: { id: string; title: string; isPublished: boolean } } | null> {
  return prisma.$transaction(async (tx) => {
    const current = await lockVideoForEdit(tx, id);
    if (!current) return null;
    const data: VideoInput = { ...input, ...keepUnchangedFields(guardedPart(input), shown, current) };
    // The boxes the staff member left alone take the row's values as they are NOW, read under the lock. The action
    // decided which boxes were left alone, but read the row before this transaction; an upload that finished in
    // between (applyReadyUpload) would otherwise be undone by a save that only fixed the title, and every link to the
    // video would play the old file again (audit, 2026-12-16, Codex H2).
    if (keep.muxPlaybackId) data.muxPlaybackId = current.muxPlaybackId;
    if (keep.muxAssetId) data.muxAssetId = current.muxAssetId;
    if (keep.durationSeconds && current.durationSeconds !== null) data.durationSeconds = current.durationSeconds;
    if (keep.chapters) data.chapters = readStoredChapters(current.chapters);
    // The chapters being saved, kept or typed, are checked against the length being saved, which is only final now:
    // a colleague may have changed the length after the action checked the typed chapters against the length it read,
    // and a chapter past the end would be saved and then block every later save of the video (Codex review, #171).
    if (data.chapters !== undefined) {
      const checked = checkChapters(data.chapters, data.durationSeconds);
      if ("error" in checked) throw new VideoSaveRefusedError(`${checked.error} The video's length may have been changed while your page was open: reload the page and look again.`);
      data.chapters = checked.chapters;
    }
    if (data.isPublished && !hasPlayableSource(data)) {
      throw new VideoSaveRefusedError("This video was published by someone else while your page was open, and this save would leave it with no file. Reload the page and look again.");
    }
    const after = await tx.video.update({ where: { id }, data, select: { id: true, title: true, isPublished: true } });
    return { before: { isPublished: current.isPublished }, after };
  });
}

/**
 * Which of the boxes an upload or another save may change behind a page (the Mux playback id and asset id, the
 * length, the chapters) the staff member left as their page showed them. Each one marked here is saved as the row
 * holds it at the moment of the save, under the row lock (updateVideoKeepingOthers).
 */
export type KeepAsItIs = { muxPlaybackId?: boolean; muxAssetId?: boolean; durationSeconds?: boolean; chapters?: boolean };

/**
 * How many links to this video work right now: not run out (expiresAt still
 * ahead) and the video published. A paused link has run out, so it is not
 * counted; nor is a finished one. One COUNT in the database, never a list
 * and never a code. Shown before a staff member unpublishes the video,
 * because unpublishing stops every one of them at once.
 */
export async function countWorkingLinksForVideo(videoId: string, now: Date = new Date()): Promise<number> {
  return prisma.share.count({ where: { videoId, expiresAt: { gt: now }, video: { isPublished: true } } });
}

// ---------------------------------------------------------------------------
// An upload to Mux in flight for a video (lib/mux-uploads.ts is the flow;
// lib/mux-upload.ts explains the two columns). The one rule of every write
// below: it names the upload it is about, so a write for an upload the row
// has since stopped waiting for changes nothing. `updateMany` with the
// upload id in its WHERE is how that is said; it answers how many rows it
// changed, which is one or none. Staff only, through the flow.
// ---------------------------------------------------------------------------

/** What the flow needs to know about a video's upload, or null for an unknown id. */
export async function getVideoUpload(videoId: string) {
  return prisma.video.findUnique({
    where: { id: videoId },
    select: { id: true, title: true, muxUploadId: true, muxUploadState: true, muxPlaybackId: true, videoUrl: true },
  });
}

/** The video waiting for this upload, or null when no row is (the upload was replaced, or was never this app's). */
export async function findVideoIdByUploadId(uploadId: string): Promise<string | null> {
  const row = await prisma.video.findUnique({ where: { muxUploadId: uploadId }, select: { id: true } });
  return row?.id ?? null;
}

/**
 * The row now waits for this upload, at "waiting". Answers what it was
 * waiting for before, so the flow can cancel a replaced upload at Mux. One
 * transaction, so two staff members starting an upload at once each learn
 * the other's id and the row ends waiting for exactly one.
 */
export async function markUploadStarted(videoId: string, uploadId: string): Promise<{ muxUploadId: string | null }> {
  return prisma.$transaction(async (tx) => {
    const before = await tx.video.findUniqueOrThrow({ where: { id: videoId }, select: { muxUploadId: true } });
    await tx.video.update({ where: { id: videoId }, data: { muxUploadId: uploadId, muxUploadState: "waiting" } });
    return before;
  });
}

/** Record where the upload stands, if the row still waits for it. */
export async function setUploadState(videoId: string, uploadId: string, state: "waiting" | "preparing"): Promise<boolean> {
  const result = await prisma.video.updateMany({ where: { id: videoId, muxUploadId: uploadId }, data: { muxUploadState: state } });
  return result.count === 1;
}

/**
 * The upload is over without a new file: cancelled (nothing to report) or
 * failed (the word stays on the row until it is dismissed). The playback
 * columns are not touched: the video is exactly as it was.
 */
export async function clearUpload(videoId: string, uploadId: string, state: "failed" | null): Promise<boolean> {
  const result = await prisma.video.updateMany({ where: { id: videoId, muxUploadId: uploadId }, data: { muxUploadId: null, muxUploadState: state } });
  return result.count === 1;
}

/**
 * The new file is ready: put its signed playback id and asset id on the
 * row, and the upload is over. The one write that changes what plays, and
 * only if the row still waits for this upload. The video's length is filled
 * in from the asset when the row has none; a length a staff member typed is
 * kept. Answers false when nothing was written (a newer upload replaced
 * this one).
 */
export async function applyReadyUpload(videoId: string, uploadId: string, asset: { playbackId: string; assetId: string; durationSeconds: number | null }): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const row = await tx.video.findUnique({ where: { id: videoId, muxUploadId: uploadId }, select: { durationSeconds: true } });
    if (!row) return false;
    const result = await tx.video.updateMany({
      where: { id: videoId, muxUploadId: uploadId },
      data: {
        muxPlaybackId: asset.playbackId,
        muxAssetId: asset.assetId,
        muxUploadId: null,
        muxUploadState: null,
        ...(row.durationSeconds === null && asset.durationSeconds !== null ? { durationSeconds: asset.durationSeconds } : {}),
      },
    });
    return result.count === 1;
  });
}

/** Take the "failed" word off a row. Nothing else is touched, and a row waiting for an upload is left alone. */
export async function dismissUploadFailure(videoId: string): Promise<void> {
  await prisma.video.updateMany({ where: { id: videoId, muxUploadState: "failed", muxUploadId: null }, data: { muxUploadState: null } });
}
