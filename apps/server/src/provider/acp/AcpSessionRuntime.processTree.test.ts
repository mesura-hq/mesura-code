import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as AgentScopeLive from "../../process/agentScope.ts";
import * as ProviderProcesses from "../../process/providerProcesses.ts";
import * as ProcessRunner from "../../processRunner.ts";
import { makeProcessProbe, processProbeSource } from "../../testUtils/processProbe.ts";

/** The server's own scopes on this host's user manager, whose slice limits stay untouched. */
const layerHostScopes = Layer.effect(AgentScope, AgentScopeLive.make).pipe(
  Layer.provide(
    Layer.effect(
      ProcessRunner.ProcessRunner,
      Effect.map(ProcessRunner.ProcessRunner, (runner) => ({
        ...runner,
        run: (input) =>
          runner.run(input.args.includes("set-property") ? { command: "true", args: [] } : input),
      })),
    ).pipe(Layer.provide(ProcessRunner.layer)),
  ),
  Layer.provide(Layer.succeed(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: true })),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-acp-scope-" })),
);

describe("AcpSessionRuntime process scope", () => {
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "reports an agent's SIGKILL to its scope, but not the one that closes the session",
    () =>
      Effect.gen(function* () {
        const open = Effect.fnUntraced(function* (script: string) {
          const stopped = yield* Deferred.make<boolean | undefined>();
          const scope = yield* Scope.make();
          yield* AcpSessionRuntime.make({
            cwd: process.cwd(),
            clientInfo: { name: "t3-test", version: "0.0.0" },
            spawn: { command: "/bin/sh", args: ["-c", script], shell: false },
          }).pipe(
            Effect.provideService(Scope.Scope, scope),
            Effect.provideService(
              SecureRandom.SecureRandom,
              SecureRandom.make((size) => new Uint8Array(size).fill(8)),
            ),
            Effect.provideService(AgentScope, {
              ...AgentScope.defaultValue(),
              wrap: ({ command, args }) =>
                Effect.succeed({ command, args, unit: "t3code-acp.scope" }),
              stop: (_unit, options) =>
                Deferred.succeed(stopped, options?.sigkill).pipe(Effect.asVoid),
            }),
          );
          return { stopped: Deferred.await(stopped), close: Scope.close(scope, Exit.void) };
        });

        const killed = yield* open("kill -KILL $$");
        expect(yield* killed.stopped).toBe(true);
        yield* killed.close;

        const closed = yield* open("exec sleep 60");
        yield* closed.close;
        expect(yield* closed.stopped).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Mesura: agents leave detached helpers behind, which no signal to the agent's group reaches.
  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "closing a session ends a detached double fork and nothing outside the scope",
    () =>
      Effect.gen(function* () {
        const agentScope = yield* AgentScope;
        const outside = yield* makeProcessProbe;
        const detached = yield* makeProcessProbe;
        const held = (port: number) =>
          `(async () => { ${processProbeSource(port)} setInterval(() => {}, 1000); })();`;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const bystander = yield* spawner.spawn(
          ChildProcess.make(process.execPath, ["-e", held(outside.port)]),
        );
        yield* outside.started;

        const fork = (program: string) =>
          `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(program)}], { detached: true, stdio: "ignore" }).unref();`;
        const agent = `${fork(fork(held(detached.port)))} setInterval(() => {}, 1000);`;
        let unit: string | undefined;
        const scope = yield* Scope.make();
        yield* AcpSessionRuntime.make({
          cwd: process.cwd(),
          clientInfo: { name: "t3-test", version: "0.0.0" },
          spawn: { command: process.execPath, args: ["-e", agent], shell: false },
        }).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.provideService(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(8)),
          ),
          Effect.provideService(AgentScope, {
            ...agentScope,
            wrap: (input) =>
              agentScope.wrap(input).pipe(
                Effect.tap((wrapped) =>
                  Effect.sync(() => {
                    unit = wrapped.unit;
                  }),
                ),
              ),
          }),
        );
        yield* detached.started;
        yield* Scope.close(scope, Exit.void).pipe(TestClock.withLive);
        // A host without a systemd user manager has no scope, so only the agent's group ends.
        if (unit === undefined) return;
        yield* detached.exited;
        expect(yield* bystander.isRunning).toBe(true);
      }).pipe(
        Effect.scoped,
        Effect.provide(layerHostScopes.pipe(Layer.provideMerge(NodeServices.layer))),
      ),
  );
});
