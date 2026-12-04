"use client";

import { StaffError } from "@/components/ui/StaffError";

/**
 * What an office admin sees if an admin page could not be drawn: the calm
 * message, Try again and a way back to the overview, with the staff heading
 * font. It sits inside the frame the admin layout draws (AdminChrome), as
 * the library's error page does, so the rail and pills stay; when the clinic
 * itself could not be read there is no frame and it fills the screen on its
 * own, in light.
 */
export default function AdminError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  return (
    <div className="staff-headings contents">
      <StaffError error={error} retry={retry} backHref="/admin" backLabel="Back to the overview" />
    </div>
  );
}
