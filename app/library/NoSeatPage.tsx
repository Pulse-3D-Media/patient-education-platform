"use client";

import { SignOutButton } from "@clerk/nextjs";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { takeMySeatAction } from "@/app/admin/people/actions";
import type { NoSeatHelp } from "@/lib/seats";

/**
 * What every library page shows someone signed in to an open clinic who
 * holds no seat (decided by Evan on 2026-12-02: "Everyone needs a seat", and
 * someone without one is "Shut out"). No videos, no rows, nothing playable:
 * the page that asked for this drew nothing else.
 *
 * Which words is noSeatHelp() in lib/seats.ts, decided on the server:
 *
 *   ask     a member: ask the clinic's office admin.
 *   people  an office admin or the owner, when no seat is free: links to
 *           People (free a seat) and Billing (add one, with the price shown
 *           before anything is bought). Both stay open to them.
 *   take    an office admin, or the owner, with a seat free (for the owner,
 *           one that could not be given a moment ago): one tap takes it (the
 *           server checks everything again).
 *
 * Hiding the library is not the check: every library page and action asks
 * the seat on the server (lib/library-seat.ts).
 */
export function NoSeatPage({ clinicName, help }: { clinicName: string; help: NoSeatHelp }) {
  return (
    <main className="px-5 py-6 sm:px-8">
      <div className="mx-auto max-w-xl py-10">
        <p className="text-sm font-medium uppercase tracking-wider text-ink-muted">{clinicName}</p>
        <h1 className="mt-2 text-2xl font-semibold sm:text-3xl">You do not have a seat at {clinicName} yet.</h1>
        {help === "ask" && <p className="mt-3 text-ink-soft">Everyone who uses the library needs a seat. Ask your office admin for one.</p>}
        {help === "people" && (
          <>
            <p className="mt-3 text-ink-soft">
              Everyone who uses the library needs a seat, admins included, and every seat your clinic pays for is taken. Free one on the People page (take a seat away
              from someone, who stays in the clinic), or add one on Billing, where you see the price before anything is bought.
            </p>
            <div className="mt-5 flex flex-wrap gap-3">
              <Link href="/admin/people" className="inline-flex h-11 items-center rounded-lg bg-brand px-5 text-sm font-medium text-on-brand transition hover:bg-brand-hover">
                Go to People
              </Link>
              <Link
                href="/admin/billing"
                className="inline-flex h-11 items-center rounded-lg border border-line-strong px-5 text-sm font-medium text-ink-soft transition hover:border-brand hover:text-ink"
              >
                Go to Billing
              </Link>
            </div>
          </>
        )}
        {help === "take" && <TakeSeat />}
        <SignOutButton>
          <button
            type="button"
            className="mt-8 inline-flex h-11 items-center rounded-lg border border-line-strong px-5 text-sm font-medium text-ink-soft transition hover:border-brand hover:text-ink"
          >
            Sign out
          </button>
        </SignOutButton>
      </div>
    </main>
  );
}

/** An admin's or the owner's one tap: take the free seat, then redraw the page, which then shows the library. */
function TakeSeat() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function take() {
    if (pending) return;
    setError(null);
    startTransition(async () => {
      try {
        const result = await takeMySeatAction();
        if (result.error) setError(result.error);
        else router.refresh();
      } catch {
        setError("We could not confirm that just now. Try again in a moment.");
      }
    });
  }

  return (
    <div className="mt-3 text-ink-soft">
      <p>Everyone who uses the library needs a seat, and your clinic has one free.</p>
      <button
        type="button"
        onClick={take}
        disabled={pending}
        className="mt-5 inline-flex h-11 items-center rounded-lg bg-brand px-5 text-sm font-medium text-on-brand transition hover:bg-brand-hover disabled:opacity-60"
      >
        {pending ? "Taking a seat..." : "Take a seat"}
      </button>
      {error && (
        <p role="alert" className="mt-2 text-sm text-warn">
          {error}
        </p>
      )}
    </div>
  );
}
