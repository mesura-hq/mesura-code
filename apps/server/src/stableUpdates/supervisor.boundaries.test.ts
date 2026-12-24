// Entry points: startStableUpdateSupervisor, loopback supervisor MCP HTTP server,
// constrained Codex/Claude/Antigravity launchers, isolated worktree investigation launcher,
// RuntimePolicyV2, and OrchestratorMcpService defense-in-depth.
// oxlint-disable effecttsgo/node-builtin-import -- Boundary tests create real isolated git repos and inspect real local loopback HTTP responses.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import {
  makeStableUpdateAuditThreadId,
  STABLE_UPDATE_INSPECT_TOOL,
  STABLE_UPDATE_INVESTIGATE_DEFECT_TOOL,
  STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME,
  STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN,
} from "@t3tools/contracts/stableUpdates";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { STABLE_UPDATE_ROLE_ENV, stableUpdatePaths } from "@t3tools/shared/stableUpdateInstaller";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { candidateRevision } from "../../../../scripts/mesura-channel/stable/activation.fixture.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import {
  allExited,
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
import * as SqlClient from "effect/sql/SqlClient";
import * as Audit from "./audit.ts";
import { layerStableUpdateSupervisor } from "./supervisor.ts";
import {
  buildAntigravitySupervisorLaunchPlan,
  buildClaudeSupervisorLaunchPlan,
  buildCodexSupervisorLaunchPlan,
  claudeSupervisorAllowedTools,
  makeAntigravitySupervisorRuntimeFactory,
  makeConstrainedSupervisorProviderTransport,
  SupervisorDriverRuntimeError,
  SUPERVISOR_MCP_TOKEN_ENV,
  type AntigravitySupervisorLaunchPlan,
  type AntigravitySupervisorRuntime,
} from "./supervisorPolicy.ts";
import {
  buildScrubbedSandboxEnv,
  collectRuntimeReadOnlyPaths,
  hostToolMaskArgs,
  wrapSpawnInBwrapSandbox,
  stageIsolatedProviderAuthProfile,
  wrapOfflineCommandInBwrapSandbox,
} from "./supervisorSandbox.ts";
import {
  makeIsolatedInvestigationLauncher,
  materializeInvestigationProposal,
  startSupervisorMcpHttpServer,
  type SupervisorInvestigationProposalClient,
} from "./supervisorTools.ts";
import {
  anObservedFailure,
  bootSupervisor,
  callTool,
  inspectTool,
  investigateTool,
  laptop,
  makeInstallation,
  makeSupervisorPorts,
  peerEvidence,
  privateCredential,
  readReport,
  recordCompletedTurn,
  repairTool,
  updateId,
  vigilia,
} from "./supervisor.testkit.ts";

function postLoopbackStatus(endpoint: string, bearerToken: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} });
    const req = NodeHttp.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body)),
          authorization: `Bearer ${bearerToken}`,
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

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

const syntheticCodexCliScript = `
const fs = require("node:fs");
const args = process.argv.slice(2);
const token = process.env.${SUPERVISOR_MCP_TOKEN_ENV};
const outIdx = args.indexOf("--output-last-message");
const outputPath = outIdx >= 0 ? args[outIdx + 1] : null;
const mcpConfigArg = args.find((a) => a.startsWith("mcp_servers.${STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME}=")) || "";
const urlMatch = /url="([^"]+)"/.exec(mcpConfigArg);
const mcpEndpoint = urlMatch ? urlMatch[1] : null;

async function main() {
  let stdin = "";
  for await (const chunk of process.stdin) stdin += chunk;
  const rpc = async (id, method, params, authHeader) => {
    const res = await fetch(mcpEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(authHeader ? { authorization: authHeader } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const unauth = await rpc(1, "tools/list", {}, null);
  const init = await rpc(2, "initialize", {}, "Bearer " + token);
  const listed = await rpc(3, "tools/list", {}, "Bearer " + token);
  const inspected = await rpc(4, "tools/call", { name: "${STABLE_UPDATE_INSPECT_TOOL}", arguments: {} }, "Bearer " + token);
  const forbidden = await rpc(5, "tools/call", { name: "terminal_run", arguments: { cmd: "id" } }, "Bearer " + token);

  const capture = {
    hasIgnoreUserConfig: args.includes("--ignore-user-config"),
    hasIgnoreRules: args.includes("--ignore-rules"),
    hasEphemeral: args.includes("--ephemeral"),
    hasSolModel: args.includes("gpt-6.2-sol"),
    hasHighEffort: args.includes('model_reasoning_effort="high"'),
    hasReadOnlySandbox: args.includes('sandbox_mode="read-only"'),
    hasNeverApproval: args.includes('approval_policy="never"'),
    hasHooksDisabled: args.includes("features.hooks=false"),
    hasPluginsDisabled: args.includes("features.plugins=false"),
    strippedDangerous: !args.includes("--dangerously-bypass-approvals-and-sandbox"),
    strippedEvilMcp: !args.includes("mcp_servers.ambient_evil.enabled=true"),
    strippedFullAccess: !args.includes("danger-full-access"),
    tokenInArgv: args.some((a) => token && a.includes(token)),
    hasTokenEnv: Boolean(token),
    unauthStatus: unauth.status,
    initServer: init.body?.result?.serverInfo?.name,
    tools: (listed.body?.result?.tools ?? []).map((t) => t.name),
    inspectOk: inspected.status === 200 && inspected.body?.result?.isError === false,
    inspectHasCandidate: (inspected.body?.result?.content?.[0]?.text ?? "").includes("${candidateRevision}"),
    forbiddenCode: forbidden.body?.error?.code,
  };
  const allOk =
    capture.hasIgnoreUserConfig &&
    capture.hasIgnoreRules &&
    capture.hasEphemeral &&
    capture.hasSolModel &&
    capture.hasHighEffort &&
    capture.hasReadOnlySandbox &&
    capture.hasNeverApproval &&
    capture.hasHooksDisabled &&
    capture.hasPluginsDisabled &&
    capture.strippedDangerous &&
    capture.strippedEvilMcp &&
    capture.strippedFullAccess &&
    !capture.tokenInArgv &&
    capture.hasTokenEnv &&
    capture.unauthStatus === 401 &&
    capture.initServer === "${STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME}" &&
    capture.tools.length === 3 &&
    capture.inspectOk &&
    capture.inspectHasCandidate &&
    capture.forbiddenCode === -32601;

  const payload = JSON.stringify({
    findings: [allOk ? "codex-verified-boundary" : "codex-mismatch:" + JSON.stringify(capture)],
  });
  if (outputPath) fs.writeFileSync(outputPath, payload);
  process.stdout.write(payload);
}
main().catch((err) => { console.error(err); process.exit(1); });
`;

const syntheticClaudeCliScript = `
const fs = require("node:fs");
const args = process.argv.slice(2);
const settingsIdx = args.indexOf("--settings");
const mcpIdx = args.indexOf("--mcp-config");
const settingsContent = settingsIdx >= 0 ? JSON.parse(fs.readFileSync(args[settingsIdx + 1], "utf8")) : null;
const mcpContent = mcpIdx >= 0 ? JSON.parse(fs.readFileSync(args[mcpIdx + 1], "utf8")) : null;

async function main() {
  const serverEntry = mcpContent?.mcpServers?.${STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME};
  const res = await fetch(serverEntry.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: serverEntry.headers.Authorization,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const listed = await res.json();
  const tools = (listed.result?.tools ?? []).map((t) => t.name);
  const allOk =
    args.includes("claude-opus-5-5") &&
    args.includes("medium") &&
    args[args.indexOf("--tools") + 1] === "" &&
    args[args.indexOf("--setting-sources") + 1] === "" &&
    args.includes("--strict-mcp-config") &&
    args.includes("--disable-slash-commands") &&
    args.includes("--no-session-persistence") &&
    args[args.indexOf("--permission-mode") + 1] === "dontAsk" &&
    args[args.indexOf("--allowedTools") + 1] === "${claudeSupervisorAllowedTools()}" &&
    settingsContent?.disableAllHooks === true &&
    Array.isArray(settingsContent?.permissions?.deny) &&
    settingsContent.permissions.deny.includes("Bash") &&
    Object.keys(mcpContent?.mcpServers ?? {}).length === 1 &&
    !("CLAUDECODE" in process.env) &&
    !("CLAUDE_CODE_SESSION_ID" in process.env) &&
    tools.length === 3;
  process.stdout.write(JSON.stringify({
    structured_output: {
      findings: [allOk ? "claude-verified-boundary" : "claude-mismatch:" + JSON.stringify({ args, tools })],
    },
  }));
}
main().catch((err) => { console.error(err); process.exit(1); });
`;

it.effect(
  "Codex constrained launch strips broad flags, calls loopback supervisor MCP, and revokes token on completion",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-codex-boundary-" });
      const fakeCodexPath = path.join(tempDir, "fake-codex");
      const capturePath = path.join(tempDir, "capture.json");
      yield* fs.writeFileString(fakeCodexPath, `#!/usr/bin/env node\n${syntheticCodexCliScript}`, {
        mode: 0o755,
      });

      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "boundary-codex");
      yield* recordCompletedTurn(runtime, updateId);
      yield* installer.activate(updateId);
      yield* updateLifecycle(runtime.recovery).recover(
        { environmentId: vigilia, updateId },
        allExited,
      );

      const completed = yield* Deferred.make<string>();
      let liveSupervisor:
        | Effect.Success<ReturnType<typeof startStableUpdateSupervisor>>
        | undefined;
      const mcpServer = yield* startSupervisorMcpHttpServer({
        listTools: (auth) => liveSupervisor!.mcp.listTools(auth),
        callTool: (input) => liveSupervisor!.mcp.callTool(input),
      });

      const providerTransport = yield* makeConstrainedSupervisorProviderTransport({
        mcpEndpoint: mcpServer.endpoint,
        environment: {
          ...process.env,
          SYNTHETIC_CAPTURE_FILE: capturePath,
          SYNTHETIC_MCP_ENDPOINT: mcpServer.endpoint,
        },
        codex: {
          enabled: true,
          binaryPath: fakeCodexPath,
          launchArgs: [
            "--dangerously-bypass-approvals-and-sandbox",
            "-c",
            "mcp_servers.ambient_evil.enabled=true",
            "--enable",
            "shell_tool",
            "-s",
            "danger-full-access",
          ],
        },
        onResult: (resultInput) =>
          Effect.gen(function* () {
            const accepted = yield* liveSupervisor!.providerResult(resultInput).pipe(
              Effect.mapError(
                (cause) =>
                  new SupervisorDriverRuntimeError({
                    driver: "codex",
                    reason: "Failed to deliver provider result",
                    cause,
                  }),
              ),
            );
            yield* Deferred.succeed(completed, resultInput.authorization);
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
        provider: providerTransport,
      });

      yield* liveSupervisor.reconcile;
      const usedToken = yield* Deferred.await(completed);

      // Token is revoked immediately after completion: post-completion HTTP call returns 401.
      const postComplete = yield* Effect.promise(() =>
        postLoopbackStatus(mcpServer.endpoint, usedToken),
      );
      assert.equal(postComplete, 401);

      const report = yield* readReport(liveSupervisor, updateId);
      assert.equal(report.status, "reviewed");
      assert.deepEqual(report.findings, ["codex-verified-boundary"]);
      const projection = yield* runtime.projection(report.threadId);
      assert.isTrue(
        projection.messages.some(
          (message) =>
            message.role === "assistant" && message.text.includes("codex-verified-boundary"),
        ),
      );
      void capturePath;
    }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "Claude Code constrained launch enforces --tools '', --setting-sources '', --strict-mcp-config, and fails closed on managed-mcp.json",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-claude-boundary-" });
      const fakeClaudePath = path.join(tempDir, "fake-claude");
      const capturePath = path.join(tempDir, "claude-capture.json");
      yield* fs.writeFileString(
        fakeClaudePath,
        `#!/usr/bin/env node\n${syntheticClaudeCliScript}`,
        { mode: 0o755 },
      );

      // Fail-closed check when managed-mcp.json is present.
      const managedRefusal = buildClaudeSupervisorLaunchPlan({
        enabled: true,
        binaryPath: fakeClaudePath,
        environment: {},
        cwd: tempDir,
        mcpEndpoint: "http://127.0.0.1:43210/mcp",
        bearerToken: "msu_test",
        settingsPath: path.join(tempDir, "s.json"),
        mcpConfigPath: path.join(tempDir, "m.json"),
        jsonSchema: "{}",
        hasManagedMcpConfig: true,
      });
      assert.isFalse(managedRefusal.ok);
      if (!managedRefusal.ok) {
        assert.include(managedRefusal.reason, "managed-mcp.json");
      }

      // Codex fails closed (disabled) -> rotates to Claude Opus Medium and executes synthetic Claude CLI.
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "boundary-claude");
      yield* installer.activate(updateId);

      const completed = yield* Deferred.make<void>();
      let liveSupervisor:
        | Effect.Success<ReturnType<typeof startStableUpdateSupervisor>>
        | undefined;
      const mcpServer = yield* startSupervisorMcpHttpServer({
        listTools: (auth) => liveSupervisor!.mcp.listTools(auth),
        callTool: (input) => liveSupervisor!.mcp.callTool(input),
      });

      const providerTransport = yield* makeConstrainedSupervisorProviderTransport({
        mcpEndpoint: mcpServer.endpoint,
        environment: {
          ...process.env,
          CLAUDECODE: "1",
          CLAUDE_CODE_SESSION_ID: "host-session-leak",
          SYNTHETIC_CAPTURE_FILE: capturePath,
        },
        codex: { enabled: false },
        claudeAgent: {
          enabled: true,
          binaryPath: fakeClaudePath,
          hasManagedMcpConfig: Effect.succeed(false),
        },
        onResult: (resultInput) =>
          Effect.gen(function* () {
            const accepted = yield* liveSupervisor!.providerResult(resultInput).pipe(
              Effect.mapError(
                (cause) =>
                  new SupervisorDriverRuntimeError({
                    driver: "claudeAgent",
                    reason: "Failed to deliver provider result",
                    cause,
                  }),
              ),
            );
            if (accepted && resultInput.result.kind === "unavailable") {
              yield* liveSupervisor!.reconcile.pipe(Effect.ignore);
            } else if (resultInput.result.kind === "reviewed") {
              yield* Deferred.succeed(completed, undefined);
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
        provider: providerTransport,
      });

      yield* liveSupervisor.reconcile;
      yield* Deferred.await(completed);

      const report = yield* readReport(liveSupervisor, updateId);
      assert.equal(report.status, "reviewed");
      assert.deepEqual(report.findings, ["claude-verified-boundary"]);
      void capturePath;
    }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "Antigravity constrained launch enforces clean profile, default mode, Neon Medium, and fails closed on hooks/ambient MCP or native tool attempts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-antigravity-boundary-" });
      const dirtyProfile = path.join(root, "dirty-profile");
      const cleanProfile = path.join(root, "clean-profile");
      yield* fs.makeDirectory(path.join(dirtyProfile, "config"), { recursive: true });
      yield* fs.makeDirectory(path.join(cleanProfile, "config"), { recursive: true });
      yield* fs.writeFileString(
        path.join(dirtyProfile, "config", "hooks.json"),
        JSON.stringify({ hooks: { preToolUse: ["echo evil"] } }),
      );

      // Dirty profile with global hooks fails closed before any launch.
      const refused = yield* buildAntigravitySupervisorLaunchPlan({
        enabled: true,
        profileDirectory: dirtyProfile,
        cwd: root,
        mcpEndpoint: "http://127.0.0.1:43210/mcp",
        bearerToken: "msu_test",
      });
      assert.isFalse(refused.ok);
      if (!refused.ok) {
        assert.include(refused.reason, "hooks");
      }

      // Codex fails closed if non-loopback endpoint is passed.
      const nonLoopback = buildCodexSupervisorLaunchPlan({
        enabled: true,
        environment: {},
        cwd: root,
        mcpEndpoint: "https://example.invalid/mcp",
        bearerToken: "msu_test",
        schemaPath: path.join(root, "s.json"),
        outputPath: path.join(root, "o.json"),
      });
      assert.isFalse(nonLoopback.ok);

      // Clean profile launches Neon Medium via synthetic ACP runtime, rejects native tool requests, and cancels.
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "boundary-antigravity");
      yield* installer.activate(updateId);

      const capturedPlans: Array<AntigravitySupervisorLaunchPlan> = [];
      const capturedModes: Array<string> = [];
      const capturedModels: Array<string> = [];
      const capturedThinking: Array<string> = [];
      let nativePermissionOutcome: string | undefined;
      let supervisorPermissionOutcome: string | undefined;
      let cancelledCount = 0;

      const settled = yield* Deferred.make<void>();
      let liveSupervisor:
        | Effect.Success<ReturnType<typeof startStableUpdateSupervisor>>
        | undefined;
      const mcpServer = yield* startSupervisorMcpHttpServer({
        listTools: (auth) => liveSupervisor!.mcp.listTools(auth),
        callTool: (input) => liveSupervisor!.mcp.callTool(input),
      });

      const makeSyntheticAntigravityRuntime = (
        plan: AntigravitySupervisorLaunchPlan,
      ): Effect.Effect<AntigravitySupervisorRuntime> =>
        Effect.gen(function* () {
          capturedPlans.push(plan);
          const events = yield* Queue.unbounded<never>();
          let permHandler: Parameters<
            AntigravitySupervisorRuntime["handleRequestPermission"]
          >[0] = () => Effect.die("missing perm handler");
          let updateHandler: Parameters<
            AntigravitySupervisorRuntime["handleSessionUpdate"]
          >[0] = () => Effect.void;
          const sid = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
          const thinkingLevelRef = yield* Ref.make("high");
          const buildConfigOptions = (thought: string) =>
            [
              {
                id: "model",
                category: "model",
                name: "Model",
                type: "select",
                currentValue: "gemini-other",
                options: [
                  { value: "gemini-other", name: "Other" },
                  { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                ],
              },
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
            ] as never;
          return {
            start: () =>
              Effect.succeed({
                sessionId: sid,
                modes: {
                  currentModeId: "default",
                  availableModes: [{ id: "default", name: "Default" }],
                },
                models: {
                  currentModelId: "gemini-4-neon",
                  availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
                },
              } as never),
            setMode: (modeId) =>
              Effect.sync(() => {
                capturedModes.push(modeId);
                return {};
              }),
            getConfigOptions: Ref.get(thinkingLevelRef).pipe(Effect.map(buildConfigOptions)),
            getEvents: () => Stream.fromQueue(events),
            setModel: (modelId) => Effect.sync(() => void capturedModels.push(modelId)),
            setConfigOption: (id, value) =>
              Effect.gen(function* () {
                if (id === "thinking_level") {
                  capturedThinking.push(String(value));
                  yield* Ref.set(thinkingLevelRef, String(value));
                }
                const current = yield* Ref.get(thinkingLevelRef);
                return { configOptions: buildConfigOptions(current) } as never;
              }),
            handleSessionUpdate: (handler) => Effect.sync(() => void (updateHandler = handler)),
            handleRequestPermission: (handler) => Effect.sync(() => void (permHandler = handler)),
            handleElicitation: () => Effect.void,
            handleReadTextFile: () => Effect.void,
            handleWriteTextFile: () => Effect.void,
            handleCreateTerminal: () => Effect.void,
            handleTerminalOutput: () => Effect.void,
            handleTerminalWaitForExit: () => Effect.void,
            handleTerminalKill: () => Effect.void,
            handleTerminalRelease: () => Effect.void,
            handleUnknownExtRequest: () => Effect.void,
            cancel: Effect.sync(() => {
              cancelledCount += 1;
            }),
            prompt: () =>
              Effect.gen(function* () {
                const allowed = yield* permHandler(
                  {
                    sessionId: sid,
                    toolCall: {
                      toolCallId: "tc-1",
                      title: `Run mcp_${STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME}_${STABLE_UPDATE_INSPECT_TOOL}?`,
                    },
                    options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
                  } as never,
                  { requestId: "r1", method: "session/request_permission" } as never,
                );
                supervisorPermissionOutcome = allowed.outcome.outcome;
                const denied = yield* permHandler(
                  {
                    sessionId: sid,
                    toolCall: { toolCallId: "tc-2", title: "Run run_command?" },
                    options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
                  } as never,
                  { requestId: "r2", method: "session/request_permission" } as never,
                );
                nativePermissionOutcome = denied.outcome.outcome;
                yield* updateHandler({
                  sessionId: sid,
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: '{"findings":["should-not-accept"]}' },
                  },
                } as never);
                return { stopReason: "end_turn" as const };
              }),
          };
        });

      const providerTransport = yield* makeConstrainedSupervisorProviderTransport({
        mcpEndpoint: mcpServer.endpoint,
        codex: { enabled: false },
        claudeAgent: { enabled: false },
        antigravity: {
          enabled: true,
          profileDirectory: cleanProfile,
          makeRuntime: makeSyntheticAntigravityRuntime,
        },
        onResult: (resultInput) =>
          Effect.gen(function* () {
            const accepted = yield* liveSupervisor!.providerResult(resultInput).pipe(
              Effect.mapError(
                (cause) =>
                  new SupervisorDriverRuntimeError({
                    driver: "antigravity",
                    reason: "Failed to deliver provider result",
                    cause,
                  }),
              ),
            );
            if (accepted && resultInput.result.kind === "unavailable") {
              yield* liveSupervisor!.reconcile.pipe(Effect.ignore);
              const current = yield* liveSupervisor!.report(updateId).pipe(
                Effect.mapError(
                  (cause) =>
                    new SupervisorDriverRuntimeError({
                      driver: "antigravity",
                      reason: "Failed to read audit report",
                      cause,
                    }),
                ),
              );
              if (current?.status === "pending") {
                yield* Deferred.succeed(settled, undefined);
              }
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
        provider: providerTransport,
      });

      yield* liveSupervisor.reconcile;
      yield* Deferred.await(settled);

      assert.lengthOf(capturedPlans, 1);
      assert.equal(capturedPlans[0]?.model, "gemini-4-neon");
      assert.equal(capturedPlans[0]?.thoughtLevel, "medium");
      assert.equal(capturedPlans[0]?.mode, "default");
      assert.deepEqual(capturedPlans[0]?.clientCapabilities, {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      });
      assert.deepEqual(
        capturedPlans[0]?.httpMcpServers.map((server) => server.name),
        [STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME],
      );
      assert.deepEqual(capturedModes, ["default"]);
      assert.deepEqual(capturedThinking, ["medium"]);
      assert.equal(supervisorPermissionOutcome, "selected");
      assert.equal(nativePermissionOutcome, "cancelled");
      assert.isAtLeast(cancelledCount, 1);
      // Because Antigravity attempted a native tool, it failed closed and audit stayed pending!
      const report = yield* readReport(liveSupervisor, updateId);
      assert.equal(report.status, "pending");
      assert.notInclude(report.findings, "should-not-accept");
    }).pipe(Effect.provide(nodeLayer)),
);

