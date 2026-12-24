/**
 * Mesura: the handler layer for the fork's own RPCs, merged into `ws.ts`'s RPC server. A separate
 * group because one layer over every RPC exceeds TypeScript's instantiation depth (see
 * `WsRpcGroupMesura` in `packages/contracts/src/rpc.ts`), and a separate file because `ws.ts`
 * conflicts at every upstream sync.
 */
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { OPEN_KOSMOS_THREAD } from "@t3tools/contracts/kosmosThread";
import { ProjectReadFileError } from "@t3tools/contracts/project";
import { WS_METHODS, WsRpcGroupMesura } from "@t3tools/contracts/rpc";
import { SPOKEN_OVERVIEW_WS_METHODS } from "@t3tools/contracts/spokenOverview";
import {
  STABLE_UPDATES_WS_METHODS,
  type StableUpdateClientWorkReportInput,
  StableUpdateCoordinatorError,
  type StableUpdateRetryLocalTurnInput,
} from "@t3tools/contracts/stableUpdates";
import { OrchestrationSearchThreadsError } from "@t3tools/contracts/threadSearch";
import { THREAD_SEARCH_WS_METHODS } from "@t3tools/contracts/threadSearchEvidence";
import { VOICE_WS_METHODS } from "@t3tools/contracts/voiceConversation";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ClientFailureLog from "./clientFailures/ClientFailureLog.ts";
import * as BoardStore from "./board/BoardStore.ts";
import { DictationJobs } from "./dictation/DictationJobs.ts";
import * as EditorSessionManager from "./editor/Manager.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as FactoryRunTracker from "./factory/FactoryRunTracker.ts";
import { makeReadFactoryRunUsage } from "./factory/FactoryRunUsage.ts";
import * as FactorySnapshotStore from "./factory/FactorySnapshotStore.ts";
import * as FileManagerHost from "./fileManager/FileManagerHost.ts";
import { HostStatsService } from "./hostStats/HostStatsService.ts";
import * as GitHubIssueCli from "./issues/GitHubIssueCli.ts";
import { resolveIssueReference } from "./issues/readIssues.ts";
import * as KosmosThread from "./orchestration-v2/KosmosThread.ts";
import * as ThreadSearchBroker from "./mcp/ThreadSearchBroker.ts";
import { RpcInstrumentation } from "./observability/RpcInstrumentation.ts";
import * as ProviderRetryNow from "./orchestration-v2/ProviderRetryNow.ts";
import * as ProviderRuntimeRecovery from "./orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ClientTimeZone from "./orchestration-v2/ClientTimeZone.ts";
import * as ThreadSearchEvidence from "./orchestration-v2/ThreadSearchEvidence.ts";
import { ProjectIconDiscovery } from "./project/ProjectIconDiscovery.ts";
import { ClientPresence } from "./push/ClientPresence.ts";
import { PushSubscriptions } from "./push/PushSubscriptions.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as SpokenOverview from "./spokenOverview/SpokenOverview.ts";
import { StableUpdateCoordinator } from "./stableUpdates/coordinator.ts";
import { StableUpdateWorkEvidence } from "./stableUpdates/workEvidence.ts";
import * as StartThreadSearchChat from "./textGeneration/StartThreadSearchChat.ts";
import { makeReasonThreadSearch } from "./textGeneration/ThreadSearchReasoning.ts";
import { AccountLimitsService } from "./usage/AccountLimitsService.ts";
import { UsageAllocationService } from "./usageAllocation/UsageAllocationService.ts";
import { VoiceHistoryNotices } from "./voice/voiceHistoryNotices.ts";
import * as WorkspaceFileWatcher from "./workspace/WorkspaceFileWatcher.ts";
import { projectFileFailureContext } from "./ws.ts";

/**
 * The connection's authenticated session and presented surface, which `ws.ts` provides to each
 * connection's handlers. A reference rather than a required service so handler tests that never
 * report can omit it.
 */
export class MesuraRpcSession extends Context.Reference<
  ClientFailureLog.ClientFailureConnection | undefined
>("t3/wsMesura/MesuraRpcSession", { defaultValue: () => undefined }) {}

/**
 * The fork's services that every WebSocket connection shares, built once at
 * server scope (server.ts) and handed to each connection's handler layer by
 * `captureMesuraServerScope` (ws.ts).
 */
