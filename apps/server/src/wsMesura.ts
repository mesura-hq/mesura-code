/**
 * Mesura: the handler layer for the fork's own RPCs, merged into `ws.ts`'s RPC server. A separate
 * group because one layer over every RPC exceeds TypeScript's instantiation depth (see
 * `WsRpcGroupMesura` in `packages/contracts/src/rpc.ts`), and a separate file because `ws.ts`
 * conflicts at every upstream sync.
 */
import {
  OrchestrationSearchThreadsError,
  ProjectReadFileError,
  OPEN_GENERAL_THREAD,
  OPEN_KOSMOS_THREAD,
  THREAD_SEARCH_WS_METHODS,
  VOICE_WS_METHODS,
  WS_METHODS,
  WsRpcGroupMesura,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ClientFailureLog from "./clientFailures/ClientFailureLog.ts";
import { DictationJobs } from "./dictation/DictationJobs.ts";
import * as EditorSessionManager from "./editor/Manager.ts";
import * as FactoryRunTracker from "./factory/FactoryRunTracker.ts";
import { makeReadFactoryRunUsage } from "./factory/FactoryRunUsage.ts";
import * as FactorySnapshotStore from "./factory/FactorySnapshotStore.ts";
import * as FileManagerHost from "./fileManager/FileManagerHost.ts";
import { HostStatsService } from "./hostStats/HostStatsService.ts";
import * as GitHubIssueCli from "./issues/GitHubIssueCli.ts";
import { resolveIssueReference } from "./issues/readIssues.ts";
import * as GeneralThread from "./orchestration-v2/GeneralThread.ts";
import * as ThreadSearchBroker from "./mcp/ThreadSearchBroker.ts";
import { RpcInstrumentation } from "./observability/RpcInstrumentation.ts";
import * as ProviderRetryNow from "./orchestration-v2/ProviderRetryNow.ts";
import * as ClientTimeZone from "./orchestration-v2/ClientTimeZone.ts";
import * as ThreadSearchEvidence from "./orchestration-v2/ThreadSearchEvidence.ts";
import { ProjectIconDiscovery } from "./project/ProjectIconDiscovery.ts";
import { ClientPresence } from "./push/ClientPresence.ts";
import { PushSubscriptions } from "./push/PushSubscriptions.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as StartThreadSearchChat from "./textGeneration/StartThreadSearchChat.ts";
import { makeReasonThreadSearch } from "./textGeneration/ThreadSearchReasoning.ts";
import { AccountLimitsService } from "./usage/AccountLimitsService.ts";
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
  GeneralThread.layer,
  StartThreadSearchChat.layer,
  ProviderRetryNow.layer,
  ClientFailureLog.layer,
);

/** The server-scope instances, as a layer to provide to one connection's handlers. */
export const captureMesuraServerScope = Effect.gen(function* () {
  const clientTimeZone = yield* ClientTimeZone.ClientTimeZone;
  const broker = yield* ThreadSearchBroker.ThreadSearchBroker;
  const general = yield* GeneralThread.GeneralThread;
  const starter = yield* StartThreadSearchChat.StartThreadSearchChat;
  const providerRetryNow = yield* ProviderRetryNow.ProviderRetryNow;
  const clientFailureLog = yield* ClientFailureLog.ClientFailureLog;
  // Built with the voice history in server.ts, so notices reach every connection.
  const voiceHistoryNotices = yield* VoiceHistoryNotices;
  return Layer.mergeAll(
    Layer.succeed(ClientTimeZone.ClientTimeZone, clientTimeZone),
    Layer.succeed(ThreadSearchBroker.ThreadSearchBroker, broker),
    Layer.succeed(GeneralThread.GeneralThread, general),
    Layer.succeed(StartThreadSearchChat.StartThreadSearchChat, starter),
    Layer.succeed(ProviderRetryNow.ProviderRetryNow, providerRetryNow),
    Layer.succeed(VoiceHistoryNotices, voiceHistoryNotices),
    Layer.succeed(ClientFailureLog.ClientFailureLog, clientFailureLog),
  );
});

// Same order as ws.ts: instrumentation wraps authorization.
const ServerWsRpcGroupMesura = WsRpcGroupMesura.middleware(RpcInstrumentation);

export const layerWsRpcMesura = ServerWsRpcGroupMesura.toLayer(
  Effect.gen(function* () {
    const clientTimeZone = yield* ClientTimeZone.ClientTimeZone;
    const threadSearchEvidence = yield* ThreadSearchEvidence.ThreadSearchEvidence;
    const reasonThreadSearch = yield* makeReasonThreadSearch;
    const general = yield* GeneralThread.GeneralThread;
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
    const review = yield* ReviewService.ReviewService;
    const providerRetryNow = yield* ProviderRetryNow.ProviderRetryNow;
    const voiceHistoryNotices = yield* VoiceHistoryNotices;
    const clientFailureLog = yield* ClientFailureLog.ClientFailureLog;
    const connection = yield* MesuraRpcSession;

    return ServerWsRpcGroupMesura.of({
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

      [OPEN_GENERAL_THREAD]: ({ suggestedModel }) => general.open(suggestedModel, "general"),
      [OPEN_KOSMOS_THREAD]: ({ suggestedModel }) => general.open(suggestedModel, "kosmos"),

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

      // Change notices for an open voice history viewer. A notice names the changed call; the
      // viewer reads it through the authenticated history routes.
      [VOICE_WS_METHODS.subscribeVoiceHistory]: (input) =>
        Stream.unwrap(voiceHistoryNotices.subscribe(input.threadId)),

      [WS_METHODS.issuesResolveReference]: (input) =>
        resolveIssueReference(input).pipe(Effect.provide(GitHubIssueCli.layer)),

      // Server-side dictation. `start` returns once the job is tracked; the
      // transcription and its outcome arrive on the subscription.
      [WS_METHODS.dictationStart]: (input) => dictationJobs.start(input),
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