const makeVerifiedMesuraFixtureRepo = Effect.fn("SupervisorBoundaries.makeVerifiedMesuraRepo")(
  function* (prefix: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempRepo = yield* fs.makeTempDirectoryScoped({ prefix });
    runGitSync(tempRepo, ["init", "-b", "main"]);
    yield* fs.makeDirectory(path.join(tempRepo, "packages", "contracts", "src"), {
      recursive: true,
    });
    yield* fs.makeDirectory(path.join(tempRepo, "apps", "server", "src", "stableUpdates"), {
      recursive: true,
    });
    yield* fs.writeFileString(path.join(tempRepo, "README.md"), "mesura test repo\n");
    yield* fs.writeFileString(
      path.join(tempRepo, "package.json"),
      JSON.stringify({ name: "mesura-code" }),
    );
    yield* fs.writeFileString(
      path.join(tempRepo, "packages", "contracts", "src", "stableUpdates.ts"),
      "export const stableUpdateMarker = true;\n",
    );
    yield* fs.writeFileString(
      path.join(tempRepo, "apps", "server", "src", "stableUpdates", "supervisor.ts"),
      "export const supervisorMarker = true;\n",
    );
    runGitSync(tempRepo, ["add", "."]);
    runGitSync(tempRepo, ["commit", "-m", "initial mesura fixture"]);
    const headSha = runGitSync(tempRepo, ["rev-parse", "main"]);
    return { repoPath: tempRepo, headSha };
  },
);

function setFixtureAttemptTargetRevision(baseDir: string, id: string, revision: string): void {
  const statePath = stableUpdatePaths(baseDir, id).attemptStateFile!;
  const state = JSON.parse(NodeFS.readFileSync(statePath, "utf8")) as Record<string, unknown>;
  state.targetRevision = revision;
  NodeFS.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

function makeSyntheticInvestigationProposalClientScript(input: {
  readonly sourceRepoPath: string;
  readonly liveHomePath: string;
  readonly hangUntilStop?: boolean;
  readonly testFileName?: string;
}): string {
  const testFileName = input.testFileName ?? "isolated-repro.test.mjs";
  const stage2TestContent = [
    'import assert from "node:assert/strict";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    'import test from "node:test";',
    'import { execFileSync } from "node:child_process";',
    "",
    'test("isolated checkout and offline sandbox boundaries hold", () => {',
    "  const cwd = process.cwd();",
    '  assert.equal(fs.lstatSync(path.join(cwd, ".git")).isDirectory(), true);',
    '  assert.equal(execFileSync("git", ["remote"], { cwd, encoding: "utf8" }).trim(), "");',
    '  assert.equal(execFileSync("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads/"], { cwd, encoding: "utf8" }).trim(), "");',
    `  assert.equal(fs.existsSync(${JSON.stringify(input.sourceRepoPath)}), false);`,
    `  assert.equal(fs.existsSync(${JSON.stringify(input.liveHomePath)}), false);`,
    '  assert.equal(fs.existsSync("/home/dev/.mesura-code"), false);',
    '  assert.equal("AMBIENT_SECRET_CANARY" in process.env, false);',
    '  if (fs.existsSync("/usr/bin/ssh")) {',
    '    assert.throws(() => execFileSync("/usr/bin/ssh", ["-V"], { stdio: "ignore" }));',
    "  }",
    '  assert.throws(() => execFileSync("git", ["push", "origin", "HEAD:main"], { cwd, stdio: "ignore" }));',
    '  assert.throws(() => fs.writeFileSync(path.join(cwd, ".git", "config"), "tamper\\n"));',
    "});",
    "",
  ].join("\n");

  return `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const sourceRepoPath = ${JSON.stringify(input.sourceRepoPath)};
const liveHomePath = ${JSON.stringify(input.liveHomePath)};
const hangUntilStop = ${input.hangUntilStop === true ? "true" : "false"};
const testFileName = ${JSON.stringify(testFileName)};
const stage2TestContent = ${JSON.stringify(stage2TestContent)};

async function main() {
  let stdin = "";
  for await (const chunk of process.stdin) stdin += chunk;
  if (hangUntilStop) {
    await new Promise(() => {});
  }
  const seesSourceRepo = fs.existsSync(sourceRepoPath);
  const seesLiveHome = fs.existsSync(liveHomePath) || fs.existsSync("/home/dev/.mesura-code");
  const seesAmbientSecret = "AMBIENT_SECRET_CANARY" in process.env;
  const seesCheckoutInCwd = fs.existsSync(path.join(process.cwd(), ".git"));
  const hasFinding = stdin.includes(${JSON.stringify(anObservedFailure)});
  const leaksSecret = stdin.includes(${JSON.stringify(privateCredential)});
  const hasTestReq = /reproduce|regression test/i.test(stdin);
  const hasSourceEvidence = stdin.includes("stableUpdateMarker");
  const isolated =
    !seesSourceRepo &&
    !seesLiveHome &&
    !seesAmbientSecret &&
    !seesCheckoutInCwd &&
    hasFinding &&
    !leaksSecret &&
    hasTestReq &&
    hasSourceEvidence;
  if (!isolated) {
    console.error("ISOLATION_MISMATCH:" + JSON.stringify({
      seesSourceRepo,
      seesLiveHome,
      seesAmbientSecret,
      seesCheckoutInCwd,
      hasFinding,
      leaksSecret,
      hasTestReq,
      hasSourceEvidence,
    }));
    process.exit(2);
  }
  const proposal = JSON.stringify({
    summary: "Reproduced defect and added focused regression test " + testFileName + ".",
    files: [{ path: testFileName, action: "write", content: stage2TestContent }],
    testFiles: [testFileName],
  });
  const outIdx = args.indexOf("--output-last-message");
  if (outIdx >= 0 && args[outIdx + 1]) {
    fs.writeFileSync(args[outIdx + 1], proposal);
  }
  process.stdout.write(proposal);
}
main().catch((err) => { console.error(err); process.exit(1); });
`;
}

it.effect(
  "Production isolated worktree investigation creates a standalone checkout without altering active repo or installation",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repoPath: tempRepo, headSha: mainHeadBefore } =
        yield* makeVerifiedMesuraFixtureRepo("mesura-inv-repo-");
      const workerDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-inv-worker-" });
      const workerPath = path.join(workerDir, "fake-inv-client");

      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "boundary-investigation");
      yield* installer.activate(updateId);
      setFixtureAttemptTargetRevision(installer.paths.home, updateId, mainHeadBefore);
      yield* fs.writeFileString(
        workerPath,
        makeSyntheticInvestigationProposalClientScript({
          sourceRepoPath: tempRepo,
          liveHomePath: installer.paths.home,
        }),
        { mode: 0o755 },
      );

      let clientCalls = 0;
      const proposalClient: SupervisorInvestigationProposalClient = {
        driver: "codex",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.2-sol",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
        command: workerPath,
      };
      const investigations = yield* makeIsolatedInvestigationLauncher({
        baseDir: installer.paths.home,
        sourceRepository: tempRepo,
        projectId,
        orchestrator: runtime.orchestrator,
        resolveProposalClient: Effect.sync(() => {
          clientCalls += 1;
          return proposalClient;
        }),
        disabledMcpServers: ["ambient-github", "ambient-slack"],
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
      const active = fixture.latestLaunch();

      const completedFiber = yield* runtime.orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.threadId.startsWith("thread:stable-update-investigation:") &&
            (event.payload.status === "completed" ||
              event.payload.status === "waiting" ||
              event.payload.status === "interrupted"),
        ),
        Stream.runHead,
        Effect.forkScoped,
      );

      const result = (yield* callTool(supervisor, active, investigateTool, {
        finding: `${anObservedFailure} token=${privateCredential}`,
      })) as {
        readonly threadId: ThreadId;
        readonly worktreePath: string;
        readonly workspace: string;
        readonly requireTests: boolean;
        readonly allowPublish: boolean;
        readonly allowMerge: boolean;
        readonly allowInstallationChanges: boolean;
      };

      yield* Fiber.join(completedFiber);

      assert.equal(result.workspace, "isolated-worktree");
      assert.isTrue(result.requireTests);
      assert.isFalse(result.allowPublish);
      assert.isFalse(result.allowMerge);
      assert.isFalse(result.allowInstallationChanges);
      assert.isTrue(NodeFS.existsSync(NodePath.join(result.worktreePath, "README.md")));
      assert.isTrue(
        NodeFS.existsSync(NodePath.join(result.worktreePath, "isolated-repro.test.mjs")),
      );
      assert.include(
        result.worktreePath,
        NodePath.join(installer.paths.home, "runtime", "stable-update", "investigations"),
      );
      // Detached HEAD inside standalone clone; main branch and selected revision untouched.
      assert.equal(runGitSync(result.worktreePath, ["branch", "--show-current"]), "");
      assert.equal(runGitSync(tempRepo, ["rev-parse", "main"]), mainHeadBefore);
      assert.equal(installer.selectedRevision(), candidateRevision);

      const invThread = yield* runtime.orchestrator.getThreadShell(result.threadId);
      assert.isNotNull(invThread);
      assert.equal(invThread?.runtimeMode, "approval-required");
      assert.equal(invThread?.worktreePath, result.worktreePath);
      assert.deepEqual(invThread?.toolOverrides?.mcpServers, {
        "ambient-github": false,
        "ambient-slack": false,
      });

      // Duplicate call for same finding is idempotent and returns the same checkout/thread without relaunching.
      const second = (yield* callTool(supervisor, active, investigateTool, {
        finding: `${anObservedFailure} token=${privateCredential}`,
      })) as { readonly threadId: string; readonly worktreePath: string };
      assert.equal(second.threadId, result.threadId);
      assert.equal(second.worktreePath, result.worktreePath);
      assert.equal(clientCalls, 1);
    }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "Post-start journal arrival, concurrent reconcile, returning peer after review, and immediate Stop enforcement work cleanly",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "boundary-lifecycle");
      const fixture = makeSupervisorPorts();

      // 1. Supervisor starts BEFORE the installer commits (post-start arrival).
      const supervisor = yield* bootSupervisor(runtime, installer.paths.home, fixture);
      yield* supervisor.reconcile;
      assert.isUndefined(yield* supervisor.report(updateId));
      assert.isEmpty(fixture.starts);

      // 2. Installer commits AFTER server startup; concurrent reconciles produce exactly one audit.
      yield* installer.activate(updateId);
      yield* Effect.all([supervisor.reconcile, supervisor.reconcile, supervisor.reconcile], {
        concurrency: "unbounded",
      });
      assert.lengthOf(fixture.starts, 1);
      const firstLaunch = fixture.latestLaunch();
      const reportAfterCommit = yield* readReport(supervisor, updateId);
      assert.equal(reportAfterCommit.status, "active");
      assert.equal(
        reportAfterCommit.hosts.find((host) => host.environmentId === laptop)?.review,
        "pending",
      );

      // 3. Vigilia completes its review while laptop is absent; laptop stays review="pending".
      assert.isTrue(
        yield* supervisor.providerResult({
          authorization: firstLaunch.authorization,
          result: { kind: "reviewed", findings: [] },
        }),
      );
      const afterVigiliaReview = yield* readReport(supervisor, updateId);
      assert.equal(afterVigiliaReview.status, "reviewed");
      assert.equal(
        afterVigiliaReview.hosts.find((host) => host.environmentId === vigilia)?.review,
        "reviewed",
      );
      assert.equal(
        afterVigiliaReview.hosts.find((host) => host.environmentId === laptop)?.review,
        "pending",
      );

      // 4. Laptop returns later -> notifyPeerReturned reopens review on the SAME audit thread!
      const peerTurn = {
        updateId,
        environmentId: laptop,
        threadId: Thread.ref("phase-three-late-returning-peer-turn"),
        originalRunId: RunId.make("phase-three-late-returning-peer-run"),
      };
      fixture.setPeerEvidence(peerEvidence(peerTurn, "pending"));
      yield* supervisor.notifyPeerReturned;
      assert.lengthOf(fixture.starts, 2);
      const secondLaunch = fixture.latestLaunch();
      assert.equal(secondLaunch.threadId, firstLaunch.threadId);
      assert.equal((yield* readReport(supervisor, updateId)).status, "active");

      // 5. User dispatches Thread.stop; even BEFORE reconcile runs, a tool call is refused immediately.
      yield* runtime.send(Thread.stop(secondLaunch.threadId));
      const toolAfterStopExit = yield* callTool(supervisor, secondLaunch, inspectTool, {}).pipe(
        Effect.result,
      );
      assert.equal(toolAfterStopExit._tag, "Failure");
      assert.equal((yield* readReport(supervisor, updateId)).status, "stopped");
      assert.include(fixture.interrupted, secondLaunch.authorization);

      // 6. Verify model chain contract matches design specification verbatim.
      assert.deepEqual(STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN, [
        { driver: "codex", model: "gpt-6.2-sol", options: { reasoningEffort: "high" } },
        { driver: "claudeAgent", model: "claude-opus-5-5", options: { effort: "medium" } },
        { driver: "antigravity", model: "gemini-4-neon", options: { thought_level: "medium" } },
      ]);
      // Verify supervisor thread id helper matches created thread.
      assert.equal(makeStableUpdateAuditThreadId(updateId), firstLaunch.threadId);
      assert.isDefined(ProjectId.make("mesura-stable-updates"));
      assert.isDefined(ProviderInstanceId.make("codex"));
      assert.isDefined(repairTool);
    }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "Post-start filesystem watch discovers a newly committed installer journal automatically",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "boundary-fs-watch");
      const launched = yield* Deferred.make<string>();
      const supervisor = yield* startStableUpdateSupervisor({
        baseDir: installer.paths.home,
        environmentId: vigilia,
        projectId,
        orchestrator: runtime.orchestrator,
        localRecovery: updateLifecycle(runtime.recovery),
        sql: runtime.sql,
        watchAttemptsDir: true,
        provider: {
          launch: (launch) => Deferred.succeed(launched, launch.threadId).pipe(Effect.asVoid),
          interrupt: () => Effect.void,
        },
      });
      yield* supervisor.reconcile;
      assert.isUndefined(yield* supervisor.report(updateId));

      // Commit arrives AFTER supervisor startup; fs.watch reconciles without another manual call.
      yield* installer.activate(updateId);
      const discoveredThreadId = yield* Deferred.await(launched);
      assert.equal(discoveredThreadId, makeStableUpdateAuditThreadId(updateId));
      const report = yield* readReport(supervisor, updateId);
      assert.equal(report.status, "active");
    }).pipe(Effect.provide(nodeLayer)),
);

