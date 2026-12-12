import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedPlaylistUrl, signedThumbnailUrl } from "@/lib/mux";
import { libraryCards, toLibraryItems, watchItem } from "./items";

/**
 * The data a library card is made of, checked directly (not through the
 * page's HTML): a card carries a picture and nothing that plays.
 *
 *   - a video on Mux: its signed still, never its stream and never the old
 *     CDN address its row may still hold, and no playlist is even signed;
 *   - a video with a staff poster: that poster, and nothing signed;
 *   - a deployment where Mux cannot sign: no picture (the branded panel),
 *     and still never the CDN file;
 *   - a plain CDN file: its address as the frame to show, as designed;
 *   - the same Mux video on two rows of one page: its still signed once.
 *
 * Pure: no database. Mux's signing is real, with a key made here (never a
 * real one), and watched so the test can count what was signed.
 */

vi.mock("@/lib/mux", async (original) => {
  const actual = await original<typeof import("@/lib/mux")>();
  return { ...actual, signedPlaylistUrl: vi.fn(actual.signedPlaylistUrl), signedThumbnailUrl: vi.fn(actual.signedThumbnailUrl) };
});

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const MUX_ENV = {
  MUX_SIGNING_KEY_ID: "testkey0001",
  MUX_SIGNING_PRIVATE_KEY: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" }).toString()).toString("base64"),
};

const NOW = new Date("2026-12-12T12:00:00Z");
const CDN = "https://cdn.prod.website-files.com/vitest/old-knee.mp4";
const PLAYBACK_ID = "VitestCardsPlayback01";

/** A row as the library reads it. Mux with its old CDN address still on the row, unless told otherwise. */
function row(overrides: Partial<{ id: string; posterUrl: string | null; videoUrl: string | null; muxPlaybackId: string | null }> = {}) {
  return { id: "vid_1", title: "Total Knee Replacement", durationSeconds: 7200, isPlaceholder: false, posterUrl: null, videoUrl: CDN, muxPlaybackId: PLAYBACK_ID, ...overrides };
}

/** Who a Mux token is for: "v" a video (a playlist), "t" a still. */
function audienceOf(url: string): string {
  const token = new URL(url).searchParams.get("token")!;
  return (JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as { aud: string }).aud;
}

beforeEach(() => {
  Object.assign(process.env, MUX_ENV);
  vi.mocked(signedPlaylistUrl).mockClear();
  vi.mocked(signedThumbnailUrl).mockClear();
});

afterEach(() => {
  delete process.env.MUX_SIGNING_KEY_ID;
  delete process.env.MUX_SIGNING_PRIVATE_KEY;
});

describe("a library card's data", () => {
  it("a Mux video: a signed still only, never its stream or its old CDN address, and no playlist signed", () => {
    const [card] = toLibraryItems([row()], NOW);
    // Exactly these fields: nothing called source, src or anything else that could carry an address to play.
    expect(Object.keys(card!).sort()).toEqual(["durationSeconds", "frameUrl", "id", "isPlaceholder", "posterUrl", "title"]);
    expect(card!.frameUrl).toBeNull();
    expect(card!.posterUrl).toMatch(new RegExp(`^https://image\\.mux\\.com/${PLAYBACK_ID}/thumbnail\\.\\w+\\?token=`));
    expect(audienceOf(card!.posterUrl!)).toBe("t");
    const all = JSON.stringify(card);
    expect(all).not.toContain(CDN);
    expect(all).not.toContain("stream.mux.com");
    expect(all).not.toContain(".m3u8");
    expect(signedPlaylistUrl).not.toHaveBeenCalled();
    expect(signedThumbnailUrl).toHaveBeenCalledTimes(1);
  });

  it("a Mux video with a staff poster: the poster, and nothing signed at all", () => {
    const [card] = toLibraryItems([row({ posterUrl: "https://cdn.example.test/poster.jpg" })], NOW);
    expect(card).toMatchObject({ posterUrl: "https://cdn.example.test/poster.jpg", frameUrl: null });
    expect(JSON.stringify(card)).not.toContain(CDN);
    expect(signedPlaylistUrl).not.toHaveBeenCalled();
    expect(signedThumbnailUrl).not.toHaveBeenCalled();
  });

  it("a Mux video where Mux cannot sign: no picture (the branded panel), and still never the CDN file", () => {
    delete process.env.MUX_SIGNING_KEY_ID;
    delete process.env.MUX_SIGNING_PRIVATE_KEY;
    const [card] = toLibraryItems([row()], NOW);
    expect(card).toMatchObject({ posterUrl: null, frameUrl: null });
    expect(JSON.stringify(card)).not.toContain(CDN);
  });

  it("a plain CDN file with no poster: its address as the frame to show, by design, and nothing signed", () => {
    const [card] = toLibraryItems([row({ muxPlaybackId: null })], NOW);
    expect(card).toMatchObject({ posterUrl: null, frameUrl: CDN });
    expect(signedPlaylistUrl).not.toHaveBeenCalled();
    expect(signedThumbnailUrl).not.toHaveBeenCalled();
  });

  it("the same Mux video on two rows of one page has its still signed once, and the two cards share it", () => {
    const cards = libraryCards(NOW);
    const [favorite] = cards([row()]);
    const [inItsRow, other] = cards([row(), row({ id: "vid_2", muxPlaybackId: "VitestCardsPlayback02" })]);
    expect(inItsRow!.posterUrl).toBe(favorite!.posterUrl);
    expect(other!.posterUrl).not.toBe(favorite!.posterUrl);
    expect(signedThumbnailUrl).toHaveBeenCalledTimes(2);
    expect(signedPlaylistUrl).not.toHaveBeenCalled();
  });
});

describe("the watch page's one video", () => {
  it("carries the source it was handed, untouched, beside the plain card fields", () => {
    const source = { kind: "stream" as const, src: "https://stream.mux.com/x.m3u8?token=t", poster: "https://image.mux.com/x/thumbnail.webp?token=t", expiresAt: NOW.getTime() + 3_600_000 };
    const item = watchItem(row(), source);
    expect(item.source).toBe(source);
    expect(item).toMatchObject({ id: "vid_1", title: "Total Knee Replacement", posterUrl: null, frameUrl: null });
  });
});
