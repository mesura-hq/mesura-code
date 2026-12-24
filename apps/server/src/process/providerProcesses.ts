// oxlint-disable effecttsgo/node-builtin-import -- the SDK's synchronous spawn callback must record ownership before releasing the child.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import * as PosixProcessTree from "@t3tools/provider-acp/server/posixProcessTree";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as ProcessLauncher from "./ProcessLauncher.ts";

const ProcessIdentity = Schema.Struct({
  pid: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: Number.MAX_SAFE_INTEGER })),
  startTime: Schema.String,
});
// Servers in containers may run as PID 1; child entries stay >= 2 so signals never target PID 1.
const OwnerIdentity = Schema.Struct({
  pid: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  startTime: Schema.String,
});
export type ProcessIdentity = typeof ProcessIdentity.Type;

export interface TrackedProviderProcess {
  readonly process: ProcessIdentity;
  readonly sessionIds: ReadonlyArray<ProviderSessionId>;
}

export interface ProviderProcessesSnapshot {
  readonly owner: ProcessIdentity;
  readonly processes: ReadonlyArray<TrackedProviderProcess>;
}

export interface ProviderProcessesShape {
  readonly register?: (pid: number, sessionId?: ProviderSessionId) => () => void;
  readonly hasOtherLiveOwner: boolean;
  readonly sliceCleanupUnconfirmed?: boolean;
  readonly markSliceCleanupUnconfirmed?: () => void;
  readonly observeProcess?: (pid: number) => Effect.Effect<ProcessIdentity | "exited" | "unknown">;
  readonly snapshot?: () => ProviderProcessesSnapshot | undefined;
}

export function registerForSession(
  providerProcesses: ProviderProcessesShape,
  sessionId: ProviderSessionId,
): ((pid: number) => () => void) | undefined {
  const register = providerProcesses.register;
  if (register === undefined) return undefined;
  return (pid: number) => register(pid, sessionId);
}

class ProviderProcessRegistrationError extends Schema.TaggedError<ProviderProcessRegistrationError>()(
  "ProviderProcessRegistrationError",
  {
    pid: Schema.Number,
    cause: Schema.Defect(),
  },
) {}

/**
 * Spawns a provider child inside `scope` and binds its PID to `sessionId` in `providerProcesses`.
 * Cleans up when the child exits on its own or after `spawn`'s finalizer stops it on scope close.
 */
export const spawnOwned = Effect.fn("ProviderProcesses.spawnOwned")(function* <
  H extends Pick<ChildProcessSpawner.ChildProcessHandle, "pid" | "exitCode">,
  E,
  R,
>(
  providerProcesses: ProviderProcessesShape,
  scope: Scope.Scope,
  sessionId: ProviderSessionId,
  spawn: Effect.Effect<H, E, R>,
) {
  const register = providerProcesses.register;
  if (register === undefined) return yield* spawn;
  let forget: (() => void) | undefined;
  const cleanup = () => {
    const release = forget;
    forget = undefined;
    try {
      release?.();
    } catch {}
  };
  // Added before `spawn` so LIFO scope close cleans up only after `spawn`'s finalizer stops the child.
  yield* Scope.addFinalizer(scope, Effect.sync(cleanup));
  const handle = yield* spawn;
  const registered = yield* Effect.try({
    try: () => register(handle.pid, sessionId),
    catch: (cause) => new ProviderProcessRegistrationError({ pid: handle.pid, cause }),
  }).pipe(
    Effect.catch((cause) =>
      Effect.logDebug("Could not register spawned provider process ownership.", {
        pid: handle.pid,
        sessionId,
        cause,
      }).pipe(Effect.as(undefined)),
    ),
  );
  if (registered === undefined) return handle;
  forget = registered;
  // `Effect.match` runs on normal exit or signal failure, never on scope interruption.
  yield* handle.exitCode.pipe(
    Effect.match({
      onSuccess: cleanup,
      onFailure: cleanup,
    }),
    Effect.forkIn(scope),
  );
  return handle;
});

