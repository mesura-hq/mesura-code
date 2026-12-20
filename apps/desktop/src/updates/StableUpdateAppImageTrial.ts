// oxlint-disable effecttsgo/node-builtin-import -- Headless AppImage trial guard runs before Electron GUI initialization.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  STABLE_UPDATE_ACTIVE_CONTEXT_ENV,
  STABLE_UPDATE_ROLE_ENV,
  STABLE_UPDATE_TRIAL_CONTEXT_ENV,
} from "@t3tools/shared/stableUpdateInstaller";

import { MESURA_DESKTOP_TRIAL_FLAG } from "./StableUpdateLauncher.ts";

export type DesktopTrialLaunchMode = "normal" | "run-headless-trial" | "reject-gui-trial";

interface ParsedDesktopTrialContext {
  readonly attemptId: string;
  readonly revision: string;
  readonly role: "desktop";
  readonly baseDir?: string;
}

function parseDesktopTrialContext(raw: string | undefined): ParsedDesktopTrialContext | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.attemptId !== "string" ||
      record.attemptId.trim() === "" ||
      typeof record.revision !== "string" ||
      record.revision.trim() === "" ||
      record.role !== "desktop"
    ) {
      return undefined;
    }
    if (
      record.baseDir !== undefined &&
      (typeof record.baseDir !== "string" || record.baseDir.trim() === "")
    ) {
      return undefined;
    }
    return {
      attemptId: record.attemptId,
      revision: record.revision,
      role: "desktop",
      ...(typeof record.baseDir === "string" ? { baseDir: record.baseDir } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Prevents an ordinary Electron GUI launch from ever acting as a stable-update trial, and
 * ensures `--mesura-stable-update-trial` only runs when paired with valid trial context and IPC.
 */
export function classifyDesktopTrialLaunch(input: {
  readonly argv: ReadonlyArray<string>;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly ipcConnected: boolean;
}): DesktopTrialLaunchMode {
  const hasFlag = input.argv.includes(MESURA_DESKTOP_TRIAL_FLAG);
  const rawContext = input.env[STABLE_UPDATE_TRIAL_CONTEXT_ENV];
  const hasContext = rawContext !== undefined && rawContext.trim() !== "";
  if (!hasFlag && !hasContext) return "normal";
  if (!hasFlag || !input.ipcConnected || parseDesktopTrialContext(rawContext) === undefined) {
    return "reject-gui-trial";
  }
  return "run-headless-trial";
}

/**
 * Resolves the bundled server CLI entrypoint using the same layout as
 * `DesktopEnvironment.backendEntryPath` (`<appPath>/apps/server/dist/bin.mjs` when packaged on
 * Linux, or `<repoRoot>/apps/server/dist/bin.mjs` in development).
 */
export function resolvePackagedServerEntryPath(input: {
  readonly isPackaged?: boolean;
  readonly appPath?: string;
  readonly resourcesPath?: string;
  readonly dirname: string;
}): string | undefined {
  const candidates: Array<string> = [];
  if (input.appPath !== undefined && input.appPath.trim() !== "") {
    candidates.push(NodePath.join(input.appPath, "apps", "server", "dist", "bin.mjs"));
  }
  if (input.resourcesPath !== undefined && input.resourcesPath.trim() !== "") {
    candidates.push(
      NodePath.join(input.resourcesPath, "app.asar", "apps", "server", "dist", "bin.mjs"),
      NodePath.join(input.resourcesPath, "app.asar.unpacked", "apps", "server", "dist", "bin.mjs"),
    );
  }
  if (input.isPackaged !== true) {
    const repoRootFromDistElectron = NodePath.resolve(input.dirname, "..", "..", "..");
    candidates.push(
      NodePath.join(repoRootFromDistElectron, "apps", "server", "dist", "bin.mjs"),
      NodePath.join(repoRootFromDistElectron, "apps", "server", "src", "bin.ts"),
      NodePath.resolve(input.dirname, "..", "..", "server", "dist", "bin.mjs"),
      NodePath.resolve(input.dirname, "..", "..", "server", "src", "bin.ts"),
    );
  }
  return candidates.find((candidate) => NodeFS.existsSync(candidate));
}

const CONFLICTING_TRIAL_SERVER_ENV_NAMES = [
  "T3CODE_PORT",
  "T3CODE_HOST",
  "T3CODE_MODE",
  "T3CODE_LAN",
  "T3CODE_TAILSCALE_SERVE",
  "T3CODE_TAILSCALE_SERVE_PORT",
  "T3CODE_BOOTSTRAP_FD",
  "VITE_DEV_SERVER_URL",
  "T3CODE_DEV_AUTH_TOKEN",
  STABLE_UPDATE_ACTIVE_CONTEXT_ENV,
] as const;

export function buildDesktopAppImageTrialArgs(input: {
  readonly serverEntryPath: string;
  readonly port?: number;
  readonly baseDir?: string;
}): ReadonlyArray<string> {
  return [
    input.serverEntryPath,
    "serve",
    "--mode",
    "desktop",
    "--no-browser",
    "--host",
    "127.0.0.1",
    ...(input.port === undefined ? [] : ["--port", String(input.port)]),
    ...(input.baseDir === undefined ? [] : ["--base-dir", input.baseDir]),
  ];
}

/**
 * Runs the packaged desktop candidate's server in isolated headless trial mode under
 * `ELECTRON_RUN_AS_NODE=1` without opening any GUI window, forwarding IPC `prepared` and `stop`
 * messages between the backend server and the parent installer. When `port` is omitted, the
 * trial server binds loopback port `0` directly without releasing a pre-allocated port.
 */
export async function runDesktopAppImageTrial(input: {
  readonly execPath?: string;
  readonly serverEntryPath: string;
  readonly port?: number;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly sendParent?: (message: NodeChildProcess.Serializable) => void;
  readonly onParentMessage?: (
    listener: (message: NodeChildProcess.Serializable) => void,
  ) => () => void;
}): Promise<number> {
  const effectiveEnv: NodeJS.ProcessEnv = {
    ...(input.env ?? process.env),
  };
  const trialContext = parseDesktopTrialContext(effectiveEnv[STABLE_UPDATE_TRIAL_CONTEXT_ENV]);
  const trialBaseDir = (trialContext?.baseDir ?? effectiveEnv.T3CODE_HOME?.trim()) || undefined;

  for (const name of CONFLICTING_TRIAL_SERVER_ENV_NAMES) {
    delete effectiveEnv[name];
  }
  if (trialBaseDir !== undefined) {
    effectiveEnv.T3CODE_HOME = trialBaseDir;
  }
  effectiveEnv[STABLE_UPDATE_ROLE_ENV] = "desktop";
  effectiveEnv.ELECTRON_RUN_AS_NODE = "1";

  const child = NodeChildProcess.spawn(
    input.execPath ?? process.execPath,
    buildDesktopAppImageTrialArgs({
      serverEntryPath: input.serverEntryPath,
      ...(input.port === undefined ? {} : { port: input.port }),
      ...(trialBaseDir === undefined ? {} : { baseDir: trialBaseDir }),
    }),
    {
      env: effectiveEnv,
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );

  const sendParent =
    input.sendParent ??
    ((message: NodeChildProcess.Serializable) => {
      if (process.connected && process.send !== undefined) {
        process.send(message);
      }
    });

  let stopRequested = false;

  const onParentMessage = (message: NodeChildProcess.Serializable) => {
    const isStop =
      typeof message === "object" &&
      message !== null &&
      (message as Record<string, unknown>).type === "stop";
    if (isStop) {
      stopRequested = true;
    }
    if (child.connected && child.send !== undefined) {
      try {
        child.send(message);
      } catch {}
    }
    if (isStop) {
      child.kill("SIGTERM");
    }
  };

  let removeParentListener: (() => void) | undefined;
  if (input.onParentMessage !== undefined) {
    removeParentListener = input.onParentMessage(onParentMessage);
  } else {
    process.on("message", onParentMessage);
    removeParentListener = () => process.off("message", onParentMessage);
  }

  child.on("message", (message) => sendParent(message));

  try {
    return await new Promise<number>((resolve) => {
      child.once("error", () => resolve(1));
      child.once("exit", (code, signal) => {
        if (
          stopRequested &&
          (code === 0 ||
            code === 130 ||
            code === 143 ||
            signal === "SIGTERM" ||
            signal === "SIGINT")
        ) {
          resolve(0);
          return;
        }
        resolve(code ?? 1);
      });
    });
  } finally {
    removeParentListener?.();
  }
}
