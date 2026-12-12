import "server-only";
import type { Video } from "@prisma/client";
import { libraryPicture, type PlayableVideo } from "@/lib/playback-auth";
import type { PlaybackSource } from "@/lib/playback-source";
import type { LibraryItem, WatchItem } from "./library-item";

/**
 * Turn videos the clinic may use into what the library's cards and its
 * player get. Server only.
 *
 * Every caller has just listed the videos through the access rule
 * (lib/db/videos.ts, lib/db/personal-videos.ts), so each one here is a
 * video this clinic may use.
 *
 * A card gets a picture and nothing that plays (libraryPicture() in
 * lib/playback-auth.ts): the staff poster, a Mux video's signed still, or,
 * for a plain CDN file, the file's address for its first frame. Only the
 * watch page gets something to play (watchItem() below), made just for that
 * page after the plan was asked about that very row.
 */

/** The fields a card is made from. The full Video row fits, and so does the narrower row the library home reads. */
type CardVideo = PlayableVideo & Pick<Video, "id" | "title" | "posterUrl" | "isPlaceholder">;

/** The plain words and numbers every card shows: no address of any kind. */
function details(video: CardVideo) {
  return { id: video.id, title: video.title, durationSeconds: video.durationSeconds, isPlaceholder: video.isPlaceholder };
}

/**
 * Makes cards for one page. Call it once per page, then use what it hands
 * back for every row on that page:
 *
 *   const cards = libraryCards();
 *   cards(favorites);  cards(mostWatched);  cards(kneeRow);
 *
 * Why it hands back a function: the same video often appears in more than
 * one row on the home page (a favorite that is also in its category's row).
 * The function remembers the signed Mux still it made for a video and gives
 * the same one to its other cards, so a page signs each video's still once,
 * not once per card. The memory lasts as long as that one page's render and
 * is never shared between pages or people.
 */
export function libraryCards(now = new Date()) {
  // Mux playback id -> the picture already made for it on this page.
  const pictures = new Map<string, ReturnType<typeof libraryPicture>>();
  return (videos: CardVideo[]): LibraryItem[] => videos.map((video) => {
    // Only a Mux video without a staff poster needs signing, so only those are remembered.
    const key = video.posterUrl ? null : video.muxPlaybackId;
    let picture = key ? pictures.get(key) : undefined;
    if (!picture) {
      picture = libraryPicture(video, now);
      if (key) pictures.set(key, picture);
    }
    return { ...details(video), ...picture };
  });
}

/** Cards for a page with a single list (a category page, search, "More in"). */
export function toLibraryItems(videos: CardVideo[], now = new Date()) {
  return libraryCards(now)(videos);
}

/**
 * The one video the watch page plays. `source` is what playbackForLibraryRow()
 * made for this row after asking the plan, and it already carries the
 * player's signed still for a Mux video, so the page signs nothing twice.
 * The card picture fields stay empty here: the player shows its own still.
 */
export function watchItem(video: CardVideo, source: PlaybackSource): WatchItem {
  return { ...details(video), posterUrl: video.posterUrl, frameUrl: null, source };
}
