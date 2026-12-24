// oxlint-disable effecttsgo/node-builtin-import -- real processes stand in for servers and CLIs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as PosixProcessTree from "@t3tools/provider-acp/server/posixProcessTree";
import { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ClaudeAdapterSupport from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as CodexAdapterSupport from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProcessLauncher from "./ProcessLauncher.ts";
import * as ProviderProcesses from "./providerProcesses.ts";

// Real child processes stand in for servers and CLIs; only PIDs captured at spawn are signalled.
const ownedProcess = Effect.gen(function* () {
  const ready = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<void>();
  const child = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["-e", 'process.stdin.resume(); process.send("ready");'],
        { stdio: ["pipe", "ignore", "ignore", "ipc"] },
      );
      child.once("message", () => Deferred.doneUnsafe(ready, Effect.void));
      child.once("error", (error) => Deferred.doneUnsafe(ready, Effect.die(error)));
      child.once("exit", () => Deferred.doneUnsafe(exited, Effect.void));
      return child;
    }),
    (child) =>
      Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(Deferred.await(exited))),
  );
  yield* Deferred.await(ready);
  const pid = child.pid;
  assert(pid !== undefined);
  const controller = PosixProcessTree.makePosixProcessTreeController("linux");
  const identity = controller.identity(pid);
  assert(identity !== undefined);
  const boot = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return {
    pid,
    startTime: `${boot}:${identity.startTime}`,
    pgid: 0,
    running: () => {
      const observed = controller.identity(pid);
      return observed !== undefined && !PosixProcessTree.posixProcessIsZombie(observed);
    },
    stop: Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(Deferred.await(exited))),
  };
});

