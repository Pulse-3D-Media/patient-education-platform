"use client";

/**
 * "Skip to content": the first thing a keyboard reaches on the staff
 * screens (AppShell for /library and /admin, ConsoleShell for /pulse, and
 * the setup steps' frame). It is hidden until it gets the keyboard's focus,
 * then shows in the top left corner. Pressing it moves the focus to the
 * page's <main>, past the top bar and the rail, so someone on a keyboard
 * does not have to Tab through every menu item on every page.
 *
 * Each page draws its own <main> (the frames do not), so the link looks the
 * page's <main> up when pressed rather than pointing at a fixed id.
 *
 * Never on the patient's pages (app/watch, app/q), which have nothing to skip.
 */
export function SkipToContent() {
  function skip(event: React.MouseEvent<HTMLAnchorElement>) {
    const main = document.querySelector<HTMLElement>("main");
    if (!main) return;
    event.preventDefault();
    // A <main> cannot take the focus by itself; -1 lets a script give it the focus without adding a Tab stop.
    if (!main.hasAttribute("tabindex")) main.setAttribute("tabindex", "-1");
    main.focus();
  }

  return (
    <a
      href="#main"
      onClick={skip}
      className="sr-only rounded-lg bg-surface px-4 py-3 text-base font-medium text-ink shadow-panel outline-2 outline-focus focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[100] focus:outline-solid"
    >
      Skip to content
    </a>
  );
}
