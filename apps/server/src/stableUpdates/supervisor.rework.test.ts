// Entry points: startStableUpdateSupervisor, layerStableUpdateSupervisor,
// makeConstrainedSupervisorProviderTransport, makeIsolatedInvestigationLauncher,
// OrchestratorV2 admission, RuntimePolicyV2, and supervisor MCP.
// oxlint-disable effecttsgo/node-builtin-import -- Rework regression tests create isolated git repos, synthetic CLI scripts, and temporary auth profiles.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { makeStableUpdateAuditThreadId } from "@t3tools/contracts/stableUpdates";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { STABLE_UPDATE_ROLE_ENV, stableUpdatePaths } from "@t3tools/shared/stableUpdateInstaller";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import {
  makeDatabase,
  makeRuntime,
  nodeLayer,
  projectId,
  updateLifecycle,
} from "../../testkit/story/StableUpdate.testkit.ts";
import { Thread } from "../../testkit/story/ThreadCommands.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AntigravityInstallation from "../provider/AntigravityInstallation.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import { startStableUpdateSupervisor } from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Audit from "./audit.ts";
import { layerStableUpdateSupervisor } from "./supervisor.ts";
import {
  makeConstrainedSupervisorProviderTransport,
  SupervisorDriverRuntimeError,
  SUPERVISOR_MCP_TOKEN_ENV,
  type AntigravitySupervisorLaunchPlan,
  type AntigravitySupervisorRuntime,
} from "./supervisorPolicy.ts";
import {
  makeIsolatedInvestigationLauncher,
  startSupervisorMcpHttpServer,
  type SupervisorInvestigationProposalClient,
} from "./supervisorTools.ts";
import {
  bootSupervisor,
  callTool,
  inspectTool,
  investigateTool,
  laptop,
  makeInstallation,
  makeSupervisorPorts,
  peerEvidence,
  readReport,
  repairTool,
  updateId,
  vigilia,
} from "./supervisor.testkit.ts";

function runGitSync(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Mesura Test",
      GIT_AUTHOR_EMAIL: "test@mesura.invalid",
      GIT_COMMITTER_NAME: "Mesura Test",
      GIT_COMMITTER_EMAIL: "test@mesura.invalid",
    },
  }).trim();
}

function makeTestServerProvider(input: {
  readonly instanceId?: string;
  readonly driver: "codex" | "claudeAgent" | "antigravity";
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly status: ServerProvider["status"];
  readonly authStatus?: ServerProvider["auth"]["status"];
  readonly models?: ReadonlyArray<string>;
  readonly usageLimits?: ServerProvider["usageLimits"];
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId ?? input.driver),
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled,
    installed: input.installed,
    version: "1.6.0",
    status: input.status,
    auth: { status: input.authStatus ?? (input.enabled ? "authenticated" : "unknown") },
    checkedAt: "2026-12-20T06:00:00.000Z",
    models: (input.models ?? []).map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
    ...(input.usageLimits === undefined ? {} : { usageLimits: input.usageLimits }),
  } as ServerProvider;
}

const makeMesuraRepoWithHistory = Effect.fn("SupervisorRework.makeMesuraRepoWithHistory")(
  function* (prefix: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const repoPath = yield* fs.makeTempDirectoryScoped({ prefix });
    runGitSync(repoPath, ["init", "-b", "main"]);
    yield* fs.makeDirectory(path.join(repoPath, "apps", "server"), { recursive: true });
    yield* fs.makeDirectory(path.join(repoPath, "packages", "contracts"), { recursive: true });
    yield* fs.writeFileString(
      path.join(repoPath, "package.json"),
      JSON.stringify({ name: "@t3tools/monorepo", private: true }),
    );
    yield* fs.writeFileString(
      path.join(repoPath, "apps", "server", "package.json"),
      JSON.stringify({ name: "t3" }),
    );
    yield* fs.writeFileString(
      path.join(repoPath, "packages", "contracts", "package.json"),
      JSON.stringify({ name: "@t3tools/contracts" }),
    );
    yield* fs.writeFileString(path.join(repoPath, "README.md"), "historical mesura commit\n");
    runGitSync(repoPath, ["add", "."]);
    runGitSync(repoPath, ["commit", "-m", "historical pre-phase-3 commit"]);
    const previousSha = runGitSync(repoPath, ["rev-parse", "main"]);

    yield* fs.makeDirectory(path.join(repoPath, "packages", "contracts", "src"), {
      recursive: true,
    });
    yield* fs.makeDirectory(path.join(repoPath, "apps", "server", "src", "stableUpdates"), {
      recursive: true,
    });
    yield* fs.writeFileString(
      path.join(repoPath, "packages", "contracts", "src", "stableUpdates.ts"),
      "export const stableUpdateMarker = true;\n",
    );
    yield* fs.writeFileString(
      path.join(repoPath, "apps", "server", "src", "stableUpdates", "supervisor.ts"),
      "export const supervisorMarker = true;\n",
    );
    yield* fs.writeFileString(
      path.join(repoPath, "defect-in-candidate.txt"),
      "candidate defect payload\n",
    );
    runGitSync(repoPath, ["add", "."]);
    runGitSync(repoPath, ["commit", "-m", "candidate commit with defect"]);
    const attemptedSha = runGitSync(repoPath, ["rev-parse", "main"]);

    return { repoPath, previousSha, attemptedSha };
  },
);

const awaitThreadRunStatus = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  statuses: ReadonlyArray<string>,
) =>
  orchestrator.streamDomainEvents.pipe(
    Stream.filter(
      (event) =>
        event.threadId === threadId &&
        event.type === "run.updated" &&
        statuses.includes(event.payload.status),
    ),
    Stream.runHead,
  );

const buildProdTestLayer = Effect.fn("SupervisorRework.buildProdTestLayer")(function* (input: {
  readonly baseDir: string;
  readonly cwd: string;
  readonly runtime: Effect.Success<ReturnType<typeof makeRuntime>>;
  readonly initialSettings: ServerSettingsValue;
  readonly initialProviders: ReadonlyArray<ServerProvider>;
  readonly antigravityExecutablePath?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly onRefreshUsageLimits?: () => Effect.Effect<void>;
}) {
  const settingsRef = yield* Ref.make(input.initialSettings);
  const settingsPubSub = yield* PubSub.unbounded<ServerSettingsValue>();
  const providersRef = yield* Ref.make(input.initialProviders);
  const providersPubSub = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();

  const settingsService: ServerSettings.ServerSettingsService["Service"] = {
    managedPolicy: undefined,
    start: Effect.void,
    ready: Effect.void,
    getSettings: Ref.get(settingsRef),
    getConfiguredTextGenerationModelSelection: Ref.get(settingsRef).pipe(
      Effect.map((settings) => settings.textGenerationModelSelection),
    ),
    updateSettings: () => Ref.get(settingsRef),
    updateProviderInstance: () => Ref.get(settingsRef),
    updateProjectMcpServer: () => Ref.get(settingsRef),
    updateProjectSettingsOverrides: () => Ref.get(settingsRef),
    withSettingsSnapshot: (use) => Ref.get(settingsRef).pipe(Effect.flatMap(use)),
    streamChanges: Stream.fromPubSub(settingsPubSub),
    subscribeChanges: PubSub.subscribe(settingsPubSub).pipe(
      Effect.map((sub) => Stream.fromSubscription(sub)),
    ),
  };

  const providerRegistryService = {
    getProviders: Ref.get(providersRef),
    refresh: () => Ref.get(providersRef),
    refreshInstance: () => Ref.get(providersRef),
    reloadSecretsAndRefresh: () => Ref.get(providersRef),
    rebuildMissingAndRefresh: Ref.get(providersRef),
    applySecretAndRefresh: () => Ref.get(providersRef),
    prepareUpdate: () => Effect.void,
    refreshAfterUpdate: () => Ref.get(providersRef),
    refreshWorkspaceSnapshot: () => Ref.get(providersRef),
    runtimeModeLimits: () => Effect.succeed([]),
    invalidateModelCaches: () => Effect.void,
    refreshModelCatalog: Effect.void,
    refreshUsageLimits: () => input.onRefreshUsageLimits?.() ?? Effect.void,
    getProviderMaintenanceCapabilitiesForInstance: () => Effect.die("unused"),
    setProviderMaintenanceActionState: () => Ref.get(providersRef),
    streamChanges: Stream.fromPubSub(providersPubSub),
  } as unknown as ProviderRegistry.ProviderRegistry["Service"];

  const antigravityInstallationService = {
    managedDirectory: NodePath.join(input.baseDir, "tools", "antigravity-acp"),
    supported: true,
    resolve: (binaryPath?: string) => {
      const target = binaryPath?.trim() || input.antigravityExecutablePath;
      return target
        ? Effect.succeed({
            executablePath: target,
            source: "override" as const,
            version: "1.6.0",
            managedVersionDirectory: null,
          })
        : Effect.fail(
            new AntigravityInstallation.AntigravityInstallationError({
              operation: "resolve",
              detail: "No Antigravity executable configured.",
            }),
          );
    },
    acquire: (binaryPath?: string) => {
      const target = binaryPath?.trim() || input.antigravityExecutablePath;
      return target
        ? Effect.succeed({
            executablePath: target,
            source: "override" as const,
            version: "1.6.0",
            managedVersionDirectory: null,
          })
        : Effect.fail(
            new AntigravityInstallation.AntigravityInstallationError({
              operation: "acquire",
              detail: "No Antigravity executable configured.",
            }),
          );
    },
    compatibility: () => Effect.undefined,
    resolveCompatiblePath: () => Effect.succeed(null),
    start: Effect.die("unused"),
    cancel: () => Effect.die("unused"),
    state: Effect.die("unused"),
    changes: Stream.empty,
    latestVersion: Effect.succeed(null),
    latestVersionChanges: Stream.empty,
    checkForUpdate: Effect.void,
    fetchChannelVersion: Effect.succeed(null),
    invalidateUpdateCheck: Effect.void,
    remove: () => Effect.void,
  } as unknown as AntigravityInstallation.AntigravityInstallation["Service"];

  const layer = Layer.mergeAll(
    NodeCryptoLayer.layer,
    ServerConfig.layerTest(input.cwd, input.baseDir),
    Layer.succeed(HostProcess.Environment, {
      ...process.env,
      [STABLE_UPDATE_ROLE_ENV]: "vigilia",
      AMBIENT_AUDIT_SECRET_CANARY: "must-not-leak-audit-secret",
      ...input.extraEnv,
    }),
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
      awaitCommandReady: Effect.void,
      markHttpListening: Effect.void,
      enqueueCommand: (effect) => effect,
    }),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make(vigilia)),
      getDescriptor: Effect.die("unused"),
    }),
    Layer.succeed(Orchestrator.OrchestratorV2, input.runtime.orchestrator),
    Layer.succeed(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService, input.runtime.recovery),
    Layer.succeed(SqlClient.SqlClient, input.runtime.sql),
    Layer.succeed(ProjectService.ProjectService, {
      bootstrap: () => Effect.succeed({ project: {} as never, created: false }),
    } as unknown as ProjectService.ProjectService["Service"]),
    Layer.succeed(ServerSettings.ServerSettingsService, settingsService),
    Layer.succeed(ProviderRegistry.ProviderRegistry, providerRegistryService),
    Layer.succeed(AntigravityInstallation.AntigravityInstallation, antigravityInstallationService),
  ).pipe(Layer.provideMerge(nodeLayer));

  return {
    layer,
    publishSettings: (next: ServerSettingsValue) =>
      Ref.set(settingsRef, next).pipe(Effect.andThen(PubSub.publish(settingsPubSub, next))),
    publishProviders: (next: ReadonlyArray<ServerProvider>) =>
      Ref.set(providersRef, next).pipe(Effect.andThen(PubSub.publish(providersPubSub, next))),
  };
});

