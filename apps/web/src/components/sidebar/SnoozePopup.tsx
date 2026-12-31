import { getMessages, msg, useGT, useMessages } from "gt-react";
import { useRouter } from "@tanstack/react-router";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { canSnooze, effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect, useRef, useState } from "react";

import { getCommandPaletteReturnFocus } from "../../commandPaletteStore";
import { useCommandHandlers } from "../../commands/commandRegistry";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useClientSettings } from "../../hooks/useSettings";
import { useThreadActions } from "../../hooks/useThreadActions";
import { readEnvironmentServerConfigLoaded, readThreadShell } from "../../state/entities";
import { readEnvironmentScope } from "../../state/session";
import { resolveActiveThreadRouteRef, resolveThreadRouteTarget } from "../../threadRoutes";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import { pickSnoozePreset, resolveSnoozePresets, type SnoozePreset } from "../Sidebar.snooze";
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPopup,
  DialogPanel,
} from "../ui/dialog";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useSidebar } from "../ui/sidebar";
import { cancelPendingSnoozes, snoozeAndAdvance } from "./snoozeAndAdvance";
import { moveSnoozeHighlight, snoozePopupRows, type SnoozePopupRow } from "./snoozePopup.logic";

interface SnoozeRequest {
  readonly target: ScopedThreadRef;
  readonly origin: HTMLElement | null;
  readonly presets: ReadonlyArray<SnoozePreset>;
  readonly snoozed: boolean;
}

function commandOrigin(): HTMLElement | null {
  const active = document.activeElement;
  // The palette closes before running its action, but its input still has focus in this commit.
  if (active?.closest("[data-command-palette]")) {
    const origin = getCommandPaletteReturnFocus();
    return origin instanceof HTMLElement ? origin : null;
  }
  return active instanceof HTMLElement ? active : null;
}

async function reportAction(
  pending: Promise<AtomCommandResult<unknown, unknown>>,
  title: string,
): Promise<void> {
  const result = await pending;
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: error instanceof Error ? error.message : m(msg("An error occurred.")),
    }),
  );
}

/** Outside the phone drawer: its closed sheet unmounts the sidebar and its row handlers. */
export function SnoozeCommandHost() {
  const gt = useGT();
  const router = useRouter();
  const { unsnoozeThread } = useThreadActions();
  const { isMobile, setOpen, setOpenMobile } = useSidebar();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [request, setRequest] = useState<SnoozeRequest | null>(null);
  // Keep the row owner's in-flight guard and forward navigation; a direct mutation bypasses both.
  const snooze = (target: ScopedThreadRef, choice: Pick<SnoozePreset, "snoozedUntil">) => {
    if (!snoozeAndAdvance(target, choice)) (isMobile ? setOpenMobile : setOpen)(true);
  };
  const wake = (target: ScopedThreadRef) => {
    void reportAction(unsnoozeThread(target), gt`Failed to wake thread`);
  };

  const run = useStableCallback((wakeOnly: boolean) => {
    const origin = commandOrigin();
    const focusedRow = origin?.closest<HTMLElement>("[data-mesura-thread-key]");
    const routeTarget = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
    const draft =
      routeTarget?.kind === "draft"
        ? useComposerDraftStore.getState().getDraftSession(routeTarget.draftId)
        : null;
    const target = focusedRow
      ? parseScopedThreadKey(focusedRow.dataset.mesuraThreadKey ?? "")
      : resolveActiveThreadRouteRef(routeTarget, draft);
    const thread = target && readThreadShell(target);
    let reason: string | null = null;
    if (!thread || !target || thread.deletedAt !== null || thread.archivedAt !== null) {
      reason = gt`No target thread. Open a thread or focus a thread in the sidebar.`;
    } else if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) {
      reason = gt`This connection cannot change the target thread.`;
    } else if (!readEnvironmentServerConfigLoaded(target.environmentId)) {
      reason = gt`Snooze is unavailable until the thread’s environment connects.`;
    } else if (!wakeOnly && !canSnooze(thread, { now: new Date().toISOString() })) {
      reason = gt`Cannot snooze this thread while it has a pending request or queued turn.`;
    }
    if (reason || !target || !thread) {
      toastManager.add({
        type: "warning",
        title: wakeOnly ? gt`Could not wake thread` : gt`Could not snooze thread`,
        description: reason ?? undefined,
      });
      return;
    }
    const now = new Date();
    const snoozed = effectiveSnoozed(thread, { now: now.toISOString() });
    if (wakeOnly) {
      if (snoozed) wake(target);
      else toastManager.add({ title: gt`Thread is not snoozed` });
      return;
    }
    setRequest({
      target,
      origin,
      snoozed,
      presets: resolveSnoozePresets(now, timestampFormat, target.environmentId),
    });
  });

  useCommandHandlers({
    "thread.snooze": () => run(false),
    "thread.unsnooze": () => run(true),
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discard pending drawer actions on unmount
  useEffect(() => cancelPendingSnoozes, []);

  if (!request) return null;
  return (
    <SnoozePopup
      request={request}
      onClose={() => setRequest(null)}
      onPick={(row) => {
        if (row.kind === "wake") {
          setRequest(null);
          wake(request.target);
        } else if (row.kind === "custom") {
          setRequest(null);
          void requestCustomSnooze().then((choice) => {
            if (choice) snooze(request.target, choice);
          });
        } else {
          const preset = pickSnoozePreset(
            request.presets,
            row.preset.id,
            timestampFormat,
            request.target.environmentId,
          );
          if (preset) {
            setRequest(null);
            snooze(request.target, preset);
          }
        }
      }}
    />
  );
}

function SnoozePopup(props: {
  readonly request: SnoozeRequest;
  readonly onClose: () => void;
  readonly onPick: (row: SnoozePopupRow) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const rows = snoozePopupRows(props.request.presets, props.request.snoozed, messages);
  const [highlight, setHighlight] = useState(0);
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const move = (index: number) => {
    setHighlight(index);
    buttons.current[index]?.focus();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup
        className="sm:max-w-sm"
        initialFocus={() => buttons.current[0]}
        finalFocus={() =>
          props.request.origin === document.body ? false : (props.request.origin ?? false)
        }
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing)
            return;
          const delta =
            event.key === "j" || event.key === "ArrowDown"
              ? 1
              : event.key === "k" || event.key === "ArrowUp"
                ? -1
                : 0;
          if (delta) {
            event.preventDefault();
            event.stopPropagation();
            move(moveSnoozeHighlight(highlight, delta, rows.length));
          } else {
            const row =
              event.key === "Enter" ? rows[highlight] : rows.find((row) => row.hint === event.key);
            if (row) {
              event.preventDefault();
              event.stopPropagation();
              props.onPick(row);
            }
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{gt`Snooze thread`}</DialogTitle>
          <DialogDescription>
            {gt`Choose when this thread returns to your inbox.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-1">
            {rows.map((row, index) => (
              <button
                key={row.hint}
                type="button"
                ref={(button) => {
                  buttons.current[index] = button;
                }}
                tabIndex={highlight === index ? 0 : -1}
                onFocus={() => setHighlight(index)}
                onClick={() => props.onPick(row)}
                className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[highlighted=true]:bg-accent"
                data-highlighted={highlight === index}
              >
                <span className="min-w-0 flex-1">{row.label}</span>
                {row.kind === "preset" && (
                  <span className="text-xs text-muted-foreground">{row.preset.whenLabel}</span>
                )}
                <kbd className="min-w-5 rounded border px-1 text-center font-mono text-xs text-muted-foreground">
                  {row.hint}
                </kbd>
              </button>
            ))}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
