import { auth, clerkClient } from "@clerk/nextjs/server";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { isValidElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CATEGORY_DEFAULTS as CATEGORIES } from "@/lib/categories";
import { prisma } from "@/lib/db/client";
import { setFavorite } from "@/lib/db/personal-videos";
import { watchPageHref } from "@/lib/library-rows";
import CategoryPage from "../../[category]/page";
import WatchPage from "./page";
import { CategoryAvatar, WatchView } from "./WatchView";

/**
 * The watch page (/library/watch/<videoId>) rendered on the server the way
 * a request renders it, with Clerk replaced by a stand-in and the database
 * real. What this proves: a video the clinic may use opens with nothing
 * playing (no autoplay, one Play button), with its title, the channel line
 * to its category, Favorite, and Send and Show QR only for someone holding
 * a seat, and "More in <category>" holding only what this clinic may use;
 * and every other video id (off the plan, unpublished, a hidden placeholder,
 * made up, junk) is the not-found page with nothing playable sent.
 *
 * That nothing plays until Play is tapped, the layout at each width, the
 * back arrow and the QR panel are browser checks (screenshots in the pull
 * request).
 */

vi.mock("@clerk/nextjs/server", () => ({
  auth: Object.assign(vi.fn(), { protect: vi.fn() }),
  clerkClient: vi.fn(),
}));

vi.mock("@clerk/nextjs", () => ({
  UserButton: () => <span />,
  SignOutButton: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/library/watch/x",
  useRouter: () => ({ back: () => {}, push: () => {} }),
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  notFound: () => {
    throw new Error("notFound");
  },
}));

/** Pretend Clerk says this person is in this organization, as a member. */
function signInAs(orgId: string, orgName: string, userId = "user_vitestwatch") {
  vi.mocked(auth).mockResolvedValue({ userId, orgId, has: () => false } as never);
  vi.mocked(auth.protect).mockResolvedValue(undefined as never);
  vi.mocked(clerkClient).mockResolvedValue({
    organizations: {
      getOrganizationMembershipList: async () => ({
        data: [{ organization: { name: orgName, hasImage: false, imageUrl: "" }, publicMetadata: {}, role: "org:member", publicUserData: { firstName: "Jane", lastName: "Smith" } }],
      }),
    },
  } as never);
}

/** A Mux signing key made here for the tests that need Mux to sign (never a real one). */
const MUX_ENV = {
  MUX_SIGNING_KEY_ID: "testkey0001",
  MUX_SIGNING_PRIVATE_KEY: Buffer.from(
    generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  ).toString("base64"),
};

const tag = randomBytes(4).toString("hex");
const fakeOrg = () => `org_test_${randomBytes(8).toString("hex")}`;
const orgKnee = fakeOrg();
const orgFinishedOnly = fakeOrg();
const orgPending = fakeOrg();
const createdClinicIds: string[] = [];
const createdVideoIds: string[] = [];
let kneeClinic = "";

/** The videos this file makes: four on Knee (one a placeholder, one with chapters), one unpublished on Knee, one on Hip. */
const v = { watched: "", other: "", placeholder: "", unpublished: "", hip: "", chaptered: "" };
const KNEE_CHAPTERS = [
  { startSeconds: 0, title: "Intro" },
  { startSeconds: 33, title: "Preparing the knee" },
  { startSeconds: 63, title: "The implant" },
];
const src = (name: string) => `https://example.com/vitest-watch-${tag}-${name}.mp4`;
const title = (name: string) => `Vitest watch ${name} ${tag}`;

beforeAll(async () => {
  for (const [orgId, name, status, showPlaceholders] of [
    [orgKnee, "Vitest watch clinic (knee)", "ACTIVE", true],
    [orgFinishedOnly, "Vitest watch clinic (finished only)", "ACTIVE", false],
    [orgPending, "Vitest watch clinic (pending)", "PENDING", true],
  ] as const) {
    const clinic = await prisma.clinic.create({ data: { name, clerkOrgId: orgId, status, categories: ["KNEE"], showPlaceholders }, select: { id: true } });
    createdClinicIds.push(clinic.id);
    if (orgId === orgKnee) kneeClinic = clinic.id;
    // Everyone needs a seat to see the library (2026-12-02); the seat tests below take it away and give it back.
    await seatWatcher(clinic.id);
  }
  const made: [keyof typeof v, object][] = [
    ["watched", { category: "KNEE", durationSeconds: 252 }],
    ["other", { category: "KNEE" }],
    ["placeholder", { category: "KNEE", isPlaceholder: true }],
    ["unpublished", { category: "KNEE", isPublished: false }],
    ["hip", { category: "HIP" }],
    ["chaptered", { category: "KNEE", durationSeconds: 110, chapters: KNEE_CHAPTERS }],
  ];
  for (const [key, data] of made) {
    const video = await prisma.video.create({ data: { title: title(key), videoUrl: src(key), isPublished: true, ...data } as never, select: { id: true } });
    v[key] = video.id;
    createdVideoIds.push(video.id);
  }
});

