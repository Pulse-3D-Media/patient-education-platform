import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { PLACEHOLDER_BADGE } from "@/components/ui/styles";
import { labelOf } from "@/lib/categories";
import { getCategoryList } from "@/lib/db/category-config";
import { readStoredChapters } from "@/lib/chapters";
import { getVideoForPulse } from "@/lib/db/videos";
import { muxUploadsAreConfigured } from "@/lib/mux";
import { captionStateWithoutMux, readCaptionState } from "@/lib/mux-captions";
import { parseUploadState } from "@/lib/mux-upload";
import { requirePulseStaff } from "@/lib/pulse";
import { describeVideoSource } from "@/lib/video";
import { formatDate } from "../../ui";
import { CaptionsCard } from "../CaptionsCard";
import { MuxUploader } from "../MuxUploader";
import { VideoForm } from "../VideoForm";

/**
 * One video: the edit form, with what the row says today above it. Saving
 * changes the row in place, so the links already sent keep working.
 *
 * Staff only. Rendered fresh on every request so a save is seen at once.
 */
export const dynamic = "force-dynamic";

/**
 * The Captions card once Mux has answered (or has not, within a few seconds: then it says it could not check just now,
 * with Check again). Rendered inside a Suspense boundary, so the page around it is already on screen meanwhile.
 */
async function CaptionsFromMux({ video }: { video: { id: string; muxPlaybackId: string | null; muxAssetId: string | null } }) {
  return <CaptionsCard videoId={video.id} state={await readCaptionState(video)} />;
}

export default async function PulseVideoPage({ params, searchParams }: PageProps<"/pulse/videos/[id]">) {
  await requirePulseStaff();

  const { id } = await params;
  const video = await getVideoForPulse(id);
  if (!video) notFound();

  // The add form sends the staff member here with ?added=1 once the row exists.
  const justAdded = (await searchParams).added === "1";
  const list = await getCategoryList();
  const category = labelOf(list, video.category);
  // Where its captions stand, when the row alone says (a CDN video, no asset id, Mux not set up here). Otherwise Mux is
  // asked below, streamed in after the rest of the page, so a slow Mux never holds the page up.
  const captionsFromRow = captionStateWithoutMux(video);

  return (
    <main className="px-5 py-6 sm:px-8">
      <div className="mx-auto max-w-3xl">
        <header className="mb-6">
          <p className="text-sm text-ink-muted">
            <Link href="/pulse/videos" className="hover:text-white">
              Videos
            </Link>
            <span className="mx-2">/</span>
            <span className="text-[#bfbfbf]">{video.title}</span>
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold sm:text-3xl">{video.title}</h1>
            {video.isPlaceholder && <span className={PLACEHOLDER_BADGE}>Placeholder</span>}
            {!video.isPublished && (
              <span className="rounded-md bg-white/10 px-2 py-0.5 text-[13px] font-medium uppercase tracking-wide text-[#bfbfbf]">
                Not published
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-ink-muted">
            {category} · {describeVideoSource(video)} · {video._count.shares} {video._count.shares === 1 ? "link" : "links"} · Added{" "}
            {formatDate(video.createdAt)}
          </p>
        </header>

        {justAdded && (
          <p role="status" className="mb-5 rounded-xl border border-[#2a829b]/50 bg-[#2a829b]/15 px-4 py-3 text-[15px] text-white">
            Added. {video.isPublished ? "It is in the library now." : "It stays out of the library until it is published."}
          </p>
        )}

        {/* Uploading a new file to Mux: where the file lives, an upload in flight, and the control. The form below is untouched by an upload until Mux says the asset is ready. */}
        <div className="mb-5">
          <MuxUploader
            videoId={video.id}
            configured={muxUploadsAreConfigured()}
            uploadState={parseUploadState(video.muxUploadState)}
            inFlight={video.muxUploadId !== null}
            source={describeVideoSource(video)}
          />
        </div>

        {/* Captions: where they stand at Mux, Add captions, and the text for a Pulse staff member to read through. */}
        <div className="mb-5">
          {captionsFromRow ? (
            <CaptionsCard videoId={video.id} state={captionsFromRow} />
          ) : (
            <Suspense fallback={<CaptionsCard videoId={video.id} state={{ kind: "checking" }} />}>
              <CaptionsFromMux video={video} />
            </Suspense>
          )}
        </div>

        <div className="rounded-2xl border border-white/10 bg-[#0d1113] p-5 sm:p-6">
          <VideoForm
            categories={list.map((c) => ({ value: c.value, label: c.label }))}
            video={{
              id: video.id,
              title: video.title,
              category: video.category,
              videoUrl: video.videoUrl,
              durationSeconds: video.durationSeconds,
              posterUrl: video.posterUrl,
              isPlaceholder: video.isPlaceholder,
              isPublished: video.isPublished,
              notes: video.notes,
              muxPlaybackId: video.muxPlaybackId,
              muxAssetId: video.muxAssetId,
              chapters: readStoredChapters(video.chapters),
              shareCount: video._count.shares,
            }}
          />
        </div>
      </div>
    </main>
  );
}

/** The browser tab's name for this page; the layout's template adds " · Pulse 3D". */
export const metadata: Metadata = { title: "Video" };
