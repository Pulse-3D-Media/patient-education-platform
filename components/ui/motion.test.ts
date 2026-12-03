import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The staff screens' fades (components/ui/motion.ts), without a browser.
 * The tests run in Node with no page, so React's layout effect is replaced by "run it now",
 * the address comes from a variable, and the element is a stand-in that records each call to animate.
 */

let path = "/library";
vi.mock("next/navigation", () => ({ usePathname: () => path }));
vi.mock("react", async (original) => ({ ...(await original<typeof import("react")>()), useLayoutEffect: (run: () => void) => run() }));

const { fadeIn, forgetLastPageForTests, usePageFade, PAGE_FADE_FROM, PAGE_FADE_MS, PANEL_FADE_MS } = await import("./motion");

/** A stand-in element: animate() is recorded, and can be left out for a browser that has none. */
function element(canAnimate = true) {
  const animate = vi.fn();
  return { el: (canAnimate ? { animate } : {}) as unknown as HTMLElement, animate };
}

/** Pretend the device does, or does not, ask for less motion. */
function reduceMotion(reduce: boolean) {
  vi.stubGlobal("window", { matchMedia: (query: string) => ({ matches: reduce && query.includes("prefers-reduced-motion: reduce") }) });
}

/** Draw a shell on the current address: calls the hook as a render would. */
function useDraw(target: HTMLElement) {
  usePageFade({ current: target });
}

beforeEach(() => {
  forgetLastPageForTests();
  path = "/library";
  reduceMotion(false);
});
afterEach(() => vi.unstubAllGlobals());

describe("fadeIn", () => {
  it("fades from the given opacity to full, for the given time", () => {
    const { el, animate } = element();
    fadeIn(el, PANEL_FADE_MS, 0);
    expect(animate).toHaveBeenCalledWith([{ opacity: 0 }, { opacity: 1 }], { duration: PANEL_FADE_MS, easing: "ease-out" });
  });

  it("does nothing when the device asks for less motion", () => {
    reduceMotion(true);
    const { el, animate } = element();
    fadeIn(el, PAGE_FADE_MS, PAGE_FADE_FROM);
    expect(animate).not.toHaveBeenCalled();
  });

  it("does nothing, and does not fail, in a browser without element.animate, or with no element", () => {
    expect(() => fadeIn(element(false).el, PAGE_FADE_MS, PAGE_FADE_FROM)).not.toThrow();
    expect(() => fadeIn(null, PAGE_FADE_MS, PAGE_FADE_FROM)).not.toThrow();
  });
});

describe("usePageFade", () => {
  it("never fades the first page of a visit, and fades a move to another path from 30%", () => {
    const { el, animate } = element();
    useDraw(el);
    expect(animate).not.toHaveBeenCalled();
    path = "/library/knee";
    useDraw(el);
    expect(animate).toHaveBeenCalledTimes(1);
    expect(animate).toHaveBeenCalledWith([{ opacity: PAGE_FADE_FROM }, { opacity: 1 }], { duration: PAGE_FADE_MS, easing: "ease-out" });
  });

  it("does not fade when only the part after ? changes, since the path is the same", () => {
    const { el, animate } = element();
    useDraw(el);
    // A filter or a page of a list changes the search part only; usePathname() gives the same path.
    useDraw(el);
    expect(animate).not.toHaveBeenCalled();
  });

  it("does not fade the first page when it is drawn twice (strict mode in next dev, or Try again on an error page)", () => {
    const { el, animate } = element();
    useDraw(el);
    useDraw(el);
    expect(animate).not.toHaveBeenCalled();
  });

  it("fades a new shell on a new path, as the admin pages draw one for each page", () => {
    useDraw(element().el);
    path = "/admin/links";
    const next = element();
    useDraw(next.el);
    expect(next.animate).toHaveBeenCalledTimes(1);
  });

  it("does not fade under reduced motion, even on a move", () => {
    reduceMotion(true);
    const { el, animate } = element();
    useDraw(el);
    path = "/library/knee";
    useDraw(el);
    expect(animate).not.toHaveBeenCalled();
  });
});