export const layerMesuraServerScope = Layer.mergeAll(
  ClientTimeZone.layer,
  ThreadSearchBroker.layer,
  KosmosThread.layer,
  StartThreadSearchChat.layer,
  ProviderRetryNow.layer,
  ClientFailureLog.layer,
  // The instance board/http.ts uses, by layer memoization, so a guest's change reaches the owner.
  BoardStore.layer,
  SpokenOverview.layer,
);

/** The server-scope instances, as a layer to provide to one connection's handlers. */
export const captureMesuraServerScope = Effect.gen(function* () {
  const clientTimeZone = yield* ClientTimeZone.ClientTimeZone;
  const broker = yield* ThreadSearchBroker.ThreadSearchBroker;
  const kosmos = yield* KosmosThread.KosmosThread;
  const starter = yield* StartThreadSearchChat.StartThreadSearchChat;
  const providerRetryNow = yield* ProviderRetryNow.ProviderRetryNow;
  const clientFailureLog = yield* ClientFailureLog.ClientFailureLog;
  const boardStore = yield* BoardStore.BoardStore;
  const spokenOverview = yield* SpokenOverview.SpokenOverview;
  // Built with the voice history in server.ts, so notices reach every connection.
  const voiceHistoryNotices = yield* VoiceHistoryNotices;
  const stableUpdateCoordinator = yield* Effect.serviceOption(StableUpdateCoordinator);
  const stableUpdateWorkEvidence = yield* Effect.serviceOption(StableUpdateWorkEvidence);
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const providerRuntimeRecovery = yield* Effect.serviceOption(
    ProviderRuntimeRecovery.ProviderRuntimeRecoveryService,
  );
  const baseScope = Layer.mergeAll(
    Layer.succeed(ClientTimeZone.ClientTimeZone, clientTimeZone),
    Layer.succeed(ThreadSearchBroker.ThreadSearchBroker, broker),
    Layer.succeed(KosmosThread.KosmosThread, kosmos),
    Layer.succeed(StartThreadSearchChat.StartThreadSearchChat, starter),
    Layer.succeed(ProviderRetryNow.ProviderRetryNow, providerRetryNow),
    Layer.succeed(VoiceHistoryNotices, voiceHistoryNotices),
    Layer.succeed(ClientFailureLog.ClientFailureLog, clientFailureLog),
    Layer.succeed(BoardStore.BoardStore, boardStore),
    Layer.succeed(SpokenOverview.SpokenOverview, spokenOverview),
  );
  const withCoordinator = Option.isSome(stableUpdateCoordinator)
    ? Layer.merge(baseScope, Layer.succeed(StableUpdateCoordinator, stableUpdateCoordinator.value))
    : baseScope;
  const withWorkEvidence = Option.isSome(stableUpdateWorkEvidence)
    ? Layer.merge(
        withCoordinator,
        Layer.succeed(StableUpdateWorkEvidence, stableUpdateWorkEvidence.value),
      )
    : withCoordinator;
  const withEnvironment = Option.isSome(serverEnvironment)
    ? Layer.merge(
        withWorkEvidence,
        Layer.succeed(ServerEnvironment.ServerEnvironment, serverEnvironment.value),
      )
    : withWorkEvidence;
  return Option.isSome(providerRuntimeRecovery)
    ? Layer.merge(
        withEnvironment,
        Layer.succeed(
          ProviderRuntimeRecovery.ProviderRuntimeRecoveryService,
          providerRuntimeRecovery.value,
        ),
      )
    : withEnvironment;
});

// Same order as ws.ts: instrumentation wraps authorization.
const ServerWsRpcGroupMesura = WsRpcGroupMesura.middleware(RpcInstrumentation);

