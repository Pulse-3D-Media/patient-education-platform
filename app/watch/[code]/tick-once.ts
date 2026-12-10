/**
 * The education box's tick, acted on once per page load.
 *
 * Why this exists: the box is in the page's HTML before the page's script has
 * arrived. On a slow phone connection a patient can tick it in that gap, and
 * the browser shows it ticked, but no code was listening yet, so the tick
 * never reached the server and Play stayed unavailable. So the player now
 * looks at the box once when it starts: if it is already ticked, that tick is
 * acted on exactly as a fresh tick would be. Either path goes through
 * `take()`, which does the work only the first time, so a tick made while the
 * player is starting, or React running its start-up twice in development,
 * never sends a second request.
 *
 * Plain code with no React in it, so the tests can drive it directly.
 */
export class TickOnce {
  private taken = false;

  /** `act` is what a tick does: hide the box, move focus to Play, ask the server for the video. */
  constructor(private readonly act: () => void) {}

  /** The box was ticked (by a tap now, or before the page's script arrived). Does the work the first time only. */
  take(boxChecked: boolean): void {
    if (!boxChecked || this.taken) return;
    this.taken = true;
    this.act();
  }
}
