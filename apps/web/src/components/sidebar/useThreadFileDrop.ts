import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useState } from "react";
import { setFileDragActive } from "../Sidebar.logic";
import { makeWorkspaceFileDropHandlers } from "../chat/workspaceFileDrop";

export type ThreadFileDrop = (ref: ScopedThreadRef, files: File[]) => void;

export function useThreadFileDrop(threadRef: ScopedThreadRef, onDrop: ThreadFileDrop | undefined) {
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const fileDropHandlers = onDrop
    ? makeWorkspaceFileDropHandlers({
        setDragActive: (active) => setFileDragActive(setIsFileDragOver, active),
        addFiles: (files) => onDrop(threadRef, files),
        addFolders: () => {},
      })
    : undefined;
  return { isFileDragOver, fileDropHandlers };
}
