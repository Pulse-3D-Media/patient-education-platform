import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CARD_FORM_TIME_LIMIT_MS,
  createScriptLoader,
  drawCardForm,
  HOSTED_NOT_OPENED,
  NOT_LOADED,
  payOnStripePage,
  type DrawDeps,
  type Phase,
  type ScriptTag,
  type StripeEmbeddedCheckout,
  type StripeFactory,
} from "./card-form-flow";

/**
 * The sign-up card form's states, with a fake page, a fake Stripe script, a fake server and fake timers.
 *
 * What these prove: the 20-second limit puts up the problem state and leaves the script loading; Try again after it
 * waits on that same tag (never a second one, which could run Stripe's script twice); a script that loads without Stripe in it is forgotten so Try again works; a page that
 * goes away mid-load draws nothing; and "Pay on Stripe's page" calls the hosted action and goes only to the address
 * it returns when that is Stripe's checkout page or one of ours.
 *
 * What they do not prove: that React wires these to the screen (the repository has no browser test library, and
 * adding one is a new package), and that Stripe's real script behaves like the fake. Both were checked in a real
 * browser on a production build (the pull request says what was seen).
 */

/** A fake page: script tags it was given, and whether Stripe's script has "run". */
function fakePage() {
  const tags: (ScriptTag & { removed: boolean })[] = [];
  let stripe: StripeFactory | undefined;
  const page = {
    url: "https://js.stripe.com/dahlia/stripe.js",
    stripe: () => stripe,
    createScript: () => {
      const tag = { src: "", async: false, onload: null, onerror: null, removed: false, remove() { tag.removed = true; } } as ScriptTag & { removed: boolean };
      return tag;
    },
    append: (tag: ScriptTag) => void tags.push(tag as ScriptTag & { removed: boolean }),
  };
  return {
    page,
    tags,
    live: () => tags.filter((tag) => !tag.removed),
    stripeArrives: (factory: StripeFactory) => (stripe = factory),
  };
}

const form = (): StripeEmbeddedCheckout & { mounted: boolean; destroyed: boolean } => {
  const made = { mounted: false, destroyed: false, mount() { made.mounted = true; }, destroy() { made.destroyed = true; } };
  return made;
};

