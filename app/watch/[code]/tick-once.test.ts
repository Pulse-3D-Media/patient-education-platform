import { describe, expect, it, vi } from "vitest";
import { TickOnce } from "./tick-once";

/**
 * The player hands TickOnce what a tick does (hide the box, focus Play, send
 * the one request); here that is a stand-in that counts requests and, like the
 * player's accept(), shows Try again when the answer does not get through.
 * Each test follows the order the player uses: the start-up check reads the
 * box once, and the box's own change handler reads it on every tap.
 */
function fakePlayer(answer: "ready" | "failed" = "ready") {
  const state = { requests: 0, ready: false, tryAgain: false, focusedPlay: false };
  const accept = vi.fn(async () => {
    state.requests++;
    if (answer === "ready") state.ready = true;
    else state.tryAgain = true;
  });
  const tick = new TickOnce(() => {
    state.focusedPlay = true;
    void accept();
  });
  return { state, accept, tick };
}

describe("the education box's tick, once per page load", () => {
  it("acts on a box already ticked when the player starts: one request, and Play is ready", async () => {
    const { state, tick } = fakePlayer();
    tick.take(true); // the start-up check finds the box ticked before the script arrived
    await Promise.resolve();
    expect(state.requests).toBe(1);
    expect(state.ready).toBe(true);
    expect(state.focusedPlay).toBe(true);
  });

  it("does nothing at start when the box is not ticked, and the patient's later tick still works", async () => {
    const { state, tick } = fakePlayer();
    tick.take(false);
    await Promise.resolve();
    expect(state.requests).toBe(0);
    expect(state.focusedPlay).toBe(false);
    tick.take(true); // the patient ticks it now
    await Promise.resolve();
    expect(state.requests).toBe(1);
    expect(state.ready).toBe(true);
  });

  it("sends one request, not two, when a tap lands while the player is starting, or the start-up runs twice", async () => {
    const { state, tick } = fakePlayer();
    tick.take(true); // start-up check
    tick.take(true); // React's development double start-up
    tick.take(true); // the patient's tap in the same moment
    await Promise.resolve();
    expect(state.requests).toBe(1);
  });

  it("still shows Try again when the early tick's request fails, and Try again asks afresh", async () => {
    const { state, tick, accept } = fakePlayer("failed");
    tick.take(true);
    await Promise.resolve();
    expect(state.requests).toBe(1);
    expect(state.tryAgain).toBe(true);
    expect(state.ready).toBe(false);
    // Try again calls accept() directly, not through the tick, so the once-only rule never blocks it.
    await accept();
    expect(state.requests).toBe(2);
  });
});
