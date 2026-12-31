import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { IsoDateTime, NonNegativeInt, PositiveInt, ThreadId } from "./baseSchemas.ts";

export const VOICE_CONVERSATION_VOICES = [
  "marin",
  "cedar",
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
  "aube",
  "beacon",
  "bossa",
  "brise",
  "cinder",
  "delta",
  "flitz",
  "gleam",
  "harema",
  "juni",
  "meridian",
  "nira",
  "noeul",
  "nuri",
  "quartz",
  "ripple",
  "shitan",
  "sillage",
  "stone",
  "tempo",
  "vesper",
  "willow",
] as const;

export const VoiceConversationVoice = Schema.Literals(VOICE_CONVERSATION_VOICES);
export const VoiceConversationLanguage = Schema.Literals(["es", "en", "mixed"]);
export const VoiceConversationMode = Schema.Literals(["discuss", "research", "learn"]);
export type VoiceConversationMode = typeof VoiceConversationMode.Type;
export type VoiceConversationLanguage = typeof VoiceConversationLanguage.Type;
export type VoiceConversationVoice = typeof VoiceConversationVoice.Type;

const VoiceLearningSpace = Schema.String.check(Schema.isMaxLength(120));

export const VoiceConversationPreferences = Schema.Struct({
  handsFree: Schema.optionalKey(Schema.Boolean),
  learningSpace: Schema.optionalKey(VoiceLearningSpace),
});
export type VoiceConversationPreferences = typeof VoiceConversationPreferences.Type;

/**
 * Device preferences for the next voice call, kept in ClientSettings. A call copies them when it
 * starts. Learning spaces are keyed by `<environmentId>:<projectId>`, so a study destination
 * chosen for one repository never applies to another. The OpenAI key is never stored here: it
 * belongs to the environment and is written through /api/voice/settings.
 */
export const VoiceConversationClientPreferences = Schema.Struct({
  voice: VoiceConversationVoice.pipe(Schema.withDecodingDefault(Effect.succeed("marin" as const))),
  language: VoiceConversationLanguage.pipe(
    Schema.withDecodingDefault(Effect.succeed("es" as const)),
  ),
  mode: VoiceConversationMode.pipe(Schema.withDecodingDefault(Effect.succeed("discuss" as const))),
  handsFree: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  learningSpaces: Schema.Record(Schema.String, VoiceLearningSpace).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});
export type VoiceConversationClientPreferences = typeof VoiceConversationClientPreferences.Type;

/** Provider-only context stays separate from the user's durable spoken message. */
export const VoiceAgentContext = Schema.Struct({
  promptEffort: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(128)))),
  mode: VoiceConversationMode,
  ...VoiceConversationPreferences.fields,
  transcript: Schema.Array(
    Schema.Struct({
      role: Schema.Literals(["user", "assistant"]),
      text: Schema.String.check(Schema.isMaxLength(12_000)),
    }),
  ).check(Schema.isMaxLength(8)),
});
export type VoiceAgentContext = typeof VoiceAgentContext.Type;

export const VoiceConversationSettings = Schema.Struct({
  configured: Schema.Boolean,
  canConfigure: Schema.Boolean,
  // Informational only. An environment updated to a newer Live model must not break a client
  // that is still running an older build, so this is not a closed list.
  model: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  maxDurationSeconds: Schema.Number,
  /**
   * An opaque, one-way identifier of the caller's verified voice owner, present only when the
   * caller may record history. A client keys pending transcript text by it and never sends that
   * text under another one. Absent on servers that predate it: such a client cannot prove
   * ownership and must not record recoverable history.
   */
  historyOwnerId: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  ),
});
export type VoiceConversationSettings = typeof VoiceConversationSettings.Type;

export const VoiceConversationConfigureInput = Schema.Struct({
  // An empty value removes the stored key. Keys are never returned to a client.
  apiKey: Schema.String.check(Schema.isMaxLength(512)),
});

