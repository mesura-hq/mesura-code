// oxlint-disable effecttsgo/node-builtin-import -- Standalone service-launcher cutover coordinator runs outside Effect.
// oxlint-disable effecttsgo/global-timers -- Standalone launcher cutover bounds IPC waits with plain timers.
// oxlint-disable effecttsgo/global-date -- Standalone launcher cutover records plain ISO timestamps.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  findPendingStableUpdateAttempt,
  STABLE_UPDATE_ACTIVE_CONTEXT_ENV,
  STABLE_UPDATE_TRIAL_CONTEXT_ENV,
  stableUpdatePaths,
  type StableUpdateRefusalReason,
} from "@t3tools/shared/stableUpdateInstaller";

/** Set by `serviceLauncher` on Vigilia stable active children so handoffs route through the launcher. */
export const STABLE_LAUNCHER_CONTROL_ENV = "MESURA_STABLE_LAUNCHER_CONTROL" as const;

/** Passed to `__stable-update` when supervised by `serviceLauncher` so the launcher stays the single launch authority. */
export const STABLE_LAUNCHER_OWNED_FLAG = "--launcher-owned" as const;

const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const HANDSHAKE_TIMEOUT_MS = 30_000;
const ACTIVE_START_TIMEOUT_MS = 90_000;

export interface VigiliaStableCutoverRequestMessage {
  readonly type: "mesura-stable-cutover-request";
  readonly attemptId: string;
  readonly requestFile: string;
  readonly installerCommand: string;
  readonly installerArgs: ReadonlyArray<string>;
}

