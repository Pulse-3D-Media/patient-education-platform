/**
 * The moving parts of the sign-up card form (components/sign-up/CardForm.tsx), as plain functions with
 * everything they touch handed in, so they can be tested without a browser (card-form-flow.test.ts).
 * Pure and safe for the browser: no server imports. The component only wires these to React and the page.
 */
import type { CheckoutFormState } from "@/app/admin/billing/actions";
import { checkoutDestination } from "@/lib/stripe-pages";

/** The few parts of Stripe's browser script the form uses (Stripe's own names). */
export type StripeEmbeddedCheckout = { mount(target: HTMLElement): void; destroy(): void };
export type StripeJs = {
  createEmbeddedCheckoutPage(options: { fetchClientSecret: () => Promise<string>; onComplete?: () => void }): Promise<StripeEmbeddedCheckout>;
};
export type StripeFactory = (publishableKey: string) => StripeJs;

export type Phase =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "finishing" }
  /** The total moved since the page was drawn: show the sentence and a way to load the page again. */
  | { kind: "changed"; message: string }
  | { kind: "problem"; message: string; signIn?: boolean };

/**
 * How long "Loading the secure card form..." may stay on screen before the page gives up and offers Try again
 * and Stripe's own page instead. Stripe's script and our server normally answer in a second or two.
 */
export const CARD_FORM_TIME_LIMIT_MS = 20_000;

/** The sentence when the form could not be drawn for a reason that is not the server's to explain. */
export const NOT_LOADED = "The card form could not be loaded just now. Nothing was charged. Try again in a moment.";

/** The sentence when Stripe's hosted page could not be opened. */
export const HOSTED_NOT_OPENED = "Stripe's page could not be opened just now. Nothing was charged. Try again in a moment.";

/** The bits of a <script> tag the loader uses. */
export type ScriptTag = { src: string; async: boolean; onload: (() => void) | null; onerror: (() => void) | null; remove(): void };

/**
 * Adds Stripe's script to the page once and shares it between tries.
 *
 * A tag still loading is never replaced: when the time limit gives up, the tag stays and the next try waits on
 * the same one (with its own fresh time limit), because taking an async tag away does not stop the browser from
 * fetching and running it, and a second tag could then run Stripe's script twice. Only a real failure (could
 * not load, or loaded without Stripe in it) takes the tag away, so the next try adds one fresh tag.
 */
export function createScriptLoader(page: { url: string; stripe(): StripeFactory | undefined; createScript(): ScriptTag; append(tag: ScriptTag): void }) {
  let loading: Promise<StripeFactory> | null = null;
  let tag: ScriptTag | null = null;

  const forget = (which: ScriptTag) => {
    if (tag !== which) return;
    which.onload = null;
    which.onerror = null;
    which.remove();
    tag = null;
    loading = null;
  };

  return {
    load(): Promise<StripeFactory> {
      const ready = page.stripe();
      if (ready) return Promise.resolve(ready);
      loading ??= new Promise<StripeFactory>((resolve, reject) => {
        const script = page.createScript();
        tag = script;
        script.src = page.url;
        script.async = true;
        script.onload = () => {
          const stripe = page.stripe();
          if (stripe) return resolve(stripe);
          forget(script);
          reject(new Error("Stripe's script loaded without Stripe in it."));
        };
        script.onerror = () => {
          forget(script);
          reject(new Error("Stripe's script could not be loaded."));
        };
        page.append(script);
      });
      return loading;
    },
  };
}

/** Everything one try at drawing the form needs, handed in. */
export type DrawDeps = {
  /** The key is a TEST publishable key (checked on the server first; this is the browser checking again). */
  testKey: boolean;
  loadScript(): Promise<StripeFactory>;
  /** Ask our server for the payment page (startSignUpCardAction). */
  askServer(): Promise<CheckoutFormState>;
  /** Ask Stripe's script to make the form for that payment page. */
  makeForm(factory: StripeFactory, clientSecret: string, onComplete: () => void): Promise<StripeEmbeddedCheckout>;
  /** Where the form goes, or null once the page has gone. */
  target(): HTMLElement | null;
  setPhase(phase: Phase): void;
  /** Move to one of our own pages (the confirming page). */
  goHere(path: string): void;
  /** Stripe says the payment went through. */
  paid(): void;
  /** Stripe allows one form per page: called with the new one before it is put on screen, and with null when it goes. */
  onScreen(form: StripeEmbeddedCheckout | null, previous: "take-down-previous" | "clear-if-mine"): void;
  timers: { set(run: () => void, ms: number): unknown; clear(handle: unknown): void };
  timeLimitMs?: number;
};

