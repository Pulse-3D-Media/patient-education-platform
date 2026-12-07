import type { InvitationView, SeatedPerson } from "@/lib/seat-changes";
import { seatCountWords, type SeatSummary } from "@/lib/seats";

/**
 * Who holds each seat at one clinic, for Pulse staff (Evan, 2026-12-02).
 * Read-only: no buttons. Seats are given and taken by the clinic's own
 * admins on /admin/people, never from /pulse.
 *
 * Four groups, in this order:
 *   1. Holds a seat: each person's name, the name patients see, email and role (owner, admin, member).
 *   2. Waiting: people in the clinic with no seat, so they cannot use the library.
 *   3. Invitations holding a seat: open invitations sent from People.
 *   4. How many seats are free.
 *
 * Everything here comes from what the page already read (the seat board that
 * checkSeats returns, and the seat counts from our own tables), so this adds
 * no query of its own. A clinic is small, but each list still stops at
 * ROSTER_LIMIT rows and says how many more there are (rule 8).
 *
 * When Clerk could not be read, people is null: names are not known, so the
 * roster says so plainly and shows only the counts from our own records.
 */

/** The most rows any one group shows. */
export const ROSTER_LIMIT = 100;

type Props = {
  /** Everyone in the clinic with where they stand, or null when Clerk could not be read. */
  people: SeatedPerson[] | null;
  /** Open invitations, or null when Clerk could not list them. */
  invitations: InvitationView[] | null;
  /** The seat counts, from our own tables. */
  seats: SeatSummary;
};

/** "Owner", "Admin" or "Member": the owner is always named as such, whatever their Clerk role. */
export function roleWords(person: Pick<SeatedPerson, "isOwner" | "role">): string {
  if (person.isOwner) return "Owner";
  return person.role === "admin" ? "Admin" : "Member";
}

export function SeatRoster({ people, invitations, seats }: Props) {
  if (people === null) {
    return (
      <div>
        <h3 className="text-base font-semibold">Who holds each seat</h3>
        <p className="mt-2 rounded-lg border border-white/15 p-3 text-[15px] text-[#bfbfbf]">
          Names could not be read from Clerk just now, so who holds each seat cannot be shown. From our own records: {seatCountWords(seats)}, {seats.free}{" "}
          free. Open this page again in a minute.
        </p>
      </div>
    );
  }

  // Owner first, then admins, then members; listPeople has already sorted by name within each.
  const rank = (person: SeatedPerson) => (person.isOwner ? 0 : person.role === "admin" ? 1 : 2);
  const ordered = [...people].sort((a, b) => rank(a) - rank(b));
  const holders = ordered.filter((person) => person.seat === "held");
  const waiting = ordered.filter((person) => person.seat === "waiting");
  const held = invitations?.filter((invitation) => invitation.holdsSeat) ?? null;

  return (
    <div className="flex flex-col gap-6">
      <Group title={`Holds a seat (${holders.length})`} empty="Nobody holds a seat." isEmpty={holders.length === 0}>
        {holders.length > 0 && <PersonTable people={holders} />}
      </Group>

      <Group title={`Waiting, no seat (${waiting.length})`} empty="Nobody is waiting." isEmpty={waiting.length === 0}>
        {waiting.length > 0 && <PersonTable people={waiting} />}
      </Group>

      <Group
        title={held === null ? "Invitations holding a seat" : `Invitations holding a seat (${held.length})`}
        empty={held === null ? "Invitations could not be read from Clerk just now." : "No open invitation holds a seat."}
        isEmpty={!held || held.length === 0}
      >
        {held && held.length > 0 && (
          <Table head={["Email", "Role", "Sent"]}>
            {held.slice(0, ROSTER_LIMIT).map((invitation) => (
              <tr key={invitation.id} className="border-b border-white/5 last:border-b-0">
                <td className="px-3 py-2">{invitation.email}</td>
                <td className="px-3 py-2 text-[#bfbfbf]">{invitation.role === "admin" ? "Admin" : "Member"}</td>
                <td className="px-3 py-2 text-[#bfbfbf]">{new Date(invitation.createdAt).toLocaleDateString("en-US", { timeZone: "America/Denver", dateStyle: "medium" })}</td>
              </tr>
            ))}
          </Table>
        )}
        {held && <More shown={Math.min(held.length, ROSTER_LIMIT)} total={held.length} />}
      </Group>

      <p className="text-[15px] text-[#bfbfbf]">
        <span className="font-semibold text-white">
          {seats.free} {seats.free === 1 ? "seat is" : "seats are"} free.
        </span>{" "}
        {seatCountWords(seats)}. Read-only here: the clinic&apos;s admins give and take seats on their People page.
      </p>
    </div>
  );
}

function Group({ title, empty, isEmpty, children }: { title: string; empty: string; isEmpty: boolean; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="mb-2 text-base font-semibold">{title}</h3>
      {!isEmpty ? children : <p className="text-sm text-ink-muted">{empty}</p>}
    </section>
  );
}

function PersonTable({ people }: { people: SeatedPerson[] }) {
  return (
    <>
      {/* "Patients see": the name and title the person chose on the join screen (or an admin typed on People), the words on
          the links they send. The Name column is their Clerk account name, which that screen never changes. */}
      <Table head={["Name", "Patients see", "Email", "Role"]}>
        {people.slice(0, ROSTER_LIMIT).map((person) => (
          <tr key={person.userId} className="border-b border-white/5 last:border-b-0">
            <td className="px-3 py-2">{person.name}</td>
            <td className="px-3 py-2 text-[#bfbfbf]">{person.typedPatientName ?? <span className="text-ink-muted">Not chosen yet</span>}</td>
            <td className="px-3 py-2 text-[#bfbfbf]">{person.email}</td>
            <td className="px-3 py-2 text-[#bfbfbf]">{roleWords(person)}</td>
          </tr>
        ))}
      </Table>
      <More shown={Math.min(people.length, ROSTER_LIMIT)} total={people.length} />
    </>
  );
}

function Table({ head, children }: { head: string[]; children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-left text-[15px]">
        <thead className="text-xs uppercase tracking-wider text-ink-muted">
          <tr className="border-b border-white/10">
            {head.map((label) => (
              <th key={label} className="px-3 py-2 font-medium">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

/** "Showing the first 100 of 140." when a list was cut short; nothing otherwise. */
function More({ shown, total }: { shown: number; total: number }) {
  if (total <= shown) return null;
  return (
    <p className="mt-2 text-sm text-ink-muted">
      Showing the first {shown} of {total}.
    </p>
  );
}
