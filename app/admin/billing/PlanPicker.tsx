"use client";

import type { BillingInterval } from "@prisma/client";
import type { Category } from "@/lib/categories";
import { useRouter } from "next/navigation";
import { useActionState, useEffect, useMemo, useState } from "react";
import { PRIMARY_BUTTON } from "@/components/ui/styles";
import { PULSE_CONTACT_URL } from "@/lib/brand";
import { engineInterval } from "@/lib/checkout-rules";
import { extraSeatWords, quote, type PricingConfig, type Quote } from "@/lib/pricing";
import { checkoutDestination } from "@/lib/stripe-pages";
import { startCheckoutAction } from "./actions";
import type { CategoryOption } from "./checkout-view";
import { CategoryChoices, IntervalChoices, RunningTotal, SeatsField } from "./PlanFields";

/**
 * The plan picker on /admin/billing: categories, seats, monthly or
 * yearly, the total, and the button that goes to Stripe.
 *
 * A client component because the total has to follow the picks as they are
 * made. The arithmetic is the same pricing engine the server uses
 * (lib/pricing.ts, which is safe for the browser), fed the active prices
 * the page handed down. WHAT IS SHOWN HERE IS NEVER WHAT IS CHARGED BECAUSE
 * IT WAS SHOWN HERE: pressing the button sends the picks, and the server
 * works the price out again from its own numbers. The form also says which
 * total was on screen, and if the server's differs, nothing is made and the
 * new total is shown for the admin to accept.
 *
 * The total is kept in view while picking (RunningTotal, pinned to the
 * bottom of the screen and labelled an estimate); the box under it says
 * what the plan includes and how it is charged.
 *
 * The picks are ordinary React state, so when the action comes back with a
 * message (a refusal, a lost connection, a changed total) everything that
 * was picked is still picked.
 */
export function PlanPicker({
  versionId,
  config,
  options,
  initial,
}: {
  versionId: string;
  config: PricingConfig;
  options: CategoryOption[];
  initial: { categories: Category[]; seats: number; interval: BillingInterval };
}) {
  const router = useRouter();
  const [state, action, pending] = useActionState(startCheckoutAction, null);
  const [picked, setPicked] = useState<Category[]>(initial.categories);
  const [seatsText, setSeatsText] = useState(String(initial.seats));
  const [every, setEvery] = useState<BillingInterval>(initial.interval);

  const sellable = useMemo(() => options.filter((option) => option.availability === "sellable").map((option) => option.value), [options]);
  // The categories' current names, from the server, for the receipt line.
  const names = useMemo(() => Object.fromEntries(options.map((option) => [option.value, option.label])), [options]);
  // The whole library as the server sees it, so the full library here includes every category the server's does.
  const library = useMemo(
    () => ({ all: options.map((option) => option.value), comingSoon: options.filter((option) => option.availability === "coming-soon").map((option) => option.value) }),
    [options],
  );
  const seats = /^\d{1,5}$/.test(seatsText.trim()) ? Number(seatsText.trim()) : 0;
  const clinicMax = config.seats.clinicMax;
  const tooManySeats = seats > clinicMax;

  // Both intervals are quoted so each choice can show its own total.
  const quoteFor = (which: BillingInterval): Quote | null => {
    if (picked.length === 0 || seats < 1) return null;
    const result = quote(config, { seats, categories: picked, interval: engineInterval(which), founding: false, practiceType: "clinic", sellable, labels: names, library });
    return result.ok ? result.quote : null;
  };
  const monthly = quoteFor("MONTH");
  const yearly = quoteFor("YEAR");
  const current = every === "YEAR" ? yearly : monthly;
  const amounts = current?.amounts ?? null;

  // The server answered with Stripe's address (or, for an attempt that was
  // already paid, the return page). Go there, but only if it really is one
  // of those two (checkoutDestination); anything else is ignored.
  useEffect(() => {
    if (!state?.redirectTo) return;
    const destination = checkoutDestination(state.redirectTo);
    if (destination?.kind === "here") router.push(destination.path);
    else if (destination?.kind === "stripe") window.location.assign(destination.url);
  }, [state, router]);

  const toggle = (category: Category) =>
    setPicked((now) => (now.includes(category) ? now.filter((value) => value !== category) : [...now, category]));

  const leaving = pending || Boolean(state?.redirectTo);

  return (
    <form action={action} className="mt-4 flex flex-col gap-6">
      <p className="rounded-lg border border-warn/40 bg-warn/10 px-4 py-3 text-[15px] text-ink-soft">
        <strong className="font-semibold text-warn">Test mode.</strong> This is Stripe&rsquo;s test system, so no real card is charged. To try it, pay
        with the card number 4242 4242 4242 4242, any date in the future and any three digits.
      </p>

      <CategoryChoices config={config} options={options} picked={picked} onToggle={toggle} />

      <SeatsField
        id="plan-seats"
        value={seatsText}
        onChange={setSeatsText}
        help={["One for each person who will use the library. The account owner does not need one: take one only if you will use the library yourself. At least one.", extraSeatWords(config, every)].filter(Boolean).join(" ")}
      />

      <IntervalChoices config={config} chosen={every} onChoose={setEvery} monthlyCents={monthly?.amounts?.totalCents ?? null} yearlyCents={yearly?.amounts?.totalCents ?? null} />

      <RunningTotal heading="Total" amounts={amounts} what={current ? { fullLibrary: current.fullLibrary, names: current.selectedCategories.map((category) => names[category] ?? category) } : null} tooManySeats={tooManySeats} clinicMax={clinicMax} />

      {/* The box that said what the plan includes and how it is charged came off (Evan, 2026-11-30); Stripe's page shows the charge before anything is paid.
          Past the self-serve limit there is still a way forward. */}
      {tooManySeats && (
        <p className="text-[15px] text-ink-soft">
          <a href={PULSE_CONTACT_URL} className="font-medium text-brand-bright underline underline-offset-2">
            Schedule a call with Pulse 3D
          </a>
        </p>
      )}

      {/* What the admin was looking at when they pressed the button. The server compares these with its own numbers and never charges them. */}
      <input type="hidden" name="interval" value={every} />
      <input type="hidden" name="seenVersionId" value={versionId} />
      <input type="hidden" name="seenTotalCents" value={amounts ? String(amounts.totalCents) : ""} />

      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={leaving || !amounts || tooManySeats} className={`${PRIMARY_BUTTON} h-12 px-6 text-[15px]`}>
          {leaving ? "Opening Stripe..." : "Continue to payment"}
        </button>
        <span aria-live="polite" className="text-[15px]">
          {state?.error && <span className="text-warn">{state.error}</span>}
          {state?.changed && <span className="text-warn">{state.changed}</span>}
        </span>
      </div>
    </form>
  );
}