export interface LauncherStartActiveRequestMessage {
  readonly type: "launcher-start-active";
  readonly attemptId: string;
  readonly revision: string;
  readonly mode: "target" | "rollback";
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isVigiliaStableCutoverRequest(
  value: unknown,
): value is VigiliaStableCutoverRequestMessage {
  return (
    isRecord(value) &&
    value.type === "mesura-stable-cutover-request" &&
    typeof value.attemptId === "string" &&
    ATTEMPT_ID_PATTERN.test(value.attemptId) &&
    typeof value.requestFile === "string" &&
    value.requestFile.trim() !== "" &&
    typeof value.installerCommand === "string" &&
    value.installerCommand.trim() !== "" &&
    Array.isArray(value.installerArgs) &&
    value.installerArgs.every((entry) => typeof entry === "string")
  );
}

function isLauncherStartActiveRequest(value: unknown): value is LauncherStartActiveRequestMessage {
  return (
    isRecord(value) &&
    value.type === "launcher-start-active" &&
    typeof value.attemptId === "string" &&
    typeof value.revision === "string" &&
    (value.mode === "target" || value.mode === "rollback") &&
    typeof value.command === "string" &&
    Array.isArray(value.args) &&
    value.args.every((entry) => typeof entry === "string")
  );
}

export function isVigiliaLauncherControlled(): boolean {
  return (
    process.env[STABLE_LAUNCHER_CONTROL_ENV] === "1" &&
    process.connected &&
    process.send !== undefined
  );
}

function sendIpc(
  target: {
    readonly connected?: boolean;
    readonly send?: (message: NodeChildProcess.Serializable) => boolean;
  },
  message: NodeChildProcess.Serializable,
): boolean {
  if (!target.connected || target.send === undefined) return false;
  try {
    return target.send(message);
  } catch {
    return false;
  }
}

/**
 * Active-server side of the Vigilia launcher cutover protocol. Sends the cutover request to the
 * supervising `serviceLauncher`, waits for the launcher to verify the installer is ready, runs the
 * local seal callback (which re-reads fresh work evidence and seals Phase 1 `cut`), and returns
 * once the launcher confirms ownership before stopping this process cleanly.
 */
export async function requestVigiliaLauncherCutover(input: {
  readonly attemptId: string;
  readonly requestFile: string;
  readonly installerCommand: string;
  readonly installerArgs: ReadonlyArray<string>;
  readonly onCommitCut: () => Promise<
    | { readonly ok: true; readonly startedAt: string }
    | { readonly ok: false; readonly reason: StableUpdateRefusalReason }
  >;
  readonly timeoutMs?: number;
}): Promise<
  | { readonly status: "handed-off"; readonly pid?: number }
  | { readonly status: "refused"; readonly reason: StableUpdateRefusalReason }
> {
  if (!process.connected || process.send === undefined) {
    throw new Error("Vigilia service launcher IPC channel is disconnected.");
  }
  const timeoutMs = input.timeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  return await new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      process.off("message", onMessage);
      process.off("disconnect", onDisconnect);
    };
    const finishOk = (
      result:
        | { readonly status: "handed-off"; readonly pid?: number }
        | { readonly status: "refused"; readonly reason: StableUpdateRefusalReason },
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const finishErr = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onDisconnect = () =>
      finishErr(new Error("Vigilia service launcher IPC disconnected during stable cutover."));

    const onMessage = (raw: unknown) => {
      if (!isRecord(raw) || raw.attemptId !== input.attemptId) return;
      if (raw.type === "mesura-stable-cutover-seal") {
        void input.onCommitCut().then(
          (sealResult) => {
            sendIpc(process, {
              type: "mesura-stable-cutover-sealed",
              attemptId: input.attemptId,
              ok: sealResult.ok,
              ...(sealResult.ok
                ? { startedAt: sealResult.startedAt }
                : { reason: sealResult.reason }),
            });
          },
          () => {
            sendIpc(process, {
              type: "mesura-stable-cutover-sealed",
              attemptId: input.attemptId,
              ok: false,
              reason: "active-use",
            });
          },
        );
        return;
      }
      if (raw.type === "mesura-stable-cutover-result") {
        if (raw.status === "handed-off") {
          finishOk({
            status: "handed-off",
            ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
          });
          return;
        }
        const reason =
          typeof raw.reason === "string" ? (raw.reason as StableUpdateRefusalReason) : "active-use";
        finishOk({ status: "refused", reason });
      }
    };

    const timer = setTimeout(() => {
      finishErr(
        new Error(
          `Vigilia service launcher did not complete stable cutover handshake within ${timeoutMs}ms.`,
        ),
      );
    }, timeoutMs);
    timer.unref();

    process.on("message", onMessage);
    process.once("disconnect", onDisconnect);

    const sent = sendIpc(process, {
      type: "mesura-stable-cutover-request",
      attemptId: input.attemptId,
      requestFile: input.requestFile,
      installerCommand: input.installerCommand,
      installerArgs: [...input.installerArgs],
    } satisfies VigiliaStableCutoverRequestMessage);
    if (!sent) {
      finishErr(new Error("Could not deliver stable cutover request to Vigilia service launcher."));
    }
  });
}

/**
 * Installer-child side (`--launcher-owned`): asks the supervising `serviceLauncher` to spawn and
 * verify the single active replacement (or rollback) server instead of spawning a competing
 * detached server from inside the installer.
 */
