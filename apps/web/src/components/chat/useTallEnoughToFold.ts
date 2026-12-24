import { useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";

// The folds clip with `max-h-44`, which is 11rem.
const FOLDED_HEIGHT_REM = 11;

/**
 * True when the source is long enough to be twice the folded height even as small code on the
 * widest chat. The observer below corrects the exceptions, such as one very long link.
 */
export function isCertainlyTallText(text: string): boolean {
  let lines = 0;
  for (const line of text.split("\n")) {
    if (line.trim() !== "") lines += Math.ceil(line.length / 400);
    if (lines >= 24) return true;
  }
  return false;
}

/**
 * Put `ref` on the unclipped content inside a fold. `tallEnough` is true when that content is at
 * least twice the folded height, so opening a fold always at least doubles what was on screen.
 */
export function useTallEnoughToFold(enabled = true, certainlyTall = false) {
  const ref = useRef<HTMLDivElement>(null);
  // Mesura: Legend List measures the first commit. If a long text folds only after that, the
  // content can end above the reader, and the browser's clamp leaves them at the newest message.
  const [tallEnough, setTallEnough] = useState(certainlyTall);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the fold depends on the rendered height, which only the DOM knows
  useLayoutEffect(() => {
    const content = ref.current;
    if (!enabled || !content) return;
    // The observer reports after the browser's own layout and flushes before paint, so the first
    // frame is already folded. Measuring here instead would force a layout mid-commit.
    return observeResize(content, (entries) => {
      const height = entries.at(-1)?.borderBoxSize[0]?.blockSize ?? content.offsetHeight;
      const remPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      setTallEnough(height >= FOLDED_HEIGHT_REM * 2 * remPx);
    });
  }, [enabled]);
  return { ref, tallEnough: enabled && tallEnough };
}
