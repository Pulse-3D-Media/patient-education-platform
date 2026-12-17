import type { Prisma } from "@prisma/client";
import type { GuardedVideoValues } from "../video-form-guard";

/**
 * Lock one video's row for a save from /pulse/videos, and read what the save
 * needs to decide with, inside the save's own transaction: the guarded fields
 * (lib/video-form-guard.ts), and the Mux ids, the length and the chapters,
 * which a save keeps as they are when the staff member left their boxes alone.
 *
 * FOR UPDATE: a second save of the same video (a colleague's tab, a double
 * click) waits here until the first has committed, and then reads what the
 * first wrote. Without the lock both could read the same "before", and the
 * later write would quietly put back a value the earlier one had just
 * changed (lib/video-form-guard.ts says why that matters).
 *
 * Plain SQL, because Prisma's query builder cannot ask for a row lock. Its
 * own file so the race test can step into the gap after it
 * (lib/db/videos.race.test.ts). Null for an unknown id.
 */
export async function lockVideoForEdit(tx: Prisma.TransactionClient, videoId: string): Promise<LockedVideo | null> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Video" WHERE id = ${videoId} FOR UPDATE`;
  if (rows.length === 0) return null;
  return tx.video.findUnique({
    where: { id: videoId },
    select: {
      id: true,
      title: true,
      category: true,
      posterUrl: true,
      notes: true,
      isPublished: true,
      isPlaceholder: true,
      // What an upload finishing in the background writes (applyReadyUpload), and the chapters: read under the lock
      // too, so a save that keeps them keeps what the row holds NOW (audit, 2026-12-16, Codex H2).
      muxPlaybackId: true,
      muxAssetId: true,
      durationSeconds: true,
      chapters: true,
    },
  });
}

/** The row as a save from /pulse/videos decides with: the guarded fields, and the fields a save may keep as they are. */
export type LockedVideo = GuardedVideoValues & {
  id: string;
  muxPlaybackId: string | null;
  muxAssetId: string | null;
  durationSeconds: number | null;
  chapters: Prisma.JsonValue;
};
