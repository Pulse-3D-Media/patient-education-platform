import { SETUP_GAP_WORDS, type SetupGap } from "@/lib/clinic-setup";

/** What is still missing, in order, or that the clinic is open. Shown on this page and on the clinic's own page. */
export function SetupChecklist({ gaps, open }: { gaps: readonly SetupGap[]; open: boolean }) {
  if (open) return <p className="mt-2 text-[15px] text-[#5fb8d4]">Open by hand.</p>;
  if (gaps.length === 0) return <p className="mt-2 text-[15px] text-[#5fb8d4]">Ready to open.</p>;
  return (
    <div className="mt-2 text-[15px] text-[#f3b94d]">
      Still missing before it can open:
      <ul className="mt-1 list-disc pl-5">
        {gaps.map((gap) => (
          <li key={gap}>{SETUP_GAP_WORDS[gap]}</li>
        ))}
      </ul>
    </div>
  );
}