beforeEach(() => {
  vi.resetAllMocks();
});

afterAll(async () => {
  await prisma.personalVideo.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.seatAllocation.deleteMany({ where: { clinicId: { in: createdClinicIds } } });
  await prisma.video.deleteMany({ where: { id: { in: createdVideoIds } } });
  await prisma.clinic.deleteMany({ where: { id: { in: createdClinicIds } } });
  await prisma.$disconnect();
});

/** Give the signed-in test person a seat at one clinic (again). */
async function seatWatcher(clinicId: string) {
  await prisma.seatAllocation.upsert({
    where: { clinicId_clerkUserId: { clinicId, clerkUserId: "user_vitestwatch" } },
    create: { clinicId, clerkUserId: "user_vitestwatch", syncState: "SYNCED" },
    update: {},
  });
}

async function renderWatch(videoId: string) {
  return renderToStaticMarkup(await WatchPage({ params: Promise.resolve({ videoId }) } as never));
}

/** A link with this address and this label, whichever order React writes them in. */
function link(href: string, label: string): RegExp {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return new RegExp(`<a(?=[^>]*href="${escape(href)}")(?=[^>]*aria-label="${escape(label)}")`);
}

/** The "More in" column of a rendered watch page. */
function moreColumn(html: string): string {
  return html.slice(html.indexOf('aria-labelledby="more-heading"'));
}