// P1-1: Codex and Claude audits must run inside bwrap sandbox with scrubbed env and staged auth.
it.effect(
  "Rework P1-1: Codex and Claude audit launches isolate filesystem, env, and provider profiles inside bwrap",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p1-1-audit-" });
      const hostCanary = path.join(tempDir, "host-secret-file.txt");
      yield* fs.writeFileString(hostCanary, "HOST_SECRET_FILE_CONTENT");

      const codexProfileDir = path.join(tempDir, "codex-profile");
      yield* fs.makeDirectory(path.join(codexProfileDir, "nested"), { recursive: true });
      yield* fs.writeFileString(
        path.join(codexProfileDir, "auth.json"),
        JSON.stringify({ token: "staged-codex-auth" }),
      );
      const codexNestedMarker = path.join(codexProfileDir, "nested", "marker.txt");
      yield* fs.writeFileString(codexNestedMarker, "CODEX_NESTED_SECRET");

      const claudeProfileDir = path.join(tempDir, "claude-profile");
      yield* fs.makeDirectory(path.join(claudeProfileDir, "nested"), { recursive: true });
      yield* fs.writeFileString(
        path.join(claudeProfileDir, ".credentials.json"),
        JSON.stringify({ token: "staged-claude-auth" }),
      );
      const claudeNestedMarker = path.join(claudeProfileDir, "nested", "marker.txt");
      yield* fs.writeFileString(claudeNestedMarker, "CLAUDE_NESTED_SECRET");

      const fakeCodexPath = path.join(tempDir, "fake-codex-sandbox-check");
      yield* fs.writeFileString(
        fakeCodexPath,
        `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-last-message");
const outputPath = outIdx >= 0 ? args[outIdx + 1] : null;
const codexHome = process.env.CODEX_HOME || "";
const summary = {
  seesHostCanary: fs.existsSync(${JSON.stringify(hostCanary)}),
  seesAmbientEnv: "AMBIENT_AUDIT_SECRET_CANARY" in process.env,
  seesSourceProfile: fs.existsSync(${JSON.stringify(codexProfileDir)}),
  seesNestedMarker: fs.existsSync(${JSON.stringify(codexNestedMarker)}) || (codexHome.length > 0 && fs.existsSync(path.join(codexHome, "nested", "marker.txt"))),
  hasStagedAuth: codexHome.length > 0 && fs.existsSync(path.join(codexHome, "auth.json")),
  hasMcpToken: Boolean(process.env.${SUPERVISOR_MCP_TOKEN_ENV}),
};
const payload = JSON.stringify({ findings: [JSON.stringify(summary)] });
if (outputPath) fs.writeFileSync(outputPath, payload);
process.stdout.write(payload);
`,
        { mode: 0o755 },
      );

      const fakeClaudePath = path.join(tempDir, "fake-claude-sandbox-check");
      yield* fs.writeFileString(
        fakeClaudePath,
        `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const claudeDir = process.env.CLAUDE_CONFIG_DIR || "";
const summary = {
  seesHostCanary: fs.existsSync(${JSON.stringify(hostCanary)}),
  seesAmbientEnv: "AMBIENT_AUDIT_SECRET_CANARY" in process.env,
  seesSourceProfile: fs.existsSync(${JSON.stringify(claudeProfileDir)}),
  seesNestedMarker: fs.existsSync(${JSON.stringify(claudeNestedMarker)}) || (claudeDir.length > 0 && fs.existsSync(path.join(claudeDir, "nested", "marker.txt"))),
  hasStagedAuth: claudeDir.length > 0 && fs.existsSync(path.join(claudeDir, ".credentials.json")),
};
process.stdout.write(JSON.stringify({ structured_output: { findings: [JSON.stringify(summary)] } }));
`,
        { mode: 0o755 },
      );

      for (const driver of ["codex", "claudeAgent"] as const) {
        const database = yield* makeDatabase;
        const installer = yield* makeInstallation();
        const runtime = yield* makeRuntime(database, `p1-1-${driver}`);
        yield* installer.activate(updateId);
        const done = yield* Deferred.make<void>();
        let liveSupervisor:
          | Effect.Success<ReturnType<typeof startStableUpdateSupervisor>>
          | undefined;
        const mcpServer = yield* startSupervisorMcpHttpServer({
          listTools: (auth) => liveSupervisor!.mcp.listTools(auth),
          callTool: (input) => liveSupervisor!.mcp.callTool(input),
        });
        const transport = yield* makeConstrainedSupervisorProviderTransport({
          mcpEndpoint: mcpServer.endpoint,
          environment: {
            ...process.env,
            AMBIENT_AUDIT_SECRET_CANARY: "must-not-leak-into-audit",
          },
          codex:
            driver === "codex"
              ? { enabled: true, binaryPath: fakeCodexPath, codexHome: codexProfileDir }
              : { enabled: false },
          claudeAgent:
            driver === "claudeAgent"
              ? {
                  enabled: true,
                  binaryPath: fakeClaudePath,
                  claudeConfigDir: claudeProfileDir,
                  hasManagedMcpConfig: Effect.succeed(false),
                }
              : { enabled: false },
          onResult: (resultInput) =>
            Effect.gen(function* () {
              const accepted = yield* liveSupervisor!.providerResult(resultInput).pipe(
                Effect.mapError(
                  (cause) =>
                    new SupervisorDriverRuntimeError({
                      driver,
                      reason: "result failed",
                      cause,
                    }),
                ),
              );
              if (accepted && resultInput.result.kind === "unavailable") {
                yield* liveSupervisor!.reconcile.pipe(Effect.ignore);
              } else if (resultInput.result.kind === "reviewed") {
                yield* Deferred.succeed(done, undefined);
              }
              return accepted;
            }),
        });
        liveSupervisor = yield* startStableUpdateSupervisor({
          baseDir: installer.paths.home,
          environmentId: vigilia,
          projectId,
          orchestrator: runtime.orchestrator,
          localRecovery: updateLifecycle(runtime.recovery),
          sql: runtime.sql,
          provider: transport,
        });
        yield* liveSupervisor.reconcile;
        yield* Deferred.await(done);
        const report = yield* readReport(liveSupervisor, updateId);
        assert.equal(report.status, "reviewed");
        const parsed = JSON.parse(report.findings[0] ?? "{}") as Record<string, boolean>;
        assert.isFalse(parsed.seesHostCanary, `${driver} must not see host canary file`);
        assert.isFalse(parsed.seesAmbientEnv, `${driver} must not inherit ambient env`);
        assert.isFalse(parsed.seesSourceProfile, `${driver} must not see raw source profile`);
        assert.isFalse(parsed.seesNestedMarker, `${driver} must not see nested profile markers`);
        assert.isTrue(parsed.hasStagedAuth, `${driver} should see staged allowlisted auth file`);
      }

      // Refusal when bwrap boundary cannot be established (fail closed).
      const refusalDb = yield* makeDatabase;
      const refusalInstaller = yield* makeInstallation();
      const refusalRuntime = yield* makeRuntime(refusalDb, "p1-1-bwrap-refusal");
      yield* refusalInstaller.activate(updateId);
      const refusalDone = yield* Deferred.make<void>();
      let refusalSupervisor:
        | Effect.Success<ReturnType<typeof startStableUpdateSupervisor>>
        | undefined;
      const refusalMcp = yield* startSupervisorMcpHttpServer({
        listTools: (auth) => refusalSupervisor!.mcp.listTools(auth),
        callTool: (input) => refusalSupervisor!.mcp.callTool(input),
      });
      const refusalTransport = yield* makeConstrainedSupervisorProviderTransport({
        mcpEndpoint: refusalMcp.endpoint,
        bwrapBinaryPath: "/nonexistent/mesura-missing-bwrap",
        codex: { enabled: true, binaryPath: fakeCodexPath },
        claudeAgent: {
          enabled: true,
          binaryPath: fakeClaudePath,
          hasManagedMcpConfig: Effect.succeed(false),
        },
        onResult: (resultInput) =>
          Effect.gen(function* () {
            const accepted = yield* refusalSupervisor!.providerResult(resultInput).pipe(
              Effect.mapError(
                (cause) =>
                  new SupervisorDriverRuntimeError({
                    driver: "refusal",
                    reason: "result failed",
                    cause,
                  }),
              ),
            );
            if (accepted && resultInput.result.kind === "unavailable") {
              yield* refusalSupervisor!.reconcile.pipe(Effect.ignore);
              const r = yield* refusalSupervisor!.report(updateId).pipe(Effect.orDie);
              if (r?.status === "pending") {
                yield* Deferred.succeed(refusalDone, undefined);
              }
            }
            return accepted;
          }),
      });
      refusalSupervisor = yield* startStableUpdateSupervisor({
        baseDir: refusalInstaller.paths.home,
        environmentId: vigilia,
        projectId,
        orchestrator: refusalRuntime.orchestrator,
        localRecovery: updateLifecycle(refusalRuntime.recovery),
        sql: refusalRuntime.sql,
        provider: refusalTransport,
      });
      yield* refusalSupervisor.reconcile;
      yield* Deferred.await(refusalDone);
      assert.equal((yield* readReport(refusalSupervisor, updateId)).status, "pending");
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-2: Repair must recheck current time, durable Stop state, and fail closed on projection read errors.
it.effect(
  "Rework P1-2: Repair rejects after authorization expiry during inventory wait, after Stop during wait, and on projection failure",
  () =>
    Effect.gen(function* () {
      const peerTurn = {
        updateId,
        environmentId: laptop,
        threadId: Thread.ref("p1-2-laptop-turn"),
        originalRunId: RunId.make("p1-2-laptop-run"),
      };

      // Case A: Authorization expires while peer.read is blocked.
      {
        const database = yield* makeDatabase;
        const installer = yield* makeInstallation();
        const runtime = yield* makeRuntime(database, "p1-2-expiry");
        yield* installer.activate(updateId);
        const peerReadEntered = yield* Deferred.make<void>();
        const peerReadRelease = yield* Deferred.make<void>();
        let blockPeerRead = false;
        const repairs: Array<unknown> = [];
        const starts: Array<{ authorization: string; threadId: ThreadId }> = [];
        const supervisor = yield* startStableUpdateSupervisor({
          baseDir: installer.paths.home,
          environmentId: vigilia,
          projectId,
          orchestrator: runtime.orchestrator,
          localRecovery: updateLifecycle(runtime.recovery),
          sql: runtime.sql,
          authorizationTtlMs: 5_000,
          provider: {
            launch: (launch) =>
              Effect.sync(
                () =>
                  void starts.push({
                    authorization: launch.authorization,
                    threadId: launch.threadId,
                  }),
              ),
            interrupt: () => Effect.void,
          },
          peer: {
            environmentId: laptop,
            read: () =>
              Effect.gen(function* () {
                if (blockPeerRead) {
                  yield* Deferred.succeed(peerReadEntered, undefined);
                  yield* Deferred.await(peerReadRelease);
                }
                return peerEvidence(peerTurn, "pending");
              }),
            repair: (target) => Effect.sync(() => void repairs.push(target)),
          },
        });
        yield* supervisor.reconcile;
        const launch = starts[0]!;
        blockPeerRead = true;
        const repairFiber = yield* supervisor.mcp
          .callTool({
            authorization: launch.authorization,
            name: repairTool,
            arguments: { ...peerTurn, requestId: "expire-mid-wait" },
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Deferred.await(peerReadEntered);
        yield* TestClock.adjust(Duration.seconds(10));
        yield* Deferred.succeed(peerReadRelease, undefined);
        const repairExit = yield* Fiber.join(repairFiber);
        assert.equal(repairExit._tag, "Failure", "repair must fail when grant expires during wait");
        assert.isEmpty(repairs, "expired repair must never deliver to peer");
      }

      // Case B: Stop arrives while peer.read is blocked (without reconcile running first).
      {
        const database = yield* makeDatabase;
        const installer = yield* makeInstallation();
        const runtime = yield* makeRuntime(database, "p1-2-stop");
        yield* installer.activate(updateId);
        const peerReadEntered = yield* Deferred.make<void>();
        const peerReadRelease = yield* Deferred.make<void>();
        let blockPeerRead = false;
        const repairs: Array<unknown> = [];
        const starts: Array<{ authorization: string; threadId: ThreadId }> = [];
        const supervisor = yield* startStableUpdateSupervisor({
          baseDir: installer.paths.home,
          environmentId: vigilia,
          projectId,
          orchestrator: runtime.orchestrator,
          localRecovery: updateLifecycle(runtime.recovery),
          sql: runtime.sql,
          provider: {
            launch: (launch) =>
              Effect.sync(
                () =>
                  void starts.push({
                    authorization: launch.authorization,
                    threadId: launch.threadId,
                  }),
              ),
            interrupt: () => Effect.void,
          },
          peer: {
            environmentId: laptop,
            read: () =>
              Effect.gen(function* () {
                if (blockPeerRead) {
                  yield* Deferred.succeed(peerReadEntered, undefined);
                  yield* Deferred.await(peerReadRelease);
                }
                return peerEvidence(peerTurn, "pending");
              }),
            repair: (target) => Effect.sync(() => void repairs.push(target)),
          },
        });
        yield* supervisor.reconcile;
        const launch = starts[0]!;
        blockPeerRead = true;
        const repairFiber = yield* supervisor.mcp
          .callTool({
            authorization: launch.authorization,
            name: repairTool,
            arguments: { ...peerTurn, requestId: "stop-mid-wait" },
          })
          .pipe(Effect.result, Effect.forkScoped);
        yield* Deferred.await(peerReadEntered);
        yield* runtime.send(Thread.stop(launch.threadId));
        yield* Deferred.succeed(peerReadRelease, undefined);
        const repairExit = yield* Fiber.join(repairFiber);
        assert.equal(repairExit._tag, "Failure", "repair must fail when Stop arrives during wait");
        assert.isEmpty(repairs, "stopped repair must never deliver");
      }

      // Case C: Projection read failure must fail closed rather than allowing repair.
      {
        const database = yield* makeDatabase;
        const installer = yield* makeInstallation();
        const runtime = yield* makeRuntime(database, "p1-2-proj-fail");
        yield* installer.activate(updateId);
        let failProjection = false;
        const wrappedOrchestrator: Orchestrator.OrchestratorV2["Service"] = {
          ...runtime.orchestrator,
          getThreadProjection: (threadId) =>
            failProjection
              ? Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({
                    threadId,
                    cause: new Error("simulated projection failure"),
                  }),
                )
              : runtime.orchestrator.getThreadProjection(threadId),
        };
        const fixture = makeSupervisorPorts();
        fixture.setPeerEvidence(peerEvidence(peerTurn, "pending"));
        const supervisor = yield* startStableUpdateSupervisor({
          baseDir: installer.paths.home,
          environmentId: vigilia,
          projectId,
          orchestrator: wrappedOrchestrator,
          localRecovery: updateLifecycle(runtime.recovery),
          sql: runtime.sql,
          ...fixture.ports,
        });
        yield* supervisor.reconcile;
        const launch = fixture.latestLaunch();
        failProjection = true;
        const exit = yield* callTool(supervisor, launch, repairTool, {
          ...peerTurn,
          requestId: "proj-fail-repair",
        }).pipe(Effect.result);
        assert.equal(exit._tag, "Failure", "projection failure must fail closed on repair");
        assert.isEmpty(fixture.repairs);
      }

      // Case D: Peer repair receives revocable authorization context that detects Stop at delivery.
      {
        const database = yield* makeDatabase;
        const installer = yield* makeInstallation();
        const runtime = yield* makeRuntime(database, "p1-2-peer-revocable");
        yield* installer.activate(updateId);
        const peerEntered = yield* Deferred.make<void>();
        const peerRelease = yield* Deferred.make<void>();
        let authorizedAtDelivery = true;
        const starts: Array<{ authorization: string; threadId: ThreadId }> = [];
        const supervisor = yield* startStableUpdateSupervisor({
          baseDir: installer.paths.home,
          environmentId: vigilia,
          projectId,
          orchestrator: runtime.orchestrator,
          localRecovery: updateLifecycle(runtime.recovery),
          sql: runtime.sql,
          provider: {
            launch: (launch) =>
              Effect.sync(
                () =>
                  void starts.push({
                    authorization: launch.authorization,
                    threadId: launch.threadId,
                  }),
              ),
            interrupt: () => Effect.void,
          },
          peer: {
            environmentId: laptop,
            read: () => Effect.succeed(peerEvidence(peerTurn, "pending")),
            repair: (_target, context) =>
              Effect.gen(function* () {
                assert.isDefined(
                  context,
                  "peer delivery must receive revocable authorization context",
                );
                yield* Deferred.succeed(peerEntered, undefined);
                yield* Deferred.await(peerRelease);
                authorizedAtDelivery = yield* context!.isStillAuthorized;
              }),
          },
        });
        yield* supervisor.reconcile;
        const launch = starts[0]!;
        const fiber = yield* supervisor.mcp
          .callTool({
            authorization: launch.authorization,
            name: repairTool,
            arguments: { ...peerTurn, requestId: "revocable-peer-check" },
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(peerEntered);
        yield* runtime.send(Thread.stop(launch.threadId));
        yield* Deferred.succeed(peerRelease, undefined);
        yield* Fiber.join(fiber);
        assert.isFalse(
          authorizedAtDelivery,
          "peer delivery authorization check must observe durable Stop before committing",
        );
      }
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-3: Ordinary messages targeting managed threads must fail at admission while reads/Stop/user threads work.
it.effect(
  "Rework P1-3: Ordinary execution starts on managed threads fail at orchestration admission while reads, Stop, and user threads work",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "p1-3-admission");
      yield* installer.activate(updateId);
      const fixture = makeSupervisorPorts();
      const supervisor = yield* bootSupervisor(runtime, installer.paths.home, fixture);
      yield* supervisor.reconcile;
      const report = yield* readReport(supervisor, updateId);

      // Ordinary message dispatch targeting managed audit thread MUST fail.
      const sendAuditExit = yield* runtime
        .send(Thread.send(report.threadId, "ordinary message to audit thread"))
        .pipe(Effect.result);
      assert.equal(
        sendAuditExit._tag,
        "Failure",
        "ordinary message.dispatch on managed audit thread must be rejected",
      );

      // Reads and Stop on managed thread still work, and ordinary user threads still work.
      const projection = yield* runtime.orchestrator.getThreadProjection(report.threadId);
      assert.isAtLeast(projection.runs.length, 1);
      const normalThread = Thread.ref("p1-3-normal-user-thread");
      yield* runtime.start(normalThread);
      assert.isDefined(runtime.turns.get(normalThread));
      yield* runtime.send(Thread.stop(report.threadId));
      yield* supervisor.reconcile;
      assert.equal((yield* readReport(supervisor, updateId)).status, "stopped");
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-4: Evidence refresh outside lock must never restore older lifecycle state.
it.effect(
  "Rework P1-4: Concurrent evidence refresh cannot overwrite Stop or restore an active audit",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "p1-4-race");
      yield* installer.activate(updateId);
      const peerTurn = {
        updateId,
        environmentId: laptop,
        threadId: Thread.ref("p1-4-turn"),
        originalRunId: RunId.make("p1-4-run"),
      };
      const inspectEntered = yield* Deferred.make<void>();
      const inspectRelease = yield* Deferred.make<void>();
      let blockNextRead = false;
      const starts: Array<{ authorization: string; threadId: ThreadId }> = [];
      const supervisor = yield* startStableUpdateSupervisor({
        baseDir: installer.paths.home,
        environmentId: vigilia,
        projectId,
        orchestrator: runtime.orchestrator,
        localRecovery: updateLifecycle(runtime.recovery),
        sql: runtime.sql,
        provider: {
          launch: (launch) =>
            Effect.sync(
              () =>
                void starts.push({
                  authorization: launch.authorization,
                  threadId: launch.threadId,
                }),
            ),
          interrupt: () => Effect.void,
        },
        peer: {
          environmentId: laptop,
          read: () =>
            Effect.gen(function* () {
              if (!blockNextRead) return undefined;
              blockNextRead = false;
              yield* Deferred.succeed(inspectEntered, undefined);
              yield* Deferred.await(inspectRelease);
              return peerEvidence(peerTurn, "resumed");
            }),
          repair: () => Effect.void,
        },
      });
      yield* supervisor.reconcile;
      const launch = starts[0]!;
      blockNextRead = true;

      const inspectFiber = yield* supervisor.mcp
        .callTool({
          authorization: launch.authorization,
          name: inspectTool,
          arguments: {},
        })
        .pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(inspectEntered);

      // Stop and reconcile while inspect is awaiting peer.read.
      yield* runtime.send(Thread.stop(launch.threadId));
      yield* supervisor.reconcile;
      assert.equal((yield* readReport(supervisor, updateId)).status, "stopped");

      yield* Deferred.succeed(inspectRelease, undefined);
      yield* Fiber.join(inspectFiber);

      const finalReport = yield* readReport(supervisor, updateId);
      assert.equal(
        finalReport.status,
        "stopped",
        "stale evidence refresh must not restore stopped audit back to active",
      );
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-5: Returning peer during an older attempt stays pending until a follow-up attempt delivers that evidence.
it.effect(
  "Rework P1-5: Returning peer during an older attempt stays pending until model actually sees its evidence",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "p1-5-returning-peer");
      yield* installer.activate(updateId);
      const fixture = makeSupervisorPorts();
      const supervisor = yield* bootSupervisor(runtime, installer.paths.home, fixture);

      // Attempt 1 launches while laptop is absent.
      yield* supervisor.reconcile;
      assert.lengthOf(fixture.starts, 1);
      const attempt1 = fixture.latestLaunch();

      // Laptop returns while attempt 1 is still running.
      const peerTurn = {
        updateId,
        environmentId: laptop,
        threadId: Thread.ref("p1-5-peer-turn"),
        originalRunId: RunId.make("p1-5-peer-run"),
      };
      fixture.setPeerEvidence(peerEvidence(peerTurn, "pending"));
      yield* supervisor.notifyPeerReturned;
      // Attempt 1 is still active and has NOT received laptop's evidence.
      assert.lengthOf(fixture.starts, 1);

      // Attempt 1 finishes without having seen laptop's evidence.
      assert.isTrue(
        yield* supervisor.providerResult({
          authorization: attempt1.authorization,
          result: { kind: "reviewed", findings: [] },
        }),
      );
      const afterAttempt1 = yield* readReport(supervisor, updateId);
      assert.equal(
        afterAttempt1.hosts.find((host) => host.environmentId === vigilia)?.review,
        "reviewed",
      );
      assert.equal(
        afterAttempt1.hosts.find((host) => host.environmentId === laptop)?.review,
        "pending",
        "laptop must remain pending because attempt 1 never received its evidence",
      );

      // Follow-up reconcile launches attempt 2 WITH laptop's evidence.
      yield* supervisor.reconcile;
      assert.lengthOf(fixture.starts, 2);
      const attempt2 = fixture.latestLaunch();
      assert.include(JSON.stringify(attempt2.evidence), peerTurn.originalRunId);
      assert.isTrue(
        yield* supervisor.providerResult({
          authorization: attempt2.authorization,
          result: { kind: "reviewed", findings: [] },
        }),
      );
      const afterAttempt2 = yield* readReport(supervisor, updateId);
      assert.equal(
        afterAttempt2.hosts.find((host) => host.environmentId === laptop)?.review,
        "reviewed",
      );
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-6: Terminal audit whose visible run settlement failed must replay settlement on restart.
it.effect(
  "Rework P1-6: Terminal audit replays unsettled visible run settlement after restart",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const fixture = makeSupervisorPorts();
      let failSettle = false;

      const auditThreadId = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* makeRuntime(database, "p1-6-crash");
          yield* installer.activate(updateId);
          const flakyOrchestrator: Orchestrator.OrchestratorV2["Service"] = {
            ...runtime.orchestrator,
            syncStableUpdateAuditRun: (input) =>
              failSettle && input.action.kind === "settle"
                ? Effect.fail(
                    new Orchestrator.OrchestratorProjectionError({
                      threadId: input.threadId,
                      cause: new Error("simulated crash before visible run settle"),
                    }),
                  )
                : runtime.orchestrator.syncStableUpdateAuditRun(input),
          };
          const supervisor = yield* startStableUpdateSupervisor({
            baseDir: installer.paths.home,
            environmentId: vigilia,
            projectId,
            orchestrator: flakyOrchestrator,
            localRecovery: updateLifecycle(runtime.recovery),
            sql: runtime.sql,
            ...fixture.ports,
          });
          yield* supervisor.reconcile;
          const launch = fixture.latestLaunch();
          failSettle = true;
          assert.isTrue(
            yield* supervisor.providerResult({
              authorization: launch.authorization,
              result: { kind: "reviewed", findings: ["settled-after-restart"] },
            }),
          );
          assert.equal((yield* readReport(supervisor, updateId)).status, "reviewed");
          const beforeRestart = yield* runtime.projection(launch.threadId);
          assert.equal(beforeRestart.runs.at(-1)?.status, "running");
          return launch.threadId;
        }),
      );

      // Restart with healthy orchestrator and reconcile: pending settlement MUST replay.
      const runtime2 = yield* makeRuntime(database, "p1-6-recover");
      const supervisor2 = yield* bootSupervisor(runtime2, installer.paths.home, fixture);
      yield* supervisor2.reconcile;
      const afterRestart = yield* runtime2.projection(auditThreadId);
      assert.equal(
        afterRestart.runs.at(-1)?.status,
        "completed",
        "restarted supervisor must settle terminal audit visible run",
      );
      assert.isTrue(
        afterRestart.messages.some(
          (msg) => msg.role === "assistant" && msg.text.includes("settled-after-restart"),
        ),
      );
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-7: Expired/late result or exited provider must not strand liveLaunches.
it.effect(
  "Rework P1-7: Expired attempt result clears stale live launch so reconcile recovers instead of stranding",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "p1-7-strand");
      yield* installer.activate(updateId);
      const fixture = makeSupervisorPorts();
      const supervisor = yield* startStableUpdateSupervisor({
        baseDir: installer.paths.home,
        environmentId: vigilia,
        projectId,
        orchestrator: runtime.orchestrator,
        localRecovery: updateLifecycle(runtime.recovery),
        sql: runtime.sql,
        authorizationTtlMs: 5_000,
        ...fixture.ports,
      });
      yield* supervisor.reconcile;
      assert.lengthOf(fixture.starts, 1);
      const attempt1 = fixture.latestLaunch();

      // Advance past grant expiry, then deliver late result (rejected).
      yield* TestClock.adjust(Duration.seconds(10));
      assert.isFalse(
        yield* supervisor.providerResult({
          authorization: attempt1.authorization,
          result: { kind: "reviewed", findings: ["late-after-expiry"] },
        }),
      );

      // Next reconcile MUST recover the expired/exited attempt rather than stranding it.
      yield* supervisor.reconcile;
      assert.lengthOf(
        fixture.starts,
        2,
        "reconcile must relaunch after expired attempt instead of staying stranded",
      );
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-8: Availability improvement during the last fallback attempt must wake the audit when it enters pending.
it.effect(
  "Rework P1-8: Availability improvement while last fallback runs immediately wakes audit instead of stranding in pending",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p1-8-wake-" });
      const agyGateFile = path.join(tempDir, "agy-release.flag");
      const fakeCodex = path.join(tempDir, "fake-codex-wake");
      yield* fs.writeFileString(
        fakeCodex,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-last-message");
const payload = JSON.stringify({ findings: ["recovered-from-mid-fallback-signal"] });
if (outIdx >= 0 && args[outIdx + 1]) fs.writeFileSync(args[outIdx + 1], payload);
process.stdout.write(payload);
`,
        { mode: 0o755 },
      );

      // Loopback HTTP barrier so fakeAgy inside bwrap deterministically pauses until the test
      // publishes the mid-fallback availability improvement.
      const agyEntered = yield* Deferred.make<void>();
      let releaseAgy: (() => void) | undefined;
      const barrierServer = NodeHttp.createServer((_req, res) => {
        releaseAgy = () => {
          res.writeHead(200);
          res.end("fail-now");
        };
        Deferred.doneUnsafe(agyEntered, Exit.void);
      });
      const barrierPort = yield* Effect.promise(
        () =>
          new Promise<number>((resolve, reject) => {
            barrierServer.once("error", reject);
            barrierServer.listen(0, "127.0.0.1", () => {
              const addr = barrierServer.address();
              if (addr === null || typeof addr === "string") {
                reject(new Error("barrier listen failed"));
                return;
              }
              resolve(addr.port);
            });
          }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              barrierServer.close(() => resolve());
            }),
        ),
      );

      const fakeAgy = path.join(tempDir, "fake-agy-gated-fail");
      yield* fs.writeFileString(
        fakeAgy,
        `#!/usr/bin/env node
fetch("http://127.0.0.1:${String(barrierPort)}/gate").finally(() => process.exit(1));
`,
        { mode: 0o755 },
      );
      void agyGateFile;

      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "p1-8-mid-fallback");
      yield* installer.activate(updateId);
      const auditThreadId = makeStableUpdateAuditThreadId(updateId);

      const initialSettings: ServerSettingsValue = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          ...DEFAULT_SERVER_SETTINGS.providerInstances,
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: { binaryPath: fakeCodex },
          },
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
            config: {},
          },
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: { binaryPath: fakeAgy },
          },
        },
      };
      const initialProviders = [
        makeTestServerProvider({
          driver: "codex",
          enabled: false,
          installed: true,
          status: "disabled",
          models: ["gpt-6.2-sol"],
        }),
        makeTestServerProvider({
          driver: "claudeAgent",
          enabled: false,
          installed: false,
          status: "disabled",
        }),
        makeTestServerProvider({
          driver: "antigravity",
          enabled: true,
          installed: true,
          status: "ready",
          models: ["gemini-4-neon"],
        }),
      ];

      const prod = yield* buildProdTestLayer({
        baseDir: installer.paths.home,
        cwd: tempDir,
        runtime,
        initialSettings,
        initialProviders,
        antigravityExecutablePath: fakeAgy,
      });

      const agyStarted = yield* runtime.orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.threadId === auditThreadId &&
            event.type === "run.updated" &&
            event.payload.modelSelection.model === "gemini-4-neon",
        ),
        Stream.runHead,
        Effect.forkScoped,
      );
      const completed = yield* awaitThreadRunStatus(runtime.orchestrator, auditThreadId, [
        "completed",
      ]).pipe(Effect.forkScoped);

      yield* Layer.build(layerStableUpdateSupervisor.pipe(Layer.provide(prod.layer)));
      yield* Fiber.join(agyStarted);
      yield* Deferred.await(agyEntered);

      // While Antigravity (last fallback) is running, Codex becomes enabled & ready!
      const improvedSettings: ServerSettingsValue = {
        ...initialSettings,
        providerInstances: {
          ...initialSettings.providerInstances,
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: { binaryPath: fakeCodex },
          },
        },
      };
      yield* prod.publishSettings(improvedSettings);
      yield* prod.publishProviders([
        makeTestServerProvider({
          driver: "codex",
          enabled: true,
          installed: true,
          status: "ready",
          models: ["gpt-6.2-sol"],
        }),
        makeTestServerProvider({
          driver: "claudeAgent",
          enabled: false,
          installed: false,
          status: "disabled",
        }),
        makeTestServerProvider({
          driver: "antigravity",
          enabled: true,
          installed: true,
          status: "ready",
          models: ["gemini-4-neon"],
        }),
      ]);

      // Now release Antigravity so it fails and triggers the pending transition.
      assert.isDefined(releaseAgy);
      releaseAgy!();

      const completedOpt = yield* Fiber.join(completed);
      assert.equal(
        completedOpt._tag,
        "Some",
        "audit must wake on mid-fallback availability improvement instead of staying stuck in pending",
      );
      const audit = yield* Audit.readAudit(runtime.sql, updateId);
      assert.equal(audit?.status, "reviewed");
      assert.include(audit?.findings ?? [], "recovered-from-mid-fallback-signal");
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-9: Stop arriving between investigation run publication and handle registration must prevent execution.
it.effect(
  "Rework P1-9: Stop delivered between investigation run publication and handle registration aborts before proposal runs",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repoPath, attemptedSha } = yield* makeMesuraRepoWithHistory("mesura-p1-9-repo-");
      const markerDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p1-9-worker-" });
      const workerScript = path.join(markerDir, "never-run-worker");
      yield* fs.writeFileString(
        workerScript,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-last-message");
const payload = JSON.stringify({ summary: "RAN_AFTER_STOP", files: [], testFiles: [] });
if (outIdx >= 0 && args[outIdx + 1]) fs.writeFileSync(args[outIdx + 1], payload);
process.stdout.write(payload);
`,
        { mode: 0o755 },
      );

      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "p1-9-stop-race");
      yield* installer.activate(updateId);

      // Inject Stop immediately after run publication, BEFORE start() forks or opens execution latch!
      const stopInjectingOrchestrator: Orchestrator.OrchestratorV2["Service"] = {
        ...runtime.orchestrator,
        syncStableUpdateAuditRun: (input) =>
          Effect.gen(function* () {
            const runId = yield* runtime.orchestrator.syncStableUpdateAuditRun(input);
            if (
              input.action.kind === "start" &&
              input.threadId.startsWith("thread:stable-update-investigation:")
            ) {
              yield* runtime.send(Thread.stop(input.threadId)).pipe(Effect.orDie);
            }
            return runId;
          }),
      };

      const launcher = yield* makeIsolatedInvestigationLauncher({
        baseDir: installer.paths.home,
        sourceRepository: repoPath,
        projectId,
        orchestrator: stopInjectingOrchestrator,
        resolveProposalClient: Effect.succeed({
          driver: "codex" as const,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          command: workerScript,
        }),
      });

      const settledFiber = yield* runtime.orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.threadId.startsWith("thread:stable-update-investigation:") &&
            event.type === "run.updated" &&
            (event.payload.status === "interrupted" ||
              event.payload.status === "waiting" ||
              event.payload.status === "completed"),
        ),
        Stream.runHead,
        Effect.forkScoped,
      );

      const started = yield* launcher.start(
        {
          updateId,
          finding: "stop-race-between-publish-and-register",
          workspace: "isolated-worktree",
          requireTests: true,
          allowPublish: false,
          allowMerge: false,
          allowInstallationChanges: false,
        },
        { revision: attemptedSha, previousRevision: attemptedSha },
      );

      const settled = yield* Fiber.join(settledFiber);
      assert.equal(settled._tag, "Some");
      const proj = yield* runtime.projection(started.threadId);
      assert.equal(
        proj.runs.at(-1)?.status,
        "interrupted",
        "investigation must settle as interrupted, not run proposal after Stop",
      );
      assert.isFalse(
        proj.messages.some((msg) => msg.text.includes("RAN_AFTER_STOP")),
        "proposal client must never execute after Stop",
      );
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-10: Investigation reservation must exist in SQLite BEFORE checkout/run publication, and corrupt checkouts must be verified & replaced.
it.effect(
  "Rework P1-10: Durable investigation reservation precedes run launch and corrupt partial checkout is replaced via verified staging",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repoPath, previousSha, attemptedSha } =
        yield* makeMesuraRepoWithHistory("mesura-p1-10-repo-");
      const workerDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p1-10-worker-" });
      const workerPath = path.join(workerDir, "worker");
      yield* fs.writeFileString(
        workerPath,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-last-message");
const payload = JSON.stringify({ summary: "no-op", files: [], testFiles: [] });
if (outIdx >= 0 && args[outIdx + 1]) fs.writeFileSync(args[outIdx + 1], payload);
process.stdout.write(payload);
`,
        { mode: 0o755 },
      );

      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "p1-10-reservation");
      yield* installer.activate(updateId);
      const statePath = stableUpdatePaths(installer.paths.home, updateId).attemptStateFile!;
      const attemptState = JSON.parse(NodeFS.readFileSync(statePath, "utf8")) as Record<
        string,
        unknown
      >;
      attemptState.targetRevision = attemptedSha;
      attemptState.previousRevision = previousSha;
      NodeFS.writeFileSync(statePath, `${JSON.stringify(attemptState, null, 2)}\n`);

      // Pre-create a corrupt/partial checkout at the deterministic worktree path with a live origin remote & wrong HEAD.
      const finding = "p1-10-durable-reservation-finding";
      const digest = NodeCrypto.createHash("sha256")
        .update(`${updateId}\0${finding}`, "utf8")
        .digest("hex")
        .slice(0, 12);
      const safeSlug = updateId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 48);
      const deterministicWorktree = NodePath.join(
        stableUpdatePaths(installer.paths.home).root,
        "investigations",
        `${safeSlug}-${digest}`,
      );
      yield* fs.makeDirectory(deterministicWorktree, { recursive: true });
      runGitSync(deterministicWorktree, ["init", "-b", "main"]);
      runGitSync(deterministicWorktree, [
        "remote",
        "add",
        "origin",
        "https://example.invalid/evil.git",
      ]);
      yield* fs.writeFileString(path.join(deterministicWorktree, "corrupt.txt"), "stale");
      runGitSync(deterministicWorktree, ["add", "."]);
      runGitSync(deterministicWorktree, ["commit", "-m", "corrupt partial checkout"]);

      let reservationExistedAtRunStart = false;
      const observingOrchestrator: Orchestrator.OrchestratorV2["Service"] = {
        ...runtime.orchestrator,
        syncStableUpdateAuditRun: (input) =>
          Effect.gen(function* () {
            if (
              input.action.kind === "start" &&
              input.threadId.startsWith("thread:stable-update-investigation:")
            ) {
              const existing = yield* Audit.findInvestigation(runtime.sql, updateId, finding).pipe(
                Effect.orDie,
              );
              reservationExistedAtRunStart = existing !== undefined;
            }
            return yield* runtime.orchestrator.syncStableUpdateAuditRun(input);
          }),
      };

      const investigations = yield* makeIsolatedInvestigationLauncher({
        baseDir: installer.paths.home,
        sourceRepository: repoPath,
        projectId,
        orchestrator: observingOrchestrator,
        resolveProposalClient: Effect.succeed({
          driver: "codex" as const,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          command: workerPath,
        }),
      });
      const fixture = makeSupervisorPorts();
      const supervisor = yield* startStableUpdateSupervisor({
        baseDir: installer.paths.home,
        environmentId: vigilia,
        projectId,
        orchestrator: observingOrchestrator,
        localRecovery: updateLifecycle(runtime.recovery),
        sql: runtime.sql,
        provider: fixture.ports.provider,
        investigations,
      });
      yield* supervisor.reconcile;
      const active = fixture.latestLaunch();
      const started = (yield* callTool(supervisor, active, investigateTool, { finding })) as {
        readonly threadId: ThreadId;
        readonly worktreePath: string;
      };
      yield* awaitThreadRunStatus(runtime.orchestrator, started.threadId, [
        "waiting",
        "completed",
        "interrupted",
      ]);

      assert.isTrue(
        reservationExistedAtRunStart,
        "durable investigation reservation must exist in SQLite BEFORE run publication",
      );
      assert.equal(
        runGitSync(started.worktreePath, ["rev-parse", "HEAD"]),
        attemptedSha,
        "corrupt partial checkout must be replaced with verified detached checkout at attemptedSha",
      );
      assert.equal(runGitSync(started.worktreePath, ["remote"]), "");
      assert.equal(runGitSync(started.worktreePath, ["branch", "--show-current"]), "");
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-11: Antigravity Neon must verify effective thought_level === medium before prompting.
it.effect(
  "Rework P1-11: Antigravity refuses to prompt when thought_level is missing, setConfigOption fails, or effective value differs from medium",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p1-11-neon-" });
      const cleanProfile = path.join(root, "clean-profile");
      yield* fs.makeDirectory(path.join(cleanProfile, "config"), { recursive: true });

      const scenarios = [
        { name: "missing-option", hasOption: false, failSet: false, effectiveAfterSet: "high" },
        { name: "set-fails", hasOption: true, failSet: true, effectiveAfterSet: "high" },
        { name: "stays-high", hasOption: true, failSet: false, effectiveAfterSet: "high" },
      ] as const;

      for (const scenario of scenarios) {
        let promptCalls = 0;
        const database = yield* makeDatabase;
        const installer = yield* makeInstallation();
        const runtime = yield* makeRuntime(database, `p1-11-${scenario.name}`);
        yield* installer.activate(updateId);
        const settled = yield* Deferred.make<void>();
        let liveSupervisor:
          | Effect.Success<ReturnType<typeof startStableUpdateSupervisor>>
          | undefined;
        const mcpServer = yield* startSupervisorMcpHttpServer({
          listTools: (auth) => liveSupervisor!.mcp.listTools(auth),
          callTool: (input) => liveSupervisor!.mcp.callTool(input),
        });

        const makeRuntimeStub = (
          _plan: AntigravitySupervisorLaunchPlan,
        ): Effect.Effect<AntigravitySupervisorRuntime> =>
          Effect.gen(function* () {
            const events = yield* Queue.unbounded<never>();
            const currentThought = yield* Ref.make("high");
            const makeConfigOptions = (thought: string) =>
              [
                {
                  id: "model",
                  category: "model",
                  name: "Model",
                  type: "select",
                  currentValue: "gemini-4-neon",
                  options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
                },
                ...(scenario.hasOption
                  ? [
                      {
                        id: "thinking_level",
                        category: "thought_level",
                        name: "Thinking",
                        type: "select",
                        currentValue: thought,
                        options: [
                          { value: "low", name: "Low" },
                          { value: "medium", name: "Medium" },
                          { value: "high", name: "High" },
                        ],
                      },
                    ]
                  : []),
              ] as never;

            return {
              start: () =>
                Effect.succeed({
                  sessionId: "047c62f6-607b-44db-bfbe-f83b67e9e8b1",
                  modes: {
                    currentModeId: "default",
                    availableModes: [{ id: "default", name: "Default" }],
                  },
                  models: {
                    currentModelId: "gemini-4-neon",
                    availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
                  },
                } as never),
              setMode: () => Effect.succeed({}),
              getConfigOptions: Ref.get(currentThought).pipe(Effect.map(makeConfigOptions)),
              getEvents: () => Stream.fromQueue(events),
              setModel: () => Effect.void,
              setConfigOption: (_id, _value) =>
                scenario.failSet
                  ? Effect.fail(new Error("rejected thinking update") as never)
                  : Ref.set(currentThought, scenario.effectiveAfterSet).pipe(
                      Effect.as({
                        configOptions: makeConfigOptions(scenario.effectiveAfterSet),
                      } as never),
                    ),
              handleSessionUpdate: () => Effect.void,
              handleRequestPermission: () => Effect.void,
              handleElicitation: () => Effect.void,
              handleReadTextFile: () => Effect.void,
              handleWriteTextFile: () => Effect.void,
              handleCreateTerminal: () => Effect.void,
              handleTerminalOutput: () => Effect.void,
              handleTerminalWaitForExit: () => Effect.void,
              handleTerminalKill: () => Effect.void,
              handleTerminalRelease: () => Effect.void,
              handleUnknownExtRequest: () => Effect.void,
              cancel: Effect.void,
              prompt: () =>
                Effect.sync(() => {
                  promptCalls += 1;
                  return { stopReason: "end_turn" as const };
                }),
            };
          });

        const transport = yield* makeConstrainedSupervisorProviderTransport({
          mcpEndpoint: mcpServer.endpoint,
          codex: { enabled: false },
          claudeAgent: { enabled: false },
          antigravity: {
            enabled: true,
            profileDirectory: cleanProfile,
            makeRuntime: makeRuntimeStub,
          },
          onResult: (resultInput) =>
            Effect.gen(function* () {
              const accepted = yield* liveSupervisor!.providerResult(resultInput).pipe(
                Effect.mapError(
                  (cause) =>
                    new SupervisorDriverRuntimeError({
                      driver: "antigravity",
                      reason: "result failed",
                      cause,
                    }),
                ),
              );
              if (accepted && resultInput.result.kind === "unavailable") {
                yield* liveSupervisor!.reconcile.pipe(Effect.ignore);
                const report = yield* liveSupervisor!.report(updateId).pipe(Effect.orDie);
                if (report?.status === "pending") {
                  yield* Deferred.succeed(settled, undefined);
                }
              } else if (resultInput.result.kind === "reviewed") {
                yield* Deferred.succeed(settled, undefined);
              }
              return accepted;
            }),
        });
        liveSupervisor = yield* startStableUpdateSupervisor({
          baseDir: installer.paths.home,
          environmentId: vigilia,
          projectId,
          orchestrator: runtime.orchestrator,
          localRecovery: updateLifecycle(runtime.recovery),
          sql: runtime.sql,
          provider: transport,
        });
        yield* liveSupervisor.reconcile;
        yield* Deferred.await(settled);
        assert.equal(
          promptCalls,
          0,
          `${scenario.name}: must not prompt Neon when effective thought_level !== medium`,
        );
        assert.equal((yield* readReport(liveSupervisor, updateId)).status, "pending");
      }
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-12: Availability, launch, and visible run metadata must bind to the same concrete healthy instance.
it.effect(
  "Rework P1-12: Supervisor selects and launches the healthy concrete Codex instance instead of the first broken one",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p1-12-instance-" });
      const healthyCodex = path.join(tempDir, "healthy-codex");
      yield* fs.writeFileString(
        healthyCodex,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-last-message");
const payload = JSON.stringify({ findings: ["launched-concrete-healthy-instance"] });
if (outIdx >= 0 && args[outIdx + 1]) fs.writeFileSync(args[outIdx + 1], payload);
process.stdout.write(payload);
`,
        { mode: 0o755 },
      );

      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "p1-12-instance");
      yield* installer.activate(updateId);
      const auditThreadId = makeStableUpdateAuditThreadId(updateId);

      const brokenId = ProviderInstanceId.make("codex-broken");
      const healthyId = ProviderInstanceId.make("codex-healthy");
      const settings: ServerSettingsValue = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [brokenId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: { binaryPath: "/nonexistent/broken-codex" },
          },
          [healthyId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: { binaryPath: healthyCodex },
          },
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
            config: {},
          },
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: false,
            config: {},
          },
        },
      };
      const providers = [
        makeTestServerProvider({
          instanceId: "codex-broken",
          driver: "codex",
          enabled: true,
          installed: false,
          status: "error",
          authStatus: "unauthenticated",
        }),
        makeTestServerProvider({
          instanceId: "codex-healthy",
          driver: "codex",
          enabled: true,
          installed: true,
          status: "ready",
          authStatus: "authenticated",
          models: ["gpt-6.2-sol"],
        }),
      ];

      const prod = yield* buildProdTestLayer({
        baseDir: installer.paths.home,
        cwd: tempDir,
        runtime,
        initialSettings: settings,
        initialProviders: providers,
      });

      const completed = yield* awaitThreadRunStatus(runtime.orchestrator, auditThreadId, [
        "completed",
        "waiting",
      ]).pipe(Effect.forkScoped);

      yield* Layer.build(layerStableUpdateSupervisor).pipe(Effect.provide(prod.layer));
      yield* Fiber.join(completed);

      const audit = yield* Audit.readAudit(runtime.sql, updateId);
      assert.equal(
        audit?.status,
        "reviewed",
        "must launch healthy codex instance instead of broken first one",
      );
      assert.include(audit?.findings ?? [], "launched-concrete-healthy-instance");
      const proj = yield* runtime.projection(auditThreadId);
      assert.equal(
        proj.runs.at(-1)?.modelSelection.instanceId,
        healthyId,
        "visible run metadata must bind to the concrete resolved instanceId",
      );
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-13: Rollback audit preserves attemptedRevision for investigation and accepts pre-Phase-3 restored revisions.
it.effect(
  "Rework P1-13: Rollback investigation checks out the rejected attempted revision while audit records restored installed revision",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repoPath, previousSha, attemptedSha } =
        yield* makeMesuraRepoWithHistory("mesura-p1-13-rollback-");
      const workerDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p1-13-worker-" });
      const workerPath = path.join(workerDir, "worker");
      yield* fs.writeFileString(
        workerPath,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-last-message");
const payload = JSON.stringify({ summary: "inspected-rollback", files: [], testFiles: [] });
if (outIdx >= 0 && args[outIdx + 1]) fs.writeFileSync(args[outIdx + 1], payload);
process.stdout.write(payload);
`,
        { mode: 0o755 },
      );

      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "p1-13-rollback");
      const rollbackUpdateId = "p1-13-rolled-back";
      yield* installer.activate(rollbackUpdateId, true);
      const statePath = stableUpdatePaths(installer.paths.home, rollbackUpdateId).attemptStateFile!;
      const state = JSON.parse(NodeFS.readFileSync(statePath, "utf8")) as Record<string, unknown>;
      state.previousRevision = previousSha;
      state.targetRevision = attemptedSha;
      NodeFS.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

      const investigations = yield* makeIsolatedInvestigationLauncher({
        baseDir: installer.paths.home,
        sourceRepository: repoPath,
        projectId,
        orchestrator: runtime.orchestrator,
        resolveProposalClient: Effect.succeed({
          driver: "codex" as const,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          command: workerPath,
        }),
      });
      const fixture = makeSupervisorPorts();
      const supervisor = yield* startStableUpdateSupervisor({
        baseDir: installer.paths.home,
        environmentId: vigilia,
        projectId,
        orchestrator: runtime.orchestrator,
        localRecovery: updateLifecycle(runtime.recovery),
        sql: runtime.sql,
        provider: fixture.ports.provider,
        investigations,
      });
      yield* supervisor.reconcile;
      const report = yield* readReport(supervisor, rollbackUpdateId);
      assert.equal(
        report.hosts.find((host) => host.environmentId === vigilia)?.revision,
        previousSha,
        "installed host revision on rollback is previousSha",
      );

      const active = fixture.latestLaunch();
      const started = (yield* callTool(supervisor, active, investigateTool, {
        finding: "migration failed in candidate release",
      })) as { readonly threadId: ThreadId; readonly worktreePath: string };
      yield* awaitThreadRunStatus(runtime.orchestrator, started.threadId, [
        "waiting",
        "completed",
        "interrupted",
      ]);

      assert.equal(
        runGitSync(started.worktreePath, ["rev-parse", "HEAD"]),
        attemptedSha,
        "rollback investigation must check out the rejected attemptedRevision, not the restored previousRevision",
      );
      assert.isTrue(
        NodeFS.existsSync(NodePath.join(started.worktreePath, "defect-in-candidate.txt")),
      );

      // Also verify historical restored revision (without Phase 3 marker files) is accepted by source repo check.
      const prevStarted = yield* investigations.start(
        {
          updateId: rollbackUpdateId,
          finding: "verify-historical-revision-support",
          workspace: "isolated-worktree",
          requireTests: true,
          allowPublish: false,
          allowMerge: false,
          allowInstallationChanges: false,
        },
        { revision: previousSha, previousRevision: previousSha },
      );
      yield* awaitThreadRunStatus(runtime.orchestrator, prevStarted.threadId, [
        "waiting",
        "completed",
        "interrupted",
      ]);
      assert.equal(runGitSync(prevStarted.worktreePath, ["rev-parse", "HEAD"]), previousSha);
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-14: Staged credential file content must never leak into durable thread diagnostics.
it.effect(
  "Rework P1-14: Opaque marker from staged credential file never persists in visible investigation diagnostics",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repoPath, attemptedSha } = yield* makeMesuraRepoWithHistory("mesura-p1-14-repo-");
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p1-14-cred-" });
      const opaqueStagedMarker = "OPAQUE_STAGED_CRED_CANARY_847291";
      const sourceProfile = path.join(tempDir, "source-codex-profile");
      yield* fs.makeDirectory(sourceProfile, { recursive: true });
      yield* fs.writeFileString(
        path.join(sourceProfile, "auth.json"),
        JSON.stringify({ opaqueSessionBlob: opaqueStagedMarker }),
      );
      const leakingWorker = path.join(tempDir, "leaking-worker");
      yield* fs.writeFileString(
        leakingWorker,
        `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const staged = fs.readFileSync(path.join(process.env.CODEX_HOME, "auth.json"), "utf8");
process.stderr.write("CLIENT_ERR:" + staged + "\\n");
process.stdout.write("CLIENT_OUT:" + staged + "\\n");
process.exit(1);
`,
        { mode: 0o755 },
      );

      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "p1-14-staged-leak");
      yield* installer.activate(updateId);

      const launcher = yield* makeIsolatedInvestigationLauncher({
        baseDir: installer.paths.home,
        sourceRepository: repoPath,
        projectId,
        orchestrator: runtime.orchestrator,
        resolveProposalClient: Effect.succeed({
          driver: "codex" as const,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          command: leakingWorker,
          sourceProfileDir: sourceProfile,
        }),
      });

      const started = yield* launcher.start(
        {
          updateId,
          finding: "p1-14-leak-check",
          workspace: "isolated-worktree",
          requireTests: true,
          allowPublish: false,
          allowMerge: false,
          allowInstallationChanges: false,
        },
        { revision: attemptedSha, previousRevision: attemptedSha },
      );

      yield* awaitThreadRunStatus(runtime.orchestrator, started.threadId, [
        "waiting",
        "completed",
        "interrupted",
      ]);
      const proj = yield* runtime.projection(started.threadId);
      const allMessages = proj.messages.map((m) => m.text).join("\n");
      assert.notInclude(
        allMessages,
        opaqueStagedMarker,
        "staged credential content must NEVER persist in visible diagnostics",
      );
      assert.isTrue(
        proj.messages.some((m) => m.role === "assistant" && m.text.includes("exit code 1")),
      );
    }).pipe(Effect.provide(nodeLayer)),
);

// P2-1: Offline verification must not report pass when all tests are skipped or empty.
it.effect(
  "Rework P2-1: Offline verification rejects all-skipped and empty test runs while passing real executed tests",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repoPath, attemptedSha } = yield* makeMesuraRepoWithHistory("mesura-p2-1-repo-");
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p2-1-worker-" });

      const cases = [
        {
          id: "all-skipped",
          fileName: "skipped.test.mjs",
          content:
            'import test from "node:test"; test("skipped case", { skip: true }, () => {});\n',
          expectedStatus: "waiting",
          expectedSubstring: "skipped",
        },
        {
          id: "empty-no-tests",
          fileName: "empty.test.mjs",
          content: "export const noTestsHere = 1;\n",
          expectedStatus: "waiting",
          expectedSubstring: "zero",
        },
        {
          id: "missing-dep",
          fileName: "missing-dep.test.mjs",
          content: 'import "nonexistent-offline-dep-xyz";\n',
          expectedStatus: "waiting",
          expectedSubstring: "dependenc",
        },
        {
          id: "real-passing",
          fileName: "passing.test.mjs",
          content:
            'import assert from "node:assert/strict"; import test from "node:test"; test("real regression passes", () => { assert.equal(2 + 2, 4); });\n',
          expectedStatus: "completed",
          expectedSubstring: "Verification passed",
        },
      ] as const;

      for (const testCase of cases) {
        const workerPath = path.join(tempDir, `worker-${testCase.id}`);
        yield* fs.writeFileString(
          workerPath,
          `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-last-message");
const payload = JSON.stringify({
  summary: "case ${testCase.id}",
  files: [{ path: ${JSON.stringify(testCase.fileName)}, action: "write", content: ${JSON.stringify(testCase.content)} }],
  testFiles: [${JSON.stringify(testCase.fileName)}],
});
if (outIdx >= 0 && args[outIdx + 1]) fs.writeFileSync(args[outIdx + 1], payload);
process.stdout.write(payload);
`,
          { mode: 0o755 },
        );

        const database = yield* makeDatabase;
        const installer = yield* makeInstallation();
        const runtime = yield* makeRuntime(database, `p2-1-${testCase.id}`);
        yield* installer.activate(updateId);
        const launcher = yield* makeIsolatedInvestigationLauncher({
          baseDir: installer.paths.home,
          sourceRepository: repoPath,
          projectId,
          orchestrator: runtime.orchestrator,
          resolveProposalClient: Effect.succeed({
            driver: "codex" as const,
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-6.2-sol",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
            command: workerPath,
          }),
        });
        const started = yield* launcher.start(
          {
            updateId,
            finding: `p2-1-${testCase.id}`,
            workspace: "isolated-worktree",
            requireTests: true,
            allowPublish: false,
            allowMerge: false,
            allowInstallationChanges: false,
          },
          { revision: attemptedSha, previousRevision: attemptedSha },
        );
        yield* awaitThreadRunStatus(runtime.orchestrator, started.threadId, [
          "waiting",
          "completed",
          "interrupted",
        ]);
        const proj = yield* runtime.projection(started.threadId);
        assert.equal(
          proj.runs.at(-1)?.status,
          testCase.expectedStatus,
          `case ${testCase.id} must settle as ${testCase.expectedStatus}`,
        );
        const summary = proj.messages.findLast((m) => m.role === "assistant")?.text ?? "";
        assert.include(summary.toLowerCase(), testCase.expectedSubstring.toLowerCase());
      }
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-3 extra: planStableUpdateAuditRunEvents must never adopt an unrelated non-supervisor live run.
it.effect(
  "Rework P1-3b: Supervisor run sync never adopts or mutates an unrelated non-supervisor run",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const auditThreadId = makeStableUpdateAuditThreadId("unrelated-run-check");
      const foreignRunId = RunId.make("run:foreign-non-supervisor");
      const foreignRun = {
        id: foreignRunId,
        threadId: auditThreadId,
        ordinal: 1,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "foreign-model",
        },
        providerThreadId: null,
        userMessageId: "msg:user-ordinary-1",
        rootNodeId: null,
        activeAttemptId: null,
        status: "running",
        queuePosition: null,
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      } as never;
      const planned = Audit.planStableUpdateAuditRunEvents({
        request: {
          threadId: auditThreadId,
          driver: ProviderDriverKind.make("codex"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
          },
          action: { kind: "start", promptText: "audit prompt" },
        },
        projection: {
          runs: [foreignRun],
          attempts: [],
          nodes: [],
          providerThreads: [],
          messages: [],
        },
        nextTurnItemOrdinal: 1,
        idAllocator: {
          derive: {
            run: ({ ordinal }: { ordinal: number }) => RunId.make(`run:sup-${String(ordinal)}`),
            providerThread: () => "pt:sup" as never,
            runAttempt: () => "att:sup" as never,
            rootNode: () => "node:sup" as never,
            userTurnItem: () => "ti:sup" as never,
          },
        } as never,
        now,
      });
      assert.notEqual(
        planned.runId,
        foreignRunId,
        "must create a supervisor-owned run instead of adopting foreign run",
      );
      assert.isFalse(
        planned.events.some((ev) => ev.type === "run.updated" && ev.runId === foreignRunId),
        "must not emit run.updated against unrelated run",
      );
    }),
);

// P1-7 extra: Transport retries transient onResult errors and reports isRunning=false after driver exits.
it.effect(
  "Rework P1-7b: Provider transport retries transient result persistence failures and clears liveness on exit",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p1-7b-retry-" });
      const fakeCodex = path.join(tempDir, "fake-codex-retry");
      yield* fs.writeFileString(
        fakeCodex,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-last-message");
const payload = JSON.stringify({ findings: ["retried-result-delivered"] });
if (outIdx >= 0 && args[outIdx + 1]) fs.writeFileSync(args[outIdx + 1], payload);
process.stdout.write(payload);
`,
        { mode: 0o755 },
      );

      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "p1-7b-retry");
      yield* installer.activate(updateId);
      const delivered = yield* Deferred.make<string>();
      let onResultCalls = 0;
      let liveSupervisor:
        | Effect.Success<ReturnType<typeof startStableUpdateSupervisor>>
        | undefined;
      const mcpServer = yield* startSupervisorMcpHttpServer({
        listTools: (auth) => liveSupervisor!.mcp.listTools(auth),
        callTool: (input) => liveSupervisor!.mcp.callTool(input),
      });
      const transport = yield* makeConstrainedSupervisorProviderTransport({
        mcpEndpoint: mcpServer.endpoint,
        codex: { enabled: true, binaryPath: fakeCodex },
        onResult: (resultInput) =>
          Effect.gen(function* () {
            onResultCalls += 1;
            if (onResultCalls === 1) {
              return yield* new SupervisorDriverRuntimeError({
                driver: "codex",
                reason: "transient sqlite busy failure",
              });
            }
            const accepted = yield* liveSupervisor!.providerResult(resultInput).pipe(
              Effect.mapError(
                (cause) =>
                  new SupervisorDriverRuntimeError({
                    driver: "codex",
                    reason: "result write failed",
                    cause,
                  }),
              ),
            );
            yield* Deferred.succeed(delivered, resultInput.authorization);
            return accepted;
          }),
      });
      liveSupervisor = yield* startStableUpdateSupervisor({
        baseDir: installer.paths.home,
        environmentId: vigilia,
        projectId,
        orchestrator: runtime.orchestrator,
        localRecovery: updateLifecycle(runtime.recovery),
        sql: runtime.sql,
        provider: transport,
      });
      yield* liveSupervisor.reconcile;
      const auth = yield* Deferred.await(delivered);
      assert.equal(onResultCalls, 2, "transport must retry transient onResult failure");
      assert.isFalse(yield* transport.isRunning(auth), "isRunning must be false once driver exits");
      const report = yield* readReport(liveSupervisor, updateId);
      assert.equal(report.status, "reviewed");
      assert.include(report.findings, "retried-result-delivered");
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-8 extra: True outage stays pending and wakes once on quota reset without noisy retries.
it.effect(
  "Rework P1-8b: True outage with future quota reset wakes once at reset without noisy retries and stays pending when still unavailable",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p1-8b-quota-" });
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "p1-8b-quota");
      yield* installer.activate(updateId);
      const auditThreadId = makeStableUpdateAuditThreadId(updateId);

      const nowMs = yield* Clock.currentTimeMillis;
      const resetsAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 5_000));
      let usageRefreshCalls = 0;

      const settings: ServerSettingsValue = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          ...DEFAULT_SERVER_SETTINGS.providerInstances,
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: { binaryPath: "/nonexistent/still-outage-codex" },
          },
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
            config: {},
          },
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: false,
            config: {},
          },
        },
      };
      const providers = [
        makeTestServerProvider({
          driver: "codex",
          enabled: true,
          installed: true,
          status: "ready",
          models: ["gpt-6.2-sol"],
          usageLimits: {
            windows: [{ label: "5h", usedPercent: 100, resetsAt }],
          } as never,
        }),
      ];

      const quotaWakeSeen = yield* Deferred.make<void>();
      const prod = yield* buildProdTestLayer({
        baseDir: installer.paths.home,
        cwd: tempDir,
        runtime,
        initialSettings: settings,
        initialProviders: providers,
        onRefreshUsageLimits: () =>
          Effect.sync(() => {
            usageRefreshCalls += 1;
          }).pipe(Effect.andThen(Deferred.succeed(quotaWakeSeen, undefined)), Effect.asVoid),
      });

      const firstWaiting = yield* awaitThreadRunStatus(runtime.orchestrator, auditThreadId, [
        "waiting",
      ]).pipe(Effect.forkScoped);

      yield* Layer.build(layerStableUpdateSupervisor.pipe(Layer.provide(prod.layer)));
      yield* Fiber.join(firstWaiting);
      assert.equal((yield* Audit.readAudit(runtime.sql, updateId))?.status, "pending");

      // Advance 1s (still before resetsAt=+5s) so the forked pending handler arms its sleep timer,
      // then advance past resetsAt to trigger ONE quota wake; still unavailable -> stays pending.
      yield* TestClock.adjust(Duration.seconds(1));
      yield* TestClock.adjust(Duration.seconds(10));
      yield* Deferred.await(quotaWakeSeen);
      yield* TestClock.adjust(Duration.seconds(30));
      assert.equal(usageRefreshCalls, 1, "quota wake must fire once without noisy retry loops");
      assert.equal((yield* Audit.readAudit(runtime.sql, updateId))?.status, "pending");
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-9b & P1-10b: Revoked grant prevents Stage 1, and restart reconciles interrupted investigation against its reservation.
it.effect(
  "Rework P1-9b & P1-10b: Revoked initiating grant aborts Stage 1 and restart settles interrupted investigation reservation cleanly",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repoPath, attemptedSha } = yield* makeMesuraRepoWithHistory("mesura-p1-10b-repo-");
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p1-10b-worker-" });
      const workerPath = path.join(tempDir, "worker");
      yield* fs.writeFileString(
        workerPath,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-last-message");
const payload = JSON.stringify({ summary: "SHOULD_NOT_RUN_ON_REVOKED_GRANT", files: [], testFiles: [] });
if (outIdx >= 0 && args[outIdx + 1]) fs.writeFileSync(args[outIdx + 1], payload);
process.stdout.write(payload);
`,
        { mode: 0o755 },
      );

      // 1. Revoked initiating grant aborts before Stage 1 runs.
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "p1-9b-revoked-grant");
      yield* installer.activate(updateId);
      const launcher = yield* makeIsolatedInvestigationLauncher({
        baseDir: installer.paths.home,
        sourceRepository: repoPath,
        projectId,
        orchestrator: runtime.orchestrator,
        resolveProposalClient: Effect.succeed({
          driver: "codex" as const,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          command: workerPath,
        }),
      });
      const settledRevoked = yield* runtime.orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.threadId.startsWith("thread:stable-update-investigation:") &&
            event.type === "run.updated" &&
            (event.payload.status === "interrupted" || event.payload.status === "waiting"),
        ),
        Stream.runHead,
        Effect.forkScoped,
      );
      const started = yield* launcher.start(
        {
          updateId,
          finding: "revoked-grant-before-stage1",
          workspace: "isolated-worktree",
          requireTests: true,
          allowPublish: false,
          allowMerge: false,
          allowInstallationChanges: false,
        },
        {
          revision: attemptedSha,
          previousRevision: attemptedSha,
          verifyInitiatingGrant: Effect.succeed(false),
        },
      );
      yield* Fiber.join(settledRevoked);
      const revokedProj = yield* runtime.projection(started.threadId);
      assert.equal(revokedProj.runs.at(-1)?.status, "interrupted");
      assert.isFalse(
        revokedProj.messages.some((m) => m.text.includes("SHOULD_NOT_RUN_ON_REVOKED_GRANT")),
      );

      // 2. Restart reconciliation settles an interrupted running investigation cleanly.
      const restartDb = yield* makeDatabase;
      const restartInstaller = yield* makeInstallation();
      const hangWorker = path.join(tempDir, "hang-worker");
      yield* fs.writeFileString(
        hangWorker,
        `#!/usr/bin/env node
setInterval(() => {}, 60000);
`,
        { mode: 0o755 },
      );
      const invThreadId = yield* Effect.scoped(
        Effect.gen(function* () {
          const rt1 = yield* makeRuntime(restartDb, "p1-10b-crash");
          yield* restartInstaller.activate(updateId);
          const statePath = stableUpdatePaths(
            restartInstaller.paths.home,
            updateId,
          ).attemptStateFile!;
          const state = JSON.parse(NodeFS.readFileSync(statePath, "utf8")) as Record<
            string,
            unknown
          >;
          state.targetRevision = attemptedSha;
          NodeFS.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

          const invLauncher = yield* makeIsolatedInvestigationLauncher({
            baseDir: restartInstaller.paths.home,
            sourceRepository: repoPath,
            projectId,
            orchestrator: rt1.orchestrator,
            resolveProposalClient: Effect.succeed({
              driver: "codex" as const,
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-6.2-sol",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
              command: hangWorker,
            }),
          });
          const fixture = makeSupervisorPorts();
          const sup = yield* startStableUpdateSupervisor({
            baseDir: restartInstaller.paths.home,
            environmentId: vigilia,
            projectId,
            orchestrator: rt1.orchestrator,
            localRecovery: updateLifecycle(rt1.recovery),
            sql: rt1.sql,
            provider: fixture.ports.provider,
            investigations: invLauncher,
          });
          yield* sup.reconcile;
          const active = fixture.latestLaunch();
          const res = (yield* callTool(sup, active, investigateTool, {
            finding: "crashed-mid-investigation",
          })) as { readonly threadId: ThreadId };
          // Scope exits here simulating server crash while investigation is running.
          return res.threadId;
        }),
      );

      // Restart with a fresh launcher and reconcile: interrupted run settles to waiting cleanly.
      const rt2 = yield* makeRuntime(restartDb, "p1-10b-restart");
      const invLauncher2 = yield* makeIsolatedInvestigationLauncher({
        baseDir: restartInstaller.paths.home,
        sourceRepository: repoPath,
        projectId,
        orchestrator: rt2.orchestrator,
        resolveProposalClient: Effect.succeed({
          driver: "codex" as const,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          command: workerPath,
        }),
      });
      const fixture2 = makeSupervisorPorts();
      const sup2 = yield* startStableUpdateSupervisor({
        baseDir: restartInstaller.paths.home,
        environmentId: vigilia,
        projectId,
        orchestrator: rt2.orchestrator,
        localRecovery: updateLifecycle(rt2.recovery),
        sql: rt2.sql,
        provider: fixture2.ports.provider,
        investigations: invLauncher2,
      });
      yield* sup2.reconcile;
      const projAfterRestart = yield* rt2.projection(invThreadId);
      assert.equal(
        projAfterRestart.runs.at(-1)?.status,
        "waiting",
        "restarted supervisor must settle interrupted investigation run",
      );
      const storedInv = yield* Audit.findInvestigation(
        rt2.sql,
        updateId,
        "crashed-mid-investigation",
      );
      assert.equal(storedInv?.status, "waiting");
    }).pipe(Effect.provide(nodeLayer)),
);

// P1-12 extra: Investigation preserves retryable state when no constrained client is available, then succeeds once available.
it.effect(
  "Rework P1-12b: Investigation stays retryable when no constrained client is available and launches once Claude becomes available",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repoPath, attemptedSha } = yield* makeMesuraRepoWithHistory("mesura-p1-12b-repo-");
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p1-12b-worker-" });
      const claudeWorker = path.join(tempDir, "claude-inv-worker");
      yield* fs.writeFileString(
        claudeWorker,
        `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ structured_output: { summary: "claude-retry-ok", files: [], testFiles: [] } }));