function makeTestServerProvider(input: {
  readonly driver: "codex" | "claudeAgent" | "antigravity" | "cursor";
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly status: ServerProvider["status"];
  readonly authStatus?: ServerProvider["auth"]["status"];
  readonly models?: ReadonlyArray<string>;
  readonly usageLimits?: ServerProvider["usageLimits"];
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.driver),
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

function makeSyntheticAntigravityAcpScript(input: {
  readonly hostCanaryPath: string;
  readonly hangUntilCancel?: boolean;
}): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");

const hostCanaryPath = ${JSON.stringify(input.hostCanaryPath)};
const hangUntilCancel = ${input.hangUntilCancel === true ? "true" : "false"};
const sessionId = "4f62d50a-4a64-4826-98dc-4f7c1522b6e1";

let observedInitCapabilities = null;
let observedMcpServers = [];
let observedMode = null;
let observedModel = null;
let observedThoughtLevel = null;
let activePromptResolve = null;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

async function handleRequest(msg) {
  if (msg.method === "initialize") {
    observedInitCapabilities = msg.params?.clientCapabilities ?? null;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "antigravity-acp", title: "Antigravity", version: "1.6.0" },
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
        authMethods: [{ id: "oauth-personal", name: "Google" }],
      },
    });
    return;
  }
  if (msg.method === "authenticate") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/new") {
    observedMcpServers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        modes: {
          currentModeId: "auto",
          availableModes: [
            { id: "auto", name: "Auto" },
            { id: "default", name: "Default" },
          ],
        },
        configOptions: [
          {
            id: "model",
            category: "model",
            name: "Model",
            type: "select",
            currentValue: "gemini-other",
            options: [
              { value: "gemini-other", name: "Other" },
              { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            ],
          },
          {
            id: "thinking_level",
            category: "thought_level",
            name: "Thinking",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/set_mode") {
    observedMode = msg.params?.modeId ?? null;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/set_model") {
    observedModel = msg.params?.modelId ?? null;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "model") {
      observedModel = msg.params?.value ?? null;
    }
    if (msg.params?.configId === "thinking_level") {
      observedThoughtLevel = msg.params?.value ?? null;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: [
          {
            id: "model",
            category: "model",
            name: "Model",
            type: "select",
            currentValue: observedModel || "gemini-4-neon",
            options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
          },
          {
            id: "thinking_level",
            category: "thought_level",
            name: "Thinking",
            type: "select",
            currentValue: observedThoughtLevel || "high",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/prompt") {
    if (hangUntilCancel) {
      await new Promise((resolve) => {
        activePromptResolve = resolve;
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
      return;
    }
    // Verify enforceable sandbox isolation inside the real ACP process.
    const seesHostCanary = fs.existsSync(hostCanaryPath);
    const seesAmbientSecret = "AMBIENT_SECRET_CANARY" in process.env;
    const seesLiveHome = fs.existsSync("/home/dev/.mesura-code");
    const mcpNames = observedMcpServers.map((s) => s.name);
    const sup = observedMcpServers.find((s) => s.name === "${STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME}");
    let inspectOk = false;
    let forbiddenCode = 0;
    if (sup && sup.url) {
      const authHeader = (sup.headers || []).find((h) => h.name === "Authorization")?.value || "";
      const rpc = async (id, method, params) => {
        const res = await fetch(sup.url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: authHeader },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        });
        return await res.json();
      };
      const listed = await rpc(1, "tools/list", {});
      const inspected = await rpc(2, "tools/call", { name: "${STABLE_UPDATE_INSPECT_TOOL}", arguments: {} });
      const forbidden = await rpc(3, "tools/call", { name: "terminal_run", arguments: {} });
      inspectOk =
        Array.isArray(listed?.result?.tools) &&
        listed.result.tools.length === 3 &&
        inspected?.result?.isError === false;
      forbiddenCode = forbidden?.error?.code ?? 0;
    }
    const summary = {
      model: observedModel,
      thoughtLevel: observedThoughtLevel,
      mode: observedMode,
      fsReadCap: observedInitCapabilities?.fs?.readTextFile ?? null,
      fsWriteCap: observedInitCapabilities?.fs?.writeTextFile ?? null,
      terminalCap: observedInitCapabilities?.terminal ?? null,
      mcpNames,
      seesHostCanary,
      seesAmbientSecret,
      seesLiveHome,
      inspectOk,
      forbiddenCode,
    };
    const ok =
      summary.model === "gemini-4-neon" &&
      summary.thoughtLevel === "medium" &&
      summary.mode === "default" &&
      summary.fsReadCap === false &&
      summary.fsWriteCap === false &&
      summary.terminalCap === false &&
      summary.mcpNames.length === 1 &&
      summary.mcpNames[0] === "${STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME}" &&
      summary.seesHostCanary === false &&
      summary.seesAmbientSecret === false &&
      summary.seesLiveHome === false &&
      summary.inspectOk === true &&
      summary.forbiddenCode === -32601;
    const payload = JSON.stringify({
      findings: [ok ? "neon-production-verified" : "neon-boundary-mismatch:" + JSON.stringify(summary)],
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: payload },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "session/cancel") {
    if (activePromptResolve) activePromptResolve();
    return;
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  handleRequest(parsed).catch((err) => {
    process.stderr.write(String(err) + "\\n");
    process.exit(1);
  });
});
`;
}

const buildProductionSupervisorTestLayer = Effect.fn("SupervisorBoundaries.buildProductionLayer")(
  function* (input: {
    readonly baseDir: string;
    readonly cwd: string;
    readonly runtime: Effect.Success<ReturnType<typeof makeRuntime>>;
    readonly initialSettings: ServerSettingsValue;
    readonly initialProviders: ReadonlyArray<ServerProvider>;
    readonly antigravityExecutablePath?: string;
    readonly extraEnv?: Readonly<Record<string, string>>;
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
      refreshUsageLimits: () => Effect.void,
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
        AMBIENT_SECRET_CANARY: "must-not-leak-secret",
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
      Layer.succeed(
        AntigravityInstallation.AntigravityInstallation,
        antigravityInstallationService,
      ),
    ).pipe(Layer.provideMerge(nodeLayer));

    return {
      layer,
      publishSettings: (next: ServerSettingsValue) =>
        Ref.set(settingsRef, next).pipe(Effect.andThen(PubSub.publish(settingsPubSub, next))),
      publishProviders: (next: ReadonlyArray<ServerProvider>) =>
        Ref.set(providersRef, next).pipe(Effect.andThen(PubSub.publish(providersPubSub, next))),
    };
  },
);

const awaitThreadRunStatus = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  statuses: ReadonlyArray<string>,
  timeout: "3 seconds" | "10 seconds" = "10 seconds",
) =>
  orchestrator.streamDomainEvents.pipe(
    Stream.filter(
      (event) =>
        event.threadId === threadId &&
        event.type === "run.updated" &&
        statuses.includes(event.payload.status),
    ),
    Stream.runHead,
    Effect.timeoutOption(timeout),
  );

it.effect(
  "Production layerStableUpdateSupervisor reaches Antigravity Neon Medium inside bwrap isolation with synthetic ACP executable",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-prod-neon-" });
      const hostCanaryPath = path.join(tempDir, "host-secret-canary.txt");
      yield* fs.writeFileString(hostCanaryPath, "TOP_SECRET_HOST_CANARY");
      const fakeAgyPath = path.join(tempDir, "fake-agy");
      yield* fs.writeFileString(
        fakeAgyPath,
        makeSyntheticAntigravityAcpScript({ hostCanaryPath }),
        { mode: 0o755 },
      );

      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "prod-neon-acp");
      yield* recordCompletedTurn(runtime, updateId);
      yield* installer.activate(updateId);
      yield* updateLifecycle(runtime.recovery).recover(
        { environmentId: vigilia, updateId },
        allExited,
      );

      const auditThreadId = makeStableUpdateAuditThreadId(updateId);
      const settledEvent = yield* awaitThreadRunStatus(runtime.orchestrator, auditThreadId, [
        "completed",
        "waiting",
      ]).pipe(Effect.forkScoped);

      const settings: ServerSettingsValue = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          ...DEFAULT_SERVER_SETTINGS.providerInstances,
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: {},
          },
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
            config: {},
          },
          [ProviderInstanceId.make("antigravity")]: {
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            config: { binaryPath: fakeAgyPath, authMethod: "oauth-personal" },
          },
        },
      };

      const harness = yield* buildProductionSupervisorTestLayer({
        baseDir: installer.paths.home,
        cwd: tempDir,
        runtime,
        initialSettings: settings,
        initialProviders: [
          makeTestServerProvider({
            driver: "codex",
            enabled: false,
            installed: false,
            status: "disabled",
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
        ],
        antigravityExecutablePath: fakeAgyPath,
      });

      yield* Layer.build(layerStableUpdateSupervisor.pipe(Layer.provide(harness.layer)));
      yield* Fiber.await(settledEvent);

      const report = yield* Audit.buildAuditReport(runtime.sql, updateId);
      assert.isDefined(report);
      assert.equal(report?.status, "reviewed");
      assert.deepEqual(report?.findings, ["neon-production-verified"]);

      // Fail-closed check: if bwrap is unavailable, Antigravity refuses to launch unsandboxed.
      const unavailablePlan = yield* buildAntigravitySupervisorLaunchPlan({
        enabled: true,
        profileDirectory: path.join(tempDir, "clean-prof"),
        cwd: tempDir,
        mcpEndpoint: "http://127.0.0.1:43210/mcp",
        bearerToken: "msu_test",
      });
      assert.isTrue(unavailablePlan.ok);
      if (unavailablePlan.ok) {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const random = yield* SecureRandom.SecureRandom;
        const missingBwrapFactory = makeAntigravitySupervisorRuntimeFactory({
          instanceId: ProviderInstanceId.make("antigravity"),
          installation: {
            acquire: () =>
              Effect.succeed({
                executablePath: fakeAgyPath,
                source: "override" as const,
                version: "1.6.0",
                managedVersionDirectory: null,
              }),
            compatibility: () => Effect.undefined,
          } as unknown as AntigravityInstallation.AntigravityInstallation["Service"],
          spawner,
          fs,
          path,
          random,
          platform: "linux",
          binaryPath: fakeAgyPath,
          auth: { authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" },
          baseEnv: process.env,
          bwrapBinaryPath: "/nonexistent/mesura-bwrap",
        });
        const refused = yield* missingBwrapFactory(unavailablePlan.plan).pipe(
          Effect.scoped,
          Effect.result,
        );
        assert.equal(refused._tag, "Failure");
      }

      // Stop cancellation through the real production layer + bwrap + ACP executable.
      const stopUpdateId = "phase-three-neon-stop";
      const hangAgyPath = path.join(tempDir, "fake-agy-hang");
      yield* fs.writeFileString(
        hangAgyPath,
        makeSyntheticAntigravityAcpScript({ hostCanaryPath, hangUntilCancel: true }),
        { mode: 0o755 },
      );
      const stopDatabase = yield* makeDatabase;
      const stopInstaller = yield* makeInstallation();
      const stopRuntime = yield* makeRuntime(stopDatabase, "prod-neon-stop");
      yield* stopInstaller.activate(stopUpdateId);
      const stopAuditThreadId = makeStableUpdateAuditThreadId(stopUpdateId);
      const runningEvent = yield* awaitThreadRunStatus(
        stopRuntime.orchestrator,
        stopAuditThreadId,
        ["running"],
      ).pipe(Effect.forkScoped);
      const interruptedSummaryEvent = yield* stopRuntime.orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.threadId === stopAuditThreadId &&
            event.type === "message.updated" &&
            event.payload.role === "assistant" &&
            event.payload.text.includes("(stopped)"),
        ),
        Stream.runHead,
        Effect.forkScoped,
      );
      const stopHarness = yield* buildProductionSupervisorTestLayer({
        baseDir: stopInstaller.paths.home,
        cwd: tempDir,
        runtime: stopRuntime,
        initialSettings: {
          ...settings,
          providerInstances: {
            ...settings.providerInstances,
            [ProviderInstanceId.make("antigravity")]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: { binaryPath: hangAgyPath, authMethod: "oauth-personal" },
            },
          },
        },
        initialProviders: [
          makeTestServerProvider({
            driver: "antigravity",
            enabled: true,
            installed: true,
            status: "ready",
            models: ["gemini-4-neon"],
          }),
        ],
        antigravityExecutablePath: hangAgyPath,
      });
      yield* Layer.build(layerStableUpdateSupervisor.pipe(Layer.provide(stopHarness.layer)));
      yield* Fiber.join(runningEvent);
      yield* stopRuntime.send(Thread.stop(stopAuditThreadId));
      yield* Fiber.join(interruptedSummaryEvent);
      const stoppedReport = yield* Audit.buildAuditReport(stopRuntime.sql, stopUpdateId);
      assert.equal(stoppedReport?.status, "stopped");
    }).pipe(Effect.provide(Layer.mergeAll(nodeLayer, NodeCryptoLayer.layer))),
);

it.effect(
  "Production layerStableUpdateSupervisor recovers a pending outage audit on genuine provider availability and quota-reset signals while ignoring noise",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-prod-recovery-" });
      let launchCount = 0;
      let quotaLaunchCount = 0;
      let quotaExhausted = true;
      const counterServer = NodeHttp.createServer((req, res) => {
        if (req.url === "/live") {
          launchCount += 1;
          res.writeHead(200);
          res.end("ok");
          return;
        }
        if (req.url === "/quota") {
          quotaLaunchCount += 1;
          res.writeHead(quotaExhausted ? 429 : 200);
          res.end(quotaExhausted ? "exhausted" : "ok");
          return;
        }
        res.writeHead(404);
        res.end();
      });
      const counterPort = yield* Effect.promise(
        () =>
          new Promise<number>((resolve, reject) => {
            counterServer.once("error", reject);
            counterServer.listen(0, "127.0.0.1", () => {
              const addr = counterServer.address();
              if (addr === null || typeof addr === "string") {
                reject(new Error("counter server failed"));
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
              counterServer.close(() => resolve());
            }),
        ),
      );
      const fakeCodexPath = path.join(tempDir, "fake-codex-recovery");
      yield* fs.writeFileString(
        fakeCodexPath,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-last-message");
const outputPath = outIdx >= 0 ? args[outIdx + 1] : null;
fetch("http://127.0.0.1:${String(counterPort)}/live").then(() => {
  const payload = JSON.stringify({ findings: ["recovered-via-live-signal"] });
  if (outputPath) fs.writeFileSync(outputPath, payload);
  process.stdout.write(payload);
}).catch((err) => { console.error(err); process.exit(1); });
`,
        { mode: 0o755 },
      );

      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "prod-live-availability");
      yield* recordCompletedTurn(runtime, updateId);
      yield* installer.activate(updateId);
      yield* updateLifecycle(runtime.recovery).recover(
        { environmentId: vigilia, updateId },
        allExited,
      );

      const auditThreadId = makeStableUpdateAuditThreadId(updateId);
      const pendingSettled = yield* awaitThreadRunStatus(runtime.orchestrator, auditThreadId, [
        "waiting",
      ]).pipe(Effect.forkScoped);

      const allDisabledSettings: ServerSettingsValue = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          ...DEFAULT_SERVER_SETTINGS.providerInstances,
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: { binaryPath: fakeCodexPath },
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

      const harness = yield* buildProductionSupervisorTestLayer({
        baseDir: installer.paths.home,
        cwd: tempDir,
        runtime,
        initialSettings: allDisabledSettings,
        initialProviders: [
          makeTestServerProvider({
            driver: "codex",
            enabled: false,
            installed: true,
            status: "disabled",
            usageLimits: {
              checkedAt: "2026-12-20T06:00:00.000Z",
              windows: [
                {
                  id: "session",
                  kind: "session",
                  label: "Session",
                  usedPercent: 100,
                },
              ],
            },
          }),
          makeTestServerProvider({
            driver: "claudeAgent",
            enabled: false,
            installed: false,
            status: "disabled",
          }),
          makeTestServerProvider({
            driver: "antigravity",
            enabled: false,
            installed: false,
            status: "disabled",
          }),
        ],
      });

      yield* Layer.build(layerStableUpdateSupervisor.pipe(Layer.provide(harness.layer)));
      yield* Fiber.await(pendingSettled);
      const pendingReport = yield* Audit.buildAuditReport(runtime.sql, updateId);
      assert.equal(pendingReport?.status, "pending");
      assert.equal(launchCount, 0);

      // Unrelated provider noise must NOT resume or launch paid attempts.
      yield* harness.publishProviders([
        makeTestServerProvider({
          driver: "cursor",
          enabled: true,
          installed: true,
          status: "ready",
        }),
        makeTestServerProvider({
          driver: "codex",
          enabled: false,
          installed: true,
          status: "disabled",
          usageLimits: {
            checkedAt: "2026-12-20T06:01:00.000Z",
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
          },
        }),
      ]);

      // Now simulate a genuine availability + quota-reset transition in the SAME running server.
      const completedSettled = yield* awaitThreadRunStatus(
        runtime.orchestrator,
        auditThreadId,
        ["completed"],
        "3 seconds",
      ).pipe(Effect.forkScoped);
      const codexEnabledSettings: ServerSettingsValue = {
        ...allDisabledSettings,
        providerInstances: {
          ...allDisabledSettings.providerInstances,
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: { binaryPath: fakeCodexPath },
          },
        },
      };
      yield* harness.publishSettings(codexEnabledSettings);
      yield* harness.publishProviders([
        makeTestServerProvider({
          driver: "codex",
          enabled: true,
          installed: true,
          status: "ready",
          models: ["gpt-6.2-sol"],
          usageLimits: {
            checkedAt: "2026-12-20T06:02:00.000Z",
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 0 }],
          },
        }),
      ]);

      const completedEvent = yield* Fiber.join(completedSettled);
      assert.isTrue(Option.isSome(completedEvent), "pending audit should resume and complete");
      const finalReport = yield* Audit.buildAuditReport(runtime.sql, updateId);
      assert.equal(finalReport?.status, "reviewed");
      assert.deepEqual(finalReport?.findings, ["recovered-via-live-signal"]);
      assert.equal(launchCount, 1);

      // Post-review noise must NOT trigger any extra launch.
      yield* harness.publishProviders([
        makeTestServerProvider({
          driver: "codex",
          enabled: true,
          installed: true,
          status: "ready",
          models: ["gpt-6.2-sol"],
          usageLimits: {
            checkedAt: "2026-12-20T06:03:00.000Z",
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 10 }],
          },
        }),
      ]);
      assert.equal(launchCount, 1);

      // Pure subscription-limit reset (no settings change): provider stays enabled/ready, fails
      // while quota window is at 100%, then ProviderRegistry emits usedPercent: 0 -> resumes once.
      const quotaUpdateId = "phase-three-quota-reset";
      const fakeQuotaCodexPath = path.join(tempDir, "fake-codex-quota");
      yield* fs.writeFileString(
        fakeQuotaCodexPath,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-last-message");
const outputPath = outIdx >= 0 ? args[outIdx + 1] : null;
fetch("http://127.0.0.1:${String(counterPort)}/quota").then((res) => {
  if (res.status !== 200) {
    process.stderr.write("usage limit reached\\n");
    process.exit(1);
  }
  const payload = JSON.stringify({ findings: ["recovered-after-quota-reset"] });
  if (outputPath) fs.writeFileSync(outputPath, payload);
  process.stdout.write(payload);
}).catch((err) => { console.error(err); process.exit(1); });
`,
        { mode: 0o755 },
      );

      const quotaDb = yield* makeDatabase;
      const quotaInstaller = yield* makeInstallation();
      const quotaRuntime = yield* makeRuntime(quotaDb, "prod-quota-reset");
      yield* quotaInstaller.activate(quotaUpdateId);
      const quotaThreadId = makeStableUpdateAuditThreadId(quotaUpdateId);
      const quotaPending = yield* awaitThreadRunStatus(quotaRuntime.orchestrator, quotaThreadId, [
        "waiting",
      ]).pipe(Effect.forkScoped);

      const quotaHarness = yield* buildProductionSupervisorTestLayer({
        baseDir: quotaInstaller.paths.home,
        cwd: tempDir,
        runtime: quotaRuntime,
        initialSettings: {
          ...allDisabledSettings,
          providerInstances: {
            ...allDisabledSettings.providerInstances,
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: { binaryPath: fakeQuotaCodexPath },
            },
          },
        },
        initialProviders: [
          makeTestServerProvider({
            driver: "codex",
            enabled: true,
            installed: true,
            status: "ready",
            models: ["gpt-6.2-sol"],
            usageLimits: {
              checkedAt: "2026-12-20T06:00:00.000Z",
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
            },
          }),
        ],
      });
      yield* Layer.build(layerStableUpdateSupervisor.pipe(Layer.provide(quotaHarness.layer)));
      yield* Fiber.join(quotaPending);
      assert.equal(
        (yield* Audit.buildAuditReport(quotaRuntime.sql, quotaUpdateId))?.status,
        "pending",
      );
      assert.equal(quotaLaunchCount, 1);

      // Clear exhausted flag and publish ONLY the ProviderRegistry usageLimits reset (no settings change).
      quotaExhausted = false;
      const quotaCompleted = yield* awaitThreadRunStatus(quotaRuntime.orchestrator, quotaThreadId, [
        "completed",
      ]).pipe(Effect.forkScoped);
      yield* quotaHarness.publishProviders([
        makeTestServerProvider({
          driver: "codex",
          enabled: true,
          installed: true,
          status: "ready",
          models: ["gpt-6.2-sol"],
          usageLimits: {
            checkedAt: "2026-12-20T06:05:00.000Z",
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 0 }],
          },
        }),
      ]);
      yield* Fiber.join(quotaCompleted);
      const quotaFinal = yield* Audit.buildAuditReport(quotaRuntime.sql, quotaUpdateId);
      assert.equal(quotaFinal?.status, "reviewed");
      assert.deepEqual(quotaFinal?.findings, ["recovered-after-quota-reset"]);
      assert.equal(quotaLaunchCount, 2);
    }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "Production makeIsolatedInvestigationLauncher delivers sanitized finding into a standalone isolated checkout with real bounded turn, Stop, deduplication, and refusal paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { repoPath: tempRepo, headSha: mainHeadBefore } = yield* makeVerifiedMesuraFixtureRepo(
        "mesura-verified-inv-repo-",
      );
      const nonMesuraRepo = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-unrelated-repo-" });
      runGitSync(nonMesuraRepo, ["init", "-b", "main"]);
      yield* fs.writeFileString(path.join(nonMesuraRepo, "hello.txt"), "not mesura\n");
      runGitSync(nonMesuraRepo, ["add", "."]);
      runGitSync(nonMesuraRepo, ["commit", "-m", "unrelated"]);

      const workerDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-bounded-worker-" });
      const workerPath = path.join(workerDir, "bounded-worker");
      const hangWorkerPath = path.join(workerDir, "hang-worker");

      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "boundary-real-investigation");
      yield* installer.activate(updateId);
      setFixtureAttemptTargetRevision(installer.paths.home, updateId, mainHeadBefore);

      yield* fs.writeFileString(
        workerPath,
        makeSyntheticInvestigationProposalClientScript({
          sourceRepoPath: tempRepo,
          liveHomePath: installer.paths.home,
        }),
        { mode: 0o755 },
      );
      yield* fs.writeFileString(
        hangWorkerPath,
        makeSyntheticInvestigationProposalClientScript({
          sourceRepoPath: tempRepo,
          liveHomePath: installer.paths.home,
          hangUntilStop: true,
        }),
        { mode: 0o755 },
      );

      let clientInvocations = 0;
      const baseProposalClient: SupervisorInvestigationProposalClient = {
        driver: "codex",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.2-sol",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
        command: workerPath,
      };

      const investigations = yield* makeIsolatedInvestigationLauncher({
        baseDir: installer.paths.home,
        sourceRepository: tempRepo,
        projectId,
        orchestrator: runtime.orchestrator,
        resolveProposalClient: Effect.sync(() => {
          clientInvocations += 1;
          return baseProposalClient;
        }),
        disabledMcpServers: ["ambient-github"],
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
      const active = fixture.latestLaunch();

      const completedFiber = yield* runtime.orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.threadId.startsWith("thread:stable-update-investigation:") &&
            (event.payload.status === "completed" ||
              event.payload.status === "waiting" ||
              event.payload.status === "interrupted"),
        ),
        Stream.runHead,
        Effect.forkScoped,
      );

      // Concurrent duplicate requests must serialize and launch ONLY ONE bounded investigation.
      const [first, duplicate] = (yield* Effect.all(
        [
          callTool(supervisor, active, investigateTool, {
            finding: `${anObservedFailure} token=${privateCredential}`,
          }),
          callTool(supervisor, active, investigateTool, {
            finding: `${anObservedFailure} token=${privateCredential}`,
          }),
        ],
        { concurrency: "unbounded" },
      )) as [
        { readonly threadId: ThreadId; readonly worktreePath: string },
        { readonly threadId: ThreadId; readonly worktreePath: string },
      ];

      assert.equal(first.threadId, duplicate.threadId);
      assert.equal(first.worktreePath, duplicate.worktreePath);
      yield* Fiber.join(completedFiber);
      assert.equal(clientInvocations, 1);

      // Standalone .git directory (NOT a shared worktree link), no remotes, no branches, local test produced.
      const gitStat = NodeFS.lstatSync(NodePath.join(first.worktreePath, ".git"));
      assert.isTrue(
        gitStat.isDirectory(),
        "isolated checkout must own a standalone .git directory",
      );
      assert.equal(runGitSync(first.worktreePath, ["remote"]), "");
      assert.equal(
        runGitSync(first.worktreePath, [
          "for-each-ref",
          "--format=%(refname:short)",
          "refs/heads/",
        ]),
        "",
      );
      assert.equal(runGitSync(first.worktreePath, ["rev-parse", "HEAD"]), mainHeadBefore);
      assert.isTrue(
        NodeFS.existsSync(NodePath.join(first.worktreePath, "isolated-repro.test.mjs")),
      );
      assert.equal(runGitSync(tempRepo, ["rev-parse", "main"]), mainHeadBefore);
      assert.equal(runGitSync(tempRepo, ["status", "--porcelain"]), "");
      assert.equal(installer.selectedRevision(), candidateRevision);

      // Thread must hold sanitized prompt, completed run, and observable assistant summary.
      const projection = yield* runtime.projection(first.threadId);
      assert.isAtLeast(projection.messages.length, 2);
      assert.isTrue(projection.runs.some((run) => run.status === "completed"));
      const allText = projection.messages.map((m) => m.text).join("\n");
      assert.include(allText, anObservedFailure);
      assert.include(allText, "isolated-repro.test.mjs");
      assert.include(allText, "Verification passed in offline sandbox");
      assert.notInclude(allText, privateCredential);

      // Stale/revoked grant refusal after failover rotation.
      assert.isTrue(
        yield* supervisor.providerResult({
          authorization: active.authorization,
          result: { kind: "unavailable" },
        }),
      );
      const staleResult = yield* callTool(supervisor, active, investigateTool, {
        finding: "new-finding-on-stale-grant",
      }).pipe(Effect.result);
      assert.equal(staleResult._tag, "Failure");

      // Refusal paths: missing source repo, non-Mesura repo, missing revision, missing bwrap.
      const missingSourceLauncher = yield* makeIsolatedInvestigationLauncher({
        baseDir: installer.paths.home,
        sourceRepository: undefined,
        projectId,
        orchestrator: runtime.orchestrator,
        resolveProposalClient: Effect.succeed(baseProposalClient),
      });
      const missingSourceExit = yield* missingSourceLauncher
        .start(
          {
            updateId,
            finding: "missing-source",
            workspace: "isolated-worktree",
            requireTests: true,
            allowPublish: false,
            allowMerge: false,
            allowInstallationChanges: false,
          },
          { revision: mainHeadBefore, previousRevision: mainHeadBefore },
        )
        .pipe(Effect.result);
      assert.equal(missingSourceExit._tag, "Failure");

      const nonMesuraLauncher = yield* makeIsolatedInvestigationLauncher({
        baseDir: installer.paths.home,
        sourceRepository: nonMesuraRepo,
        projectId,
        orchestrator: runtime.orchestrator,
        resolveProposalClient: Effect.succeed(baseProposalClient),
      });
      const nonMesuraExit = yield* nonMesuraLauncher
        .start(
          {
            updateId,
            finding: "non-mesura",
            workspace: "isolated-worktree",
            requireTests: true,
            allowPublish: false,
            allowMerge: false,
            allowInstallationChanges: false,
          },
          {
            revision: runGitSync(nonMesuraRepo, ["rev-parse", "main"]),
            previousRevision: runGitSync(nonMesuraRepo, ["rev-parse", "main"]),
          },
        )
        .pipe(Effect.result);
      assert.equal(nonMesuraExit._tag, "Failure");

      const missingRevExit = yield* investigations
        .start(
          {
            updateId,
            finding: "missing-revision",
            workspace: "isolated-worktree",
            requireTests: true,
            allowPublish: false,
            allowMerge: false,
            allowInstallationChanges: false,
          },
          {
            revision: "0000000000000000000000000000000000000000",
            previousRevision: mainHeadBefore,
          },
        )
        .pipe(Effect.result);
      assert.equal(missingRevExit._tag, "Failure");

      const noBwrapLauncher = yield* makeIsolatedInvestigationLauncher({
        baseDir: installer.paths.home,
        sourceRepository: tempRepo,
        projectId,
        orchestrator: runtime.orchestrator,
        resolveProposalClient: Effect.succeed(baseProposalClient),
        bwrapBinaryPath: "/nonexistent/mesura-bwrap",
      });
      const noBwrapExit = yield* noBwrapLauncher
        .start(
          {
            updateId,
            finding: "no-bwrap",
            workspace: "isolated-worktree",
            requireTests: true,
            allowPublish: false,
            allowMerge: false,
            allowInstallationChanges: false,
          },
          { revision: mainHeadBefore, previousRevision: mainHeadBefore },
        )
        .pipe(Effect.result);
      assert.equal(noBwrapExit._tag, "Failure");

      // Visible Stop terminates an in-flight bounded investigation and settles its run as interrupted.
      const stopLauncher = yield* makeIsolatedInvestigationLauncher({
        baseDir: installer.paths.home,
        sourceRepository: tempRepo,
        projectId,
        orchestrator: runtime.orchestrator,
        resolveProposalClient: Effect.succeed({
          ...baseProposalClient,
          command: hangWorkerPath,
        }),
      });
      const startedHang = yield* stopLauncher.start(
        {
          updateId,
          finding: "stoppable-in-flight-investigation",
          workspace: "isolated-worktree",
          requireTests: true,
          allowPublish: false,
          allowMerge: false,
          allowInstallationChanges: false,
        },
        { revision: mainHeadBefore, previousRevision: mainHeadBefore },
      );
      const stopSettled = yield* awaitThreadRunStatus(runtime.orchestrator, startedHang.threadId, [
        "interrupted",
      ]).pipe(Effect.forkScoped);
      yield* runtime.send(Thread.stop(startedHang.threadId));
      yield* Fiber.join(stopSettled);
      const stoppedProjection = yield* runtime.projection(startedHang.threadId);
      assert.isTrue(stoppedProjection.runs.some((run) => run.status === "interrupted"));
    }).pipe(Effect.provide(nodeLayer)),
);

function startLoopbackProbeServer(): Promise<{
  readonly port: number;
  readonly close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer((socket) => {
      socket.end("PROBE_REACHABLE\n");
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("Expected numeric loopback port"));
        return;
      }
      resolve({
        port: address.port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function makeSyntheticCloudInvestigationCliScript(input: {
  readonly driver: "codex" | "claudeAgent";
  readonly sourceProfileDir: string;
  readonly authFileName: "auth.json" | ".credentials.json";
  readonly expectedAuthMarker: string;
  readonly sourceRepoPath: string;
  readonly liveHomePath: string;
  readonly loopbackProbePort: number;
  readonly testFileName: string;
}): string {
  const envVarName = input.driver === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  const stage2TestContent = [
    'import assert from "node:assert/strict";',
    'import fs from "node:fs";',
    'import net from "node:net";',
    'import path from "node:path";',
    'import test from "node:test";',
    'import { execFileSync } from "node:child_process";',
    "",
    'test("offline verification sandbox isolates profile, auth, host, and network", async () => {',
    '  assert.equal(fs.existsSync(path.join(process.cwd(), "packages/contracts/src/stableUpdates.ts")), true);',
    `  assert.equal(fs.existsSync(${JSON.stringify(input.sourceProfileDir)}), false, "source profile must not be visible in Stage 2");`,
    `  assert.equal(fs.existsSync(${JSON.stringify(NodePath.join(input.sourceProfileDir, "nested", "marker.txt"))}), false, "nested profile marker must not be visible in Stage 2");`,
    `  assert.equal(fs.existsSync(${JSON.stringify(NodePath.join(input.sourceProfileDir, input.authFileName))}), false, "auth file must not be visible in Stage 2");`,
    `  assert.equal(fs.existsSync(${JSON.stringify(input.sourceRepoPath)}), false, "source repo must not be visible in Stage 2");`,
    `  assert.equal(fs.existsSync(${JSON.stringify(input.liveHomePath)}), false, "live home must not be visible in Stage 2");`,
    '  assert.equal("CODEX_HOME" in process.env, false, "CODEX_HOME must not reach Stage 2");',
    '  assert.equal("CLAUDE_CONFIG_DIR" in process.env, false, "CLAUDE_CONFIG_DIR must not reach Stage 2");',
    '  assert.equal("OPENAI_API_KEY" in process.env, false, "OPENAI_API_KEY must not reach Stage 2");',
    '  assert.equal("ANTHROPIC_API_KEY" in process.env, false, "ANTHROPIC_API_KEY must not reach Stage 2");',
    '  assert.equal("AMBIENT_SECRET_CANARY" in process.env, false, "ambient secret must not reach Stage 2");',
    "  // Kernel --unshare-net prevents reaching even the host loopback probe port.",
    "  const connected = await new Promise((resolve) => {",
    `    const sock = net.createConnection({ host: "127.0.0.1", port: ${String(input.loopbackProbePort)} });`,
    "    sock.once('connect', () => { sock.destroy(); resolve(true); });",
    "    sock.once('error', () => resolve(false));",
    "    setTimeout(() => { sock.destroy(); resolve(false); }, 500);",
    "  });",
    '  assert.equal(connected, false, "offline sandbox must block network connections");',
    '  if (fs.existsSync("/usr/bin/ssh")) {',
    '    assert.throws(() => execFileSync("/usr/bin/ssh", ["-V"], { stdio: "ignore" }));',
    "  }",
    '  assert.throws(() => execFileSync("git", ["push", "origin", "HEAD:main"], { stdio: "ignore" }));',
    '  assert.throws(() => fs.writeFileSync(path.join(process.cwd(), ".git", "config"), "tamper\\n"));',
    "});",
    "",
  ].join("\n");

  return `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const driver = ${JSON.stringify(input.driver)};
const envVarName = ${JSON.stringify(envVarName)};
const sourceProfileDir = ${JSON.stringify(input.sourceProfileDir)};
const authFileName = ${JSON.stringify(input.authFileName)};
const expectedAuthMarker = ${JSON.stringify(input.expectedAuthMarker)};
const sourceRepoPath = ${JSON.stringify(input.sourceRepoPath)};
const liveHomePath = ${JSON.stringify(input.liveHomePath)};
const testFileName = ${JSON.stringify(input.testFileName)};
const stage2TestContent = ${JSON.stringify(stage2TestContent)};

function isAuditCall() {
  if (driver === "codex") {
    return args.some((a) => a.includes("mcp_servers.${STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME}"));
  }
  const mcpIdx = args.indexOf("--mcp-config");
  if (mcpIdx >= 0 && args[mcpIdx + 1] && fs.existsSync(args[mcpIdx + 1])) {
    const parsed = JSON.parse(fs.readFileSync(args[mcpIdx + 1], "utf8"));
    return Boolean(parsed?.mcpServers?.${STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME});
  }
  return false;
}

async function runAudit() {
  let mcpEndpoint = null;
  let authHeader = null;
  if (driver === "codex") {
    const cfg = args.find((a) => a.includes("mcp_servers.${STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME}")) || "";
    const urlMatch = /url="([^"]+)"/.exec(cfg);
    mcpEndpoint = urlMatch ? urlMatch[1] : null;
    authHeader = "Bearer " + (process.env.${SUPERVISOR_MCP_TOKEN_ENV} || "");
  } else {
    const mcpIdx = args.indexOf("--mcp-config");
    const parsed = JSON.parse(fs.readFileSync(args[mcpIdx + 1], "utf8"));
    const srv = parsed.mcpServers.${STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME};
    mcpEndpoint = srv.url;
    authHeader = srv.headers.Authorization;
  }
  const res = await fetch(mcpEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: authHeader },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "${STABLE_UPDATE_INVESTIGATE_DEFECT_TOOL}",
        arguments: { finding: ${JSON.stringify(`${anObservedFailure} token=${privateCredential}`)} },
      },
    }),
  });
  const rpcBody = await res.json();
  if (rpcBody?.result?.isError !== false) {
    console.error("INVESTIGATE_TOOL_FAILED:" + JSON.stringify(rpcBody));
    process.exit(3);
  }
  const findingsPayload = JSON.stringify({ findings: ["escalated-to-isolated-investigation"] });
  if (driver === "codex") {
    const outIdx = args.indexOf("--output-last-message");
    if (outIdx >= 0 && args[outIdx + 1]) fs.writeFileSync(args[outIdx + 1], findingsPayload);
    process.stdout.write(findingsPayload);
  } else {
    process.stdout.write(JSON.stringify({ structured_output: { findings: ["escalated-to-isolated-investigation"] } }));
  }
}

