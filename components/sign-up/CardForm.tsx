"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { Category } from "@/lib/categories";
import { arrivedWithoutPageLoad, planHref, SIGN_UP_PATHS } from "@/lib/sign-up-steps";
import { isTestPublishableKey, STRIPE_JS_URL } from "@/lib/stripe-pages";
import { createScriptLoader, drawCardForm, payOnStripePage, type Phase, type ScriptTag, type StripeEmbeddedCheckout, type StripeFactory } from "./card-form-flow";
import { startSignUpCardAction, startSignUpCheckoutAction } from "@/app/admin/billing/actions";

/**
 * Stripe's card form, drawn inside our own sign-up payment step (Evan, 2026-11-20:
 * "can we not put the card capture on here?").
 *
 * HOW IT WORKS, in plain words:
 *
 *   1. When the page opens, this asks our server for a payment page, exactly as
 *      "Pay" did before (startSignUpCardAction: the same checks, the same prices
 *      worked out on the server, the same one-attempt and one-first-payment
 *      guards). Instead of an address on Stripe's site, the server answers with
 *      a one-time value that lets Stripe draw that one payment page here.
 *   2. Stripe's own script (loaded from js.stripe.com, never copied into our
 *      files) draws the form inside a frame that belongs to Stripe. The card
 *      number, the date and the three digits are typed into Stripe's frame and
 *      go straight to Stripe. Our page, our server, our logs and our database
 *      never see them.
 *   3. Stripe's frame has its own Pay button, the express buttons (Apple Pay,
 *      Google Pay, Link) the Stripe account offers, its own message for a
 *      declined card, and its own bank check (3-D Secure) when a card needs one.
 *   4. When Stripe says the payment went through, this goes to /onboarding/done,
 *      which still waits for Stripe's notification that the invoice was PAID
 *      before the clinic opens. Nothing here opens anything.
 *
 * WHEN IT CANNOT LOAD OR START (Stripe's script blocked, a slow network, a refusal), the page says so and
 * offers Try again and "Pay on Stripe's page" (Stripe's hosted page, the same checkout), so a new clinic can
 * always pay. The loading message has a time limit (CARD_FORM_TIME_LIMIT_MS) and then does the same.
 *
 * THE PAGE MUST BE LOADED AS A PAGE OF ITS OWN: only its content policy lets Stripe in, and a browser keeps
 * the policy of the page it first loaded. Every way here is a plain link or a full load; if the page was
 * reached by an in-app move anyway, it loads itself again before doing anything (arrivedWithoutPageLoad).
 *
 * Opening the page again, in a second tab, or after a refresh gets the same
 * payment page back from the server, so a second subscription cannot be made
 * this way. If the payment already went through, the server says so and this
 * goes straight to /onboarding/done.
 *
 * TEST MODE ONLY: it draws nothing with a publishable key that is not "pk_test_"
 * (the page checks too, and falls back to Stripe's hosted page). The page itself
 * is only reachable where checkout is open, so on the production deployment
 * neither this nor Stripe's script is ever loaded.
 */

declare global {
  interface Window {
    Stripe?: StripeFactory;
  }
}

/** Stripe's script, added to the page once and shared between tries (createScriptLoader says how). */
let scriptLoader: ReturnType<typeof createScriptLoader> | null = null;
function stripeScript() {
  scriptLoader ??= createScriptLoader({
    url: STRIPE_JS_URL,
    stripe: () => window.Stripe,
    createScript: () => document.createElement("script") as unknown as ScriptTag,
    append: (tag) => document.head.appendChild(tag as HTMLScriptElement),
  });
  return scriptLoader;
}

/**
 * Stripe allows one card form on a page at a time. The one on screen now, so a
 * new one (Try again, or React drawing the page twice while developing) first
 * takes the old one down.
 */
let onScreen: StripeEmbeddedCheckout | null = null;

