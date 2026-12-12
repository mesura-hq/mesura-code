import { createContext, useContext, useLayoutEffect, useEffect, useRef, useState } from "react";
import type { RightPanelSurface } from "../../rightPanelStore";
import type { MonacoFileSurfaceControl } from "./monaco/MonacoFileSurface";

export const ExternalEditingContext = createContext<((editing: boolean) => void) | null>(null);

interface ExternalEdit {
  readonly scope: string;
  readonly path: string;
  readonly status: "editing" | "settling" | "failed";
}

// Keep the outgoing buffer mounted while the last Neovim input reaches Monaco.
// The latest requested path wins if the user navigates again during the flush.
export function useExternalFileEdit(scope: string, requested: string | null) {
  const control = useRef<MonacoFileSurfaceControl | null>(null);
  const [approved, setApproved] = useState<ExternalEdit | null>(null);
  const active = approved?.scope === scope ? approved : null;
  if (approved && !active) setApproved(null);
  const notify = useContext(ExternalEditingContext);
  const editing = active !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register the editor before a tab switch can unmount it
  useLayoutEffect(() => {
    if (!editing || !notify) return;
    notify(true);
    return () => notify(false);
  }, [editing, notify]);
  const stop = () => {
    if (active) setApproved({ ...active, status: "settling" });
  };
  if (active?.status === "editing" && requested !== active.path) stop();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- wait for the outgoing editor's Neovim snapshot before switching files
  useEffect(() => {
    if (active?.status !== "settling") return;
    const settle = control.current?.settle() ?? Promise.resolve();
    void settle.then(
      () => setApproved((current) => (current === active ? null : current)),
      () =>
        setApproved((current) => (current === active ? { ...active, status: "failed" } : current)),
    );
  }, [active]);

  return {
    control,
    path: active?.path ?? requested,
    editing,
    settling: active?.status === "settling",
    failed: active?.status === "failed",
    approve: (path: string) => setApproved({ scope, path, status: "editing" }),
    revoke: () => setApproved(null),
    stop,
  };
}

export function useExternalEditSurface(requested: RightPanelSurface | null, visible: boolean) {
  const [editingExternal, setEditingExternal] = useState(false);
  // A different surface (including a keyed attachment) would unmount the
  // editor before Neovim replies. Request no file until the editor releases it.
  const surface: RightPanelSurface | null =
    editingExternal && (!visible || requested?.kind !== "file" || requested.attachment)
      ? { kind: "files", id: "files" }
      : requested;
  return { surface, setEditingExternal };
}
