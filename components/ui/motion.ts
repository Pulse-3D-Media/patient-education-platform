"use client";

import { useLayoutEffect, type RefObject } from "react";
import { usePathname } from "next/navigation";

/**
 * The staff screens' small motion (see "Motion" in CLAUDE.md and docs/areas/branding-and-players.md).
 *
 * Everything here uses the browser's own animation feature (element.animate, the Web Animations API):
 * no package, no stylesheet, and no class names, so the patient's pages download nothing for it.
 * Only staff shells and the library's two panels import this file.
 *
 * Three promises keep it out of the way:
 *   - nothing waits for it: the new content is already in place and clickable when the fade starts;
 *   - nothing ever fades OUT, so the keyboard focus is never left on something going away;
 *   - "reduce motion" in the device's settings turns all of it off, and a browser without element.animate just changes at once.
 */

/** How long a page takes to fade in, in milliseconds. */
export const PAGE_FADE_MS = 180;
/** How long a panel takes to fade in when it opens, in milliseconds. */
export const PANEL_FADE_MS = 150;
/** Where a page's fade starts: 30% visible, never invisible. */
export const PAGE_FADE_FROM = 0.3;

/** True when the device asks for less motion, or cannot animate at all. */
function stayStill(element: HTMLElement): boolean {
  if (typeof element.animate !== "function") return true;
  return typeof window.matchMedia !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Fade an element in, from the opacity `from` to fully visible.
 * A page starts at 30% (PAGE_FADE_FROM), so it can be read from the first frame;
 * a panel that has just opened starts from nothing (0), with the keyboard already inside it.
 * The fade leaves nothing behind on the element when it ends.
 */
export function fadeIn(element: HTMLElement | null, ms: number, from: number): void {
  if (!element || stayStill(element)) return;
  element.animate([{ opacity: from }, { opacity: 1 }], { duration: ms, easing: "ease-out" });
}

/**
 * The path of the last staff page this browser tab showed, or null before the first.
 * The very first page of a visit (a full load) is drawn at once, with no fade, so the first frame is never touched;
 * only a move to a different path fades. Kept outside the component because the admin pages draw a new shell for each page.
 * Comparing paths, not just "shown one yet", also means a shell drawn twice on the same address never fades:
 * React's strict mode runs the effect twice in `next dev`, and an error page's Try again redraws the frame in place.
 */
let lastPath: string | null = null;

/** For tests only: forget the last page, as a fresh browser tab would. */
export function forgetLastPageForTests(): void {
  lastPath = null;
}

/**
 * Fade the page area in each time the address changes inside the app.
 * Pass the element that holds the page (not the rail or the top bar, which stay still).
 * A change of the part after "?" alone (a filter, a page of a list) does not fade.
 */
export function usePageFade(page: RefObject<HTMLElement | null>): void {
  const pathname = usePathname();
  // A layout effect runs before the browser paints, so the fade starts on the same frame as the new page.
  useLayoutEffect(() => {
    if (lastPath !== null && lastPath !== pathname) fadeIn(page.current, PAGE_FADE_MS, PAGE_FADE_FROM);
    lastPath = pathname;
  }, [page, pathname]);
}
