/** Set by the mounted, open overlay: moves the keyboard into it (editor, or the shell meanwhile). */
let active: { focus: () => void; previousFocus: Element | null } | null = null;

export function registerScratchpadFocus(
  focus: () => void,
  previousFocus: Element | null,
): () => void {
  active = { focus, previousFocus };
  return () => {
    if (active?.focus === focus) active = null;
  };
}

/**
 * For the command palette's focus return: an open scratchpad takes the keyboard back and the
 * palette restores nothing. False when no overlay is mounted and open.
 */
export function handOffFocusToScratchpad(): boolean {
  if (active === null) return false;
  active.focus();
  return true;
}

/** Capture before search takes focus: its dialog outlives the editor that opened it. */
export function scratchpadSearchReturnFocus(focusComposer: () => void) {
  if (!active || !document.activeElement?.closest("[data-scratchpad-overlay]")) return undefined;
  const { previousFocus } = active;
  return () => {
    if (
      previousFocus instanceof HTMLElement &&
      previousFocus !== document.body &&
      previousFocus.isConnected
    ) {
      return previousFocus;
    }
    // The dialog removes inert from the composer after its cleanup.
    queueMicrotask(focusComposer);
    return false;
  };
}