describe("the watch page for a video the clinic may use", () => {
  it("opens paused: the video's file on the element, no autoplay, and one Play button", async () => {
    signInAs(orgKnee, "Vitest watch clinic (knee)");
    const html = await renderWatch(v.watched);

    expect(html).toMatch(new RegExp(`<video[^>]*src="${src("watched").replace(/[.]/g, "\\.")}"`));
    expect(html).not.toMatch(/autoplay/i);
    expect(html).toContain(`aria-label="Play ${title("watched")}"`);
    expect(html).not.toContain('aria-label="Seek"');
  });

  it("has the title, the channel line to its category with the tile image, and the length", async () => {
    signInAs(orgKnee, "Vitest watch clinic (knee)");
    const html = await renderWatch(v.watched);
    const knee = CATEGORIES.find((c) => c.value === "KNEE")!;

    expect(html).toMatch(new RegExp(`<h1[^>]*>${title("watched")}</h1>`));
    expect(html).toMatch(link("/library/knee", "More from Knee"));
    expect(html).toContain(`src="${knee.image}"`);
    expect(html).toContain(">4:12</span>");
    // The back arrow falls back to the category when there is nothing of ours to go back to.
    expect(html).toMatch(link("/library/knee", "Back"));
    // No Transcript button, and no Chapters button for a video without chapters: nothing that does nothing.
    expect(html).not.toMatch(/Transcript|Chapters|chapters-panel/);
  });

  it("gives a video with chapters a Chapters button, with the panel closed until it is tapped", async () => {
    signInAs(orgKnee, "Vitest watch clinic (knee)");
    const html = await renderWatch(v.chaptered);
    expect(html).toMatch(/<button(?=[^>]*aria-expanded="false")(?=[^>]*aria-controls="chapters-panel")[^>]*>.*?Chapters<\/button>/);
    // The panel is drawn only once it is opened (a browser check), so its list is not in the page yet.
    expect(html).not.toContain('id="chapters-panel"');
    // The column the panel opens at the top of still holds More in Knee.
    expect(moreColumn(html)).toContain("More in Knee");
  });

  it("reads a damaged chapters column as no chapters, never a broken page", async () => {
    await prisma.video.update({ where: { id: v.chaptered }, data: { chapters: [{ startSeconds: 5, title: "No start at 0:00" }] } });
    try {
      signInAs(orgKnee, "Vitest watch clinic (knee)");
      expect(await renderWatch(v.chaptered)).not.toContain("Chapters");
    } finally {
      await prisma.video.update({ where: { id: v.chaptered }, data: { chapters: KNEE_CHAPTERS } });
    }
  });

  it("lists more in the same category: only what this clinic may use, not the one being watched", async () => {
    signInAs(orgKnee, "Vitest watch clinic (knee)");
    const more = moreColumn(await renderWatch(v.watched));

    expect(more).toContain("More in Knee");
    expect(more).toContain(`href="${watchPageHref(v.other)}"`);
    expect(more).toContain(`href="${watchPageHref(v.placeholder)}"`);
    expect(more).toContain(`Watch ${title("placeholder")} (placeholder animation)`);
    expect(more).not.toContain(`href="${watchPageHref(v.watched)}"`);
    expect(more).not.toContain(title("unpublished"));
    expect(more).not.toContain(title("hip"));
  });

  it("leaves placeholders out of the list for a clinic shown finished animations only", async () => {
    signInAs(orgFinishedOnly, "Vitest watch clinic (finished only)");
    const more = moreColumn(await renderWatch(v.watched));
    expect(more).toContain(title("other"));
    expect(more).not.toContain(title("placeholder"));
  });

  it("carries the placeholder mark for a placeholder", async () => {
    signInAs(orgKnee, "Vitest watch clinic (knee)");
    const html = await renderWatch(v.placeholder);
    // On the picture, and beside the length under it.
    expect(html.match(/Placeholder animation/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("shuts a member without a seat out: the no-seat page, no player, nothing playable, even for a video the plan has", async () => {
    await prisma.seatAllocation.deleteMany({ where: { clinicId: kneeClinic } });
    try {
      signInAs(orgKnee, "Vitest watch clinic (knee)");
      for (const id of [v.watched, v.hip, "clvitestnotarealvideo0000"]) {
        const html = await renderWatch(id);
        expect(html).toContain("You do not have a seat at Vitest watch clinic (knee) yet.");
        expect(html).not.toContain(src("watched"));
        expect(html).not.toContain(title("watched"));
        expect(html).not.toContain("<video");
        expect(html).not.toContain("Send to patient");
      }
    } finally {
      await seatWatcher(kneeClinic);
    }
  });

  it("gives someone holding a seat Send to patient and Show QR on screen, and the heart they chose", async () => {
    await setFavorite(kneeClinic, "user_vitestwatch", v.watched, true);
    try {
      signInAs(orgKnee, "Vitest watch clinic (knee)");
      const html = await renderWatch(v.watched);
      expect(html).toContain("Send to patient");
      expect(html).toContain("Show QR on screen");
      expect(html).not.toContain("do not have a seat");
      // The tour's second stop finds Send and Show QR here, so it describes them.
      expect(html).toContain('data-tour-name="Send to patient"');
      expect(html).toContain('data-tour-name="Show QR on screen"');
      expect(html).toContain("data-tour-send");
      expect(html).toMatch(new RegExp(`aria-pressed="true"[^>]*aria-label="Remove ${title("watched")} from my favorites"`));
      // The player's mark carries their name as patients see it.
      expect(html).toContain(">Jane Smith<");
      // No number about plays or hearts anywhere.
      expect(html).not.toMatch(/\b\d+ (plays?|views?|favorites?)\b/i);
    } finally {
      await prisma.personalVideo.deleteMany({ where: { clinicId: kneeClinic } });
    }
  });

  it("does not count a seat at another clinic", async () => {
    // The person holds a seat at the other clinics made here, and none at this one.
    await prisma.seatAllocation.deleteMany({ where: { clinicId: kneeClinic } });
    try {
      signInAs(orgKnee, "Vitest watch clinic (knee)");
      const html = await renderWatch(v.watched);
      expect(html).toContain("do not have a seat");
      expect(html).not.toContain("Send to patient");
    } finally {
      await seatWatcher(kneeClinic);
    }
  });
});

describe("any other video id is not found, with nothing playable sent", () => {
  it.each([
    ["a video off the plan (Hip, for a Knee clinic)", () => v.hip],
    ["an unpublished video", () => v.unpublished],
    ["a made-up id", () => "clvitestnotarealvideo0000"],
    ["junk in the address", () => "../../admin"],
    ["an id far too long", () => "a".repeat(200)],
  ])("%s", async (_, id) => {
    signInAs(orgKnee, "Vitest watch clinic (knee)");
    await expect(renderWatch(id())).rejects.toThrow("notFound");
  });

  it("a placeholder, for a clinic shown finished animations only", async () => {
    signInAs(orgFinishedOnly, "Vitest watch clinic (finished only)");
    await expect(renderWatch(v.placeholder)).rejects.toThrow("notFound");
  });

  it("a clinic that is not open gets the calm page, not the video", async () => {
    signInAs(orgPending, "Vitest watch clinic (pending)");
    const html = await renderWatch(v.watched);
    expect(html).toContain("Choose a plan to start");
    expect(html).not.toContain(src("watched"));
  });
});

/**
 * What the watch page hands its player, read from the page's own output
 * (the props it gives WatchView), not only from the HTML: a video the clinic
 * may use gets something it can really play. A video on Mux gets a signed
 * stream made just now (never its old CDN address), and a CDN video its file.
 * The "More in" cards beside it get pictures only.
 */
describe("the watch page hands its player a source that plays", () => {
  const muxTag = randomBytes(4).toString("hex");
  const playbackId = `VitestWatch${muxTag}`;
  const oldCdn = `https://cdn.prod.website-files.com/vitest/${muxTag}-old.mp4`;
  let muxVideo = "";

  beforeAll(async () => {
    // Made long ago, so it never takes a place in another test's "More in" list.
    const video = await prisma.video.create({
      data: { title: title(`mux ${muxTag}`), category: "KNEE", videoUrl: oldCdn, muxPlaybackId: playbackId, durationSeconds: 252, isPublished: true, createdAt: new Date("2001-01-01T00:00:00Z") },
      select: { id: true },
    });
    muxVideo = video.id;
    createdVideoIds.push(video.id);
  });

  beforeEach(() => {
    Object.assign(process.env, MUX_ENV);
  });

  afterEach(() => {
    delete process.env.MUX_SIGNING_KEY_ID;
    delete process.env.MUX_SIGNING_PRIVATE_KEY;
    vi.restoreAllMocks();
  });

  /** The props the page gives WatchView, found in its output before it is turned into HTML. */
  function watchViewProps(page: React.ReactNode): ComponentProps<typeof WatchView> {
    const found: ComponentProps<typeof WatchView>[] = [];
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!isValidElement(node)) return;
      if (node.type === WatchView) found.push(node.props as ComponentProps<typeof WatchView>);
      visit((node.props as { children?: unknown }).children);
    };
    visit(page);
    expect(found).toHaveLength(1);
    return found[0]!;
  }

  async function watchPage(videoId: string) {
    return WatchPage({ params: Promise.resolve({ videoId }) } as never);
  }

  it("a video on Mux: a signed stream and still, good for at least the video's length, and never the old CDN address", async () => {
    signInAs(orgKnee, "Vitest watch clinic (knee)");
    const before = Date.now();
    const { video, more } = watchViewProps(await watchPage(muxVideo));
    expect(video.id).toBe(muxVideo);
    const source = video.source;
    if (source.kind !== "stream") throw new Error(`expected a stream, got ${source.kind}`);
    expect(source.src).toMatch(new RegExp(`^https://stream\\.mux\\.com/${playbackId}\\.m3u8\\?token=`));
    expect(source.poster).toMatch(new RegExp(`^https://image\\.mux\\.com/${playbackId}/thumbnail\\.jpg\\?token=`));
    expect(source.expiresAt).toBeGreaterThan(before + 252_000);
    expect(JSON.stringify(video)).not.toContain(oldCdn);
    // The cards beside it are pictures only.
    for (const card of more) expect(card).not.toHaveProperty("source");
    expect(JSON.stringify(more)).not.toContain(".m3u8");
  });

  it("a video on the CDN: its file, as before", async () => {
    signInAs(orgKnee, "Vitest watch clinic (knee)");
    const { video } = watchViewProps(await watchPage(v.watched));
    expect(video.source).toEqual({ kind: "file", src: src("watched") });
  });

  it("a video on Mux where Mux cannot sign: unavailable (the calm panel), never the old CDN address", async () => {
    delete process.env.MUX_SIGNING_KEY_ID;
    delete process.env.MUX_SIGNING_PRIVATE_KEY;
    vi.spyOn(console, "error").mockImplementation(() => {});
    signInAs(orgKnee, "Vitest watch clinic (knee)");
    const { video } = watchViewProps(await watchPage(muxVideo));
    expect(video.source).toEqual({ kind: "unavailable" });
    expect(JSON.stringify(video)).not.toContain(oldCdn);
  });
});

describe("the library's cards open the watch page", () => {
  it("a card's picture links to the video's watch page, not prefetched", async () => {
    signInAs(orgKnee, "Vitest watch clinic (knee)");
    const html = renderToStaticMarkup(await CategoryPage({ params: Promise.resolve({ category: "knee" }) } as never));
    expect(html).toMatch(link(watchPageHref(v.watched), `Watch ${title("watched")}`));
    // No player opens over the page any more.
    expect(html).not.toContain('role="dialog"');
  });
});

describe("the category's round picture", () => {
  it("is the tile image, cropped to the circle", () => {
    const html = renderToStaticMarkup(<CategoryAvatar image="https://example.com/knee.jpg" label="Knee" />);
    expect(html).toMatch(/<img[^>]*src="https:\/\/example\.com\/knee\.jpg"[^>]*class="h-full w-full object-cover"/);
    expect(html).toContain("rounded-full");
    expect(html).not.toContain("data-category-initial");
  });

  it("is the category's first letter when there is no image", () => {
    const html = renderToStaticMarkup(<CategoryAvatar image="" label="Foot & Ankle" />);
    expect(html).not.toContain("<img");
    expect(html).toMatch(/data-category-initial[^>]*>F</);
  });
});
