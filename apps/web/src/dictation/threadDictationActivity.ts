import { useSyncExternalStore } from "react";
import type { DictationMode, DictationTarget } from "@t3tools/contracts/dictation";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import {
  type DictationRecordingSession,
  type OwnDictationJob,
  useDictationSessionStore,
  useOwnDictationJobsStore,
} from "./dictationSessionStore";
import { useDictationWidgetActivityStore } from "./dictationWidgetState";

/**
 * What a thread's sidebar row shows of this device's dictation: a recording that belongs to the
 * thread, then the transcription whose marker waits in the thread's draft. Save mode puts nothing
 * into the thread, and a job that never reached the server shows as failed in the draft instead.
 */
export type ThreadDictationActivity = "recording" | "transcribing" | null;

function isThread(target: DictationTarget, thread: ScopedThreadRef) {
  return (
    target?.kind === "thread" &&
    target.environmentId === thread.environmentId &&
    target.threadId === thread.threadId
  );
}

interface DictationActivitySources {
  /** This device's jobs the server lists as transcribing in the thread's environment. */
  readonly transcribing: ReadonlyArray<string> | undefined;
  /** This tab's stopped jobs in that environment that no server list has shown yet. */
  readonly unlisted: ReadonlyArray<string> | undefined;
  readonly jobs: Readonly<Record<string, OwnDictationJob>>;
}

function recordsInto(session: DictationRecordingSession | null, thread: ScopedThreadRef) {
  return session?.thread != null && isThread(session.thread, thread);
}

function transcriptionForThread(
  sources: DictationActivitySources,
  thread: ScopedThreadRef,
): "transcribing" | null {
  for (const jobId of [...(sources.transcribing ?? []), ...(sources.unlisted ?? [])]) {
    const own = sources.jobs[jobId];
    if (
      own &&
      !own.handled &&
      own.mode !== "clipboard" &&
      own.notStarted === undefined &&
      isThread(own.thread ?? own.target, thread)
    ) {
      return "transcribing";
    }
  }
  return null;
}

export function readThreadDictationActivity(thread: ScopedThreadRef): ThreadDictationActivity {
  if (recordsInto(useDictationSessionStore.getState().session, thread)) return "recording";
  const activity = useDictationWidgetActivityStore.getState();
  return transcriptionForThread(
    {
      transcribing: activity.transcribing[thread.environmentId],
      unlisted: activity.unlisted[thread.environmentId],
      jobs: useOwnDictationJobsStore.getState().jobs,
    },
    thread,
  );
}

// A selector per row still ran twice per microphone sample even when React skipped
// every render. Only the waveform needs samples. Rows share one subscription.
const recordingListeners = new Set<() => void>();
let unsubscribeRecording: (() => void) | undefined;

function subscribeRecording(listener: () => void) {
  recordingListeners.add(listener);
  unsubscribeRecording ??= useDictationSessionStore.subscribe(({ session }, previous) => {
    if (session?.thread === previous.session?.thread && session?.mode === previous.session?.mode)
      return;
    for (const notify of recordingListeners) notify();
  });
  return () => {
    recordingListeners.delete(listener);
    if (recordingListeners.size === 0) {
      unsubscribeRecording?.();
      unsubscribeRecording = undefined;
    }
  };
}

export function useThreadDictationIndicator(
  thread: ScopedThreadRef,
): DictationMode | "transcribing" | null {
  const mode = useSyncExternalStore(
    subscribeRecording,
    () => {
      const { session } = useDictationSessionStore.getState();
      return session && recordsInto(session, thread) ? session.mode : null;
    },
    () => null,
  );
  const transcribing = useDictationWidgetActivityStore(
    (state) => state.transcribing[thread.environmentId],
  );
  const unlisted = useDictationWidgetActivityStore((state) => state.unlisted[thread.environmentId]);
  const jobs = useOwnDictationJobsStore((state) => state.jobs);
  return mode ?? transcriptionForThread({ transcribing, unlisted, jobs }, thread);
}
