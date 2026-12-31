import { useReturnToMainWindow } from "~/threadPopoutActions";

import { useFileManagerStore } from "./fileManagerStore";

/**
 * Opens the file manager at the project of the chat that calls it. The layer draws only in the
 * main window, at its route's thread, so a thread pop-out returns there first.
 */
export function useOpenFileManager(): () => void {
  const returnToMainWindow = useReturnToMainWindow();
  return () => {
    const { setOpen } = useFileManagerStore.getState();
    if (returnToMainWindow === null) setOpen(true);
    else void returnToMainWindow().then(() => setOpen(true));
  };
}