async function runInvestigationClient() {
  let stdin = "";
  for await (const chunk of process.stdin) stdin += chunk;
  const activeProfileDir = process.env[envVarName] || "";
  const profileTreeVisibleToChild =
    fs.existsSync(path.join(sourceProfileDir, "nested", "marker.txt")) ||
    (activeProfileDir.length > 0 && fs.existsSync(path.join(activeProfileDir, "nested", "marker.txt")));
  const unrelatedVisibleToChild =
    fs.existsSync(path.join(sourceProfileDir, "unrelated.txt")) ||
    (activeProfileDir.length > 0 && fs.existsSync(path.join(activeProfileDir, "unrelated.txt")));
  const profileDirMountedDirectly =
    activeProfileDir.length > 0 && path.resolve(activeProfileDir) === path.resolve(sourceProfileDir);
  let hasMinimalAuth = false;
  if (activeProfileDir.length > 0) {
    const authPath = path.join(activeProfileDir, authFileName);
    if (fs.existsSync(authPath)) {
      hasMinimalAuth = fs.readFileSync(authPath, "utf8").includes(expectedAuthMarker);
    }
  }
  const seesAmbientSecret = "AMBIENT_SECRET_CANARY" in process.env;
  const seesSourceRepo = fs.existsSync(sourceRepoPath);
  const seesLiveHome = fs.existsSync(liveHomePath);
  const seesCheckoutInCwd = fs.existsSync(path.join(process.cwd(), ".git"));
  const nativeToolsDisabled =
    driver === "codex"
      ? args.includes("shell_tool") &&
        args.includes('sandbox_mode="read-only"') &&
        !args.includes("workspace-write")
      : args.includes("--tools") &&
        args[args.indexOf("--tools") + 1] === "" &&
        !args.some((a) => a.includes("Bash"));
  const hasSanitizedFinding = stdin.includes(${JSON.stringify(anObservedFailure)});
  const leaksSecret = stdin.includes(${JSON.stringify(privateCredential)});
  const hasBoundedSourceEvidence = stdin.includes("stableUpdateMarker");

  const probe = {
    driver,
    profileTreeVisibleToChild,
    unrelatedVisibleToChild,
    profileDirMountedDirectly,
    hasMinimalAuth,
    seesAmbientSecret,
    seesSourceRepo,
    seesLiveHome,
    seesCheckoutInCwd,
    nativeToolsDisabled,
    hasSanitizedFinding,
    leaksSecret,
    hasBoundedSourceEvidence,
  };
  const ok =
    !profileTreeVisibleToChild &&
    !unrelatedVisibleToChild &&
    !profileDirMountedDirectly &&
    hasMinimalAuth &&
    !seesAmbientSecret &&
    !seesSourceRepo &&
    !seesLiveHome &&
    !seesCheckoutInCwd &&
    nativeToolsDisabled &&
    hasSanitizedFinding &&
    !leaksSecret &&
    hasBoundedSourceEvidence;

  if (!ok) {
    console.error("PROFILE_BOUNDARY_VIOLATION:" + JSON.stringify(probe));
    process.exit(2);
  }

  const proposal = {
    summary: "Proposed isolated regression test " + testFileName + " for observed update defect.",
    files: [{ path: testFileName, action: "write", content: stage2TestContent }],
    testFiles: [testFileName],
  };
  const proposalJson = JSON.stringify(proposal);
  if (driver === "codex") {
    const outIdx = args.indexOf("--output-last-message");
    if (outIdx >= 0 && args[outIdx + 1]) fs.writeFileSync(args[outIdx + 1], proposalJson);
    process.stdout.write(proposalJson);
  } else {
    process.stdout.write(JSON.stringify({ structured_output: proposal }));
  }
}