const OwnershipRecord = Schema.Struct({
  version: Schema.Literal(1),
  instanceId: Schema.String,
  hostname: Schema.String,
  stateDir: Schema.String,
  owner: OwnerIdentity,
  processes: Schema.Array(Schema.Struct({ ...ProcessIdentity.fields, pgid: Schema.Int })),
});
const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(OwnershipRecord));

/**
 * Reads `/proc/<pid>/stat` without signaling any process. Distinguishes a confirmed exit
 * (`ENOENT`/`ESRCH`/zombie) from an unreadable or unparseable observation (`unknown`).
 */
export function observeLinuxProcess(
  pid: number,
  bootId: string,
): ProcessIdentity | "exited" | "unknown" {
  if (!Number.isSafeInteger(pid) || pid < 1 || bootId.length === 0) return "unknown";
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    const commandEnd = stat.lastIndexOf(")");
    if (commandEnd < 0) return "unknown";
    const fields = stat
      .slice(commandEnd + 2)
      .trim()
      .split(/\s+/);
    const state = fields[0];
    const startTime = fields[19];
    if (state === "Z" || state === "X" || state === "x") return "exited";
    if (startTime === undefined || !/^\d+$/.test(startTime)) return "unknown";
    return { pid, startTime: `${bootId}:${startTime}` };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ESRCH") return "exited";
    return "unknown";
  }
}

// A concurrent exit can remove the record. Incomplete/unknown records never authorize a signal.
const readRecord = (recordPath: string) => {
  try {
    return decodeRecord(NodeFS.readFileSync(recordPath, "utf8"));
  } catch {
    return undefined;
  }
};

