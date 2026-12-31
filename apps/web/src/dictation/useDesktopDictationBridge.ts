import {
  DICTATION_KEYBINDING_COMMANDS,
  type DictationKeybindingCommand,
} from "@t3tools/contracts/keybindings";
import { useEffect } from "react";

import { currentDictationTarget, runDictationKeybindingCommand } from "./dictationController";
import { useDictationSessionStore, useOwnDictationJobsStore } from "./dictationSessionStore";
import { dictationTargetLabel } from "./dictationTargetLabel";
import { type LiveTranscript, useLiveTranscriptStore } from "./liveTranscriptStore";
import {
  countTranscribingDictationJobs,
  type DictationWidgetSnapshot,
  useDictationWidgetActivityStore,
} from "./dictationWidgetState";

const COMMANDS: ReadonlySet<string> = new Set(DICTATION_KEYBINDING_COMMANDS);

function isDictationCommand(value: unknown): value is DictationKeybindingCommand {
  return typeof value === "string" && COMMANDS.has(value);
}

/** More than the widget's three lines hold, so its own clipping decides the first word shown. */
const WIDGET_TRANSCRIPT_LENGTH = 320;

/** The end of the text, from a word's start: the widget shows the newest words. */
function transcriptTail(transcript: LiveTranscript): LiveTranscript {
  const provisional = transcript.provisional.slice(-WIDGET_TRANSCRIPT_LENGTH);
  const room = WIDGET_TRANSCRIPT_LENGTH - provisional.length;
  const { confirmed } = transcript;
  if (confirmed.length <= room) return { ...transcript, provisional };
  const tail = room > 0 ? confirmed.slice(-room) : "";
  return { ...transcript, provisional, confirmed: tail.slice(tail.indexOf(" ") + 1) };
}

export function buildDictationWidgetSnapshot(): DictationWidgetSnapshot {
  const { session, lastJob } = useDictationSessionStore.getState();
  const activity = useDictationWidgetActivityStore.getState();
  const transcribingCount = countTranscribingDictationJobs(activity);
  const lastOwn = lastJob ? useOwnDictationJobsStore.getState().jobs[lastJob.jobId] : undefined;
  const transcribing = lastJob !== null || transcribingCount > 0;
  const live = useLiveTranscriptStore.getState();
  const transcript = session ? live.transcript : lastJob ? live.stopped[lastJob.jobId] : null;
  const target = session ? currentDictationTarget() : (lastOwn?.target ?? null);
  return {
    recording: session !== null,
    transcribing,
    deliveredAt: activity.delivered?.at ?? null,
    live: session !== null || lastJob !== null,
    session,
    mode: session?.mode ?? lastOwn?.mode ?? null,
    target: dictationTargetLabel(target),
    transcribingCount: Math.max(transcribingCount, lastJob ? 1 : 0),
    delivered: activity.delivered,
    failedAt: activity.failed?.at ?? null,
    failed: activity.failed,
    transcript: transcript ? transcriptTail(transcript) : null,
  };
}

/**
 * The desktop side of Mesura's dictation: runs the `--dictation …` command lines the desktop
 * forwards, as the in-window keys would, and publishes what the floating widget shows. When
 * another app has focus a recording stops into the last composer shown, as it does here.
 */
/** The snapshot without its microphone samples and words: what the binds and the visibility depend on. */
function lifecycleOf(snapshot: DictationWidgetSnapshot): string {
  const { session } = snapshot;
  return JSON.stringify({
    ...snapshot,
    transcript: null,
    session: session === null ? null : { ...session, level: 0, sampledAt: 0 },
  });
}

/**
 * Whether this snapshot is worth sending. Lifecycle changes always are: the desktop binds the
 * keys and decides visibility from them. The level samples (about ten a second while recording)
 * and the live words only feed the widget's drawing, and the widget is never on screen while this window has
 * focus, so they wait until it does not.
 */
export function shouldPublishDictationSnapshot(input: {
  readonly snapshot: DictationWidgetSnapshot;
  readonly lastPublished: DictationWidgetSnapshot | null;
  readonly documentFocused: boolean;
}): boolean {
  const { snapshot, lastPublished } = input;
  if (lastPublished === null) return true;
  if (lifecycleOf(snapshot) !== lifecycleOf(lastPublished)) return true;
  return !input.documentFocused && JSON.stringify(snapshot) !== JSON.stringify(lastPublished);
}

export function useDesktopDictationBridge(): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: subscribes to the desktop dictation bridge and the stores it publishes, for the app's lifetime
  useEffect(() => {
    const bridge = window.mesuraDictationBridge;
    if (!bridge) return;
    const stopCommands = bridge.onCommandLine((command) => {
      if (isDictationCommand(command)) runDictationKeybindingCommand(command);
    });
    let lastPublished: DictationWidgetSnapshot | null = null;
    let scheduled = false;
    let active = true;
    const publishNow = () => {
      scheduled = false;
      if (!active) return;
      const snapshot = buildDictationWidgetSnapshot();
      if (
        !shouldPublishDictationSnapshot({
          snapshot,
          lastPublished,
          documentFocused: document.hasFocus(),
        })
      ) {
        return;
      }
      lastPublished = snapshot;
      bridge.publishWidgetState(snapshot);
    };
    // One snapshot per synchronous burst: a stop clears the recording and then records the job
    // in separate store updates, and publishing between them would read as nothing in progress,
    // hiding the widget for an instant before it shows the transcription.
    const publish = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(publishNow);
    };
    publishNow();
    // Leaving the window: the widget may show, so it gets the current samples at once.
    window.addEventListener("blur", publish);
    const unsubscribes = [
      useDictationSessionStore.subscribe(publish),
      useDictationWidgetActivityStore.subscribe(publish),
      useOwnDictationJobsStore.subscribe(publish),
      useLiveTranscriptStore.subscribe(publish),
    ];
    return () => {
      active = false;
      window.removeEventListener("blur", publish);
      stopCommands();
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, []);
}
