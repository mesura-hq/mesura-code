import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import {
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  type EnvironmentSessionPrincipalShape,
} from "@t3tools/contracts/environmentHttp";
import { VoiceConversationError } from "@t3tools/contracts/voiceConversation";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { failEnvironmentNotFound, requireEnvironmentScope } from "../auth/http.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectionVoiceCallRepository } from "../persistence/Services/ProjectionVoiceCalls.ts";
import { makeReadVoiceOpenAiKey, VOICE_OPENAI_KEY_SECRET_NAME } from "./voiceOpenAiKey.ts";
import { readVoiceThreadContext } from "./voiceThreadContext.ts";
import { VoiceHistory, voiceOwnerKeyOf } from "./VoiceHistory.ts";
import {
  VOICE_SESSION_MODEL,
  createVoiceSessionManager,
  VoiceSessionError,
  VoiceSessionManagerConfig,
} from "./VoiceSessionManager.ts";

const noCache = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
);
const safeError = (error: unknown) => {
  const status = error instanceof VoiceSessionError ? error.status : 502;
  return new VoiceConversationError({
    message:
      error instanceof VoiceSessionError
        ? error.message
        : "The voice service could not complete the request. Try again.",
    status:
      status === 400 || status === 404 || status === 409 || status === 503 || status === 504
        ? status
        : 502,
  });
};

/**
 * The owner is one authenticated client. DPoP renewal issues a new session ID, so a DPoP client
 * is its subject plus proof-key thumbprint; the subject alone would share calls between clients.
 * Cookie and bearer credentials carry no proof key, so their session stays the owner.
 */
const voiceOwnerId = (principal: EnvironmentSessionPrincipalShape): string =>
  principal.method === "dpop-access-token" && principal.proofKeyThumbprint
    ? JSON.stringify(["dpop", principal.subject, principal.proofKeyThumbprint])
    : JSON.stringify(["session", principal.sessionId]);

/** Every session operation needs orchestration:operate before ownership is checked. */
const requireVoiceOwner = Effect.gen(function* () {
  const principal = yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
  return voiceOwnerId(principal);
});

/** History reads need orchestration:read. The identity only marks the requester's own calls. */
const requireVoiceReader = Effect.gen(function* () {
  const principal = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
  return voiceOwnerId(principal);
});