/**
 * One try at drawing the form. Returns the clean-up to run when the page goes or the try is replaced.
 * The time limit puts up the problem state and makes every later answer to this try count for nothing. A script
 * still loading is left to finish: the next try waits on it (createScriptLoader).
 */
export function drawCardForm(deps: DrawDeps): () => void {
  let cancelled = false;
  let mine: StripeEmbeddedCheckout | null = null;

  const limit = deps.timers.set(() => {
    if (cancelled) return;
    cancelled = true;
    deps.setPhase({ kind: "problem", message: NOT_LOADED });
  }, deps.timeLimitMs ?? CARD_FORM_TIME_LIMIT_MS);

  async function draw() {
    if (!deps.testKey) {
      // Nothing will be waited on, so the time limit goes now (left running, it would replace what is shown later).
      deps.timers.clear(limit);
      deps.setPhase({ kind: "problem", message: NOT_LOADED });
      return;
    }
    try {
      const [factory, answer] = await Promise.all([deps.loadScript(), deps.askServer()]);
      if (cancelled) return;

      // Already paid (a refresh or Back after paying): the server sends us to the page that confirms it.
      if (answer?.redirectTo) {
        const destination = checkoutDestination(answer.redirectTo);
        if (destination?.kind === "here") deps.goHere(destination.path);
        else deps.setPhase({ kind: "problem", message: NOT_LOADED });
        return;
      }
      if (answer?.changed) return deps.setPhase({ kind: "changed", message: answer.changed });
      if (answer?.error) return deps.setPhase({ kind: "problem", message: answer.error, signIn: answer.signIn });
      const clientSecret = answer?.clientSecret;
      if (!clientSecret) return deps.setPhase({ kind: "problem", message: NOT_LOADED });

      deps.onScreen(null, "take-down-previous");
      const form = await deps.makeForm(factory, clientSecret, () => {
        deps.setPhase({ kind: "finishing" });
        deps.paid();
      });
      const target = deps.target();
      if (cancelled || !target) {
        form.destroy();
        return;
      }
      mine = form;
      deps.onScreen(form, "take-down-previous");
      form.mount(target);
      deps.setPhase({ kind: "ready" });
    } catch {
      // Only the kind of failure would be worth logging, and the server logs its own; the person gets a sentence.
      if (!cancelled) deps.setPhase({ kind: "problem", message: NOT_LOADED });
    } finally {
      // Nothing is being waited on any more: the time limit has no job left.
      deps.timers.clear(limit);
    }
  }

  void draw();
  return () => {
    cancelled = true;
    deps.timers.clear(limit);
    if (mine) {
      mine.destroy();
      deps.onScreen(mine, "clear-if-mine");
      mine = null;
    }
  };
}

/** What "Pay on Stripe's page" ended in. "left" means the browser is on its way to the address. */
export type HostedOutcome = { kind: "left" } | { kind: "signIn"; message: string } | { kind: "changed"; message: string } | { kind: "error"; message: string };

/**
 * "Pay on Stripe's page": the hosted checkout's own action (startSignUpCheckoutAction, the same checks and server
 * pricing), then a full page load to the address it returns, only if it is Stripe's checkout page or one of ours.
 */
export async function payOnStripePage(ask: () => Promise<CheckoutFormState>, go: (address: string) => void): Promise<HostedOutcome> {
  try {
    const answer = await ask();
    const destination = answer?.redirectTo ? checkoutDestination(answer.redirectTo) : null;
    if (destination?.kind === "stripe") {
      go(destination.url);
      return { kind: "left" };
    }
    if (destination?.kind === "here") {
      go(destination.path);
      return { kind: "left" };
    }
    if (answer?.signIn) return { kind: "signIn", message: answer.error ?? "" };
    if (answer?.changed) return { kind: "changed", message: answer.changed };
    return { kind: "error", message: answer?.error ?? HOSTED_NOT_OPENED };
  } catch {
    return { kind: "error", message: HOSTED_NOT_OPENED };
  }
}
