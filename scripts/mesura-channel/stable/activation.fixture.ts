// oxlint-disable effecttsgo/node-builtin-import -- This fixture crosses the Node launcher process boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

export type HostRole = "vigilia" | "desktop";
export type Action = "activate" | "recover" | "retry-thread" | "rollback";
export type CutPoint =
  | "partial-snapshot"
  | "failed-migration"
  | "trial-exit"
  | "durable-confirmation"
  | "partial-thread-recovery";
export type Blocker =
  | "package-identity"
  | "package-integrity"
  | "incompatible"
  | "disk-space"
  | "migration"
  | "draft"
  | "terminal"
  | "active-use";

export const previousRevision = "a".repeat(40);
export const candidateRevision = "b".repeat(40);
export const attemptId = "phase-two-local-activation";
export const interruptedExitCode = 73;
export const databaseNames = ["state.sqlite", "statev2.sqlite"] as const;
export const sidecarSuffixes = ["", "-wal", "-shm"] as const;

export function fixturePaths(root: string) {
  const home = NodePath.join(root, "home");
  const dataDirectory = NodePath.join(home, "userdata");
  return {
    home,
    dataDirectory,
    databases: databaseNames.map((name) => NodePath.join(dataDirectory, name)),
    packageDirectory: NodePath.join(root, "package"),
    selectedRevision: NodePath.join(root, "selected"),
    observations: NodePath.join(root, "observations"),
  };
}

export function writePackage(root: string, role: HostRole, blocker?: Blocker) {
  const { packageDirectory } = fixturePaths(root);
  const entrypoint = "runtime-fixture";
  const body = "#!/bin/sh\nexit 0\n";
  NodeFS.mkdirSync(packageDirectory, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(packageDirectory, entrypoint),
    blocker === "package-integrity" ? body.replace("0", "1") : body,
    { mode: 0o700 },
  );
  NodeFS.writeFileSync(
    NodePath.join(packageDirectory, "manifest.json"),
    JSON.stringify({
      product: blocker === "package-identity" ? "t3code" : "mesura-code",
      channel: "stable",
      revision: candidateRevision,
      platform: "linux",
      arch: blocker === "incompatible" ? "arm64" : "x64",
      role,
      entrypoint,
      sha256: NodeCrypto.createHash("sha256").update(body).digest("hex"),
    }),
  );
}

export function isolatedEnvironment(root: string) {
  const { home } = fixturePaths(root);
  return {
    HOME: home,
    T3CODE_HOME: home,
    XDG_CONFIG_HOME: NodePath.join(home, "config"),
    XDG_DATA_HOME: NodePath.join(home, "data"),
    XDG_STATE_HOME: NodePath.join(home, "state"),
    XDG_CACHE_HOME: NodePath.join(home, "cache"),
    PATH: NodePath.join(root, "bin"),
  };
}