export const voiceConversationHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "voiceConversation",
  Effect.fnUntraced(function* (handlers) {
    const secrets = yield* ServerSecretStore;
    const voiceCalls = yield* ProjectionVoiceCallRepository;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const history = yield* VoiceHistory;
    const historyServices = yield* Effect.context<VoiceHistory>();
    const sessions = createVoiceSessionManager({
      ...(yield* VoiceSessionManagerConfig),
      // The sweep ended a live call: record why, so its owner can still bound pending text.
      // An end the store rejects stays pending in the history and is retried by every sweep.
      onServerEnd: ({ sessionId, ownerId, reason }) =>
        Effect.runPromiseWith(historyServices)(
          history
            .endByServer({ callId: sessionId, ownerId, reason })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("voice call end is pending until storage accepts it", { cause }),
              ),
            ),
        ),
      onCleanup: (attempt) =>
        Effect.runPromiseWith(historyServices)(history.recordDiagnostics(attempt)),
      onSweep: () => Effect.runPromiseWith(historyServices)(history.retryPendingServerEnds),
    });
    yield* Effect.addFinalizer(() => Effect.promise(() => sessions.close()));

    const readKey = (yield* makeReadVoiceOpenAiKey).pipe(Effect.mapError(() => safeError(null)));
    const settings = Effect.gen(function* () {
      const principal = yield* EnvironmentAuthenticatedPrincipal;
      return {
        configured: (yield* readKey).length > 0,
        canConfigure: principal.scopes.has(AuthAccessWriteScope),
        model: VOICE_SESSION_MODEL,
        maxDurationSeconds: 900,
        // Only a caller that may append history gets its owner. The digest is the one stored in
        // history events, so the client can key pending text by the identity the server checks.
        ...(principal.scopes.has(AuthOrchestrationOperateScope)
          ? { historyOwnerId: voiceOwnerKeyOf(voiceOwnerId(principal)) }
          : {}),
      };
    });

    return handlers
      .handle(
        "settings",
        Effect.fn("voice.settings")(function* () {
          yield* noCache;
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* settings;
        }),
      )
      .handle(
        "configure",
        Effect.fn("voice.configure")(function* ({ payload }) {
          yield* noCache;
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          const key = payload.apiKey.trim();
          if (key && (!key.startsWith("sk-") || key.length < 20)) {
            return yield* new VoiceConversationError({
              status: 400,
              message: "Enter an OpenAI API key, or leave the field empty to remove the saved key.",
            });
          }
          yield* (
            key
              ? secrets.set(VOICE_OPENAI_KEY_SECRET_NAME, new TextEncoder().encode(key))
              : secrets.remove(VOICE_OPENAI_KEY_SECRET_NAME)
          ).pipe(Effect.mapError(() => safeError(null)));
          return yield* settings;
        }),
      )
      .handle(
        "create",
        Effect.fn("voice.create")(function* ({ payload }) {
          yield* noCache;
          const ownerId = yield* requireVoiceOwner;
          const live = yield* voiceCalls
            .isLiveThread({ threadId: payload.threadId })
            .pipe(Effect.mapError(() => safeError(null)));
          if (!live) return yield* failEnvironmentNotFound("thread_not_found");
          const apiKey = yield* readKey;
          if (!apiKey)
            return yield* new VoiceConversationError({
              status: 400,
              message: "Add an OpenAI API key in Voice settings before starting a call.",
            });
          const call = { threadId: payload.threadId, callId: payload.sessionId, ownerId };
          yield* history.assertCanStart(call);
          const context = yield* readVoiceThreadContext(threads, {
            threadId: payload.threadId,
            mode: payload.mode,
          }).pipe(Effect.mapError(() => safeError(null)));
          if (context === null) return yield* failEnvironmentNotFound("thread_not_found");
          const beforeProvider = yield* Clock.currentTimeMillis;
          const created = yield* Effect.tryPromise({
            try: () => sessions.create({ ...payload, apiKey, ownerId, context }),
            catch: safeError,
          });
          const beforeHistory = yield* Clock.currentTimeMillis;
          // A call nobody can find in the history is not left running.
          yield* history
            .start(call)
            .pipe(
              Effect.tapError(() =>
                Effect.promise(() =>
                  sessions.end(payload.sessionId, ownerId).catch(() => undefined),
                ),
              ),
            );
          yield* history.recordDiagnostics({
            ...call,
            setup: {
              model: VOICE_SESSION_MODEL,
              voice: payload.voice,
              language: payload.language,
              mode: payload.mode,
              ...(payload.handsFree === undefined ? {} : { handsFree: payload.handsFree }),
              providerMs: beforeHistory - beforeProvider,
              historyMs: (yield* Clock.currentTimeMillis) - beforeHistory,
            },
          });
          return created;
        }),
      )
      .handle(
        "heartbeat",
        Effect.fn("voice.heartbeat")(function* ({ payload }) {
          yield* noCache;
          const ownerId = yield* requireVoiceOwner;
          yield* Effect.try({
            try: () => sessions.heartbeat(payload.sessionId, ownerId),
            catch: safeError,
          });
          if (payload.diagnostics)
            yield* history.recordDiagnostics({
              callId: payload.sessionId,
              ownerId,
              snapshot: payload.diagnostics,
              final: false,
            });
          return { ok: true };
        }),
      )
      .handle(
        "end",
        Effect.fn("voice.end")(function* ({ payload }) {
          yield* noCache;
          const ownerId = yield* requireVoiceOwner;
          // The live session checks the owner first: a foreign client's 404 ends the request
          // before any hangup or history write. The owner's audio closes even when the history
          // then rejects the final boundary or cannot be written; that history error is the
          // response, and a failed cleanup is reported only when the history succeeded.
          const cleanupFailure = yield* Effect.tryPromise({
            try: () => sessions.end(payload.sessionId, ownerId),
            catch: safeError,
          }).pipe(
            Effect.as(Option.none<VoiceConversationError>()),
            Effect.catchIf(
              (error) => error.status !== 404,
              (error) => Effect.succeedSome(error),
            ),
          );
          yield* history.end({
            callId: payload.sessionId,
            ownerId,
            lastSequence: payload.lastSequence,
          });
          if (payload.diagnostics)
            yield* history.recordDiagnostics({
              callId: payload.sessionId,
              ownerId,
              snapshot: payload.diagnostics,
              final: true,
            });
          if (Option.isSome(cleanupFailure)) return yield* cleanupFailure.value;
          return { ok: true };
        }),
      )
      .handle(
        "appendTranscript",
        Effect.fn("voice.appendTranscript")(function* ({ payload }) {
          yield* noCache;
          const ownerId = yield* requireVoiceOwner;
          return yield* history.append({
            callId: payload.sessionId,
            ownerId,
            batchId: payload.batchId,
            fragments: payload.fragments,
          });
        }),
      )
      .handle(
        "listCalls",
        Effect.fn("voice.listCalls")(function* ({ params, query }) {
          yield* noCache;
          const requesterOwnerId = yield* requireVoiceReader;
          return yield* history.listCalls({
            threadId: params.threadId,
            requesterOwnerId,
            limit: query.limit,
            cursor: query.cursor,
          });
        }),
      )
      .handle(
        "listFragments",
        Effect.fn("voice.listFragments")(function* ({ params, query }) {
          yield* noCache;
          const requesterOwnerId = yield* requireVoiceReader;
          return yield* history.listFragments({
            threadId: params.threadId,
            callId: params.callId,
            requesterOwnerId,
            limit: query.limit,
            afterSequence: query.afterSequence,
          });
        }),
      );
  }),
);