/** One try at drawing, with every dependency faked and recorded. */
function setUp(overrides: Partial<DrawDeps> = {}) {
  const phases: Phase[] = [];
  const made = form();
  const factory: StripeFactory = () => ({ createEmbeddedCheckoutPage: async () => made });
  const deps: DrawDeps = {
    testKey: true,
    loadScript: async () => factory,
    askServer: async () => ({ clientSecret: "cs_test_made_up_secret" }),
    makeForm: (f, secret, onComplete) => f("pk_test_madeUp").createEmbeddedCheckoutPage({ fetchClientSecret: async () => secret, onComplete }),
    target: () => ({}) as HTMLElement,
    setPhase: (phase) => void phases.push(phase),
    goHere: vi.fn(),
    paid: vi.fn(),
    onScreen: vi.fn(),
    timers: { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
    ...overrides,
  };
  return { deps, phases, made, last: () => phases.at(-1) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("drawing the card form", () => {
  it("draws Stripe's form when the script and the server answer", async () => {
    const { deps, made, last } = setUp();
    drawCardForm(deps);
    await vi.runAllTimersAsync();
    expect(made.mounted).toBe(true);
    expect(last()).toEqual({ kind: "ready" });
  });

  it("gives up after 20 seconds of loading: the problem state, and a late answer ignored", async () => {
    let answer!: (value: { clientSecret: string }) => void;
    const { deps, phases, made, last } = setUp({ askServer: () => new Promise((resolve) => (answer = resolve)) });
    drawCardForm(deps);
    await vi.advanceTimersByTimeAsync(CARD_FORM_TIME_LIMIT_MS - 1);
    expect(phases).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(last()).toEqual({ kind: "problem", message: NOT_LOADED });

    answer({ clientSecret: "cs_test_late" });
    await vi.runAllTimersAsync();
    expect(made.mounted).toBe(false);
    expect(last()).toEqual({ kind: "problem", message: NOT_LOADED });
  });

  it("Try again after the time limit is a fresh try that can succeed", async () => {
    const { deps: stalled } = setUp({ askServer: () => new Promise(() => undefined) });
    drawCardForm(stalled);
    await vi.advanceTimersByTimeAsync(CARD_FORM_TIME_LIMIT_MS);

    const again = setUp();
    drawCardForm(again.deps);
    await vi.runAllTimersAsync();
    expect(again.last()).toEqual({ kind: "ready" });
  });

  it("a page that goes away while loading draws nothing and leaves no timer behind", async () => {
    let answer!: (value: { clientSecret: string }) => void;
    const { deps, made, phases } = setUp({ askServer: () => new Promise((resolve) => (answer = resolve)) });
    const cleanUp = drawCardForm(deps);
    cleanUp();
    answer({ clientSecret: "cs_test_after_unmount" });
    await vi.runAllTimersAsync();
    expect(made.mounted).toBe(false);
    expect(phases).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a failed script or a server refusal is the problem state, with the server's own sentence where it has one", async () => {
    const broken = setUp({ loadScript: async () => Promise.reject(new Error("blocked")) });
    drawCardForm(broken.deps);
    await vi.runAllTimersAsync();
    expect(broken.last()).toEqual({ kind: "problem", message: NOT_LOADED });

    const refused = setUp({ askServer: async () => ({ error: "A made-up refusal." }) });
    drawCardForm(refused.deps);
    await vi.runAllTimersAsync();
    expect(refused.last()).toEqual({ kind: "problem", message: "A made-up refusal.", signIn: undefined });
  });

  it("already paid: goes to our confirming page, never anywhere else", async () => {
    const paid = setUp({ askServer: async () => ({ redirectTo: "/onboarding/done" }) });
    drawCardForm(paid.deps);
    await vi.runAllTimersAsync();
    expect(paid.deps.goHere).toHaveBeenCalledWith("/onboarding/done");

    const odd = setUp({ askServer: async () => ({ redirectTo: "https://example.test/not-ours" }) });
    drawCardForm(odd.deps);
    await vi.runAllTimersAsync();
    expect(odd.deps.goHere).not.toHaveBeenCalled();
    expect(odd.last()).toEqual({ kind: "problem", message: NOT_LOADED });
  });

  it("never draws with a key that is not a test key", async () => {
    const { deps, made, phases, last } = setUp({ testKey: false });
    drawCardForm(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(made.mounted).toBe(false);
    expect(last()).toEqual({ kind: "problem", message: NOT_LOADED });
    // No time limit left running: it would put the problem state up again 20 seconds later, over whatever the
    // person has been shown since (the answer to "Pay on Stripe's page", say).
    expect(vi.getTimerCount()).toBe(0);
    deps.setPhase({ kind: "changed", message: "Shown since." });
    await vi.advanceTimersByTimeAsync(CARD_FORM_TIME_LIMIT_MS * 2);
    expect(last()).toEqual({ kind: "changed", message: "Shown since." });
    expect(phases).toHaveLength(2);
  });
});

describe("Stripe's script on the page", () => {
  it("one tag, shared between tries while it loads", async () => {
    const fake = fakePage();
    const loader = createScriptLoader(fake.page);
    const first = loader.load();
    const second = loader.load();
    expect(first).toBe(second);
    expect(fake.tags).toHaveLength(1);
    expect(fake.tags[0].src).toBe("https://js.stripe.com/dahlia/stripe.js");
    const factory: StripeFactory = () => ({ createEmbeddedCheckoutPage: async () => form() });
    fake.stripeArrives(factory);
    fake.tags[0].onload?.();
    await expect(first).resolves.toBe(factory);
  });

  it("a tag still loading when the time limit gave up is waited on again by Try again, never doubled, and its late load is used", async () => {
    const fake = fakePage();
    const loader = createScriptLoader(fake.page);
    // The first try: the tag goes in and stalls; the form's time limit gives up (that try's own business).
    const stalledTry = drawCardForm(setUp({ loadScript: () => loader.load(), askServer: () => new Promise(() => undefined) }).deps);
    await vi.advanceTimersByTimeAsync(CARD_FORM_TIME_LIMIT_MS);
    stalledTry();
    expect(fake.live()).toHaveLength(1);

    // Try again: the same tag, not a second one.
    const again = setUp({ loadScript: () => loader.load() });
    drawCardForm(again.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.tags).toHaveLength(1);
    expect(again.phases).toEqual([]);

    // The browser finishes fetching the first tag after all: Stripe arrives once, and the second try draws with it.
    const factory: StripeFactory = () => ({ createEmbeddedCheckoutPage: async () => again.made });
    fake.stripeArrives(factory);
    fake.tags[0].onload?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(again.last()).toEqual({ kind: "ready" });
    expect(fake.tags).toHaveLength(1);
  });

  it("loaded without Stripe in it: forgotten, so Try again adds the script afresh", async () => {
    const fake = fakePage();
    const loader = createScriptLoader(fake.page);
    const first = loader.load();
    fake.tags[0].onload?.();
    await expect(first).rejects.toThrow("without Stripe");
    expect(fake.live()).toHaveLength(0);
    void loader.load();
    expect(fake.tags).toHaveLength(2);
    expect(fake.live()).toHaveLength(1);
  });

  it("could not load: forgotten too", async () => {
    const fake = fakePage();
    const loader = createScriptLoader(fake.page);
    const first = loader.load();
    fake.tags[0].onerror?.();
    await expect(first).rejects.toThrow("could not be loaded");
    void loader.load();
    expect(fake.live()).toHaveLength(1);
  });

  it("Stripe already on the page: no tag at all", async () => {
    const fake = fakePage();
    const factory: StripeFactory = () => ({ createEmbeddedCheckoutPage: async () => form() });
    fake.stripeArrives(factory);
    await expect(createScriptLoader(fake.page).load()).resolves.toBe(factory);
    expect(fake.tags).toHaveLength(0);
  });
});

describe("Pay on Stripe's page", () => {
  it("calls the hosted action and goes to Stripe's checkout page it returns", async () => {
    const ask = vi.fn(async () => ({ redirectTo: "https://checkout.stripe.com/c/pay/cs_test_made_up" }));
    const go = vi.fn();
    expect(await payOnStripePage(ask, go)).toEqual({ kind: "left" });
    expect(ask).toHaveBeenCalledOnce();
    expect(go).toHaveBeenCalledWith("https://checkout.stripe.com/c/pay/cs_test_made_up");
  });

  it("goes to our own confirming page when the server says the payment already went through", async () => {
    const go = vi.fn();
    expect(await payOnStripePage(async () => ({ redirectTo: "/onboarding/done" }), go)).toEqual({ kind: "left" });
    expect(go).toHaveBeenCalledWith("/onboarding/done");
  });

  it("never goes to an address that is neither Stripe's checkout nor ours", async () => {
    const go = vi.fn();
    expect(await payOnStripePage(async () => ({ redirectTo: "https://example.test/pay" }), go)).toEqual({ kind: "error", message: HOSTED_NOT_OPENED });
    expect(await payOnStripePage(async () => ({ redirectTo: "//example.test/pay" }), go)).toEqual({ kind: "error", message: HOSTED_NOT_OPENED });
    expect(go).not.toHaveBeenCalled();
  });

  it("passes on a refusal, a moved total and an ended sign-in, and answers a failure with a plain sentence", async () => {
    const go = vi.fn();
    expect(await payOnStripePage(async () => ({ error: "A made-up refusal." }), go)).toEqual({ kind: "error", message: "A made-up refusal." });
    expect(await payOnStripePage(async () => ({ changed: "The total moved." }), go)).toEqual({ kind: "changed", message: "The total moved." });
    expect(await payOnStripePage(async () => ({ error: "Sign in again.", signIn: true }), go)).toEqual({ kind: "signIn", message: "Sign in again." });
    expect(await payOnStripePage(async () => Promise.reject(new Error("made-up network failure")), go)).toEqual({ kind: "error", message: HOSTED_NOT_OPENED });
    expect(go).not.toHaveBeenCalled();
  });
});
