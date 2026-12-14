import { useGT } from "gt-react";

/**
 * A caret under the bar where usage would be by now at an even pace: used up to it, the window
 * runs out exactly at its reset. Clamped by its half-width so it stays under the bar at 0% and
 * 100%.
 */
export function AccountLimitPaceCaret(props: { readonly pacePercent: number }) {
  const gt = useGT();
  const percent = Math.round(props.pacePercent);
  return (
    <>
      <span className="sr-only">{gt`Even pace: ${{ percent }}% used by now`}</span>
      <span
        aria-hidden
        className="absolute top-1.5 size-0 -translate-x-1/2 border-x-3 border-b-4 border-x-transparent border-b-foreground/55"
        data-pace-caret
        style={{ left: `clamp(3px, ${props.pacePercent}%, calc(100% - 3px))` }}
      />
    </>
  );
}