export function CardForm({
  plan,
  versionId,
  totalCents,
  publishableKey,
}: {
  plan: { categories: Category[]; seats: number; interval: "MONTH" | "YEAR" };
  versionId: string;
  totalCents: number;
  /** Stripe's test publishable key, read on the server (NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY). */
  publishableKey: string;
}) {
  const router = useRouter();
  const target = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  // Pressing Try again adds one, which draws the form afresh.
  const [tries, setTries] = useState(0);
  // "Pay on Stripe's page" in the problem state: null (not pressed), "opening", or the server's sentence.
  const [hosted, setHosted] = useState<string | null>(null);

  // The picks, joined, so the effect below runs again only when the plan itself changes.
  const categories = plan.categories.join(",");

  /** What was picked and which total was on screen. The server works the price out again and never charges these. */
  function planForm(): FormData {
    const form = new FormData();
    for (const category of plan.categories) form.append("categories", category);
    form.append("seats", String(plan.seats));
    form.append("interval", plan.interval);
    form.append("seenVersionId", versionId);
    form.append("seenTotalCents", String(totalCents));
    return form;
  }

  /**
   * The way out when the card form cannot load or start (Stripe's script blocked by an ad blocker or a clinic's
   * network, a key from another Stripe account, a slow connection): Stripe's own hosted payment page, exactly what
   * the page offers when there is no publishable key (payOnStripePage in card-form-flow.ts).
   */
  async function payOnStripe() {
    setHosted("opening");
    const outcome = await payOnStripePage(
      () => startSignUpCheckoutAction(null, planForm()),
      (address) => window.location.assign(address),
    );
    if (outcome.kind === "left") return;
    setHosted(outcome.kind === "error" ? outcome.message : null);
    if (outcome.kind === "signIn") setPhase({ kind: "problem", message: outcome.message, signIn: true });
    if (outcome.kind === "changed") setPhase({ kind: "changed", message: outcome.message });
  }

  useEffect(() => {
    // Arrived by an in-app move? Then this page runs under the policy of the page before it, which blocks
    // Stripe's script. Load this same address again as a page of its own, before asking the server for anything.
    const loaded = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (arrivedWithoutPageLoad(loaded?.name)) {
      window.location.replace(window.location.href);
      return;
    }

    // What was picked and which total was on screen. The server works the price out again and never charges these.
    const form = new FormData();
    for (const category of categories.split(",")) form.append("categories", category);
    form.append("seats", String(plan.seats));
    form.append("interval", plan.interval);
    form.append("seenVersionId", versionId);
    form.append("seenTotalCents", String(totalCents));

    const script = stripeScript();
    return drawCardForm({
      testKey: isTestPublishableKey(publishableKey),
      loadScript: () => script.load(),
      abandonScript: () => script.abandon(),
      askServer: () => startSignUpCardAction(form),
      makeForm: (factory, clientSecret, onComplete) =>
        factory(publishableKey).createEmbeddedCheckoutPage({ fetchClientSecret: async () => clientSecret, onComplete }),
      target: () => target.current,
      setPhase,
      goHere: (path) => router.push(path),
      // The clinic still opens only when Stripe's notification says the invoice was paid; /onboarding/done waits for that.
      paid: () => router.push(SIGN_UP_PATHS.done),
      onScreen: (form, how) => {
        if (how === "take-down-previous") {
          if (onScreen && onScreen !== form) onScreen.destroy();
          onScreen = form;
        } else if (onScreen === form) onScreen = null;
      },
      timers: { set: (run, ms) => window.setTimeout(run, ms), clear: (handle) => window.clearTimeout(handle as number) },
    });
  }, [categories, plan.seats, plan.interval, versionId, totalCents, publishableKey, tries, router]);

  return (
    <div>
      {phase.kind === "problem" && (
        <div role="alert" className="mb-4 flex gap-3 rounded-xl border border-warn/40 bg-warn/10 px-5 py-4 text-[15px] text-ink">
          <span aria-hidden="true" className="text-warn">
            ⚠
          </span>
          <div>
            <p>{phase.message}</p>
            <div className="mt-3 flex flex-wrap gap-3">
              {phase.signIn ? (
                <a href={`/sign-in?redirect_url=${encodeURIComponent(planHref(plan))}`} className="font-semibold text-brand-bright underline underline-offset-2">
                  Sign in
                </a>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setHosted(null);
                      setPhase({ kind: "loading" });
                      setTries((n) => n + 1);
                    }}
                    className="font-semibold text-brand-bright underline underline-offset-2"
                  >
                    Try again
                  </button>
                  <button type="button" onClick={payOnStripe} disabled={hosted === "opening"} className="font-semibold text-brand-bright underline underline-offset-2 disabled:opacity-60">
                    {hosted === "opening" ? "Opening Stripe..." : "Pay on Stripe’s page"}
                  </button>
                </>
              )}
            </div>
            {hosted && hosted !== "opening" && (
              <p className="mt-3 font-medium text-problem">
                {hosted}
              </p>
            )}
          </div>
        </div>
      )}

      {phase.kind === "changed" && (
        <div role="alert" className="mb-4 rounded-xl border border-warn/40 bg-warn/10 px-5 py-4 text-[15px] text-ink">
          <p>{phase.message}</p>
          <button
            type="button"
            onClick={() => {
              // A full page load, so the server draws the new total and the form starts afresh with it. (Refreshing in
              // place could leave "Loading" up for good when the total and version came back the same.)
              setPhase({ kind: "loading" });
              window.location.reload();
            }}
            className="mt-3 font-semibold text-brand-bright underline underline-offset-2"
          >
            Show the new total
          </button>
        </div>
      )}

      {/* Stripe's frame goes in here. It sets its own height; the box only keeps the page from jumping while it loads.
          Hidden (never removed, so Try again can draw into it) while a sentence above says the form is not there. */}
      <div className={`relative min-h-[420px] overflow-hidden rounded-xl border border-line bg-white ${phase.kind === "problem" || phase.kind === "changed" ? "hidden" : ""}`}>
        {(phase.kind === "loading" || phase.kind === "finishing") && (
          <p aria-live="polite" className="absolute inset-x-0 top-10 text-center text-[15px] text-ink-soft">
            {phase.kind === "loading" ? "Loading the secure card form..." : "Payment sent. Confirming it with Stripe..."}
          </p>
        )}
        <div ref={target} data-card-form="" />
      </div>
    </div>
  );
}