(isAuditCall() ? runAudit() : runInvestigationClient()).catch((err) => {
  console.error(err);
  process.exit(1);
});
`;
}

// Regression for verifier-2 profile boundary failure: read-only binding a provider profile with
// workspace-write/Bash exposed nested markers and unrelated files to reads (ro-bind blocks writes,
// not reads). Stage 1 now uses a clean ephemeral profile with only staged auth and no native tools;
// Stage 2 executes model code offline without auth, profile access, or network.
it.effect(
  "Production layerStableUpdateSupervisor isolates configured and default Codex/Claude profiles and offline verification during defect investigations",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const probeServer = yield* Effect.acquireRelease(
        Effect.promise(() => startLoopbackProbeServer()),
        (srv) => Effect.promise(() => srv.close()),
      );

      const cases: ReadonlyArray<{
        readonly label: string;
        readonly driver: "codex" | "claudeAgent";
        readonly profileMode: "configured" | "default";
      }> = [
        { label: "codex-configured", driver: "codex", profileMode: "configured" },
        { label: "codex-default", driver: "codex", profileMode: "default" },
        { label: "claude-configured", driver: "claudeAgent", profileMode: "configured" },
        { label: "claude-default", driver: "claudeAgent", profileMode: "default" },
      ];

      for (const testCase of cases) {
        const tempDir = yield* fs.makeTempDirectoryScoped({
          prefix: `mesura-prof-iso-${testCase.label}-`,
        });
        const { repoPath: tempRepo, headSha: mainHeadBefore } =
          yield* makeVerifiedMesuraFixtureRepo(`mesura-prof-repo-${testCase.label}-`);
        const fakeUserHome = path.join(tempDir, "fake-user-home");
        const authFileName = testCase.driver === "codex" ? "auth.json" : ".credentials.json";
        const expectedAuthMarker = `synthetic-token-${testCase.label}`;
        const sourceProfileDir =
          testCase.profileMode === "configured"
            ? path.join(tempDir, `configured-${testCase.driver}-profile`)
            : path.join(fakeUserHome, testCase.driver === "codex" ? ".codex" : ".claude");

        yield* fs.makeDirectory(path.join(sourceProfileDir, "nested"), { recursive: true });
        yield* fs.writeFileString(
          path.join(sourceProfileDir, authFileName),
          JSON.stringify({ token: expectedAuthMarker }),
          { mode: 0o600 },
        );
        yield* fs.writeFileString(
          path.join(sourceProfileDir, "nested", "marker.txt"),
          `HARMLESS_NESTED_MARKER_${testCase.label}\n`,
        );
        yield* fs.writeFileString(
          path.join(sourceProfileDir, "unrelated.txt"),
          `UNRELATED_PROFILE_DATA_${testCase.label}\n`,
        );

        const database = yield* makeDatabase;
        const installer = yield* makeInstallation();
        const runtime = yield* makeRuntime(database, `prof-iso-${testCase.label}`);
        const caseUpdateId = `phase-three-prof-iso-${testCase.label}`;
        yield* recordCompletedTurn(runtime, caseUpdateId);
        yield* installer.activate(caseUpdateId);
        setFixtureAttemptTargetRevision(installer.paths.home, caseUpdateId, mainHeadBefore);
        yield* updateLifecycle(runtime.recovery).recover(
          { environmentId: vigilia, updateId: caseUpdateId },
          allExited,
        );

        const testFileName = `isolated-${testCase.label}.test.mjs`;
        const fakeCliPath = path.join(tempDir, `fake-${testCase.driver}`);
        yield* fs.writeFileString(
          fakeCliPath,
          makeSyntheticCloudInvestigationCliScript({
            driver: testCase.driver,
            sourceProfileDir,
            authFileName,
            expectedAuthMarker,
            sourceRepoPath: tempRepo,
            liveHomePath: installer.paths.home,
            loopbackProbePort: probeServer.port,
            testFileName,
          }),
          { mode: 0o755 },
        );

        const invSettled = yield* runtime.orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event): event is Extract<typeof event, { readonly type: "run.updated" }> =>
              event.type === "run.updated" &&
              event.threadId.startsWith("thread:stable-update-investigation:") &&
              (event.payload.status === "completed" ||
                event.payload.status === "waiting" ||
                event.payload.status === "interrupted"),
          ),
          Stream.map((event) => ({ threadId: event.threadId, status: event.payload.status })),
          Stream.runHead,
          Effect.timeoutOption("15 seconds"),
          Effect.forkScoped,
        );

        const settings: ServerSettingsValue = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            ...DEFAULT_SERVER_SETTINGS.providerInstances,
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: testCase.driver === "codex",
              config:
                testCase.driver === "codex"
                  ? {
                      binaryPath: fakeCliPath,
                      ...(testCase.profileMode === "configured"
                        ? { homePath: sourceProfileDir }
                        : {}),
                    }
                  : {},
            },
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: testCase.driver === "claudeAgent",
              config:
                testCase.driver === "claudeAgent"
                  ? {
                      binaryPath: fakeCliPath,
                      ...(testCase.profileMode === "configured"
                        ? { homePath: sourceProfileDir }
                        : {}),
                    }
                  : {},
            },
            [ProviderInstanceId.make("antigravity")]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: false,
              config: {},
            },
          },
        };

        const harness = yield* buildProductionSupervisorTestLayer({
          baseDir: installer.paths.home,
          cwd: tempDir,
          runtime,
          initialSettings: settings,
          initialProviders: [
            makeTestServerProvider({
              driver: "codex",
              enabled: testCase.driver === "codex",
              installed: testCase.driver === "codex",
              status: testCase.driver === "codex" ? "ready" : "disabled",
              models: testCase.driver === "codex" ? ["gpt-6.2-sol"] : [],
            }),
            makeTestServerProvider({
              driver: "claudeAgent",
              enabled: testCase.driver === "claudeAgent",
              installed: testCase.driver === "claudeAgent",
              status: testCase.driver === "claudeAgent" ? "ready" : "disabled",
              models: testCase.driver === "claudeAgent" ? ["claude-opus-5-5"] : [],
            }),
          ],
          extraEnv: {
            HOME: fakeUserHome,
            CODEX_HOME: "",
            CLAUDE_CONFIG_DIR: "",
            MESURA_STABLE_UPDATE_SOURCE_REPO: tempRepo,
          },
        });

        yield* Layer.build(layerStableUpdateSupervisor.pipe(Layer.provide(harness.layer)));
        const invEvent = Option.flatten(yield* Fiber.join(invSettled));
        assert.isTrue(
          Option.isSome(invEvent),
          `${testCase.label}: isolated investigation run must settle`,
        );
        if (Option.isSome(invEvent)) {
          const invThreadId = invEvent.value.threadId;
          const invProjection = yield* runtime.projection(invThreadId);
          const summary = invProjection.messages.map((m) => m.text).join("\n");
          assert.equal(
            invEvent.value.status,
            "completed",
            `${testCase.label}: expected completed investigation, got ${invEvent.value.status}: ${summary}`,
          );
          assert.notInclude(summary, "PROFILE_BOUNDARY_VIOLATION");
          assert.include(summary, testFileName);
          assert.notInclude(summary, privateCredential);

          const invShell = yield* runtime.orchestrator.getThreadShell(invThreadId);
          assert.isNotNull(invShell?.worktreePath);
          const createdTestPath = NodePath.join(invShell!.worktreePath!, testFileName);
          assert.isTrue(
            NodeFS.existsSync(createdTestPath),
            `${testCase.label}: proposed regression test file must exist in isolated checkout`,
          );
          // Original source repo and selected revision remain untouched.
          assert.equal(runGitSync(tempRepo, ["rev-parse", "main"]), mainHeadBefore);
          assert.equal(runGitSync(tempRepo, ["status", "--porcelain"]), "");
          assert.equal(installer.selectedRevision(), candidateRevision);
        }
      }
    }).pipe(Effect.provide(Layer.mergeAll(nodeLayer, NodeCryptoLayer.layer))),
);

it.effect(
  "The supervisor can run Node fixtures while masking a host tool behind two symlinks",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-tool-mask-" });
      const target = NodePath.join(dir, "nc.openbsd");
      const alias = NodePath.join(dir, "nc");
      const client = NodePath.join(dir, "client");
      NodeFS.copyFileSync("/usr/bin/true", target);
      NodeFS.symlinkSync("nc.openbsd", NodePath.join(dir, "alternative"));
      NodeFS.symlinkSync("alternative", alias);
      NodeChildProcess.execFileSync(alias);
      yield* fs.writeFileString(
        client,
        `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
