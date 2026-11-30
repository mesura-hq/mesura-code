import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type * as Cause from "effect/Cause";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import { useThreadLinkOwner } from "./useThreadLinkOwner";
import { openThreadLinkInPreview } from "./openThreadLinkInPreview";

import { isBrowserSettingsReadError } from "./openFileInPreview";
import { useOpenInSystemBrowser } from "./useOpenInSystemBrowser";

const NO_MODIFIER = { metaKey: false, ctrlKey: false } as const;

/** Rejects on settings read failure without opening a browser, or if the system-browser fallback fails. */
export function useOpenLink(threadRef: ScopedThreadRef | null | undefined): (
  url: string,
  options?: {
    readonly event?: {
      readonly metaKey: boolean;
      readonly ctrlKey: boolean;
      readonly button?: number | undefined;
    };
    readonly threadRef?: ScopedThreadRef | undefined;
    readonly explicitApp?: boolean;
    readonly fallbackOnFailure?: boolean;
    readonly reportPreviewFailure?: (cause: Cause.Cause<unknown>) => void;
  },
) => Promise<void> {
  const allocate = useAtomCommand(previewEnvironment.openLinkTarget, { reportFailure: false });
  const captureOwner = useThreadLinkOwner(threadRef);
  const openInSystemBrowser = useOpenInSystemBrowser(threadRef?.environmentId ?? null);
  return async (url, options = {}) => {
    const result = await openThreadLinkInPreview({
      threadRef: options.threadRef ?? threadRef,
      url,
      event: options.event ?? NO_MODIFIER,
      ...(options.explicitApp === undefined ? {} : { explicitApp: options.explicitApp }),
      allocate,
      ownerSignal: captureOwner(),
    });
    if (result._tag !== "System") {
      if (isAtomCommandInterrupted(result) || result._tag === "Success") return;
      const failure = squashAtomCommandFailure(result);
      if (isBrowserSettingsReadError(failure)) throw failure;
      if (options.reportPreviewFailure) options.reportPreviewFailure(result.cause);
      else console.error(result.cause);
      if (options.fallbackOnFailure === false) return;
    }
    await openInSystemBrowser(url);
  };
}