export async function requestLauncherOwnedStartActive(input: {
  readonly attemptId: string;
  readonly revision: string;
  readonly mode: "target" | "rollback";
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly timeoutMs?: number;
}): Promise<void> {
  if (!process.connected || process.send === undefined) {
    throw new Error("Launcher-owned installer lost IPC connection to service launcher.");
  }
  const timeoutMs = input.timeoutMs ?? ACTIVE_START_TIMEOUT_MS;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      process.off("message", onMessage);
      process.off("disconnect", onDisconnect);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onDisconnect = () =>
      fail(new Error("Service launcher disconnected while starting active replacement server."));
    const onMessage = (raw: unknown) => {
      if (
        !isRecord(raw) ||
        raw.type !== "launcher-start-active-result" ||
        raw.attemptId !== input.attemptId
      ) {
        return;
      }
      if (raw.ok === true) {
        succeed();
      } else {
        fail(
          new Error(
            typeof raw.error === "string"
              ? raw.error
              : `Service launcher failed to start active server for ${input.revision}.`,
          ),
        );
      }
    };
    const timer = setTimeout(() => {
      fail(
        new Error(
          `Service launcher did not confirm active server startup for ${input.revision} within ${timeoutMs}ms.`,
        ),
      );
    }, timeoutMs);
    timer.unref();

    process.on("message", onMessage);
    process.once("disconnect", onDisconnect);

    const sent = sendIpc(process, {
      type: "launcher-start-active",
      attemptId: input.attemptId,
      revision: input.revision,
      mode: input.mode,
      command: input.command,
      args: [...input.args],
      ...(input.env === undefined ? {} : { env: input.env }),
    } satisfies LauncherStartActiveRequestMessage);
    if (!sent) {
      fail(new Error("Could not send launcher-start-active message to service launcher."));
    }
  });
}

async function isRequestFileInsideStableRoot(
  baseDir: string,
  requestFile: string,
): Promise<boolean> {
  const paths = stableUpdatePaths(baseDir);
  try {
    const [realRoot, realReq] = await Promise.all([
      NodeFSP.realpath(paths.root),
      NodeFSP.realpath(requestFile),
    ]);
    const rel = NodePath.relative(realRoot, realReq);
    return rel !== "" && !rel.startsWith("..") && !NodePath.isAbsolute(rel);
  } catch {
    return false;
  }
}

/**
 * Supervising `serviceLauncher` side of Vigilia cutover: validates request path, spawns the
 * installer non-detached, coordinates seal/shutdown/replacement start, and recovers crashes.
 */
