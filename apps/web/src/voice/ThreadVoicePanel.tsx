import { useEffect, useRef, useState } from "react";
import { msg, useMessages } from "gt-react";
import { createPortal } from "react-dom";
import { Phone, PhoneOff } from "lucide-react";
import * as Option from "effect/Option";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DraftId } from "~/composerDraftStore";
import {
  createVoiceConversation,
  heartbeatVoiceConversation,
} from "@t3tools/client-runtime/voice-conversation";
import { useRouter } from "@tanstack/react-router";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { getClientSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { runtime } from "~/lib/runtime";
import { randomUUID } from "~/lib/utils";
import { resolveThreadDetailRef, useThreadProjection, useThreadShell } from "~/state/entities";
import { readPreparedConnection, usePreparedConnection } from "~/state/session";
import { connectLiveVoice } from "@t3tools/client-runtime/voice-conversation/browser";
import {
  createVoiceCall,
  createVoiceDiagnostics,
  type VoiceCall,
  type VoiceCallState,
} from "@t3tools/client-runtime/voice-conversation/call";
import type {
  VoiceAgentRequest,
  VoiceQueuedRequest,
} from "@t3tools/client-runtime/voice-conversation/controller";
import {
  voiceConversationSnapshotFromThread,
  type VoiceThreadProjection,
} from "@t3tools/client-runtime/voice-conversation/thread-snapshot";

import {
  appendVoiceCaption,
  type VoiceCaption,
} from "@t3tools/client-runtime/voice-conversation/captions";
import { VoiceCallTranscript, type VoiceCallLayout } from "./VoiceCallTranscript";
import { VoiceCallToolbar } from "./VoiceCallToolbar";
import { claimMicrophone, useMicrophoneBlocker } from "./microphoneClaim";
import { startCallHeartbeat } from "./callHeartbeat";
import { guardRecordingScreen, type RecordingScreenGuard } from "~/dictation/recordingScreen";
import { resolveVoiceCallPreferences } from "./voicePreferences";
import { openVoiceSettings, useEnvironmentSupportsVoiceHistory } from "./voiceHistoryNavigation";
import {
  claimVoiceHistoryCall,
  prepareVoiceHistory,
  resumePendingVoiceHistory,
} from "./voiceHistoryOutbox";

type CallPhase = "idle" | "connecting" | "connected" | "ending";

const CALL_ENDED_STATUS = "Call ended. The agent’s work stays in this thread.";
const VOICE_UNAVAILABLE = "Voice calls are unavailable on this environment";
/** How long a thread a call created may take to reach this client before the call gives up. */
const NEW_THREAD_LOAD_TIMEOUT_MS = 20_000;

/** How long the call bar shows a notice, such as a long hide, before its status returns. */
const CALL_NOTICE_MS = 10_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "The voice request failed. Try again.";
}

let lastVoiceError: { readonly message: string; readonly at: number } | null = null;

/**
 * Voice errors outlive the call bar, so they are shown as toasts rather than inside it. The same
 * failure often arrives from the transport and from the call state at once; it is shown once.
 */
function reportVoiceError(message: string) {
  const now = Date.now();
  if (lastVoiceError?.message === message && now - lastVoiceError.at < 2000) return;
  lastVoiceError = { message, at: now };
  toastManager.add({ type: "error", title: "Voice call", description: message });
}

interface VoiceThreadSource {
  readonly projection:
    | (VoiceThreadProjection & { readonly thread: { readonly id: string } })
    | null;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  /** Read after awaits: a call started from a draft learns its project only once the thread exists. */
  readonly projectId: ProjectId | null;
}

/** A draft the call can turn into a thread: the phone creates the thread, then calls in it. */
export interface ThreadVoiceDraft {
  /** Voice settings opened from the draft return to it. */
  readonly draftId: DraftId;
  /** Null while the draft has no project; its unavailable reason says so. */
  readonly projectId: ProjectId | null;
  /** Why this draft cannot call yet; the phone stays visible and says so. */
  readonly unavailableReason: string | null;
  /**
   * Launches the server thread after checking the draft again, including that it is still in
   * `expectedProjectId`. The draft turns into the thread once it arrives, whatever the call does
   * meanwhile. Throws an Error whose message the call shows.
   */
  readonly launchThread: (expectedProjectId: ProjectId | null) => Promise<void>;
}