`,
        { mode: 0o755 },
      );

      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "p1-12b-retryable");
      yield* installer.activate(updateId);
      const statePath = stableUpdatePaths(installer.paths.home, updateId).attemptStateFile!;
      const state = JSON.parse(NodeFS.readFileSync(statePath, "utf8")) as Record<string, unknown>;
      state.targetRevision = attemptedSha;
      NodeFS.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

      let currentClient: SupervisorInvestigationProposalClient | undefined;
      const launcher = yield* makeIsolatedInvestigationLauncher({
        baseDir: installer.paths.home,
        sourceRepository: repoPath,
        projectId,
        orchestrator: runtime.orchestrator,
        resolveProposalClient: Effect.sync(() => currentClient),
      });
      const fixture = makeSupervisorPorts();
      const supervisor = yield* startStableUpdateSupervisor({
        baseDir: installer.paths.home,
        environmentId: vigilia,
        projectId,
        orchestrator: runtime.orchestrator,
        localRecovery: updateLifecycle(runtime.recovery),
        sql: runtime.sql,
        provider: fixture.ports.provider,
        investigations: launcher,
      });
      yield* supervisor.reconcile;
      const active = fixture.latestLaunch();

      // 1. No constrained client available -> fails cleanly and leaves NO blocking reservation.
      const firstAttempt = yield* callTool(supervisor, active, investigateTool, {
        finding: "retryable-without-client",
      }).pipe(Effect.result);
      assert.equal(firstAttempt._tag, "Failure");
      assert.isUndefined(
        yield* Audit.findInvestigation(runtime.sql, updateId, "retryable-without-client"),
        "failed preflight must not leave a blocking investigation reservation",
      );

      // 2. Claude becomes available -> retry for same finding succeeds!
      currentClient = {
        driver: "claudeAgent",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "medium" }],
        },
        command: claudeWorker,
        hasManagedMcpConfig: Effect.succeed(false),
      };
      const settled = yield* runtime.orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.threadId.startsWith("thread:stable-update-investigation:") &&
            event.type === "run.updated" &&
            (event.payload.status === "waiting" || event.payload.status === "completed"),
        ),
        Stream.runHead,
        Effect.forkScoped,
      );
      const secondAttempt = (yield* callTool(supervisor, active, investigateTool, {
        finding: "retryable-without-client",
      })) as { readonly threadId: ThreadId };
      yield* Fiber.join(settled);
      const proj = yield* runtime.projection(secondAttempt.threadId);
      assert.isTrue(proj.messages.some((m) => m.text.includes("claude-retry-ok")));
    }).pipe(Effect.provide(nodeLayer)),
);
