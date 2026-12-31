import { useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";

// The folds clip with `max-h-44`, which is 11rem.
const FOLDED_HEIGHT_REM = 11;

/**
 * True when `text` likely renders at twice the folded height. It leans towards folding: a wrong
 * yes is a small growth that the observer makes before the paint, but a wrong no on a very tall
 * text can lose the reader's place.
 */
export function isLikelyTallText(text: string): boolean {
  let lines = 0;
  for (const line of text.split("\n")) {
    lines += Math.max(1, Math.ceil(line.length / 100));
    if (lines >= 24) return true;
  }
  return false;
}

/**
 * Put `ref` on the unclipped content inside a fold. `tallEnough` is true when that content is at
 * least twice the folded height, so opening a fold always at least doubles what was on screen.
 */
export function useTallEnoughToFold(enabled = true, likelyTall = false) {
  const ref = useRef<HTMLDivElement>(null);
  // Mesura: Legend List measures the first commit. If a long text folds only after that, the
  // content can end above the reader, and the browser's clamp leaves them at the newest message.
  const [tallEnough, setTallEnough] = useState(likelyTall);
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
