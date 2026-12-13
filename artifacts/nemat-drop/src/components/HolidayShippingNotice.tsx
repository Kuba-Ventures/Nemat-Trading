import { useHolidayNotice } from "@/hooks/useHolidayShipping";

// Shown near the buy button and on checkout while the holiday shipping window
// is on. Renders nothing the rest of the year.
export default function HolidayShippingNotice({ className = "" }: { className?: string }) {
  const notice = useHolidayNotice();
  if (!notice) return null;
  return (
    <p
      role="status"
      className={`flex items-start gap-2 rounded border border-amber-400/30 bg-amber-400/[0.06] px-3 py-2 text-xs leading-snug text-amber-200 ${className}`}
    >
      <span aria-hidden className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" />
      <span>{notice}</span>
    </p>
  );
}
