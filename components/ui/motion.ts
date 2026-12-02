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

/** True when the device asks for less motion, or cannot animate at all. */
function stayStill(element: HTMLElement): boolean {
  if (typeof element.animate !== "function") return true;
  return typeof window.matchMedia !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Fade an element in from mostly visible (30%) to fully visible.
 * It never starts from invisible, so the content can be read from the first frame.
 * The fade leaves nothing behind on the element when it ends.
 */
export function fadeIn(element: HTMLElement | null, ms: number, from = 0.3): void {
  if (!element || stayStill(element)) return;
  element.animate([{ opacity: from }, { opacity: 1 }], { duration: ms, easing: "ease-out" });
}

/**
 * Whether this browser tab has already shown one staff page.
 * The very first page of a visit (a full load) is drawn at once, with no fade, so the first frame is never touched;
 * only the moves after it fade. Kept outside the component because the admin pages draw a new shell for each page.
 */
let shownOnePage = false;

/**
 * Fade the page area in each time the address changes inside the app.
 * Pass the element that holds the page (not the rail or the top bar, which stay still).
 * A change of the part after "?" alone (a filter, a page of a list) does not fade.
 */
export function usePageFade(page: RefObject<HTMLElement | null>): void {
  const pathname = usePathname();
  // A layout effect runs before the browser paints, so the fade starts on the same frame as the new page.
  useLayoutEffect(() => {
    if (shownOnePage) fadeIn(page.current, PAGE_FADE_MS);
    shownOnePage = true;
  }, [page, pathname]);
}