export const ProviderProcesses = Context.Reference<ProviderProcessesShape>(
  "t3/process/ProviderProcesses",
  {
    defaultValue: () => ({
      hasOtherLiveOwner: false,
      observeProcess: () => Effect.succeed("unknown" as const),
    }),
  },
);

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux") {
    return {
      hasOtherLiveOwner: false,
      observeProcess: () => Effect.succeed("unknown" as const),
    } satisfies ProviderProcessesShape;
  }
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const processLauncher = yield* ProcessLauncher.ProcessLauncher;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  const directory = NodePath.join(stateDir, "provider-processes");
  const hostname = NodeOS.hostname();
  const boot = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const controller = PosixProcessTree.makePosixProcessTreeController(platform);
  const identity = (pid: number) => {
    const observed = controller.identity(pid);
    if (observed === undefined || PosixProcessTree.posixProcessIsZombie(observed)) return undefined;
    return { ...observed, startTime: `${boot}:${observed.startTime}` };
  };
  const matches = (expected: ProcessIdentity) =>
    identity(expected.pid)?.startTime === expected.startTime;
  const kill = (survivor: ProcessIdentity) => {
    try {
      controller.signalProcess(survivor.pid, "SIGKILL");
    } catch {}
  };
  const owner = identity(process.pid);
  if (owner === undefined) return yield* Effect.die(new Error("Cannot identify provider owner"));
  NodeFS.mkdirSync(directory, { recursive: true });

  const writeRecord = (processes: (typeof OwnershipRecord.Type)["processes"]) => {
    const instanceId = NodeCrypto.randomUUID();
    const recordPath = NodePath.join(directory, `${instanceId}.json`);
    const pendingPath = `${recordPath}.pending`;
    NodeFS.writeFileSync(
      pendingPath,
      JSON.stringify({
        version: 1,
        instanceId,
        hostname,
        stateDir,
        owner: { pid: owner.pid, startTime: owner.startTime },
        processes,
      } satisfies typeof OwnershipRecord.Type),
    );
    NodeFS.renameSync(pendingPath, recordPath);
    return () => NodeFS.rmSync(recordPath, { force: true });
  };
  // Publish the server identity even before its first provider. Another server
  // using this home must not stop the shared systemd slice while we are alive.
  const forgetOwner = writeRecord([]);
  yield* Effect.addFinalizer(() => Effect.sync(forgetOwner));
  let hasOtherLiveOwner = false;
  let sliceCleanupUnconfirmed = false;

  // Only immutable per-launch records are shared between server instances. A
  // live owner's records belong to that server, even when it uses this home.
  for (const file of NodeFS.readdirSync(directory)) {
    if (!file.endsWith(".json")) continue;
    const recordPath = NodePath.join(directory, file);
    const record = readRecord(recordPath);
    if (record === undefined) continue;
    if (record.hostname !== hostname || record.stateDir !== stateDir) continue;
    if (matches(record.owner)) {
      if (record.owner.pid !== process.pid) hasOtherLiveOwner = true;
      continue;
    }
    let survived = false;
    for (const survivor of record.processes) {
      if (survivor.pid === process.pid || !matches(survivor)) continue;
      // Never infer ownership from argv, executable names, or group membership.
      // The starttime blocks PID reuse between observations.
      // Node has no pidfd_send_signal, so the final read-to-signal race remains.
      kill(survivor);
      for (let attempt = 0; matches(survivor) && !survived; attempt++) {
        survived = attempt === 100;
        if (!survived) yield* Effect.sleep("10 millis");
      }
    }
    // Like a failed slice stop, an unkillable CLI must not keep the server down;
    // its record stays so the next start retries.
    if (survived) {
      sliceCleanupUnconfirmed = true;
      yield* Effect.logWarning("Could not stop a provider left by a previous server", { file });
      continue;
    }
    NodeFS.rmSync(recordPath, { force: true });
  }

  // The launcher's own parent is checked so a reused PID of a dead launcher is not trusted.
  const isOwnedParent = (ppid: number) =>
    ppid === process.pid ||
    (ppid === runSync(processLauncher.currentPid) && identity(ppid)?.ppid === process.pid);

  const liveProcesses = new Map<
    string,
    { readonly process: ProcessIdentity; readonly sessionId?: ProviderSessionId }
  >();
  let registrationSeq = 0;

  return {
    hasOtherLiveOwner,
    get sliceCleanupUnconfirmed() {
      return sliceCleanupUnconfirmed;
    },
    markSliceCleanupUnconfirmed: () => {
      sliceCleanupUnconfirmed = true;
    },
    observeProcess: (pid: number) => Effect.sync(() => observeLinuxProcess(pid, boot)),
    snapshot: () => {
      const byProcess = new Map<
        string,
        { readonly process: ProcessIdentity; readonly sessionIds: Set<ProviderSessionId> }
      >();
      for (const entry of liveProcesses.values()) {
        const processKey = `${entry.process.pid}:${entry.process.startTime}`;
        let grouped = byProcess.get(processKey);
        if (grouped === undefined) {
          grouped = { process: entry.process, sessionIds: new Set() };
          byProcess.set(processKey, grouped);
        }
        if (entry.sessionId !== undefined) {
          grouped.sessionIds.add(entry.sessionId);
        }
      }
      return {
        owner: { pid: owner.pid, startTime: owner.startTime },
        processes: [...byProcess.values()].map(({ process, sessionIds }) => ({
          process,
          sessionIds: [...sessionIds],
        })),
      };
    },
    register: (pid: number, sessionId?: ProviderSessionId) => {
      const provider = identity(pid);
      if (provider === undefined || !isOwnedParent(provider.ppid)) {
        throw new Error("Cannot identify spawned provider");
      }
      const key = `${pid}:${++registrationSeq}`;
      liveProcesses.set(key, {
        process: { pid, startTime: provider.startTime },
        ...(sessionId === undefined ? {} : { sessionId }),
      });
      // A rename keeps startup from seeing a partial write. The child is gated
      // until this returns, so an abrupt death cannot leave an unrecorded CLI.
      const removeRecord = writeRecord([
        { pid, startTime: provider.startTime, pgid: provider.pgid },
      ]);
      let cleaned = false;
      return () => {
        if (cleaned) return;
        cleaned = true;
        liveProcesses.delete(key);
        removeRecord();
      };
    },
  } satisfies ProviderProcessesShape;
});

export const layer = Layer.effect(ProviderProcesses, make);