export const VoiceConversationSessionId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{16,80}$/),
);
export const VoiceConversationCreateInput = Schema.Struct({
  sessionId: VoiceConversationSessionId,
  threadId: ThreadId,
  sdp: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100_000)),
  voice: VoiceConversationVoice,
  language: VoiceConversationLanguage,
  mode: VoiceConversationMode,
  ...VoiceConversationPreferences.fields,
});
export type VoiceConversationCreateInput = typeof VoiceConversationCreateInput.Type;
export const VoiceConversationCreateResult = Schema.Struct({
  sessionId: VoiceConversationSessionId,
  sdp: Schema.String,
});
// Diagnostics cross the same owner boundary as a heartbeat. Only enum values, local
// request numbers and monotonic offsets may leave the browser.
export const VOICE_DIAGNOSTIC_LIMIT = 256;
const VoiceDiagnosticKind = Schema.Literals([
  "microphone",
  "creating",
  "created",
  "connected",
  "playing",
  "playback-blocked",
  "muted",
  "unmuted",
  "microphone-risk",
  "disconnected",
  "reconnected",
  "connection-lost",
  "heartbeat-failed",
  "heartbeat-lost",
  "provider-error",
  "history-retry",
  "history-pending",
  "history-failed",
  "ending",
  "ending-error",
  "duration-limit",
  "delegated",
  "queued",
  "dispatch",
  "accepted",
  "running",
  "completed",
  "interrupted",
  "failed",
  "discarded",
  "unmatched",
  "blocked",
]);
export type VoiceDiagnosticKind = typeof VoiceDiagnosticKind.Type;
export const VoiceDiagnostics = Schema.Struct({
  events: Schema.Array(
    Schema.Struct({
      kind: VoiceDiagnosticKind,
      atMs: NonNegativeInt,
      request: Schema.optionalKey(PositiveInt),
      speechOffsetMs: Schema.optionalKey(NonNegativeInt),
    }),
  ).check(Schema.isMaxLength(VOICE_DIAGNOSTIC_LIMIT)),
  dropped: NonNegativeInt,
});
export type VoiceDiagnostics = typeof VoiceDiagnostics.Type;

export const VoiceDiagnosticSetup = Schema.Struct({
  serverVersion: Schema.String,
  model: Schema.String,
  voice: VoiceConversationVoice,
  language: VoiceConversationLanguage,
  mode: VoiceConversationMode,
  handsFree: VoiceConversationPreferences.fields.handsFree,
  providerMs: Schema.Number,
  historyMs: Schema.Number,
});

export const VoiceConversationSessionInput = Schema.Struct({
  // A newer client's unknown event must never prevent lease renewal or hangup.
  diagnostics: Schema.optionalKey(
    VoiceDiagnostics.pipe(Schema.catchDecoding(() => Effect.succeedNone)),
  ),
  sessionId: VoiceConversationSessionId,
});
export const VoiceConversationEndInput = Schema.Struct({
  ...VoiceConversationSessionInput.fields,
  // The owner's final transcript sequence. Fragments up to it stay accepted after the hangup.
  lastSequence: Schema.optionalKey(NonNegativeInt),
});
export const VoiceConversationAcknowledgement = Schema.Struct({ ok: Schema.Boolean });

// ── Persisted voice history ──────────────────────────────────────────
// A call's history is a projection of three thread events in the orchestration event store.
// Only spoken input and output transcripts are stored: never prompts, thinking, tool work,
// audio, or the agent's written replies.

export const VOICE_HISTORY_MAX_PAGE_SIZE = 200;
export const VOICE_HISTORY_DEFAULT_PAGE_SIZE = 100;
export const VOICE_TRANSCRIPT_MAX_BATCH_FRAGMENTS = 100;

/** A call is identified by the client session ID it was created with. It is not a credential. */
export const VoiceCallId = VoiceConversationSessionId;
export const VoiceHistoryItemId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,80}$/));
export const VoiceTranscriptSpeaker = Schema.Literals(["user", "assistant"]);
export type VoiceTranscriptSpeaker = typeof VoiceTranscriptSpeaker.Type;