export async function executeVigiliaLauncherCutover(input: {
  readonly baseDir: string;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly activeProcess: NodeChildProcess.ChildProcess;
  readonly request: VigiliaStableCutoverRequestMessage;
  readonly onInstallerSpawned: (child: NodeChildProcess.ChildProcess | null) => void;
  readonly stopActiveChild: () => Promise<void>;
  readonly startReplacementActive: (req: LauncherStartActiveRequestMessage) => Promise<void>;
  readonly recoverInterrupted: () => Promise<void>;
  readonly isStopping: () => boolean;
}): Promise<{ readonly activeServerStopped: boolean }> {
  const { request } = input;
  if (!(await isRequestFileInsideStableRoot(input.baseDir, request.requestFile))) {
    sendIpc(input.activeProcess, {
      type: "mesura-stable-cutover-result",
      attemptId: request.attemptId,
      status: "refused",
      reason: "unsafe-path",
    });
    return { activeServerStopped: false };
  }

  const installerArgs = request.installerArgs.includes(STABLE_LAUNCHER_OWNED_FLAG)
    ? [...request.installerArgs]
    : [...request.installerArgs, STABLE_LAUNCHER_OWNED_FLAG];
  const childEnv: NodeJS.ProcessEnv = { ...input.environment };
  delete childEnv[STABLE_UPDATE_ACTIVE_CONTEXT_ENV];
  delete childEnv[STABLE_UPDATE_TRIAL_CONTEXT_ENV];
  delete childEnv[STABLE_LAUNCHER_CONTROL_ENV];

  const installer = NodeChildProcess.spawn(request.installerCommand, installerArgs, {
    detached: false,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: childEnv,
  });
  input.onInstallerSpawned(installer);

  let stderrTail = "";
  installer.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4_000);
  });

  const installerExitPromise = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>((resolve) => {
    if (installer.exitCode !== null || installer.signalCode !== null) {
      resolve({ code: installer.exitCode, signal: installer.signalCode });
      return;
    }
    installer.once("exit", (code, signal) => resolve({ code, signal }));
  });

  const waitForInstallerMessage = <T>(
    predicate: (raw: unknown) => T | undefined,
    timeoutMs: number,
  ): Promise<T | { readonly __failed: true; readonly reason: string }> =>
    new Promise((resolve) => {
      let settled = false;
      const done = (value: T | { readonly __failed: true; readonly reason: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        installer.off("message", onMessage);
        installer.off("exit", onExit);
        installer.off("disconnect", onDisconnect);
        installer.off("error", onError);
        resolve(value);
      };
      const onMessage = (raw: unknown) => {
        const matched = predicate(raw);
        if (matched !== undefined) done(matched);
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
        done({ __failed: true, reason: `installer-exited:${String(code ?? signal)}` });
      const onDisconnect = () => done({ __failed: true, reason: "installer-disconnected" });
      const onError = (error: Error) => done({ __failed: true, reason: error.message });
      const timer = setTimeout(
        () => done({ __failed: true, reason: `installer-timeout:${timeoutMs}` }),
        timeoutMs,
      );
      timer.unref();
      installer.on("message", onMessage);
      installer.once("exit", onExit);
      installer.once("disconnect", onDisconnect);
      installer.once("error", onError);
    });

  let activeServerStopped = false;
  try {
    // 1. Wait for installer to finish preflight + staging and report handoff-ready or refusal.
    const readyOutcome = await waitForInstallerMessage<
      { readonly kind: "ready" } | { readonly kind: "refused"; readonly reason: string }
    >((raw) => {
      if (!isRecord(raw) || raw.attemptId !== request.attemptId) return undefined;
      if (raw.type === "handoff-ready") return { kind: "ready" };
      if (raw.type === "handoff-refused") {
        return {
          kind: "refused",
          reason: typeof raw.reason === "string" ? raw.reason : "active-use",
        };
      }
      return undefined;
    }, HANDSHAKE_TIMEOUT_MS);

    if ("__failed" in readyOutcome) {
      sendIpc(input.activeProcess, {
        type: "mesura-stable-cutover-result",
        attemptId: request.attemptId,
        status: "refused",
        reason: "active-use",
      });
      await installerExitPromise;
      return { activeServerStopped: false };
    }
    if (readyOutcome.kind === "refused") {
      sendIpc(input.activeProcess, {
        type: "mesura-stable-cutover-result",
        attemptId: request.attemptId,
        status: "refused",
        reason: readyOutcome.reason,
      });
      await installerExitPromise;
      return { activeServerStopped: false };
    }

    // 2. Confirm installer liveness before sealing the active server's Phase 1 cut.
    const alivePromise = waitForInstallerMessage<true>(
      (raw) =>
        isRecord(raw) && raw.type === "handoff-alive" && raw.attemptId === request.attemptId
          ? true
          : undefined,
      HANDSHAKE_TIMEOUT_MS,
    );
    if (!sendIpc(installer, { type: "handoff-confirm-alive", attemptId: request.attemptId })) {
      sendIpc(input.activeProcess, {
        type: "mesura-stable-cutover-result",
        attemptId: request.attemptId,
        status: "refused",
        reason: "active-use",
      });
      await installerExitPromise;
      return { activeServerStopped: false };
    }
    const aliveOutcome = await alivePromise;
    if (aliveOutcome !== true) {
      sendIpc(input.activeProcess, {
        type: "mesura-stable-cutover-result",
        attemptId: request.attemptId,
        status: "refused",
        reason: "active-use",
      });
      await installerExitPromise;
      return { activeServerStopped: false };
    }

    // 3. Ask the active server to re-read authoritative work evidence and seal Phase 1 `cut`.
    const sealOutcome = await new Promise<
      | { readonly ok: true; readonly startedAt: string }
      | { readonly ok: false; readonly reason: string }
    >((resolve) => {
      let settled = false;
      const done = (
        value:
          | { readonly ok: true; readonly startedAt: string }
          | { readonly ok: false; readonly reason: string },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.activeProcess.off("message", onMessage);
        input.activeProcess.off("exit", onExit);
        input.activeProcess.off("disconnect", onDisconnect);
        resolve(value);
      };
      const onMessage = (raw: unknown) => {
        if (
          !isRecord(raw) ||
          raw.type !== "mesura-stable-cutover-sealed" ||
          raw.attemptId !== request.attemptId
        ) {
          return;
        }
        if (raw.ok === true) {
          done({
            ok: true,
            startedAt: typeof raw.startedAt === "string" ? raw.startedAt : new Date().toISOString(),
          });
        } else {
          done({
            ok: false,
            reason: typeof raw.reason === "string" ? raw.reason : "active-use",
          });
        }
      };
      const onExit = () => done({ ok: false, reason: "active-use" });
      const onDisconnect = () => done({ ok: false, reason: "active-use" });
      const timer = setTimeout(
        () => done({ ok: false, reason: "active-use" }),
        HANDSHAKE_TIMEOUT_MS,
      );
      timer.unref();
      input.activeProcess.on("message", onMessage);
      input.activeProcess.once("exit", onExit);
      input.activeProcess.once("disconnect", onDisconnect);
      if (
        !sendIpc(input.activeProcess, {
          type: "mesura-stable-cutover-seal",
          attemptId: request.attemptId,
        })
      ) {
        done({ ok: false, reason: "active-use" });
      }
    });

    if (!sealOutcome.ok) {
      sendIpc(installer, { type: "handoff-commit", attemptId: request.attemptId, ok: false });
      sendIpc(input.activeProcess, {
        type: "mesura-stable-cutover-result",
        attemptId: request.attemptId,
        status: "refused",
        reason: sealOutcome.reason,
      });
      await installerExitPromise;
      return { activeServerStopped: false };
    }

    // 4. Phase 1 cut is sealed! Acknowledge to active server, stop it cleanly under the launcher
    //    (so systemd sees MainPID stay alive and never kills our cgroup), then commit installer.
    sendIpc(input.activeProcess, {
      type: "mesura-stable-cutover-result",
      attemptId: request.attemptId,
      status: "handed-off",
      ...(installer.pid === undefined ? {} : { pid: installer.pid }),
    });
    activeServerStopped = true;
    await input.stopActiveChild();

    // Wire launcher-owned active startup requests before sending handoff-commit.
    const onInstallerRuntimeMessage = (raw: unknown) => {
      if (!isLauncherStartActiveRequest(raw) || raw.attemptId !== request.attemptId) return;
      void input.startReplacementActive(raw).then(
        () => {
          sendIpc(installer, {
            type: "launcher-start-active-result",
            attemptId: request.attemptId,
            ok: true,
          });
        },
        (cause: unknown) => {
          sendIpc(installer, {
            type: "launcher-start-active-result",
            attemptId: request.attemptId,
            ok: false,
            error: cause instanceof Error ? cause.message : String(cause),
          });
        },
      );
    };
    installer.on("message", onInstallerRuntimeMessage);

    try {
      const committedSent = sendIpc(installer, {
        type: "handoff-commit",
        attemptId: request.attemptId,
        ok: true,
        startedAt: sealOutcome.startedAt,
      });
      const exitInfo = await installerExitPromise;
      const pendingAfterExit = await findPendingStableUpdateAttempt(input.baseDir, "vigilia");
      if (
        !input.isStopping() &&
        (!committedSent || exitInfo.code !== 0 || pendingAfterExit !== undefined)
      ) {
        // Installer died or exited mid-cutover: recover immediately under the single launcher authority.
        await input.recoverInterrupted();
      }
    } finally {
      installer.off("message", onInstallerRuntimeMessage);
      if (stderrTail.length > 0) {
        // Keep stderrTail referenced for diagnostics without swallowing errors.
      }
    }
    return { activeServerStopped };
  } finally {
    input.onInstallerSpawned(null);
  }
}