/** Sends the call the thread as the voice controller sees it, following its request in flight. */
function updateCallSnapshot(call: VoiceCall, source: VoiceThreadSource) {
  if (!source.projection) return;
  call.update(
    voiceConversationSnapshotFromThread({
      projection: source.projection,
      ownedMessageId: call.activeMessageId,
      hasPendingApprovals: source.hasPendingApprovals,
      hasPendingUserInput: source.hasPendingUserInput,
    }),
  );
}

/** The panel's phase for a call state. The call reaches `ended` only after history settles. */
function panelPhase(state: VoiceCallState): CallPhase {
  switch (state.phase) {
    case "idle":
    case "ended":
      return "idle";
    case "connecting":
      return "connecting";
    case "active":
      return "connected";
    case "ending":
      return "ending";
  }
}

/**
 * Owns the thread's voice call. It stays mounted for the thread, whatever the view: the composer
 * phone, the call bar and the captions are portals of this one owner, so switching views or hiding
 * the bar never recreates the connection. Without a call it draws nothing but the phone.
 */
export function ThreadVoicePanel({
  threadRef,
  dispatchRequest,
  composerControlsHost,
  transcriptHost,
  bottomInset,
  layout,
  onLayoutChange,
  draft,
}: {
  composerControlsHost: HTMLElement | null;
  transcriptHost: HTMLElement | null;
  bottomInset: number;
  layout: VoiceCallLayout;
  onLayoutChange: (layout: VoiceCallLayout) => void;
  threadRef: ScopedThreadRef;
  dispatchRequest: (request: VoiceAgentRequest, isCallActive: () => boolean) => Promise<void>;
  /** Set while the thread is still a draft that has never reached the server. */
  draft: ThreadVoiceDraft | null;
}) {
  const messages = useMessages();
  // The shell carries the pending approval and input flags the call must not act through.
  const shell = useThreadShell(threadRef);
  // The live projection, not the quiet one: spoken progress needs streamed assistant text.
  // A draft's thread is not asked for before its shell exists, as ChatView does.
  const projection =
    useThreadProjection(
      resolveThreadDetailRef(threadRef, {
        shellExists: shell !== null,
        waitForShell: draft !== null,
      }),
    )?.projection ?? null;
  const projectId = shell?.projectId ?? null;
  const hasPendingApprovals = shell?.hasPendingApprovals ?? false;
  const hasPendingUserInput = shell?.hasPendingUserInput ?? false;
  const router = useRouter();
  const supported = useEnvironmentSupportsVoiceHistory(threadRef.environmentId);
  const microphoneBlocked = useMicrophoneBlocker("call");
  const preparedConnection = Option.getOrNull(usePreparedConnection(threadRef.environmentId));
  // A call outlives renders and composer selections: its callbacks reach the current props.
  const dispatchCurrentRequest = useStableCallback(dispatchRequest);
  const changeLayout = useStableCallback(onLayoutChange);
  const audioRef = useRef<HTMLAudioElement>(null);
  const callRef = useRef<VoiceCall | null>(null);
  // Set while history storage and ownership are checked, before the call exists.
  const startingRef = useRef<{ cancelled: boolean; releaseMicrophone: () => void } | null>(null);
  const mountedRef = useRef(true);
  const threadSourceRef = useRef<VoiceThreadSource>({
    projection,
    hasPendingApprovals,
    hasPendingUserInput,
    projectId,
  });
  // Resolves the wait of a call that created its thread, once the thread has loaded here.
  const threadReadyRef = useRef<(() => void) | null>(null);
  // The current draft, read after the call's history check: a typed send can start meanwhile.
  const draftRef = useRef(draft);
  const [phase, setPhase] = useState<CallPhase>("idle");
  const [status, setStatus] = useState("Connecting…");
  const [captionSessionId, setCaptionSessionId] = useState("idle");
  const [queuedRequests, setQueuedRequests] = useState<ReadonlyArray<VoiceQueuedRequest>>([]);
  const [muted, setMuted] = useState(false);
  const [playbackBlocked, setPlaybackBlocked] = useState(false);
  // The audio path dropped and WebRTC is still trying to recover it.
  const [reconnecting, setReconnecting] = useState(false);
  // A short notice in the call bar; a toast on a phone would cover the bar's Hang up.
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [captions, setCaptions] = useState<ReadonlyArray<VoiceCaption>>([]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes thread changes into the live call, which runs outside React
  useEffect(() => {
    threadSourceRef.current = { projection, hasPendingApprovals, hasPendingUserInput, projectId };
    if (projection && projectId) threadReadyRef.current?.();
    const call = callRef.current;
    if (call) updateCallSnapshot(call, threadSourceRef.current);
  }, [projection, hasPendingApprovals, hasPendingUserInput, projectId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a starting call reads the draft after awaits, outside render
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  // A draft asks the environment nothing until its phone is pressed; the press checks fresh.
  const isDraft = draft !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends stored history to the environment on mount and reconnect
  useEffect(() => {
    // On mount and on every reconnect, send the history this browser kept for earlier calls.
    // The environment's fresh owner decides; a call still recording is skipped.
    if (!preparedConnection || !supported || isDraft) return;
    let alive = true;
    const environmentId = threadRef.environmentId;
    void resumePendingVoiceHistory({
      environmentId,
      readPrepared: () => readPreparedConnection(environmentId),
      isCurrent: () => alive,
    }).then(
      (result) => {
        if (alive && result?.errors[0] && !callRef.current) reportVoiceError(result.errors[0]);
      },
      (cause: unknown) => {
        if (alive && !callRef.current) reportVoiceError(errorMessage(cause));
      },
    );
    return () => {
      alive = false;
    };
  }, [preparedConnection, supported, threadRef.environmentId, isDraft]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the live call and its microphone claim on unmount
  useEffect(() => {
    mountedRef.current = true;
    // ChatView keys this panel by environment and thread, so navigation unmounts it. The call
    // stops delegation and capture now and finishes its drain and history outside React.
    return () => {
      mountedRef.current = false;
      if (startingRef.current) {
        startingRef.current.cancelled = true;
        startingRef.current.releaseMicrophone();
      }
      void callRef.current?.hangup();
      callRef.current = null;
    };
  }, []);

  /** Hang up or cancel. The view returns to Work at once; cleanup continues outside React. */
  function stopCall() {
    changeLayout("work");
    if (startingRef.current) {
      startingRef.current.cancelled = true;
      startingRef.current.releaseMicrophone();
      startingRef.current = null;
      setPhase("idle");
      return;
    }
    void callRef.current?.hangup();
  }

  /** Waits until the thread this call created has loaded here, or fails after a bound. */
  function waitForThreadReady(): Promise<void> {
    const source = threadSourceRef.current;
    if (source.projection && source.projectId) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        threadReadyRef.current = null;
        reject(new Error(messages(msg("The new thread did not load. Try the call again."))));
      }, NEW_THREAD_LOAD_TIMEOUT_MS);
      threadReadyRef.current = () => {
        clearTimeout(timeout);
        threadReadyRef.current = null;
        resolve();
      };
    });
  }

  async function startCall() {
    if (callRef.current || startingRef.current || phase !== "idle" || !audioRef.current) return;
    const audio = audioRef.current;
    const environmentId = threadRef.environmentId;
    const prepared = readPreparedConnection(environmentId);
    // The draft this press started from: its thread is created only after the checks below.
    const startDraft = draft;
    const currentThread = threadSourceRef.current.projection?.thread;
    const projectId = threadSourceRef.current.projectId ?? startDraft?.projectId;
    if (!prepared || (!currentThread && !startDraft) || !projectId) {
      reportVoiceError("Connect to this environment and wait for the thread to load.");
      return;
    }
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      reportVoiceError(
        "Voice needs HTTPS and microphone access. Open the shared HTTPS address in your browser.",
      );
      return;
    }
    // The microphone is claimed before any asynchronous check, so dictation cannot start in
    // between. It is released when this start fails or is cancelled, or when the call has ended.
    const diagnostics = createVoiceDiagnostics();
    const releaseMicrophone = claimMicrophone("call");
    if (!releaseMicrophone) {
      reportVoiceError(microphoneBlocked ?? "The microphone is in use.");
      return;
    }
    // Preferences apply to the next call: this call keeps the copy taken now.
    const preferences = resolveVoiceCallPreferences(getClientSettings().voiceConversation, {
      environmentId,
      projectId,
    });
    const starting = { cancelled: false, releaseMicrophone };
    startingRef.current = starting;
    setPhase("connecting");
    setStatus("Checking voice history…");
    changeLayout("call");
    let history: Awaited<ReturnType<typeof prepareVoiceHistory>>;
    try {
      // Storage and ownership are checked before the microphone is requested.
      history = await prepareVoiceHistory({
        environmentId,
        readPrepared: () => readPreparedConnection(environmentId),
        isCurrent: () => !starting.cancelled && mountedRef.current,
      });
    } catch (cause) {
      if (startingRef.current === starting) {
        startingRef.current = null;
        releaseMicrophone();
        setPhase("idle");
        changeLayout("work");
        reportVoiceError(errorMessage(cause));
      }
      return;
    }
    if (startingRef.current !== starting || starting.cancelled) return;
    // Another client can remove the key after the cached settings load. The fresh preflight
    // must decide before capture starts, including when the cached request is still pending.
    // It runs before a draft's thread is created, so a call that cannot start creates nothing.
    if (!history.settings.configured) {
      startingRef.current = null;
      releaseMicrophone();
      setPhase("idle");
      changeLayout("work");
      openVoiceSettings(router, threadRef, startDraft?.draftId ?? null);
      return;
    }
    if (startDraft) {
      setStatus(messages(msg("Starting the thread…")));
      try {
        // A typed send that started during the history check already launches the thread.
        // The call's learning space and history belong to the project read at the press.
        await draftRef.current?.launchThread(startDraft.projectId);
        await waitForThreadReady();
      } catch (cause) {
        if (startingRef.current === starting) {
          startingRef.current = null;
          releaseMicrophone();
          setPhase("idle");
          changeLayout("work");
        }
        if (mountedRef.current) reportVoiceError(errorMessage(cause));
        return;
      }
      if (startingRef.current !== starting || starting.cancelled) return;
    }
    startingRef.current = null;

    const sessionId = randomUUID();
    const sessionPrepared = history.prepared;
    let endStatus = CALL_ENDED_STATUS;
    let connected = false;
    let endingToast: ReturnType<typeof toastManager.add> | null = null;
    // The controller can report a blocked thread before the audio connects; connecting must not hide it.
    let controllerStatus: string | null = null;
    let heartbeat: { readonly stop: () => void } | null = null;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    // Holds the phone's screen on during the call, as dictation does, and reports a long hide.
    let screenGuard: RecordingScreenGuard | null = null;
    const releaseHistory = claimVoiceHistoryCall(sessionId);
    const isCurrentCall = () => mountedRef.current && callRef.current === call;
    const call: VoiceCall = createVoiceCall({
      record: diagnostics.record,
      callId: sessionId,
      conversation: {
        mode: preferences.mode,
        handsFree: preferences.handsFree,
        learningSpace: preferences.learningSpace,
        makeId: randomUUID,
        onQueueChange: (requests) => {
          if (isCurrentCall()) setQueuedRequests(requests);
        },
        onProgress: () => {},
        dispatch: async (request) => {
          // The reference survives drain for captions. It cannot also authorize a request
          // suspended in ChatView's settings persistence after hangup starts.
          const canDispatch = () => callRef.current === call && call.acceptsRequests;
          if (!canDispatch()) throw new Error("The call ended before the request was sent.");
          const state = threadSourceRef.current.projection?.thread;
          if (!state || state.id !== threadRef.threadId)
            throw new Error("The selected thread is no longer available.");
          await dispatchCurrentRequest(request, canDispatch);
        },
        onStatus: (next) => {
          controllerStatus = next;
          if (isCurrentCall()) setStatus(next);
        },
        onError: (message) => {
          if (isCurrentCall()) reportVoiceError(message);
        },
      },
      history: {
        owner: history.owner,
        threadId: threadRef.threadId,
        store: history.store,
        historyClient: history.historyClient,
        makeId: randomUUID,
      },
      connect: (handlers) =>
        connectLiveVoice({
          audio,
          signal: handlers.signal,
          createSession: async (sdp) => {
            if (handlers.signal.aborted) throw new DOMException("Cancelled", "AbortError");
            diagnostics.record("creating");
            const result = await runtime.runPromise(
              createVoiceConversation(sessionPrepared, {
                sessionId,
                threadId: threadRef.threadId,
                sdp,
                voice: preferences.voice,
                language: preferences.language,
                mode: preferences.mode,
                handsFree: preferences.handsFree,
                learningSpace: preferences.learningSpace,
              }),
            );
            diagnostics.record("created");
            await handlers.onSessionCreated();
            if (handlers.signal.aborted) throw new DOMException("Cancelled", "AbortError");
            // The server's lease runs from the session's creation, not from audio readiness.
            heartbeat = startCallHeartbeat({
              beat: () =>
                runtime
                  .runPromise(
                    heartbeatVoiceConversation(sessionPrepared, sessionId, diagnostics.snapshot()),
                  )
                  .catch((error: unknown) => {
                    diagnostics.record("heartbeat-failed");
                    throw error;
                  }),
              onLost: (cause) => {
                diagnostics.record("heartbeat-lost");
                endStatus = "The voice connection ended.";
                void call.hangup(
                  cause === null
                    ? messages(msg("The connection to Mesura Code was lost."))
                    : errorMessage(cause),
                );
              },
            });
            return result;
          },
          onSession: () => {},
          onEvent: handlers.onEvent,
          onDisconnect: handlers.onDisconnect,
          onMicrophoneReady: () => diagnostics.record("microphone"),
          onPlaybackBlocked: () => {
            diagnostics.record("playback-blocked");
            if (isCurrentCall()) setPlaybackBlocked(true);
          },
          onConnectionInterrupted: (interrupted) => {
            diagnostics.record(interrupted ? "disconnected" : "reconnected");
            if (isCurrentCall()) setReconnecting(interrupted);
          },
        }),
      // The end declares the final transcript boundary, so it is a history request: it is sent
      // only while the environment still confirms the owner the call recorded under.
      endSession: (lastSequence) =>
        history.historyClient.end({
          callId: sessionId,
          lastSequence,
          diagnostics: diagnostics.snapshot(),
        }),
      onEvent: (event) => {
        // Final captions keep arriving while the call drains; the controller already stopped.
        if (!mountedRef.current || callRef.current !== call) return;
        setCaptions((current) => appendVoiceCaption(current, event, randomUUID));
        if (event.type === "error") reportVoiceError(event.error.message);
      },
      onState: (state) => {
        if (state.phase === "ending" || state.phase === "ended") {
          heartbeat?.stop();
          heartbeat = null;
          clearTimeout(deadline);
          screenGuard?.release();
          screenGuard = null;
          // Before the mounted check below: an unmount ends the call without reaching it.
          clearTimeout(noticeTimerRef.current);
        }
        if (state.phase === "ended") {
          releaseHistory();
          // Capture has closed: dictation may use the microphone again.
          releaseMicrophone();
          if (endingToast !== null) {
            if (connected && !state.error)
              toastManager.update(endingToast, {
                type: "success",
                title: endStatus,
                timeout: 4000,
              });
            else toastManager.close(endingToast);
          }
        }
        if (state.phase === "ending" && connected && endingToast === null)
          endingToast = toastManager.add({ type: "loading", title: "Ending the call…" });
        if (!mountedRef.current || callRef.current !== call) return;
        setPhase(panelPhase(state));
        if (state.error) reportVoiceError(state.error);
        if (state.phase === "ending" || state.phase === "ended") {
          // Whatever ended the call, the thread returns to Work and the bar goes away.
          changeLayout("work");
          setQueuedRequests([]);
        }
        if (state.phase === "active") connected = true;
        if (state.phase === "ended") {
          callRef.current = null;
          setMuted(false);
          setPlaybackBlocked(false);
          setReconnecting(false);
          clearTimeout(noticeTimerRef.current);
          setNotice(null);
        }
      },
    });
    callRef.current = call;
    updateCallSnapshot(call, threadSourceRef.current);
    setCaptions([]);
    setCaptionSessionId(sessionId);
    setQueuedRequests([]);
    setMuted(false);
    setPlaybackBlocked(false);
    setReconnecting(false);
    setStatus("Connecting microphone…");
    await call.start();
    if (call.state.phase !== "active") return;
    call.send({
      type: "session.commentary.append",
      event_id: "voice-greeting",
      delegation_id: null,
      content: preferences.language === "en" ? "Hi. I’m listening." : "Hola. Te escucho.",
    });
    screenGuard = guardRecordingScreen({
      isCapturing: () => callRef.current === call,
      onMicrophoneMayHaveStopped: () => {
        diagnostics.record("microphone-risk");
        if (!isCurrentCall()) return;
        // The guard sees a hidden page, which a locked screen and another app both produce.
        setNotice(messages(msg("While you were away, Android may have muted the microphone.")));
        clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = setTimeout(() => setNotice(null), CALL_NOTICE_MS);
      },
    });
    deadline = setTimeout(() => {
      diagnostics.record("duration-limit");
      endStatus = "The 15-minute call ended. You can start another call in this thread.";
      void call.hangup();
    }, history.settings.maxDurationSeconds * 1000);
    if (isCurrentCall()) setStatus(controllerStatus ?? "Listening");
  }

  function pressPhone() {
    if (phase !== "idle") stopCall();
    // The call's fresh preflight decides a missing key on every press: a key saved since the
    // cached settings loaded, here or on another client, must not keep sending the press away.
    else void startCall();
  }

  const active = phase !== "idle";
  const unavailableReason = !supported
    ? VOICE_UNAVAILABLE
    : active
      ? null
      : (draft?.unavailableReason ?? microphoneBlocked);
  const callControlLabel =
    unavailableReason ??
    (phase === "ending"
      ? "Ending voice call"
      : phase === "connecting"
        ? "Cancel voice connection"
        : active
          ? "End voice call"
          : "Start voice call");
  return (
    <>
      <audio
        ref={audioRef}
        autoPlay
        className="hidden"
        onPlaying={() => callRef.current?.playbackStarted()}
      />
      {transcriptHost &&
        createPortal(
          <VoiceCallTranscript
            key={captionSessionId}
            captions={captions}
            active={active}
            layout={layout}
            bottomInset={bottomInset}
          />,
          transcriptHost,
        )}
      {composerControlsHost &&
        createPortal(
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant={active ? "secondary" : "ghost"}
                  size="icon-sm"
                  inactive={unavailableReason !== null}
                  aria-label={callControlLabel}
                  aria-pressed={active}
                  aria-disabled={unavailableReason !== null || undefined}
                  // A starting call stays cancellable while its new thread loads.
                  disabled={phase === "ending" || (phase === "idle" && !projection && !draft)}
                  className="max-sm:size-11"
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => {
                    if (unavailableReason === null) pressPhone();
                    // A touch screen shows no tooltip, so a press says why nothing happens.
                    else toastManager.add({ type: "info", title: unavailableReason });
                  }}
                />
              }
            >
              {active ? <PhoneOff aria-hidden /> : <Phone aria-hidden />}
            </TooltipTrigger>
            <TooltipPopup>{callControlLabel}</TooltipPopup>
          </Tooltip>,
          composerControlsHost,
        )}
      {phase === "connecting" || phase === "connected" ? (
        <VoiceCallToolbar
          connecting={phase === "connecting"}
          status={reconnecting ? messages(msg("Reconnecting…")) : status}
          layout={layout}
          onLayoutChange={onLayoutChange}
          muted={muted}
          onToggleMute={() => {
            callRef.current?.setMuted(!muted);
            setMuted(!muted);
          }}
          onHangup={stopCall}
          playbackBlocked={playbackBlocked}
          onResumeAudio={() => {
            void audioRef.current?.play().then(
              () => setPlaybackBlocked(false),
              () =>
                reportVoiceError("Your browser blocked audio playback. Tap Resume audio again."),
            );
          }}
          followUps={queuedRequests.length}
          onClearFollowUps={() => callRef.current?.discardQueuedRequests()}
          agentRequestWaiting={hasPendingApprovals || hasPendingUserInput}
        />
      ) : null}
      {notice && (phase === "connecting" || phase === "connected") ? (
        // Its own wrapping row: on a phone the bar leaves the status only a few words.
        <p
          role="status"
          className="shrink-0 border-b border-border px-2 py-1.5 text-xs text-warning sm:px-3"
        >
          {notice}
        </p>
      ) : null}
    </>
  );
}
