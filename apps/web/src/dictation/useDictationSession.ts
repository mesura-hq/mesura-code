import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect, useMemo, type RefObject } from "react";
import { useShallow } from "zustand/react/shallow";

import type { ChatComposerHandle } from "~/components/chat/ChatComposer";
import { isKeybindingCaptureTarget } from "~/components/sidebar/AccountLimitsPanel.logic";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useConversationOwnsShortcuts } from "~/components/searches/conversationShortcutOwner";
import { isInSideChatPane } from "~/lib/sideChatPane";
import { useStableCallback } from "~/hooks/useStableCallback";
import { matchesShortcut, resolveShortcutCommand, type ShortcutMatchContext } from "~/keybindings";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { isRightPanelOpen } from "~/rightPanelStore";
import { useDictationJobs } from "~/state/dictation";
import { primaryServerKeybindingsAtom } from "~/state/server";
import type { DirectedSubmissionContext } from "./directedComposerSubmission";
import {
  deliverDictationJobs,
  isDictationKeybindingCommand,
  registerDictationComposer,
  runDictationKeybindingCommand,
} from "./dictationController";
import { useOwnDictationJobsStore } from "./dictationSessionStore";
import { registerSendContextReader } from "./sendWhenReady";

type ReadShortcutContext = (target: EventTarget | null) => ShortcutMatchContext | null;
const shortcutContexts = new Set<ReadShortcutContext>();

/**
 * Makes this composer the one a stopped recording drops its marker into, and lends a
 * send-when-ready send from it what the composer knows about the provider.
 */
export function useDictationComposer(input: {
  readonly environmentId: EnvironmentId;
  readonly composerDraftTarget: ComposerThreadTarget;
  /** The server thread on screen, which a queued message's draft does not name. */
  readonly serverThreadRef: ScopedThreadRef | null;
  readonly embedded: boolean;
  /** The thread whose panel shows this side chat; `null` for the main chat and a popped-out one. */
  readonly sideChatHostRef: ScopedThreadRef | null;
  /** Whether a maximized right panel covers this chat. */
  readonly isCovered: boolean;
  readonly getShortcutContext: (target: EventTarget | null) => ShortcutMatchContext;
  readonly composerRef: RefObject<ChatComposerHandle | null>;
  readonly readSubmissionContext: () => DirectedSubmissionContext | null;
}): void {
  const { environmentId, composerDraftTarget, composerRef, readSubmissionContext } = input;
  const { embedded, getShortcutContext, isCovered, serverThreadRef, sideChatHostRef } = input;
  const isSideChat = sideChatHostRef !== null;
  const isAvailable = useStableCallback(
    () =>
      composerRef.current !== null && (isSideChat ? isRightPanelOpen(sideChatHostRef) : !isCovered),
  );
  const serverThreadId = serverThreadRef?.threadId;
  const ownsShortcuts = useConversationOwnsShortcuts();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register the mounted chat's shortcut context for the app-wide capture listener
  useEffect(() => {
    const read: ReadShortcutContext = (target) =>
      ownsShortcuts() && isInSideChatPane(target) === embedded ? getShortcutContext(target) : null;
    shortcutContexts.add(read);
    return () => {
      shortcutContexts.delete(read);
    };
  }, [embedded, getShortcutContext, ownsShortcuts]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: registers this composer's send-context reader in the module registry, removed on unmount
  useEffect(
    () => registerSendContextReader(composerDraftTarget, readSubmissionContext),
    [composerDraftTarget, readSubmissionContext],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: registers this composer with the dictation controller, removed on unmount
  useEffect(
    () =>
      registerDictationComposer({
        environmentId,
        target:
          typeof composerDraftTarget === "string"
            ? { kind: "draft", draftId: composerDraftTarget }
            : {
                kind: "thread",
                environmentId: composerDraftTarget.environmentId,
                threadId: composerDraftTarget.threadId,
              },
        draftTarget: composerDraftTarget,
        insertSlot: (slot) => composerRef.current?.insertDictationSlot(slot) ?? false,
        ...(serverThreadId
          ? { thread: { kind: "thread", environmentId, threadId: serverThreadId } }
          : {}),
        isSecondary: embedded,
        isAvailable,
      }),
    [composerDraftTarget, composerRef, environmentId, embedded, isAvailable, serverThreadId],
  );
}

/**
 * Delivers this client's transcripts from one environment as the server reports them. Nothing
 * runs before the subscription's snapshot: an empty list then means "not known yet", not "no
 * jobs", and judging it would spend the one chance a reload has to give the mode keys back
 * the job that is still transcribing.
 */
export function useDictationDelivery(environmentId: EnvironmentId): void {
  const { jobs, cursor, loaded } = useDictationJobs(environmentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: delivers transcripts as the server's job subscription reports them
  useEffect(() => {
    if (loaded) deliverDictationJobs(environmentId, jobs, cursor);
  }, [environmentId, jobs, cursor, loaded]);
}

/**
 * The dictation keys, claimed in the capture phase so Alt+Enter selects a mode instead of
 * reaching the composer. They resolve only while `dictationActive` holds, which is what leaves
 * Alt+S to the Hosts peek the rest of the time.
 */
export function useDictationKeybindings(): void {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: capture-phase window keydown listener for the dictation keys
  useEffect(() => {
    const dictationBindings = keybindings.filter((rule) =>
      isDictationKeybindingCommand(rule.command),
    );
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isKeybindingCaptureTarget(event.target)) return;
      if (!dictationBindings.some((rule) => matchesShortcut(event, rule.shortcut))) return;
      let context: ShortcutMatchContext | null = null;
      for (const read of shortcutContexts) {
        context = read(event.target);
        if (context) break;
      }
      const command = resolveShortcutCommand(event, keybindings, {
        context: context ?? { terminalFocus: isTerminalFocused() },
      });
      if (!command || !isDictationKeybindingCommand(command)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) runDictationKeybindingCommand(command);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [keybindings]);
}

/**
 * The environments this device dictated into recently; only these are subscribed. Handled jobs
 * count too: another tab may have handled a job whose marker this tab's draft still holds.
 */
export function useDictationEnvironments(): ReadonlyArray<EnvironmentId> {
  const environmentIds = useOwnDictationJobsStore(
    useShallow((state) => Object.values(state.jobs).map((job) => job.environmentId)),
  );
  return useMemo(() => [...new Set(environmentIds)], [environmentIds]);
}
