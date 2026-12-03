import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QUICK_CHECKS, QUICK_EVERY_MS, runQuickChecks, type QuickCheckDeps } from "./confirming-flow";

/**
 * The confirming screen's quick checks (confirming-flow.ts), with fake timers: at once, then every two seconds,
 * six in all; never two at once; stopped by a confirmed payment, a hidden tab or the screen going; a failure
 * shows nothing and the next check carries on. Pure: no database, no Stripe.
 */

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setUp(over: Partial<QuickCheckDeps> = {}) {
  const deps: QuickCheckDeps = {
    check: vi.fn(async () => false),
    refresh: vi.fn(),
    hidden: () => false,
    done: vi.fn(),
    timers: { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
    ...over,
  };
  return deps;
}

describe("the confirming screen's quick checks", () => {
  it("checks at once, then every two seconds, six times in all (about ten seconds), then hands over to the slower reloads", async () => {
    const deps = setUp();
    runQuickChecks(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.check).toHaveBeenCalledTimes(1);
    expect(deps.refresh).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(QUICK_EVERY_MS - 1);
    expect(deps.check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.check).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(QUICK_EVERY_MS * 4);
    expect(deps.check).toHaveBeenCalledTimes(QUICK_CHECKS);
    expect(deps.done).toHaveBeenCalledOnce();

    // Never more, however long the tab stays open.
    await vi.advanceTimersByTimeAsync(QUICK_EVERY_MS * 50);
    expect(deps.check).toHaveBeenCalledTimes(QUICK_CHECKS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops as soon as the server says the payment is confirmed, and draws the page again", async () => {
    const answers = [false, true];
    const deps = setUp({ check: vi.fn(async () => answers.shift() ?? false) });
    runQuickChecks(deps);
    await vi.advanceTimersByTimeAsync(QUICK_EVERY_MS * 10);
    expect(deps.check).toHaveBeenCalledTimes(2);
    expect(deps.refresh).toHaveBeenCalledTimes(2);
    expect(deps.done).toHaveBeenCalledOnce();
  });

  it("a slow check is never overlapped: the next waits until it has answered, then two seconds", async () => {
    let answer: (value: boolean) => void = () => undefined;
    const deps = setUp({ check: vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve))) });
    runQuickChecks(deps);
    await vi.advanceTimersByTimeAsync(QUICK_EVERY_MS * 5);
    expect(deps.check).toHaveBeenCalledTimes(1);
    answer(false);
    await vi.advanceTimersByTimeAsync(QUICK_EVERY_MS - 1);
    expect(deps.check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.check).toHaveBeenCalledTimes(2);
  });

  it("a check that fails or throws shows nothing and the next one carries on", async () => {
    const deps = setUp({ check: vi.fn(async () => Promise.reject(new Error("Stripe is down"))) });
    runQuickChecks(deps);
    await vi.advanceTimersByTimeAsync(QUICK_EVERY_MS * 10);
    expect(deps.check).toHaveBeenCalledTimes(QUICK_CHECKS);
    expect(deps.done).toHaveBeenCalledOnce();
  });

  it("a hidden tab stops the quick checks for good and hands over", async () => {
    let hidden = false;
    const deps = setUp({ hidden: () => hidden });
    runQuickChecks(deps);
    await vi.advanceTimersByTimeAsync(0);
    hidden = true;
    await vi.advanceTimersByTimeAsync(QUICK_EVERY_MS * 10);
    expect(deps.check).toHaveBeenCalledTimes(1);
    expect(deps.done).toHaveBeenCalledOnce();
  });

  it("the screen going stops everything: no more checks, no hand-over, and an answer arriving late changes nothing", async () => {
    let answer: (value: boolean) => void = () => undefined;
    const deps = setUp({ check: vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve))) });
    const stop = runQuickChecks(deps);
    await vi.advanceTimersByTimeAsync(0);
    stop();
    answer(true);
    await vi.advanceTimersByTimeAsync(QUICK_EVERY_MS * 10);
    expect(deps.check).toHaveBeenCalledTimes(1);
    expect(deps.refresh).not.toHaveBeenCalled();
    expect(deps.done).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