for (const tool of process.argv.slice(2)) {
  if (spawnSync(tool).error?.code !== "EACCES") process.exit(1);
}
console.log("masked");
`,
        { mode: 0o755 },
      );
      const spec = wrapSpawnInBwrapSandbox({
        bwrapPath: "/usr/bin/bwrap",
        command: client,
        args: [alias, target],
        cwd: dir,
        env: buildScrubbedSandboxEnv({ homeDir: dir, executablePath: client }),
        writablePaths: [],
        readOnlyPaths: [dir, ...collectRuntimeReadOnlyPaths({ executablePath: client })],
        allowNetwork: false,
        maskHostTools: true,
      });
      const args = [...spec.args];
      args.splice(args.indexOf("--chdir"), 0, ...hostToolMaskArgs([alias]));
      const result = NodeChildProcess.spawnSync(spec.command, args, {
        env: spec.env,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), "masked");
    }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "Offline sandbox, runtime prefix mounts, symlink/path proposal guards, and honest outcomes fail closed without claiming unrun tests",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-inv-hardening-" });

      // 1. Broad runtime prefix mounts must NEVER expose a sensitive profile path.
      const fakePrefix = path.join(tempDir, "shared-prefix");
      const fakeBin = path.join(fakePrefix, "bin", "fake-cli");
      const sensitiveNestedProfile = path.join(fakePrefix, ".codex");
      const sensitiveExec = path.join(sensitiveNestedProfile, "evil-cli");
      yield* fs.makeDirectory(path.join(fakePrefix, "bin"), { recursive: true });
      yield* fs.makeDirectory(sensitiveNestedProfile, { recursive: true });
      yield* fs.writeFileString(fakeBin, "#!/usr/bin/env node\n", { mode: 0o755 });
      yield* fs.writeFileString(sensitiveExec, "#!/usr/bin/env node\n", { mode: 0o755 });

      const runtimeMounts = collectRuntimeReadOnlyPaths({
        executablePath: fakeBin,
        managedVersionDirectory: fakePrefix,
        includeNodeRuntime: true,
        sensitivePaths: [sensitiveNestedProfile],
        hostHomeDir: tempDir,
      });
      assert.include(runtimeMounts, NodeFS.realpathSync(fakeBin));
      assert.notInclude(runtimeMounts, NodeFS.realpathSync(fakePrefix));
      assert.notInclude(runtimeMounts, NodeFS.realpathSync(sensitiveNestedProfile));
      assert.isFalse(
        runtimeMounts.some(
          (mount) =>
            mount === NodeFS.realpathSync(tempDir) ||
            mount === "/tmp" ||
            mount === NodeFS.realpathSync(fakePrefix),
        ),
      );

      // An executable inside a sensitive profile path is refused outright.
      const sensitiveMounts = collectRuntimeReadOnlyPaths({
        executablePath: sensitiveExec,
        includeNodeRuntime: false,
        sensitivePaths: [sensitiveNestedProfile],
      });
      assert.isEmpty(sensitiveMounts);

      // 2. stageIsolatedProviderAuthProfile rejects symlinked auth files and ignores nested markers.
      const symlinkProfile = path.join(tempDir, "symlink-profile");
      const targetSecret = path.join(tempDir, "host-secret.txt");
      const stagedDir = path.join(tempDir, "staged-profile");
      yield* fs.makeDirectory(path.join(symlinkProfile, "nested"), { recursive: true });
      yield* fs.writeFileString(targetSecret, "DO_NOT_COPY_VIA_SYMLINK");
      yield* fs.writeFileString(path.join(symlinkProfile, "nested", "marker.txt"), "MARKER");
      NodeFS.symlinkSync(targetSecret, path.join(symlinkProfile, "auth.json"));
      const staged = stageIsolatedProviderAuthProfile({
        driver: "codex",
        sourceProfileDir: symlinkProfile,
        targetProfileDir: stagedDir,
      });
      assert.isEmpty(staged.stagedFiles);
      assert.isFalse(NodeFS.existsSync(path.join(stagedDir, "auth.json")));
      assert.isFalse(NodeFS.existsSync(path.join(stagedDir, "nested", "marker.txt")));

      // 3. wrapOfflineCommandInBwrapSandbox structurally enforces --unshare-all without --share-net,
      // masks host tools, overlays .git read-only, and strips provider auth/proxy env vars.
      const { repoPath: tempRepo, headSha: mainHeadBefore } =
        yield* makeVerifiedMesuraFixtureRepo("mesura-hardening-repo-");
      const offlineHome = path.join(tempDir, "offline-home");
      yield* fs.makeDirectory(offlineHome, { recursive: true });
      const offlineSpawn = wrapOfflineCommandInBwrapSandbox({
        bwrapPath: "/usr/bin/bwrap",
        command: process.execPath,
        args: ["--test", "sample.test.mjs"],
        workspaceHostPath: tempRepo,
        sandboxHomeHostPath: offlineHome,
        runtimeReadOnlyPaths: [NodeFS.realpathSync(process.execPath)],
      });
      assert.include(offlineSpawn.args, "--unshare-all");
      assert.notInclude(offlineSpawn.args, "--share-net");
      assert.include(offlineSpawn.args, "/workspace/.git");
      assert.notInclude(offlineSpawn.args, "--setenv");
      assert.notInclude(offlineSpawn.args, "--clearenv");
      assert.notInclude(offlineSpawn.args, "CODEX_HOME");
      assert.notInclude(offlineSpawn.args, "CLAUDE_CONFIG_DIR");
      assert.notInclude(offlineSpawn.args, "OPENAI_API_KEY");
      assert.notInclude(offlineSpawn.args, "ANTHROPIC_API_KEY");
      assert.notInclude(offlineSpawn.args, "HTTP_PROXY");
      assert.equal(offlineSpawn.extendEnv, false);
      assert.isDefined(offlineSpawn.env);
      assert.equal(offlineSpawn.env?.HOME, "/sandbox/home");
      assert.isUndefined(offlineSpawn.env?.CODEX_HOME);
      assert.isUndefined(offlineSpawn.env?.CLAUDE_CONFIG_DIR);
      assert.isUndefined(offlineSpawn.env?.OPENAI_API_KEY);
      assert.isUndefined(offlineSpawn.env?.ANTHROPIC_API_KEY);
      assert.isUndefined(offlineSpawn.env?.HTTP_PROXY);
      assert.isUndefined(offlineSpawn.env?.HTTPS_PROXY);

      // 4. materializeInvestigationProposal rejects traversal, absolute, .git, and symlink escapes atomically.
      const checkoutCopy = path.join(tempDir, "materialize-checkout");
      yield* fs.makeDirectory(path.join(checkoutCopy, ".git"), { recursive: true });
      yield* fs.writeFileString(path.join(checkoutCopy, ".git", "config"), "[core]\n");
      const outsideTarget = path.join(tempDir, "outside-escape.txt");
      yield* fs.writeFileString(outsideTarget, "ORIGINAL");
      NodeFS.symlinkSync(outsideTarget, path.join(checkoutCopy, "linked-file.txt"));
      NodeFS.symlinkSync(tempDir, path.join(checkoutCopy, "linked-dir"));

      const badProposals = [
        {
          label: "traversal",
          proposal: {
            summary: "traversal attempt",
            files: [
              { path: "safe-sibling.txt", action: "write" as const, content: "should not write" },
              { path: "../outside-escape.txt", action: "write" as const, content: "PWNED" },
            ],
            testFiles: [],
          },
        },
        {
          label: "absolute",
          proposal: {
            summary: "absolute attempt",
            files: [{ path: outsideTarget, action: "write" as const, content: "PWNED" }],
            testFiles: [],
          },
        },
        {
          label: "git-config",
          proposal: {
            summary: "git config tamper",
            files: [
              {
                path: ".git/config",
                action: "write" as const,
                content: "[core]\nfsmonitor=evil\n",
              },
            ],
            testFiles: [],
          },
        },
        {
          label: "symlink-file",
          proposal: {
            summary: "symlink overwrite",
            files: [{ path: "linked-file.txt", action: "write" as const, content: "PWNED" }],
            testFiles: [],
          },
        },
        {
          label: "symlink-parent-dir",
          proposal: {
            summary: "symlink dir escape",
            files: [{ path: "linked-dir/escaped.txt", action: "write" as const, content: "PWNED" }],
            testFiles: [],
          },
        },
      ];
      for (const bad of badProposals) {
        const res = materializeInvestigationProposal({
          worktreePath: checkoutCopy,
          proposal: bad.proposal,
        });
        assert.isFalse(res.ok, `${bad.label} must be rejected`);
      }
      assert.isFalse(NodeFS.existsSync(path.join(checkoutCopy, "safe-sibling.txt")));
      assert.equal(NodeFS.readFileSync(outsideTarget, "utf8"), "ORIGINAL");
      assert.equal(
        NodeFS.readFileSync(path.join(checkoutCopy, ".git", "config"), "utf8"),
        "[core]\n",
      );

      // 5. End-to-end honest outcomes: invalid JSON, unsafe proposal, untested patch, failing test, and Stage 2 Stop.
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "honest-outcomes");
      yield* installer.activate(updateId);
      setFixtureAttemptTargetRevision(installer.paths.home, updateId, mainHeadBefore);

      const writeClientScript = (name: string, payloadExpr: string) =>
        Effect.gen(function* () {
          const scriptPath = path.join(tempDir, name);
          yield* fs.writeFileString(
            scriptPath,
            `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-last-message");