/** One spoken transcript segment, with its text exactly as the provider transcribed it. */
export const VoiceTranscriptFragment = Schema.Struct({
  fragmentId: VoiceHistoryItemId,
  sequence: PositiveInt,
  speaker: VoiceTranscriptSpeaker,
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(12_000)),
  startOffsetMs: Schema.optionalKey(NonNegativeInt),
  endOffsetMs: Schema.optionalKey(NonNegativeInt),
});
export type VoiceTranscriptFragment = typeof VoiceTranscriptFragment.Type;

/**
 * `hangup` is the owner's explicit end. The server ends a call as `interrupted` after a restart,
 * `expired` when the owner's heartbeat lease lapses, and `max-duration` at the 15-minute limit.
 */
export const VoiceCallEndReason = Schema.Literals([
  "hangup",
  "interrupted",
  "expired",
  "max-duration",
]);
export type VoiceCallEndReason = typeof VoiceCallEndReason.Type;

const VoiceTranscriptFragments = Schema.Array(VoiceTranscriptFragment).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(VOICE_TRANSCRIPT_MAX_BATCH_FRAGMENTS),
);

/** Mesura: the voice history notice stream. It lives outside upstream's orchestration methods. */
export const VOICE_WS_METHODS = {
  subscribeVoiceHistory: "voice.subscribeHistory",
} as const;

/**
 * Voice history events. They are stored in the application event store under their own
 * aggregate kind, so they never reach agent or shell streams, messages, work, turns, or the
 * sidebar summary. The type names are the ones the voice prototype persisted.
 */
export const VOICE_HISTORY_EVENT_TYPES = [
  "thread.voice-call-started",
  "thread.voice-transcript-appended",
  "thread.voice-call-ended",
] as const;
export type VoiceHistoryEventType = (typeof VOICE_HISTORY_EVENT_TYPES)[number];

export const VoiceCallStartedPayload = Schema.Struct({
  threadId: ThreadId,
  callId: VoiceCallId,
  /** A one-way digest of the owning client identity, never the credential itself. */
  ownerKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  startedAt: IsoDateTime,
});
export type VoiceCallStartedPayload = typeof VoiceCallStartedPayload.Type;

export const VoiceTranscriptAppendedPayload = Schema.Struct({
  threadId: ThreadId,
  callId: VoiceCallId,
  batchId: VoiceHistoryItemId,
  /**
   * The complete accepted batch, as sent. It may repeat fragments the call already holds; those
   * keep their first content, so a fragment is never stored twice.
   */
  fragments: VoiceTranscriptFragments,
  appendedAt: IsoDateTime,
});
export type VoiceTranscriptAppendedPayload = typeof VoiceTranscriptAppendedPayload.Type;

/**
 * `lastSequence` is the owner's final transcript boundary, or null when the server ended the
 * call without one. A later ended event for an already ended call only records the owner's
 * missing boundary: the first reason and end time stay.
 */
export const VoiceCallEndedPayload = Schema.Struct({
  threadId: ThreadId,
  callId: VoiceCallId,
  reason: VoiceCallEndReason,
  lastSequence: Schema.NullOr(NonNegativeInt),
  endedAt: IsoDateTime,
});
export type VoiceCallEndedPayload = typeof VoiceCallEndedPayload.Type;

export const VoiceTranscriptAppendInput = Schema.Struct({
  sessionId: VoiceConversationSessionId,
  batchId: VoiceHistoryItemId,
  fragments: VoiceTranscriptFragments,
});
export type VoiceTranscriptAppendInput = typeof VoiceTranscriptAppendInput.Type;
export const VoiceTranscriptAppendResult = Schema.Struct({
  /** The highest stored fragment sequence of the call. */
  lastSequence: NonNegativeInt,
});

export const VoiceCallSummary = Schema.Struct({
  callId: VoiceCallId,
  threadId: ThreadId,
  startedAt: IsoDateTime,
  endedAt: Schema.NullOr(IsoDateTime),
  endReason: Schema.NullOr(VoiceCallEndReason),
  /** The owner's final boundary; null while the call is open or the owner has not declared it. */
  finalSequence: Schema.NullOr(NonNegativeInt),
  lastSequence: NonNegativeInt,
  ownedByRequester: Schema.Boolean,
});
export type VoiceCallSummary = typeof VoiceCallSummary.Type;