export const layerWsRpcMesura = ServerWsRpcGroupMesura.toLayer(
  Effect.gen(function* () {
    const clientTimeZone = yield* ClientTimeZone.ClientTimeZone;
    const threadSearchEvidence = yield* ThreadSearchEvidence.ThreadSearchEvidence;
    const reasonThreadSearch = yield* makeReasonThreadSearch;
    const kosmos = yield* KosmosThread.KosmosThread;
    const startThreadSearchChat = yield* StartThreadSearchChat.StartThreadSearchChat;
    const threadSearchBroker = yield* ThreadSearchBroker.ThreadSearchBroker;
    // This layer is built once per WebSocket. Every connection's RPC protocol
    // numbers its client 0, so the broker tells connections apart by this id.
    const connectionIdentity = yield* (yield* SecureRandom.SecureRandom)
      .uuidV4()
      .pipe(Effect.orDie);
    const projectIconDiscovery = yield* ProjectIconDiscovery;
    const editorSessionManager = yield* EditorSessionManager.EditorSessionManager;
    const workspaceFileWatcher = yield* WorkspaceFileWatcher.WorkspaceFileWatcher;
    const fileManagerHost = yield* FileManagerHost.FileManagerHost;
    const factorySnapshots = yield* FactorySnapshotStore.FactorySnapshotStore;
    const factoryRunTracker = yield* FactoryRunTracker.FactoryRunTracker;
    const readFactoryRunUsage = yield* makeReadFactoryRunUsage;
    const dictationJobs = yield* DictationJobs;
    const pushSubscriptions = yield* PushSubscriptions;
    const clientPresence = yield* ClientPresence;
    const hostStats = yield* HostStatsService;
    const accountLimits = yield* AccountLimitsService;
    const usageAllocation = yield* UsageAllocationService;
    const review = yield* ReviewService.ReviewService;
    const providerRetryNow = yield* ProviderRetryNow.ProviderRetryNow;
    const voiceHistoryNotices = yield* VoiceHistoryNotices;
    const clientFailureLog = yield* ClientFailureLog.ClientFailureLog;
    const boards = yield* BoardStore.BoardStore;
    const spokenOverview = yield* SpokenOverview.SpokenOverview;
    const stableUpdateCoordinator = yield* Effect.serviceOption(StableUpdateCoordinator);
    const stableUpdateWorkEvidence = yield* Effect.serviceOption(StableUpdateWorkEvidence);
    const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    const providerRuntimeRecovery = yield* Effect.serviceOption(
      ProviderRuntimeRecovery.ProviderRuntimeRecoveryService,
    );
    const connection = yield* MesuraRpcSession;

    const requireStableUpdateCoordinator = Effect.fn("WsMesura.requireStableUpdateCoordinator")(
      function* () {
        if (Option.isNone(stableUpdateCoordinator)) {
          return yield* new StableUpdateCoordinatorError({
            reason: "coordinator-unavailable",
            message: "Stable update coordinator is not active on this host.",
          });
        }
        return stableUpdateCoordinator.value;
      },
    );

    const requireInteractiveSession = Effect.fn("WsMesura.requireInteractiveSession")(function* () {
      if (connection === undefined || connection.clientSurface === null) {
        return yield* new StableUpdateCoordinatorError({
          reason: "unauthenticated-actor",
          message: "Stable update actions require an authenticated interactive user session.",
        });
      }
      return {
        sessionId: connection.sessionId,
        clientSurface: connection.clientSurface,
      };
    });

    // Register this interactive connection under its own unique connection ID (never keyed by
    // shared AuthSessionId) so multiple tabs sharing one session never overwrite or clear each
    // other's unsaved drafts, and an empty connection set is explicitly distinguishable.
    let workConnectionId: string | undefined;
    if (
      Option.isSome(stableUpdateWorkEvidence) &&
      connection !== undefined &&
      connection.clientSurface !== null
    ) {
      const workEvidenceStore = stableUpdateWorkEvidence.value;
      const generatedConnectionId = `${connection.sessionId}:${connectionIdentity}`;
      workConnectionId = generatedConnectionId;
      yield* workEvidenceStore.registerConnection(generatedConnectionId, {
        protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      });
      yield* Effect.addFinalizer(() => workEvidenceStore.clear(generatedConnectionId));
    }

    const handleStableUpdatesAuthorize = Effect.fn("WsMesura.stableUpdates.authorize")(
      function* (input: {
        readonly revision: string;
        readonly idempotencyKey?: string | undefined;
      }) {
        const actor = yield* requireInteractiveSession();
        const coordinator = yield* requireStableUpdateCoordinator();
        return yield* coordinator.authorize({
          revision: input.revision,
          actor,
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        });
      },
    );

    const handleStableUpdatesCancel = Effect.fn("WsMesura.stableUpdates.cancel")(function* (input: {
      readonly updateId: string;
      readonly environmentId?: string | undefined;
    }) {
      const actor = yield* requireInteractiveSession();
      const coordinator = yield* requireStableUpdateCoordinator();
      return yield* coordinator.cancel({
        updateId: input.updateId,
        ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
        actor,
      });
    });

    const handleStableUpdatesRetry = Effect.fn("WsMesura.stableUpdates.retry")(function* (input: {
      readonly updateId: string;
      readonly environmentId: string;
      readonly threadId?: ThreadId | undefined;
      readonly originalRunId?: RunId | undefined;
    }) {
      const actor = yield* requireInteractiveSession();
      const coordinator = yield* requireStableUpdateCoordinator();
      return yield* coordinator.retry({
        updateId: input.updateId,
        environmentId: input.environmentId,
        ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
        ...(input.originalRunId === undefined ? {} : { originalRunId: input.originalRunId }),
        actor,
      });
    });

    const handleStableUpdatesRetryLocalTurn = Effect.fn("WsMesura.stableUpdates.retryLocalTurn")(
      function* (input: StableUpdateRetryLocalTurnInput) {
        yield* requireInteractiveSession();
        if (Option.isNone(serverEnvironment) || Option.isNone(providerRuntimeRecovery)) {
          return yield* new StableUpdateCoordinatorError({
            reason: "recovery-unavailable",
            message: "Stable update turn recovery is unavailable on this host.",
          });
        }
        const localEnvironmentId = yield* serverEnvironment.value.getEnvironmentId;
        if (input.environmentId !== localEnvironmentId) {
          return yield* new StableUpdateCoordinatorError({
            reason: "environment-mismatch",
            message: `Turn retry targeted ${input.environmentId}, but this host is ${localEnvironmentId}.`,
          });
        }
        yield* providerRuntimeRecovery.value.stableUpdates
          .retryTurn(
            { environmentId: localEnvironmentId, updateId: input.updateId },
            { threadId: input.threadId, originalRunId: input.originalRunId },
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new StableUpdateCoordinatorError({
                  reason: "retry-turn-failed",
                  message: cause.message,
                }),
            ),
          );
      },
    );

    const handleStableUpdatesReportClientWork = Effect.fn(
      "WsMesura.stableUpdates.reportClientWork",
    )(function* (input: StableUpdateClientWorkReportInput) {
      const actor = yield* requireInteractiveSession();
      if (Option.isNone(stableUpdateWorkEvidence)) return;
      const key = workConnectionId ?? actor.sessionId;
      yield* stableUpdateWorkEvidence.value.report(key, input);
    });

    const handleStableUpdatesStopSupervisor = Effect.fn("WsMesura.stableUpdates.stopSupervisor")(
      function* (input: { readonly updateId: string }) {
        const actor = yield* requireInteractiveSession();
        const coordinator = yield* requireStableUpdateCoordinator();
        if (coordinator.stopSupervisor === undefined) {
          return yield* new StableUpdateCoordinatorError({
            reason: "supervisor-unavailable",
            message: "Stable update supervisor stop is unavailable on this host.",
          });
        }
        return yield* coordinator.stopSupervisor({
          updateId: input.updateId,
          actor,
        });
      },
    );

    return ServerWsRpcGroupMesura.of({
      [STABLE_UPDATES_WS_METHODS.authorize]: handleStableUpdatesAuthorize,
      [STABLE_UPDATES_WS_METHODS.history]: () =>
        Option.isSome(stableUpdateCoordinator)
          ? stableUpdateCoordinator.value.history
          : Effect.succeed([]),
      [STABLE_UPDATES_WS_METHODS.status]: (input) =>
        requireStableUpdateCoordinator().pipe(
          Effect.flatMap((coordinator) =>
            coordinator.readStatus !== undefined
              ? coordinator.readStatus(
                  input.refreshPeer === true ? { refreshPeer: true } : undefined,
                )
              : coordinator.status,
          ),
        ),
      [STABLE_UPDATES_WS_METHODS.cancel]: handleStableUpdatesCancel,
      [STABLE_UPDATES_WS_METHODS.retry]: handleStableUpdatesRetry,
      [STABLE_UPDATES_WS_METHODS.retryLocalTurn]: handleStableUpdatesRetryLocalTurn,
      [STABLE_UPDATES_WS_METHODS.stopSupervisor]: handleStableUpdatesStopSupervisor,
      [STABLE_UPDATES_WS_METHODS.reportClientWork]: handleStableUpdatesReportClientWork,

      [WS_METHODS.serverReportClientTimeZone]: (input) => clientTimeZone.report(input.timeZone),

      // The reporter is whoever this connection authenticated as; the payload names no one.
      [WS_METHODS.clientFailuresReport]: (input) =>
        connection === undefined
          ? Effect.die(new Error("clientFailures.report needs the connection's session."))
          : clientFailureLog.recordForConnection(input.reports, connection),
      [WS_METHODS.clientFailuresList]: (input) =>
        clientFailureLog.list(input).pipe(Effect.map((records) => ({ records }))),
      // Agent thread search reads (threadSearchEvidence.ts contracts) and one
      // bounded reasoning step on this environment's configured text model.
      [THREAD_SEARCH_WS_METHODS.listThreadSearchCatalog]: (input) =>
        threadSearchEvidence.listThreadSearchCatalog(input).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationSearchThreadsError({
                message: "Failed to list thread search catalog",
                cause,
              }),
          ),
        ),
      [THREAD_SEARCH_WS_METHODS.searchThreadEvidence]: (input) =>
        threadSearchEvidence.searchThreadEvidence(input).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationSearchThreadsError({
                message: "Failed to search thread evidence",
                cause,
              }),
          ),
        ),
      [THREAD_SEARCH_WS_METHODS.reasonThreadSearch]: (input) => reasonThreadSearch(input),

      [OPEN_KOSMOS_THREAD]: ({ suggestedModel }) => kosmos.open(suggestedModel),

      // Search conversations (ADR-010). A client keeps the tool connection open
      // to answer the `find_threads` calls the broker forwards; a response is
      // accepted only from the connection the request went to.
      [THREAD_SEARCH_WS_METHODS.startThreadSearchChat]: () => startThreadSearchChat.start(),
      [THREAD_SEARCH_WS_METHODS.threadSearchToolConnect]: () =>
        Stream.unwrap(threadSearchBroker.connect(connectionIdentity)),
      [THREAD_SEARCH_WS_METHODS.threadSearchToolRespond]: (input) =>
        threadSearchBroker.respond(connectionIdentity, input),

      [WS_METHODS.serverGetAccountLimits]: (_input) => accountLimits.readSummary(),

      [WS_METHODS.providerRetryNow]: (input) =>
        Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
          Effect.andThen(providerRetryNow.retry(input)),
        ),

      [SPOKEN_OVERVIEW_WS_METHODS.write]: (input) =>
        Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
          Effect.andThen(spokenOverview.write(input)),
        ),

      // Change notices for an open voice history viewer. A notice names the changed call; the
      // viewer reads it through the authenticated history routes.
      [VOICE_WS_METHODS.subscribeVoiceHistory]: (input) =>
        Stream.unwrap(voiceHistoryNotices.subscribe(input.threadId)),

      [WS_METHODS.issuesResolveReference]: (input) =>
        resolveIssueReference(input).pipe(Effect.provide(GitHubIssueCli.layer)),

      // Server-side dictation. `start` returns once the job is tracked; the
      // transcription and its outcome arrive on the subscription.
      [WS_METHODS.dictationStart]: (input) => dictationJobs.start(input, connection?.sessionId),
      [WS_METHODS.dictationRetry]: (input) => dictationJobs.retry(input.jobId),
      [WS_METHODS.dictationCancel]: (input) =>
        dictationJobs.cancel(input.jobId).pipe(Effect.map((applied) => ({ applied }))),
      [WS_METHODS.dictationSetMode]: (input) => dictationJobs.setMode(input.jobId, input.mode),
      [WS_METHODS.subscribeDictationJobs]: () => dictationJobs.stream,

      // Web Push. A device names itself by its own endpoint.
      [WS_METHODS.pushPublicKey]: () => pushSubscriptions.publicKey,
      [WS_METHODS.pushSubscribe]: (input) => pushSubscriptions.subscribe(input),
      [WS_METHODS.pushUnsubscribe]: (input) => pushSubscriptions.unsubscribe(input.endpoint),
      [WS_METHODS.pushStatus]: (input) => pushSubscriptions.status(input.endpoint),
      [WS_METHODS.pushSendTest]: (input) => pushSubscriptions.sendTest(input.endpoint),
      // The report holds while the call is open; this layer's own scope ends
      // at connect (ws.ts), so the call's end is the only close signal.
      [WS_METHODS.pushPresence]: (input) =>
        clientPresence.holdReport(connectionIdentity, input.active),

      [WS_METHODS.projectIconsPreview]: (input) => projectIconDiscovery.preview(input.projectIds),
      [WS_METHODS.projectIconsDiscover]: (input) => projectIconDiscovery.discover(input),

      // Boards. Whoever holds a session on this server is the board's owner; guests of a board
      // come in through board/http.ts instead.
      [WS_METHODS.boardsList]: (input) => boards.list(input.projectId),
      [WS_METHODS.boardsRead]: (input) => boards.read(BoardStore.asOwner(input.boardId)),
      [WS_METHODS.boardsReadVersion]: (input) =>
        boards.readVersion(BoardStore.asOwner(input.boardId), input.versionId),
      [WS_METHODS.boardsReadDraft]: (input) =>
        boards.readDraft(BoardStore.asOwner(input.boardId), input.reviewOf),
      [WS_METHODS.boardsAct]: (input) =>
        boards.act(BoardStore.asOwner(input.boardId), input.action),
      [WS_METHODS.boardsManage]: (input) => boards.manage(input),
      [WS_METHODS.boardsShare]: (input) => boards.share(input),
      [WS_METHODS.subscribeBoard]: (input) =>
        Stream.unwrap(boards.changesFor(BoardStore.asOwner(input.boardId))),
      [WS_METHODS.usageAllocationRead]: usageAllocation.read,
      [WS_METHODS.usageAllocationSave]: usageAllocation.save,

      // The Symmetria file manager's bridge. A session belongs to the
      // connection that opened it, so every call carries the RPC client id
      // beside the client's own id.
      [WS_METHODS.fileManagerHost]: () => fileManagerHost.host,
      [WS_METHODS.fileManagerQuery]: (input, metadata) =>
        fileManagerHost.query(String(metadata.client.id), input),
      [WS_METHODS.fileManagerMutate]: (input, metadata) =>
        fileManagerHost.mutate(String(metadata.client.id), input),
      [WS_METHODS.fileManagerSubscribeEvents]: (input, metadata) =>
        fileManagerHost.events(String(metadata.client.id), input),

      [WS_METHODS.subscribeProjectFile]: (input) =>
        workspaceFileWatcher.watchFile(input).pipe(
          Stream.mapError(
            (cause) =>
              new ProjectReadFileError({
                ...input,
                ...projectFileFailureContext(cause),
                cause,
              }),
          ),
        ),

      [WS_METHODS.factoryReadSnapshot]: (input) =>
        factorySnapshots.read(input.digest).pipe(
          Effect.map((bytes) => ({
            digest: input.digest,
            markdown: new TextDecoder().decode(bytes),
          })),
        ),
      [WS_METHODS.subscribeFactoryRun]: (input) =>
        FactoryRunTracker.subscribeFactoryRun(factoryRunTracker, input),
      [WS_METHODS.factoryReadRunUsage]: (input) => readFactoryRunUsage(input),

      [WS_METHODS.reviewGetWorkingTreeChanges]: (input) => review.getWorkingTreeChanges(input),
      [WS_METHODS.reviewSubscribeWorkingTreeChanges]: (input) =>
        review.subscribeWorkingTreeChanges(input),

      // One editor session per thread: a whole Neovim, whose registers, marks
      // and undo survive moving between files in one piece of work.
      [WS_METHODS.editorSessionOpen]: (input) => editorSessionManager.open(input),
      [WS_METHODS.editorSessionAttach]: (input) =>
        EditorSessionManager.attachEventStream(editorSessionManager, input),
      [WS_METHODS.editorSessionInput]: (input) => editorSessionManager.input(input),
      [WS_METHODS.editorSessionViewport]: (input) => editorSessionManager.viewport(input),
      [WS_METHODS.editorSessionSetCursor]: (input) => editorSessionManager.setCursor(input),
      [WS_METHODS.editorSessionReplaceText]: (input) => editorSessionManager.replaceText(input),
      [WS_METHODS.editorSessionClose]: (input) => editorSessionManager.close(input),

      // The hosts dock. The snapshot first, then one message per sample.
      [WS_METHODS.subscribeHostStats]: (_input) =>
        Stream.unwrap(
          Effect.map(hostStats.subscribe, ({ latest, changes }) =>
            Stream.concat(Stream.make(latest), changes),
          ),
        ),
    });
  }),
);