// An owned writer exits with committed WAL frames and leaves the matching SHM behind.
export function leaveCommittedWalWrite(root: string, databases: ReadonlyArray<string>) {
  const writer = NodeChildProcess.spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { DatabaseSync } from "node:sqlite";
       for (const path of process.argv.slice(1)) {
         const db = new DatabaseSync(path);
         db.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO events VALUES ('last before cut')");
       }
       process.exit(0);`,
      ...databases,
    ],
    { env: isolatedEnvironment(root), encoding: "utf8" },
  );
  if (writer.status !== 0) {
    throw new Error("Fixture WAL writer failed: " + (writer.error?.message ?? writer.stderr));
  }
}

function recordInDatabases(databases: ReadonlyArray<string>, event: string) {
  for (const path of databases) {
    using db = new NodeSqlite.DatabaseSync(path);
    db.prepare("INSERT INTO events VALUES (?)").run(event);
  }
}

interface Invocation {
  readonly root: string;
  readonly role: HostRole;
  readonly attemptId?: string;
  readonly action: Action;
  readonly blocker?: Blocker;
  readonly cutPoint?: CutPoint;
  readonly cloneSupported: boolean;
}

function launcherInput({
  root,
  role,
  attemptId: updateId = attemptId,
  action,
  blocker,
  cutPoint,
  cloneSupported,
}: Invocation) {
  const paths = fixturePaths(root);
  const observe = (value: string) => NodeFS.appendFileSync(paths.observations, value + "\n");
  return {
    role,
    action,
    attemptId: updateId,
    baseDir: paths.home,
    packageDirectory: paths.packageDirectory,
    databasePaths: paths.databases,
    threadId: action === "retry-thread" ? "pending-thread" : undefined,
    platform: "linux",
    arch: "x64",
    host: {
      selectedRevision: async () => NodeFS.readFileSync(paths.selectedRevision, "utf8"),
      availableBytes: async () => (blocker === "disk-space" ? 0 : 4 * 1024 ** 3),
      checkMigration: async () => blocker !== "migration",
      inspectWork: async () => ({
        unsavedDrafts: blocker === "draft" ? ["draft-1"] : [],
        activeTerminals: blocker === "terminal" ? ["terminal-1"] : [],
        inUse: blocker === "active-use",
      }),
      stopPrevious: async () => {
        observe("shutdown-requested");
        leaveCommittedWalWrite(root, paths.databases);
        if (
          !paths.databases.every((path) =>
            sidecarSuffixes.every((suffix) => NodeFS.existsSync(path + suffix)),
          )
        ) {
          throw new Error("The synthetic owner must leave the complete WAL file sets at exit.");
        }
        observe("shutdown-confirmed");
      },
      cloneFile: async (source: string, destination: string) => {
        observe("clone:" + source);
        if (cutPoint === "partial-snapshot" && source === paths.databases[1]) {
          process.exit(interruptedExitCode);
        }
        if (!cloneSupported) return false;
        NodeFS.copyFileSync(source, destination);
        return true;
      },
      startTrial: async () => {
        recordInDatabases(paths.databases, "trial migration");
        observe("trial-migrated");
        if (cutPoint === "failed-migration") throw new Error("fixture migration failed");
        if (cutPoint === "trial-exit") process.exit(interruptedExitCode);
      },
      startActive: async (revision: string) => {
        if (cutPoint === "durable-confirmation") process.exit(interruptedExitCode);
        NodeFS.writeFileSync(paths.selectedRevision, revision);
        observe("active:" + revision);
      },
      recoverInventory: async (revision: string, threadId?: string) => {
        observe("inventory:" + revision);
        if (threadId !== undefined) {
          observe("retry:" + threadId);
          return;
        }
        if (cutPoint === "partial-thread-recovery") {
          recordInDatabases(paths.databases, "accepted after confirmation");
          observe("resumed:healthy-thread");
          process.exit(interruptedExitCode);
        }
      },
    },
  };
}

export type LauncherInput = ReturnType<typeof launcherInput>;
export interface LauncherOutcome {
  readonly status: "refused" | "rolled-back" | "committed";
  readonly revision: string;
  readonly reason?: Blocker | "already-committed";
}

function isLaunchFunction(
  value: unknown,
): value is (input: LauncherInput) => Promise<LauncherOutcome> {
  return typeof value === "function";
}

async function invoke(invocation: Invocation) {
  const target =
    invocation.role === "vigilia"
      ? "../../../apps/server/src/serviceLauncher.ts"
      : "../../../apps/desktop/src/updates/StableUpdateLauncher.ts";
  const entry = new URL(target, import.meta.url);
  const launcher = NodeFS.existsSync(entry)
    ? ((await import(entry.href)) as { readonly runStableUpdate?: unknown })
    : {};
  if (!isLaunchFunction(launcher.runStableUpdate)) {
    return {
      unsupported: `${invocation.role} launcher cannot run a verified local stable activation`,
    };
  }
  return launcher.runStableUpdate(launcherInput(invocation));
}

if (process.argv[1] === NodeURL.fileURLToPath(import.meta.url)) {
  const raw = process.argv[2];
  if (raw === undefined) throw new Error("Missing fixture invocation");
  const result = await invoke(JSON.parse(raw) as Invocation);
  process.stdout.write(JSON.stringify(result) + "\n");
}
