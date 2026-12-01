import { StaffNotFound } from "@/components/ui/StaffNotFound";

/**
 * A link the admin's own clinic does not have (the pamphlet and the QR code by its code, the reactivate page by its id). One sentence, a way back.
 * In the clinic's light or dark mode (set by the admin layout) and the staff heading font, like the pages around it.
 */
export default function AdminNotFound() {
  return (
    <div className="staff-headings contents">
      <StaffNotFound backHref="/admin" backLabel="Back to the overview" />
    </div>
  );
}