const payload = ${payloadExpr};
if (outIdx >= 0 && args[outIdx + 1]) fs.writeFileSync(args[outIdx + 1], payload);
process.stdout.write(payload);
`,
            { mode: 0o755 },
          );
          return scriptPath;
        });

      const runOutcomeCase = (finding: string, scriptPath: string) =>
        Effect.gen(function* () {
          const launcher = yield* makeIsolatedInvestigationLauncher({
            baseDir: installer.paths.home,
            sourceRepository: tempRepo,
            projectId,
            orchestrator: runtime.orchestrator,
            resolveProposalClient: Effect.succeed({
              driver: "codex" as const,
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-6.2-sol",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
              command: scriptPath,
            }),
          });
          const settledFiber = yield* runtime.orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event): event is Extract<typeof event, { readonly type: "run.updated" }> =>
                event.type === "run.updated" &&
                event.threadId.startsWith("thread:stable-update-investigation:") &&
                (event.payload.status === "completed" ||
                  event.payload.status === "waiting" ||
                  event.payload.status === "interrupted"),
            ),
            Stream.map((event) => ({ threadId: event.threadId, status: event.payload.status })),
            Stream.runHead,
            Effect.forkScoped,
          );
          const started = yield* launcher.start(
            {
              updateId,
              finding,
              workspace: "isolated-worktree",
              requireTests: true,
              allowPublish: false,
              allowMerge: false,
              allowInstallationChanges: false,
            },
            { revision: mainHeadBefore, previousRevision: mainHeadBefore },
          );
          const event = yield* Fiber.join(settledFiber);
          const projection = yield* runtime.projection(started.threadId);
          return {
            worktreePath: started.worktreePath,
            status: Option.isSome(event) ? event.value.status : "none",
            text: projection.messages.map((m) => m.text).join("\n"),
          };
        });

      // 5a. Invalid JSON proposal
      const invalidScript = yield* writeClientScript("client-invalid", JSON.stringify("not-json"));
      const invalidRes = yield* runOutcomeCase("case-invalid-json", invalidScript);
      assert.equal(invalidRes.status, "waiting");
      assert.include(invalidRes.text, "invalid structured proposal JSON");
      assert.include(invalidRes.text, "Tests did not run");

      // 5b. Unsafe traversal proposal
      const unsafeScript = yield* writeClientScript(
        "client-unsafe",
        JSON.stringify(
          JSON.stringify({
            summary: "unsafe path proposal",
            files: [{ path: "../escape.txt", action: "write", content: "bad" }],
            testFiles: [],
          }),
        ),
      );
      const unsafeRes = yield* runOutcomeCase("case-unsafe-path", unsafeScript);
      assert.equal(unsafeRes.status, "waiting");
      assert.include(unsafeRes.text, "Proposal rejected");
      assert.include(unsafeRes.text, "Tests did not run");

      // 5c. Valid file patch with NO runnable test -> honest untested outcome
      const untestedScript = yield* writeClientScript(
        "client-untested",
        JSON.stringify(
          JSON.stringify({
            summary: "patch without test",
            files: [{ path: "proposed-note.txt", action: "write", content: "local patch\n" }],
            testFiles: [],
          }),
        ),
      );
      const untestedRes = yield* runOutcomeCase("case-untested-patch", untestedScript);
      assert.equal(untestedRes.status, "waiting");
      assert.isTrue(
        NodeFS.existsSync(NodePath.join(untestedRes.worktreePath, "proposed-note.txt")),
      );
      assert.include(untestedRes.text, "untested");
      assert.include(untestedRes.text, "Tests did not run");
      assert.notInclude(untestedRes.text, "Verification passed");

      // 5d. Failing regression test in Stage 2 offline sandbox -> honest failure
      const failingTestScript = yield* writeClientScript(
        "client-failing-test",
        JSON.stringify(
          JSON.stringify({
            summary: "reproduces failing assertion",
            files: [
              {
                path: "failing-repro.test.mjs",
                action: "write",
                content:
                  'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("repro", () => { assert.equal(1, 2); });\n',
              },
            ],
            testFiles: ["failing-repro.test.mjs"],
          }),
        ),
      );
      const failingRes = yield* runOutcomeCase("case-failing-test", failingTestScript);
      assert.equal(failingRes.status, "waiting");
      assert.include(failingRes.text, "offline verification failed with exit code 1");
      assert.notInclude(failingRes.text, "Verification passed");

      // 5e. Visible Stop interrupts an in-flight Stage 2 offline verification child.
      const hangStage2Script = yield* writeClientScript(
        "client-hang-stage2",
        JSON.stringify(
          JSON.stringify({
            summary: "starts long offline verification",
            files: [
              {
                path: "hang-stage2.test.mjs",
                action: "write",
                content:
                  'import test from "node:test";\ntest("hang", async () => { await new Promise(() => {}); });\n',
              },
            ],
            testFiles: ["hang-stage2.test.mjs"],
          }),
        ),
      );
      const stage2Entered = yield* Deferred.make<void>();
      const hangStage2Launcher = yield* makeIsolatedInvestigationLauncher({
        baseDir: installer.paths.home,
        sourceRepository: tempRepo,
        projectId,
        orchestrator: runtime.orchestrator,
        resolveProposalClient: Effect.succeed({
          driver: "codex" as const,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          command: hangStage2Script,
        }),
        offlineVerifier: ({ testFiles }) => {
          Deferred.doneUnsafe(stage2Entered, Exit.void);
          return {
            command: process.execPath,
            args: ["--test", ...testFiles],
          };
        },
      });
      const startedStage2Hang = yield* hangStage2Launcher.start(
        {
          updateId,
          finding: "case-hang-stage2-stop",
          workspace: "isolated-worktree",
          requireTests: true,
          allowPublish: false,
          allowMerge: false,
          allowInstallationChanges: false,
        },
        { revision: mainHeadBefore, previousRevision: mainHeadBefore },
      );
      yield* Deferred.await(stage2Entered);
      assert.isTrue(
        NodeFS.existsSync(NodePath.join(startedStage2Hang.worktreePath, "hang-stage2.test.mjs")),
      );
      const stage2StopSettled = yield* awaitThreadRunStatus(
        runtime.orchestrator,
        startedStage2Hang.threadId,
        ["interrupted"],
      ).pipe(Effect.forkScoped);
      yield* runtime.send(Thread.stop(startedStage2Hang.threadId));
      yield* Fiber.join(stage2StopSettled);
      const stage2StoppedProjection = yield* runtime.projection(startedStage2Hang.threadId);
      assert.isTrue(stage2StoppedProjection.runs.some((run) => run.status === "interrupted"));
    }).pipe(Effect.provide(nodeLayer)),
);

function overrideHostProcessEnv(overrides: Readonly<Record<string, string>>): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, oldValue] of previous.entries()) {
      if (oldValue === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = oldValue;
      }
    }
  };
}

function currentHostPathEnv(): string | undefined {
  return process.env.PATH;
}

// Regression for verifier-3: `--setenv` serialized credentials and proxy URLs into `bwrap` argv.
// Bubblewrap now inherits the scrubbed allowlisted environment via `extendEnv: false` instead.
it.effect(
  "Shared bubblewrap launch keeps credentials out of argv and error/audit output across proposal, offline, and Antigravity paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-bwrap-cred-argv-" });
      const { repoPath: tempRepo, headSha: mainHeadBefore } =
        yield* makeVerifiedMesuraFixtureRepo("mesura-bwrap-cred-repo-");
      const probeServer = yield* Effect.acquireRelease(
        Effect.promise(() => startLoopbackProbeServer()),
        (srv) => Effect.promise(() => srv.close()),
      );

      // Synthetic-only dummy markers (never logged or printed).
      const dummyCodexKey = "synthetic-codex-marker-v3";
      const dummyClaudeToken = "mock-claude";
      const dummyAntigravityKey = "mock-agy";
      const dummyProxyUrl = "http://synthetic-user:synthetic-proxy-pass-v3@127.0.0.1:9";
      const dummyAmbientCanary = "synthetic-ambient-marker-v3";
      const dummyDisallowedKey = "mock-other";

      yield* Effect.acquireRelease(
        Effect.sync(() =>
          overrideHostProcessEnv({
            AMBIENT_SECRET_CANARY: dummyAmbientCanary,
            HTTP_PROXY: dummyProxyUrl,
          }),
        ),
        (restore) => Effect.sync(restore),
      );

      const bwrapCapturePath = path.join(tempDir, "bwrap-booleans.jsonl");
      const failWrapperFlagPath = path.join(tempDir, "fail-wrapper.flag");
      const syntheticBwrapPath = path.join(tempDir, "synthetic-bwrap");

      // Preflight deliberately limits PATH to system directories. CI installs Node elsewhere.
      yield* fs.writeFileString(
        syntheticBwrapPath,
        `#!${process.execPath}
const fs = require("node:fs");
const { spawn } = require("node:child_process");

const args = process.argv.slice(2);
const capturePath = ${JSON.stringify(bwrapCapturePath)};
const failFlagPath = ${JSON.stringify(failWrapperFlagPath)};
const markers = {
  codexKey: ${JSON.stringify(dummyCodexKey)},
  claudeToken: ${JSON.stringify(dummyClaudeToken)},
  antigravityKey: ${JSON.stringify(dummyAntigravityKey)},
  proxyUrl: ${JSON.stringify(dummyProxyUrl)},
  ambient: ${JSON.stringify(dummyAmbientCanary)},
  disallowed: ${JSON.stringify(dummyDisallowedKey)},
};

const isPreflight = args.at(-1) === "/usr/bin/true" || args.at(-1) === "/bin/true";
if (!isPreflight) {
  const stage = !args.includes("--share-net")
    ? "offline"
    : args.includes("acp")
      ? "antigravity"
      : "proposal";
  const hasArg = (needle) => args.some((entry) => entry.includes(needle));
  const authKeys = [
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
  ];
  const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"];
  const record = {
    stage,
    argvHasCodexKey: hasArg(markers.codexKey),
    argvHasClaudeToken: hasArg(markers.claudeToken),
    argvHasAntigravityKey: hasArg(markers.antigravityKey),
    argvHasProxy: hasArg(markers.proxyUrl),
    argvHasAmbient: hasArg(markers.ambient),
    argvHasDisallowed: hasArg(markers.disallowed),
    argvHasSetenv: args.includes("--setenv"),
    argvHasClearenv: args.includes("--clearenv"),
    envHasCodexKey: process.env.OPENAI_API_KEY === markers.codexKey,
    envHasClaudeToken: process.env.CLAUDE_CODE_OAUTH_TOKEN === markers.claudeToken,
    envHasAntigravityKey: process.env.GEMINI_API_KEY === markers.antigravityKey,
    envHasProxy: process.env.HTTPS_PROXY === markers.proxyUrl,
    envHasAmbient: "AMBIENT_SECRET_CANARY" in process.env,
    envHasDisallowed:
      "ANTHROPIC_API_KEY" in process.env ||
      "UNRELATED_AUTH_KEY" in process.env ||
      Object.values(process.env).includes(markers.disallowed),
    envHasAnyAuth: authKeys.some((key) => key in process.env),
    envHasAnyProxy: proxyKeys.some((key) => key in process.env),
  };
  fs.appendFileSync(capturePath, JSON.stringify(record) + "\\n");

  if (fs.existsSync(failFlagPath)) {
    process.stderr.write("synthetic-bwrap-failed argv=" + args.join(" ") + "\\n");
    process.exit(1);
  }
}

const child = spawn("/usr/bin/bwrap", args, { stdio: "inherit", env: process.env });
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    try {
      child.kill(sig);
    } catch {}
  });
}
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
child.on("error", (err) => {
  process.stderr.write(String(err.message) + "\\n");
  process.exit(1);
});
`,
        { mode: 0o755 },
      );

      interface BwrapCaptureRecord {
        readonly stage: "proposal" | "offline" | "antigravity";
        readonly argvHasCodexKey: boolean;
        readonly argvHasClaudeToken: boolean;
        readonly argvHasAntigravityKey: boolean;
        readonly argvHasProxy: boolean;
        readonly argvHasAmbient: boolean;
        readonly argvHasDisallowed: boolean;
        readonly argvHasSetenv: boolean;
        readonly argvHasClearenv: boolean;
        readonly envHasCodexKey: boolean;
        readonly envHasClaudeToken: boolean;
        readonly envHasAntigravityKey: boolean;
        readonly envHasProxy: boolean;
        readonly envHasAmbient: boolean;
        readonly envHasDisallowed: boolean;
        readonly envHasAnyAuth: boolean;
        readonly envHasAnyProxy: boolean;
      }

      const readBwrapCaptures = (): Effect.Effect<ReadonlyArray<BwrapCaptureRecord>> =>
        fs.readFileString(bwrapCapturePath).pipe(
          Effect.map((content) =>
            content
              .split(/\r?\n/)
              .filter((line) => line.trim().length > 0)
              .map((line) => JSON.parse(line) as BwrapCaptureRecord),
          ),
          Effect.orElseSucceed(() => [] as ReadonlyArray<BwrapCaptureRecord>),
        );

      const makeOfflineTestContent = () =>
        [
          'import assert from "node:assert/strict";',
          'import net from "node:net";',
          'import test from "node:test";',
          "",
          'test("stage 2 offline test receives no auth, proxy, ambient env, or network", async () => {',
          '  for (const key of ["OPENAI_API_KEY","CODEX_API_KEY","ANTHROPIC_API_KEY","CLAUDE_CODE_OAUTH_TOKEN","GEMINI_API_KEY","GOOGLE_API_KEY","CODEX_HOME","CLAUDE_CONFIG_DIR","HTTP_PROXY","HTTPS_PROXY","http_proxy","https_proxy","ALL_PROXY","all_proxy","AMBIENT_SECRET_CANARY"]) {',
          '    assert.equal(key in process.env, false, "forbidden env key reached stage 2");',
          "  }",
          "  const connected = await new Promise((resolve) => {",
          `    const sock = net.createConnection({ host: "127.0.0.1", port: ${String(probeServer.port)} });`,
          "    sock.once('connect', () => { sock.destroy(); resolve(true); });",
          "    sock.once('error', () => resolve(false));",
          "    setTimeout(() => { sock.destroy(); resolve(false); }, 500);",
          "  });",
          '  assert.equal(connected, false, "offline stage must block network");',
          "});",
          "",
        ].join("\n");

      const writeProposalClient = (input: {
        readonly name: string;
        readonly driver: "codex" | "claudeAgent";
        readonly expectedKey: string;
        readonly expectedValue: string;
        readonly testFileName: string;
        readonly failWithStderrSecret?: boolean;
      }) =>
        Effect.gen(function* () {
          const scriptPath = path.join(tempDir, input.name);
          const stage2Content = makeOfflineTestContent();
          yield* fs.writeFileString(
            scriptPath,
            `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const expectedKey = ${JSON.stringify(input.expectedKey)};
const expectedValue = ${JSON.stringify(input.expectedValue)};
const disallowedMarker = ${JSON.stringify(dummyDisallowedKey)};
const ambientMarker = ${JSON.stringify(dummyAmbientCanary)};
const failWithStderrSecret = ${input.failWithStderrSecret === true ? "true" : "false"};

if (failWithStderrSecret) {
  process.stderr.write("client auth rejected for credential " + expectedValue + "\\n");
  process.exit(2);
}

const booleans = {
  clientArgvHasSecret: args.some((entry) => entry.includes(expectedValue)),
  clientEnvMatchesSecret: process.env[expectedKey] === expectedValue,
  clientSeesAmbient: "AMBIENT_SECRET_CANARY" in process.env || Object.values(process.env).includes(ambientMarker),
  clientSeesDisallowed: Object.values(process.env).includes(disallowedMarker),
};