export const VoiceCallPage = Schema.Struct({
  calls: Schema.Array(VoiceCallSummary),
  nextCursor: Schema.NullOr(Schema.String),
});
export type VoiceCallPage = typeof VoiceCallPage.Type;

export const VoiceTranscriptPage = Schema.Struct({
  call: VoiceCallSummary,
  fragments: Schema.Array(VoiceTranscriptFragment),
  nextAfterSequence: Schema.NullOr(NonNegativeInt),
});
export type VoiceTranscriptPage = typeof VoiceTranscriptPage.Type;

// GET query values arrive as strings. A limit above the maximum is a 400.
const VoiceHistoryPageLimit = Schema.FiniteFromString.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(VOICE_HISTORY_MAX_PAGE_SIZE),
);
export const VoiceCallListParams = Schema.Struct({ threadId: ThreadId });
export const VoiceCallListQuery = Schema.Struct({
  limit: Schema.optional(VoiceHistoryPageLimit),
  cursor: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))),
});
export const VoiceTranscriptListParams = Schema.Struct({ threadId: ThreadId, callId: VoiceCallId });
export const VoiceTranscriptListQuery = Schema.Struct({
  limit: Schema.optional(VoiceHistoryPageLimit),
  afterSequence: Schema.optional(
    Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  ),
});

export class VoiceConversationError extends Schema.TaggedError<VoiceConversationError>()(
  "VoiceConversationError",
  { message: Schema.String, status: Schema.Literals([400, 404, 409, 502, 503, 504]) },
  { httpApiStatus: 400 },
) {}

const voiceErrorAtStatus = (status: VoiceConversationError["status"]) =>
  VoiceConversationError.check(Schema.makeFilter((error) => error.status === status)).annotate({
    httpApiStatus: status,
  });

export const VoiceConversationHttpErrors = [
  voiceErrorAtStatus(400),
  voiceErrorAtStatus(404),
  voiceErrorAtStatus(409),
  voiceErrorAtStatus(502),
  voiceErrorAtStatus(503),
  voiceErrorAtStatus(504),
] as const;

// Mesura: an open history viewer subscribes to change notices for one thread. A notice names the
// call that changed and never carries transcript text or the owner's identity; the viewer reads
// what changed through the authenticated history routes.
export const VoiceHistorySubscribeInput = Schema.Struct({ threadId: ThreadId });
export type VoiceHistorySubscribeInput = typeof VoiceHistorySubscribeInput.Type;

export const VoiceHistoryCallChange = Schema.Literals(["started", "appended", "ended"]);
export type VoiceHistoryCallChange = typeof VoiceHistoryCallChange.Type;

export const VoiceHistoryStreamItem = Schema.Union([
  /** Live delivery is attached: a viewer re-reads now, so nothing between its read and here is lost. */
  Schema.Struct({ kind: Schema.Literal("subscribed") }),
  /**
   * The server dropped notices because the viewer fell behind. The viewer re-reads everything it
   * shows, exactly as after `subscribed`, instead of silently missing a call's only notice.
   */
  Schema.Struct({ kind: Schema.Literal("resync") }),
  Schema.Struct({
    kind: Schema.Literal("call-changed"),
    callId: VoiceCallId,
    change: VoiceHistoryCallChange,
    sequence: NonNegativeInt,
  }),
]);
export type VoiceHistoryStreamItem = typeof VoiceHistoryStreamItem.Type;

export const VOICE_HISTORY_CALL_CHANGES: Readonly<
  Record<VoiceHistoryEventType, VoiceHistoryCallChange>
> = {
  "thread.voice-call-started": "started",
  "thread.voice-transcript-appended": "appended",
  "thread.voice-call-ended": "ended",
};

/** A voice history event as the event store holds it. */
export const VoiceHistoryEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("thread.voice-call-started"),
    payload: VoiceCallStartedPayload,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.voice-transcript-appended"),
    payload: VoiceTranscriptAppendedPayload,
  }),
  Schema.Struct({
    type: Schema.Literal("thread.voice-call-ended"),
    payload: VoiceCallEndedPayload,
  }),
]);
export type VoiceHistoryEvent = typeof VoiceHistoryEvent.Type;
