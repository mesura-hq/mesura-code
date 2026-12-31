import { getMessages, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";

/** Longer than a microphone takes to open, short enough for a click not to seem lost. */
const NOTICE_AFTER_MS = 1_500;

/**
 * Says what `microphone` waits for. Firefox settles nothing while its permission question is
 * unanswered, and a click elsewhere hides the question, so the page would do nothing at all.
 */
export async function explainMicrophoneWait<Opened>(microphone: Promise<Opened>): Promise<Opened> {
  let notice: ReturnType<typeof toastManager.add> | null = null;
  let isWaiting = true;
  const timer = setTimeout(async () => {
    const m = await getMessages();
    if (!isWaiting) return;
    notice = toastManager.add({
      type: "warning",
      timeout: 0,
      title: m(msg("The browser has not opened the microphone")),
      description: m(
        msg(
          "Allow it in the browser. The question may be hidden behind an icon in the address bar.",
        ),
      ),
    });
  }, NOTICE_AFTER_MS);
  try {
    return await microphone;
  } finally {
    isWaiting = false;
    clearTimeout(timer);
    if (notice !== null) toastManager.close(notice);
  }
}