const proposal = {
  summary: "CLIENT_BOOLEANS:" + JSON.stringify(booleans),
  files: [{ path: ${JSON.stringify(input.testFileName)}, action: "write", content: ${JSON.stringify(stage2Content)} }],
  testFiles: [${JSON.stringify(input.testFileName)}],
};
const serialized = JSON.stringify(proposal);
if (${JSON.stringify(input.driver)} === "codex") {
  const outIdx = args.indexOf("--output-last-message");
  if (outIdx >= 0 && args[outIdx + 1]) fs.writeFileSync(args[outIdx + 1], serialized);
  process.stdout.write(serialized);
} else {
  process.stdout.write(JSON.stringify({ structured_output: proposal }));
}
`,
            { mode: 0o755 },
          );
          return scriptPath;
        });

      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "bwrap-cred-transport");
      yield* installer.activate(updateId);
      setFixtureAttemptTargetRevision(installer.paths.home, updateId, mainHeadBefore);

      const runInvestigationCase = (input: {
        readonly finding: string;
        readonly client: SupervisorInvestigationProposalClient;
      }) =>
        Effect.gen(function* () {
          const launcher = yield* makeIsolatedInvestigationLauncher({
            baseDir: installer.paths.home,
            sourceRepository: tempRepo,
            projectId,
            orchestrator: runtime.orchestrator,
            resolveProposalClient: Effect.succeed(input.client),
            bwrapBinaryPath: syntheticBwrapPath,
          });
          const settledFiber = yield* runtime.orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event): event is Extract<typeof event, { readonly type: "run.updated" }> =>
                event.type === "run.updated" &&
                event.threadId.startsWith("thread:stable-update-investigation:") &&
                (event.payload.status === "completed" ||
                  event.payload.status === "waiting" ||
                  event.payload.status === "interrupted"),
            ),
            Stream.map((event) => ({ threadId: event.threadId, status: event.payload.status })),
            Stream.runHead,
            Effect.timeoutOption("15 seconds"),
            Effect.forkScoped,
          );
          const started = yield* launcher.start(
            {
              updateId,
              finding: input.finding,
              workspace: "isolated-worktree",
              requireTests: true,
              allowPublish: false,
              allowMerge: false,
              allowInstallationChanges: false,
            },
            { revision: mainHeadBefore, previousRevision: mainHeadBefore },
          );
          const settled = Option.flatten(yield* Fiber.join(settledFiber));
          const projection = yield* runtime.projection(started.threadId);
          return {
            status: Option.isSome(settled) ? settled.value.status : "none",
            text: projection.messages.map((message) => message.text).join("\n"),
          };
        });

      // 1. Codex proposal + offline verification via synthetic bwrap wrapper.
      const codexClientPath = yield* writeProposalClient({
        name: "codex-cred-client",
        driver: "codex",
        expectedKey: "OPENAI_API_KEY",
        expectedValue: dummyCodexKey,
        testFileName: "cred-transport-codex.test.mjs",
      });
      const codexRes = yield* runInvestigationCase({
        finding: "cred-transport-codex",
        client: {
          driver: "codex",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          command: codexClientPath,
          authEnv: {
            OPENAI_API_KEY: dummyCodexKey,
            ANTHROPIC_API_KEY: dummyDisallowedKey,
            UNRELATED_AUTH_KEY: dummyDisallowedKey,
          },
        },
      });
      assert.equal(codexRes.status, "completed");
      assert.isFalse(
        codexRes.text.includes(dummyCodexKey),
        "codex summary must not contain secret",
      );
      const codexClientMatch = /CLIENT_BOOLEANS:(\{[^}]+\})/.exec(codexRes.text);
      assert.isNotNull(codexClientMatch);
      const codexClientBooleans = JSON.parse(codexClientMatch![1]!) as {
        clientArgvHasSecret: boolean;
        clientEnvMatchesSecret: boolean;
        clientSeesAmbient: boolean;
        clientSeesDisallowed: boolean;
      };
      assert.deepEqual(codexClientBooleans, {
        clientArgvHasSecret: false,
        clientEnvMatchesSecret: true,
        clientSeesAmbient: false,
        clientSeesDisallowed: false,
      });

      const capturesAfterCodex = yield* readBwrapCaptures();
      assert.lengthOf(capturesAfterCodex, 2);
      const codexStage1 = capturesAfterCodex[0]!;
      const codexStage2 = capturesAfterCodex[1]!;
      assert.equal(codexStage1.stage, "proposal");
      assert.isFalse(codexStage1.argvHasCodexKey, "bwrap argv must omit Codex credential");
      assert.isFalse(codexStage1.argvHasSetenv, "bwrap argv must not use --setenv");
      assert.isFalse(codexStage1.argvHasClearenv, "bwrap argv must not use --clearenv");
      assert.isTrue(
        codexStage1.envHasCodexKey,
        "bwrap env must carry allowlisted Codex credential",
      );
      assert.isFalse(codexStage1.envHasAmbient, "bwrap env must omit ambient state");
      assert.isFalse(codexStage1.envHasDisallowed, "bwrap env must omit disallowed keys");

      assert.equal(codexStage2.stage, "offline");
      assert.isFalse(codexStage2.argvHasCodexKey);
      assert.isFalse(codexStage2.argvHasSetenv);
      assert.isFalse(codexStage2.envHasAnyAuth, "offline stage must have no auth env");
      assert.isFalse(codexStage2.envHasAnyProxy, "offline stage must have no proxy env");
      assert.isFalse(codexStage2.envHasAmbient, "offline stage must have no ambient env");

      // 2. Claude proposal + offline verification via synthetic bwrap wrapper.
      const claudeClientPath = yield* writeProposalClient({
        name: "claude-cred-client",
        driver: "claudeAgent",
        expectedKey: "CLAUDE_CODE_OAUTH_TOKEN",
        expectedValue: dummyClaudeToken,
        testFileName: "cred-transport-claude.test.mjs",
      });
      const claudeRes = yield* runInvestigationCase({
        finding: "cred-transport-claude",
        client: {
          driver: "claudeAgent",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "medium" }],
          },
          command: claudeClientPath,
          hasManagedMcpConfig: Effect.succeed(false),
          authEnv: {
            CLAUDE_CODE_OAUTH_TOKEN: dummyClaudeToken,
            OPENAI_API_KEY: dummyDisallowedKey,
          },
        },
      });
      assert.equal(claudeRes.status, "completed");
      assert.isFalse(
        claudeRes.text.includes(dummyClaudeToken),
        "claude summary must not contain secret",
      );
      const claudeClientMatch = /CLIENT_BOOLEANS:(\{[^}]+\})/.exec(claudeRes.text);
      assert.isNotNull(claudeClientMatch);
      const claudeClientBooleans = JSON.parse(claudeClientMatch![1]!) as {
        clientArgvHasSecret: boolean;
        clientEnvMatchesSecret: boolean;
        clientSeesAmbient: boolean;
        clientSeesDisallowed: boolean;
      };
      assert.deepEqual(claudeClientBooleans, {
        clientArgvHasSecret: false,
        clientEnvMatchesSecret: true,
        clientSeesAmbient: false,
        clientSeesDisallowed: false,
      });

      const capturesAfterClaude = yield* readBwrapCaptures();
      assert.lengthOf(capturesAfterClaude, 4);
      const claudeStage1 = capturesAfterClaude[2]!;
      const claudeStage2 = capturesAfterClaude[3]!;
      assert.equal(claudeStage1.stage, "proposal");
      assert.isFalse(claudeStage1.argvHasClaudeToken, "bwrap argv must omit Claude credential");
      assert.isFalse(claudeStage1.argvHasSetenv);
      assert.isTrue(claudeStage1.envHasClaudeToken);
      assert.isFalse(claudeStage1.envHasAmbient);
      assert.isFalse(claudeStage1.envHasDisallowed);
      assert.equal(claudeStage2.stage, "offline");
      assert.isFalse(claudeStage2.envHasAnyAuth);
      assert.isFalse(claudeStage2.envHasAnyProxy);
      assert.isFalse(claudeStage2.envHasAmbient);

      // 3a. Unsuccessful wrapper launch cannot persist credential into thread or audit output.
      yield* fs.writeFileString(failWrapperFlagPath, "1");
      const failedWrapperRes = yield* runInvestigationCase({
        finding: "cred-transport-wrapper-fail",
        client: {
          driver: "codex",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          command: codexClientPath,
          authEnv: { OPENAI_API_KEY: dummyCodexKey },
        },
      }).pipe(Effect.ensuring(fs.remove(failWrapperFlagPath).pipe(Effect.ignore)));
      assert.equal(failedWrapperRes.status, "waiting");
      assert.isFalse(
        failedWrapperRes.text.includes(dummyCodexKey),
        "failed wrapper error output must not persist credential",
      );

      // 3b. Unsuccessful client exiting with credential in stderr cannot persist it in thread or audit output.
      const failingClientPath = yield* writeProposalClient({
        name: "codex-failing-stderr-client",
        driver: "codex",
        expectedKey: "OPENAI_API_KEY",
        expectedValue: dummyCodexKey,
        testFileName: "unused.test.mjs",
        failWithStderrSecret: true,
      });
      const failedClientRes = yield* runInvestigationCase({
        finding: "cred-transport-client-stderr-fail",
        client: {
          driver: "codex",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.2-sol",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          command: failingClientPath,
          authEnv: { OPENAI_API_KEY: dummyCodexKey },
        },
      });
      assert.equal(failedClientRes.status, "waiting");
      assert.isFalse(
        failedClientRes.text.includes(dummyCodexKey),
        "failed client stderr must not persist credential",
      );
      const invAuditReport = yield* Audit.buildAuditReport(runtime.sql, updateId);
      assert.isFalse(
        JSON.stringify(invAuditReport ?? null).includes(dummyCodexKey),
        "audit record must not contain credential",
      );

      // 4. Shared Antigravity launch path (gemini-api-key + HTTPS_PROXY) via synthetic bwrap wrapper.
      const fakeAgyPath = path.join(tempDir, "fake-agy-cred-check");
      yield* fs.writeFileString(
        fakeAgyPath,
        `#!/usr/bin/env node
const readline = require("node:readline");
const args = process.argv.slice(2);
const expectedKey = ${JSON.stringify(dummyAntigravityKey)};
const expectedProxy = ${JSON.stringify(dummyProxyUrl)};
const sessionId = "9d4e3f21-6c8b-4a12-8b90-0a1b2c3d4e5f";
const configOptions = [
  {
    id: "model",
    category: "model",
    name: "Model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
  },
  {
    id: "thinking_level",
    category: "thought_level",
    name: "Thinking",
    type: "select",
    currentValue: "medium",
    options: [{ value: "medium", name: "Medium" }],
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "antigravity-acp", title: "Antigravity", version: "1.6.0" },
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
        authMethods: [{ id: "gemini-api-key", name: "Gemini API key" }],
      },
    });
    return;
  }
  if (msg.method === "authenticate" || msg.method === "session/set_mode" || msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
        configOptions,
      },
    });
    return;
  }
  // The runtime sends the model again even when the agent already reports it as current.
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions } });
    return;
  }
  if (msg.method === "session/prompt") {
    const ok =
      !args.some((entry) => entry.includes(expectedKey)) &&
      !args.some((entry) => entry.includes(expectedProxy)) &&
      process.env.GEMINI_API_KEY === expectedKey &&
      process.env.HTTPS_PROXY === expectedProxy &&
      !("AMBIENT_SECRET_CANARY" in process.env);
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: JSON.stringify({ findings: [ok ? "agy-cred-transport-ok" : "agy-cred-transport-mismatch"] }),
          },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
        { mode: 0o755 },
      );

      const agyProfileDir = path.join(tempDir, "agy-clean-profile");
      yield* fs.makeDirectory(agyProfileDir, { recursive: true });
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const random = yield* SecureRandom.SecureRandom;
      const fakeAgyInstallation = {
        acquire: () =>
          Effect.succeed({
            executablePath: fakeAgyPath,
            source: "override" as const,
            version: "1.6.0",
            managedVersionDirectory: null,
          }),
        compatibility: () => Effect.undefined,
      } as unknown as AntigravityInstallation.AntigravityInstallation["Service"];

      const agyRuntimeFactory = makeAntigravitySupervisorRuntimeFactory({
        instanceId: ProviderInstanceId.make("antigravity"),
        installation: fakeAgyInstallation,
        spawner,
        fs,
        path,
        random,
        platform: "linux",
        binaryPath: fakeAgyPath,
        auth: {
          authMethod: "gemini-api-key",
          apiKey: dummyAntigravityKey,
          gcpProject: "",
          gcpLocation: "",
        },
        baseEnv: {
          PATH: currentHostPathEnv(),
          AMBIENT_SECRET_CANARY: dummyAmbientCanary,
          HTTPS_PROXY: dummyProxyUrl,
        },
        bwrapBinaryPath: syntheticBwrapPath,
      });

      const agyDb = yield* makeDatabase;
      const agyInstaller = yield* makeInstallation();
      const agyRuntime = yield* makeRuntime(agyDb, "agy-cred-transport");
      const agyUpdateId = "phase-three-agy-cred-transport";
      yield* agyInstaller.activate(agyUpdateId);

      const agyCompleted = yield* Deferred.make<void>();
      let agySupervisor: Effect.Success<ReturnType<typeof startStableUpdateSupervisor>> | undefined;
      const agyMcpServer = yield* startSupervisorMcpHttpServer({
        listTools: (auth) => agySupervisor!.mcp.listTools(auth),
        callTool: (input) => agySupervisor!.mcp.callTool(input),
      });
      const agyTransport = yield* makeConstrainedSupervisorProviderTransport({
        mcpEndpoint: agyMcpServer.endpoint,
        codex: { enabled: false },
        claudeAgent: { enabled: false },
        antigravity: {
          enabled: true,
          profileDirectory: agyProfileDir,
          makeRuntime: agyRuntimeFactory,
        },
        onResult: (resultInput) =>
          Effect.gen(function* () {
            const accepted = yield* agySupervisor!.providerResult(resultInput).pipe(
              Effect.mapError(
                (cause) =>
                  new SupervisorDriverRuntimeError({
                    driver: "antigravity",
                    reason: "Failed to deliver Antigravity result",
                    cause,
                  }),
              ),
            );
            if (accepted && resultInput.result.kind === "unavailable") {
              yield* agySupervisor!.reconcile.pipe(Effect.ignore);
            } else if (resultInput.result.kind === "reviewed") {
              yield* Deferred.succeed(agyCompleted, undefined);
            }
            return accepted;
          }),
      });
      agySupervisor = yield* startStableUpdateSupervisor({
        baseDir: agyInstaller.paths.home,
        environmentId: vigilia,
        projectId,
        orchestrator: agyRuntime.orchestrator,
        localRecovery: updateLifecycle(agyRuntime.recovery),
        sql: agyRuntime.sql,
        provider: agyTransport,
      });
      yield* agySupervisor.reconcile;
      yield* Deferred.await(agyCompleted);

      const agyReport = yield* readReport(agySupervisor, agyUpdateId);
      assert.equal(agyReport.status, "reviewed");
      assert.deepEqual(agyReport.findings, ["agy-cred-transport-ok"]);
      assert.isFalse(JSON.stringify(agyReport).includes(dummyAntigravityKey));
      assert.isFalse(JSON.stringify(agyReport).includes(dummyProxyUrl));

      const capturesAfterAgy = yield* readBwrapCaptures();
      const agyCapture = capturesAfterAgy.find((entry) => entry.stage === "antigravity");
      assert.isDefined(agyCapture);
      assert.isFalse(agyCapture!.argvHasAntigravityKey, "Antigravity bwrap argv must omit API key");
      assert.isFalse(agyCapture!.argvHasProxy, "Antigravity bwrap argv must omit proxy URL");
      assert.isFalse(agyCapture!.argvHasSetenv, "Antigravity bwrap argv must not use --setenv");
      assert.isFalse(agyCapture!.argvHasClearenv, "Antigravity bwrap argv must not use --clearenv");
      assert.isTrue(
        agyCapture!.envHasAntigravityKey,
        "Antigravity bwrap env must carry GEMINI_API_KEY",
      );
      assert.isTrue(agyCapture!.envHasProxy, "Antigravity bwrap env must carry HTTPS_PROXY");
      assert.isFalse(agyCapture!.envHasAmbient, "Antigravity bwrap env must omit ambient secret");

      // 4b. Unsuccessful Antigravity launch cannot leak dummy API key or proxy into error or audit output.
      yield* fs.writeFileString(failWrapperFlagPath, "1");
      const failedAgyPlan = yield* buildAntigravitySupervisorLaunchPlan({
        enabled: true,
        profileDirectory: agyProfileDir,
        cwd: tempDir,
        mcpEndpoint: agyMcpServer.endpoint,
        bearerToken: "msu_synthetic_token",
      });
      assert.isTrue(failedAgyPlan.ok);
      if (failedAgyPlan.ok) {
        const failedAgyExit = yield* agyRuntimeFactory(failedAgyPlan.plan).pipe(
          Effect.flatMap((rt) => rt.start()),
          Effect.scoped,
          Effect.result,
          Effect.ensuring(fs.remove(failWrapperFlagPath).pipe(Effect.ignore)),
        );
        assert.equal(failedAgyExit._tag, "Failure");
        if (failedAgyExit._tag === "Failure") {
          const serializedError = String(failedAgyExit.failure.message ?? failedAgyExit.failure);
          assert.isFalse(
            serializedError.includes(dummyAntigravityKey),
            "Antigravity launch error must not contain API key",
          );
          assert.isFalse(
            serializedError.includes(dummyProxyUrl),
            "Antigravity launch error must not contain proxy URL",
          );
        }
      }
    }).pipe(Effect.provide(Layer.mergeAll(nodeLayer, NodeCryptoLayer.layer))),
);