describe.runIf(HostProcess.Platform.defaultValue() === "linux")("ProviderProcesses", () => {
  it.live("reaps only recorded CLIs of dead servers before startup completes", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const directory = NodePath.join(config.stateDir, "provider-processes");
      NodeFS.mkdirSync(directory, { recursive: true });
      type Identity = { readonly pid: number; readonly startTime: string };
      const record = (owner: Identity, processes: ReadonlyArray<Identity>) => {
        const instanceId = NodeCrypto.randomUUID();
        const recordPath = NodePath.join(directory, `${instanceId}.json`);
        NodeFS.writeFileSync(
          recordPath,
          JSON.stringify({
            version: 1,
            instanceId,
            hostname: NodeOS.hostname(),
            stateDir: config.stateDir,
            owner: { pid: owner.pid, startTime: owner.startTime },
            processes: processes.map(({ pid, startTime }) => ({ pid, startTime, pgid: 0 })),
          }),
        );
        return recordPath;
      };
      const pid1 = PosixProcessTree.makePosixProcessTreeController("linux").identity(1);
      assert(pid1 !== undefined);
      const boot = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      const deadPid1 = { pid: 1, startTime: `${boot}:never` };
      const livePid1Path = record({ pid: 1, startTime: `${boot}:${pid1.startTime}` }, []);
      const deadPid1Path = record(deadPid1, []);
      const rejectedPid1Path = record(deadPid1, [deadPid1]);
      const pid1Only = yield* Effect.scoped(Layer.build(ProviderProcesses.layer));
      expect({
        hasOtherLiveOwner: Context.get(pid1Only, ProviderProcesses.ProviderProcesses)
          .hasOtherLiveOwner,
        livePid1Exists: NodeFS.existsSync(livePid1Path),
        deadPid1Exists: NodeFS.existsSync(deadPid1Path),
        rejectedPid1Exists: NodeFS.existsSync(rejectedPid1Path),
      }).toEqual({
        hasOtherLiveOwner: true,
        livePid1Exists: true,
        deadPid1Exists: false,
        rejectedPid1Exists: true,
      });
      const reused = (identity: Identity) => ({
        ...identity,
        startTime: identity.startTime.replace(/:\d+$/, ":1"),
      });
      const deadOwner = yield* ownedProcess;
      const liveOwner = yield* ownedProcess;
      const reusedOwner = yield* ownedProcess;
      const liveProvider = yield* ownedProcess;
      const reusedProvider = yield* ownedProcess;
      const orphan = yield* ownedProcess;
      const orphanOfReusedOwner = yield* ownedProcess;
      const unrecorded = yield* ownedProcess;
      record(liveOwner, [liveProvider]);
      record(deadOwner, [reused(reusedProvider)]);
      record(deadOwner, [orphan]);
      record(reused(reusedOwner), [orphanOfReusedOwner]);
      yield* deadOwner.stop;

      const context = yield* Layer.build(ProviderProcesses.layer);
      expect(Context.get(context, ProviderProcesses.ProviderProcesses).hasOtherLiveOwner).toBe(
        true,
      );

      expect({
        orphan: orphan.running(),
        orphanOfReusedOwner: orphanOfReusedOwner.running(),
        liveProvider: liveProvider.running(),
        reusedProvider: reusedProvider.running(),
        reusedOwner: reusedOwner.running(),
        unrecorded: unrecorded.running(),
      }).toEqual({
        orphan: false,
        orphanOfReusedOwner: false,
        liveProvider: true,
        reusedProvider: true,
        reusedOwner: true,
        unrecorded: true,
      });
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-restart-ownership-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.live("registers providers spawned through the server's ProcessLauncher", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = NodePath.join(config.stateDir, "provider-processes");
      const recordedPids = () =>
        NodeFS.readdirSync(directory)
          .filter((file) => file.endsWith(".json"))
          .flatMap(
            (file) =>
              (
                JSON.parse(NodeFS.readFileSync(NodePath.join(directory, file), "utf8")) as {
                  readonly processes: ReadonlyArray<{ readonly pid: number }>;
                }
              ).processes,
          )
          .map((entry) => entry.pid);

      const context = yield* Layer.build(ProviderProcesses.layer);
      const register = Context.get(context, ProviderProcesses.ProviderProcesses).register;
      assert(register !== undefined);

      const hosted = yield* spawner.spawn(
        ChildProcess.make(process.execPath, ["-e", "process.stdin.resume()"], {
          stdin: { stream: "pipe", endOnDone: false },
        }),
      );
      const launcherPid = yield* (yield* ProcessLauncher.ProcessLauncher).currentPid;
      expect(
        PosixProcessTree.makePosixProcessTreeController("linux").identity(hosted.pid)?.ppid,
      ).toBe(launcherPid);

      const forget = register(hosted.pid);
      expect(recordedPids()).toContain(hosted.pid);
      forget();
      expect(recordedPids()).not.toContain(hosted.pid);
      expect(() => register(process.pid)).toThrow("Cannot identify spawned provider");
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-register-launcher-" }).pipe(
          Layer.provideMerge(ProcessLauncher.layerServer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.live("tracks Linux Codex app-server process ownership and cleans up on session exit", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const directory = NodePath.join(config.stateDir, "provider-processes");
      const fakeCodexPath = NodePath.join(config.stateDir, "fake-codex-app-server");
      NodeFS.writeFileSync(fakeCodexPath, "#!/bin/sh\nexec cat >/dev/null\n", { mode: 0o755 });
      const processes = yield* ProviderProcesses.ProviderProcesses;
      const factory = yield* CodexAdapterSupport.CodexAppServerClientFactory;
      const sessionId = ProviderSessionId.make("session:codex-linux-ownership");
      const recordedPids = () =>
        NodeFS.readdirSync(directory)
          .filter((file) => file.endsWith(".json"))
          .flatMap(
            (file) =>
              (
                JSON.parse(NodeFS.readFileSync(NodePath.join(directory, file), "utf8")) as {
                  readonly processes: ReadonlyArray<{ readonly pid: number }>;
                }
              ).processes,
          )
          .map((entry) => entry.pid);

      const sessionScope = yield* Scope.make();
      yield* factory
        .open({
          instanceId: ProviderInstanceId.make("codex"),
          threadId: ThreadId.make("thread:codex-linux-ownership"),
          providerSessionId: sessionId,
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          settings: {
            enabled: true,
            binaryPath: fakeCodexPath,
            homePath: "",
            shadowHomePath: "",
            launchArgs: "",
            customModels: [],
          },
          environment: process.env,
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));

      const during = processes.snapshot?.();
      assert(during !== undefined);
      expect(during.owner.pid).toBe(process.pid);
      expect(during.processes.length).toBe(1);
      expect(during.processes[0]?.sessionIds).toEqual([sessionId]);
      expect(recordedPids()).toContain(during.processes[0]?.process.pid);

      yield* Scope.close(sessionScope, Exit.void);
      const after = processes.snapshot?.();
      assert(after !== undefined);
      expect(after.processes.length).toBe(0);
      expect(recordedPids()).not.toContain(during.processes[0]?.process.pid);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(
        Layer.mergeAll(
          CodexAdapterSupport.layerAppServerClientFactory.pipe(
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
            ),
          ),
          ProviderProcesses.layer,
        ).pipe(
          Layer.provideMerge(ProviderProcesses.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-codex-ownership-" }),
          ),
          Layer.provideMerge(ProcessLauncher.layerServer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.live("tracks Linux Claude CLI process ownership by session and cleans up on exit", () => {
    const released = Deferred.makeUnsafe<void>();
    const observedProviderProcesses = Layer.effect(
      ProviderProcesses.ProviderProcesses,
      Effect.map(ProviderProcesses.ProviderProcesses, (base) => ({
        ...base,
        register: (pid: number, sessionId?: ProviderSessionId) => {
          const cleanup = base.register?.(pid, sessionId);
          return () => {
            cleanup?.();
            Deferred.doneUnsafe(released, Effect.void);
          };
        },
      })),
    ).pipe(Layer.provide(ProviderProcesses.layer));
    return Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const directory = NodePath.join(config.stateDir, "provider-processes");
      const cliDir = NodePath.join(config.stateDir, "fake-claude-ownership");
      NodeFS.mkdirSync(cliDir, { recursive: true });
      const aliveFifo = NodePath.join(cliDir, "alive");
      NodeChildProcess.execFileSync("mkfifo", [aliveFifo]);
      const fakeClaudePath = NodePath.join(cliDir, "claude");
      NodeFS.writeFileSync(
        fakeClaudePath,
        ["#!/bin/sh", 'dir=$(dirname "$0")', 'exec 3>"$dir/alive"', "cat >/dev/null"].join("\n") +
          "\n",
        { mode: 0o755 },
      );

      const started = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const alive = NodeFS.createReadStream(aliveFifo);
      alive.once("open", () => Deferred.doneUnsafe(started, Effect.void));
      alive.once("close", () => Deferred.doneUnsafe(stopped, Effect.void));
      alive.resume();
      yield* Effect.addFinalizer(() => Effect.sync(() => alive.destroy()));

      const processes = yield* ProviderProcesses.ProviderProcesses;
      const runner = yield* ClaudeAdapterSupport.ClaudeAgentSdkQueryRunner;
      const sessionId = ProviderSessionId.make("session:claude-linux-ownership");
      const recordedPids = () =>
        NodeFS.readdirSync(directory)
          .filter((file) => file.endsWith(".json"))
          .flatMap(
            (file) =>
              (
                JSON.parse(NodeFS.readFileSync(NodePath.join(directory, file), "utf8")) as {
                  readonly processes: ReadonlyArray<{ readonly pid: number }>;
                }
              ).processes,
          )
          .map((entry) => entry.pid);

      const session = yield* runner.open({
        threadId: ThreadId.make("thread:claude-linux-ownership"),
        providerSessionId: sessionId,
        options: {
          sessionId: "native-claude-ownership",
          model: "test-model",
          tools: [],
          permissionMode: "default",
          pathToClaudeCodeExecutable: fakeClaudePath,
        },
      });
      yield* Effect.addFinalizer(() => session.close.pipe(Effect.ignore));

      yield* Deferred.await(started);
      const during = processes.snapshot?.();
      assert(during !== undefined);
      expect(during.owner.pid).toBe(process.pid);
      expect(during.processes.length).toBe(1);
      expect(during.processes[0]?.sessionIds).toEqual([sessionId]);
      const claudePid = during.processes[0]!.process.pid;
      expect(recordedPids()).toContain(claudePid);

      yield* session.close;
      yield* Deferred.await(stopped);
      yield* Deferred.await(released);
      // Confirm the process has exited before inspecting post-exit cleanup.
      const boot = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      expect(ProviderProcesses.observeLinuxProcess(claudePid, boot)).toBe("exited");
      const after = processes.snapshot?.();
      assert(after !== undefined);
      expect(after.processes.length).toBe(0);
      expect(recordedPids()).not.toContain(claudePid);
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(
        Layer.mergeAll(
          ClaudeAdapterSupport.layerQueryRunner.pipe(
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
            ),
          ),
          observedProviderProcesses,
        ).pipe(
          Layer.provideMerge(observedProviderProcesses),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-claude-ownership-" }),
          ),
          Layer.provideMerge(ProcessLauncher.layerServer),
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(NodeCryptoLayer.layer),
        ),
      ),
    );
  });
});
