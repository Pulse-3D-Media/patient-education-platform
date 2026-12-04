"use client";

import { SignOutButton } from "@clerk/nextjs";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { setMyPatientNameAction } from "@/app/library/[category]/actions";
import { SenderNameForm } from "@/components/ui/SenderNameForm";

/**
 * The join screen's form: the shared name and credential editor (the same one
 * People and the Send panel use), with "Join the library" as its
 * button, and "Not you? Sign out" under it. It opens on the name from their
 * account with no credential, which is what patients would see if they
 * skipped it. Once the server has saved, the library opens, where the menu
 * shows "Take the tour" until the tour is started.
 *
 * "Skip for now" goes on to the library without saving anything, so nobody is
 * ever held here: the name can be set later from the Send panel.
 *
 * Both go to `next`: the library home, or, for the account owner of a clinic
 * whose setup is still ahead (invited by Pulse staff), the welcome dialog.
 */
export function JoinForm({ defaultName, next }: { defaultName: string | null; next: string }) {
  const router = useRouter();
  return (
    <div className="mt-6">
      <SenderNameForm
        idPrefix="join"
        current={defaultName}
        heading="Your name, as patients will see it on the links you send."
        saveLabel="Join the library"
        // Evan, 2026-11-20: no helper sentences under the boxes here; "Patients will see" stays as the live result.
        plain
        onSave={(choice) => setMyPatientNameAction(choice)}
        // The library home (or the owner's welcome dialog). Its menu shows "Take the tour" until the tour is started in this browser (components/tour/TourNotice.tsx).
        onSaved={() => router.push(next)}
      />
      <p className="mt-4">
        <Link href={next} className="inline-flex min-h-11 items-center text-[15px] font-semibold text-brand underline-offset-2 hover:underline">
          Skip for now
        </Link>
      </p>
      <p className="mt-2 text-[15px] text-ink-soft">
        Not you?{" "}
        <SignOutButton redirectUrl="/sign-in">
          <button type="button" className="inline-flex min-h-11 items-center font-semibold text-brand underline-offset-2 hover:underline">
            Sign out
          </button>
        </SignOutButton>
      </p>
    </div>
  );
}
