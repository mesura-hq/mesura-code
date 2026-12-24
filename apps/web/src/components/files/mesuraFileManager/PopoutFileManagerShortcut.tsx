import { useEffect, useEffectEvent } from "react";

import { useCommandHandlers } from "~/commands/commandRegistry";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { registerCommands } from "~/shortcuts/dispatcher";

import { useOpenFileManager } from "./useOpenFileManager";

/**
 * `fileTree.miller` in a thread pop-out, from its chord and from the panel launcher's row.
 * `MesuraChatRouteLayer` owns the command only in the main window.
 */
export function PopoutFileManagerShortcut() {
  const view = useOwnerWindow();
  const open = useOpenFileManager();
  const openFileManager = useEffectEvent(open);
  useCommandHandlers({ "fileTree.miller": open });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the pop-out's chord with upstream's dispatcher; cleanup removes the scope
  useEffect(
    () =>
      registerCommands(
        {
          "fileTree.miller": (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) openFileManager();
          },
        },
        { view, capture: true },
      ),
    [view],
  );
  return null;
}
