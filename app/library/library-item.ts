import type { PlaybackSource } from "@/lib/playback-source";

/**
 * One video as a library card gets it: only plain data, made on the server
 * (app/library/items.ts) for a video the clinic may use. Safe for the
 * browser. A card carries a picture and nothing that plays: a video on Mux
 * is never given its stream or its old CDN address here.
 */
export type LibraryItem = {
  id: string;
  title: string;
  /** The picture: the staff poster, or a Mux video's signed still. Null means use frameUrl, or the branded panel. */
  posterUrl: string | null;
  /** Only for a plain CDN file with no poster: its address, loaded lazily to show its frame at one second. Null otherwise. */
  frameUrl: string | null;
  durationSeconds: number | null;
  isPlaceholder: boolean;
};

/**
 * The one video on the watch page: a card's data plus what to play, made on
 * the server for this clinic after the plan was asked about this row
 * (lib/playback-auth.ts): a plain file, or a signed Mux stream.
 */
export type WatchItem = LibraryItem & { source: PlaybackSource };
