interface FileEditorDismissalOptions {
  root: HTMLElement;
  editor: {
    hasTextFocus: () => boolean;
    collapseSelection: () => void;
    blur: () => void;
  };
  isBlocked: () => boolean;
  isIgnoredTarget?: (event: PointerEvent) => boolean;
  onDismiss: () => void;
}

export function clearFileEditorNativeSelection(root: HTMLElement | null): void {
  const selection = root?.ownerDocument.getSelection();
  if (!root || !selection || selection.rangeCount === 0) return;
  const shadowRoot = root.querySelector("diffs-container")?.shadowRoot;
  let node: Node | undefined;
  try {
    node = shadowRoot
      ? selection.getComposedRanges({ shadowRoots: [shadowRoot] })[0]?.startContainer
      : (selection.anchorNode ?? undefined);
  } catch {
    node = selection.anchorNode ?? undefined;
  }
  if (node && (root.contains(node) || shadowRoot?.contains(node))) selection.removeAllRanges();
}

function dismissFileEditorInteraction({
  root,
  editor,
  onDismiss,
}: Pick<FileEditorDismissalOptions, "root" | "editor" | "onDismiss">): void {
  const selection = root.ownerDocument.getSelection();
  const outsideRange =
    selection !== null &&
    !selection.isCollapsed &&
    selection.rangeCount === 1 &&
    !selection.getRangeAt(0).intersectsNode(root)
      ? selection.getRangeAt(0).cloneRange()
      : null;
  const backwards =
    selection !== null &&
    outsideRange !== null &&
    selection.anchorNode === outsideRange.endContainer &&
    selection.anchorOffset === outsideRange.endOffset;
  onDismiss();
  editor.collapseSelection();
  editor.blur();
  // Collapsing an editor selection can also move the document selection. Restore only
  // an outside range, so dismissal never revives the file selection it just collapsed.
  if (outsideRange?.startContainer.isConnected && outsideRange.endContainer.isConnected) {
    const { startContainer, startOffset, endContainer, endOffset } = outsideRange;
    selection?.setBaseAndExtent(
      backwards ? endContainer : startContainer,
      backwards ? endOffset : startOffset,
      backwards ? startContainer : endContainer,
      backwards ? startOffset : endOffset,
    );
  }
  // Pierre moves its own caret on Shift+Arrow, so a stale native caret would swallow the next click's selectionchange.
  clearFileEditorNativeSelection(root);
}

export function installFileEditorDismissal({
  root,
  editor,
  isBlocked,
  isIgnoredTarget,
  onDismiss,
}: FileEditorDismissalOptions): () => void {
  const handlePointerDown = (event: PointerEvent) => {
    if (isBlocked() || event.composedPath().includes(root) || isIgnoredTarget?.(event)) return;
    dismissFileEditorInteraction({ root, editor, onDismiss });
  };
  const handleKeyDown = (event: KeyboardEvent) => {
    // Capture phase, and stopped immediately: Monaco binds Escape itself, and
    // without taking it first the editor would keep focus after dismissing.
    if (event.key !== "Escape" || isBlocked() || !editor.hasTextFocus()) return;
    event.stopImmediatePropagation();
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    dismissFileEditorInteraction({ root, editor, onDismiss });
    // The blur leaves focus on the page, where the file dialog hears no keys.
    root.closest<HTMLElement>('[data-slot="dialog-popup"]')?.focus({ preventScroll: true });
  };

  // The editor's own document: a thread pop-out is another one.
  const doc = root.ownerDocument;
  doc.addEventListener("pointerdown", handlePointerDown, true);
  doc.addEventListener("keydown", handleKeyDown, true);
  return () => {
    doc.removeEventListener("pointerdown", handlePointerDown, true);
    doc.removeEventListener("keydown", handleKeyDown, true);
  };
}
