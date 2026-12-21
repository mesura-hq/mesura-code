// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers -- Standalone built-web Playwright browser reload verifier runs directly under Node.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  parsePersistedStableUpdateOperation,
  STABLE_UPDATE_OPERATION_STORAGE_KEY,
  type StableUpdatePersistedOperation,
} from "../../../packages/client-runtime/src/stableUpdates/model.ts";
import {
  stableUpdatePaths,
  verifyStablePackage,
  writeSelectedRevisionFile,
} from "../../../packages/shared/src/stableUpdateInstaller.ts";
import { replaceFileDurably } from "../../../packages/shared/src/stableUpdateSnapshot.ts";
import {
  computeCheckoutSourceIdentity,
  computeWebAssetsDigest,
  type CheckoutSourceIdentity,
  type WebAssetsDigest,
} from "./buildProvenance.ts";
import {
  assertPathContainedInRoot,
  isValidRevision,
  parseFlagArgs,
  readStringFlag,
  validateIsolationRoot,
  type RefusalResult,
} from "./isolation.ts";

const REPO_ROOT = NodeURL.fileURLToPath(new URL("../../..", import.meta.url));
const DEFAULT_WEB_DIST = NodePath.join(REPO_ROOT, "apps", "web", "dist");
const SERVER_BIN_TS = NodePath.join(REPO_ROOT, "apps", "server", "src", "bin.ts");
const DRAFT_TEXT = "Phase 6 unsent draft preserved across coordinator outage and document reload";
const PREVIOUS_REVISION = "1".repeat(40);
const DISABLED_REAL_PROVIDERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "muse",
  "pi",
  "opencode",
  "antigravity",
  "kiro",
  "fx",
] as const;

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

export interface BrowserReloadEvidence {
  readonly status: "passed" | "failed";
  readonly mode: "built-web-playwright";
  readonly setupMode: "self-contained-two-host" | "external-backend";
  readonly observedAt: string;
  readonly webDistDir: string;
  readonly backendOrigin: string;
  readonly revision: string;
  readonly authorizeCount: number | null;
  readonly outboundAuthorizeRequests: number;
  readonly outageRejections: number;
  readonly renderedEditorVerified: boolean;
  readonly checks: {
    readonly "coordinator-temporarily-unreachable": boolean;
    readonly "same-pinned-operation": boolean;
    readonly "unsent-draft-preserved": boolean;
    readonly "no-second-authorization": boolean;
  };
  readonly pinnedUpdateId?: string;
  readonly pinnedIdempotencyKey?: string;
  readonly coordinatorEnvironmentId?: string;
  readonly provenance?: {
    readonly sourceIdentity: CheckoutSourceIdentity;
    readonly webDist: WebAssetsDigest;
    readonly vigiliaClientDigest?: WebAssetsDigest;
  };
  readonly reason?: string;
}

function refuse(reason: string, message: string): RefusalResult {
  return { status: "refused", reason, message };
}

function newestInstalledHeadlessShell(): string | undefined {
  const cache =
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    NodePath.join(NodeOS.homedir(), ".cache", "ms-playwright");
  if (!NodeFS.existsSync(cache)) return undefined;
  const platformDirs = [
    "chrome-headless-shell-linux64",
    "chrome-headless-shell-mac-arm64",
    "chrome-headless-shell-mac-x64",
  ];
  return NodeFS.readdirSync(cache)
    .filter((entry) => entry.startsWith("chromium_headless_shell-"))
    .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }))
    .flatMap((entry) =>
      platformDirs.map((dir) => NodePath.join(cache, entry, dir, "chrome-headless-shell")),
    )
    .find((executable) => {
      try {
        NodeFS.accessSync(executable, NodeFS.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
}

async function launchHeadlessBrowser() {
  const { chromium } = await import("playwright-core");
  try {
    return await chromium.launch({ headless: true });
  } catch (error) {
    if (!/Executable doesn't exist/u.test(String(error))) throw error;
    const executablePath = newestInstalledHeadlessShell();
    if (executablePath === undefined) throw error;
    return chromium.launch({ headless: true, executablePath });
  }
}

function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      server.close(() => {
        if (addr === null || typeof addr === "string") {
          reject(new Error("Could not reserve loopback port."));
        } else {
          resolve(addr.port);
        }
      });
    });
  });
}

/**
 * Incremental RFC 6455 WebSocket frame decoder used by our loopback proxy to inspect
 * client-to-server text frames (counting outbound `stableUpdates.authorize` and
 * `stableUpdates.status` RPC frames without modifying bytes on the wire).
 */
function createWsFrameObserver(onTextFrame: (text: string) => void) {
  let buffer: Buffer = Buffer.alloc(0);
  let upgraded = false;
  return (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    if (!upgraded) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      upgraded = true;
      buffer = buffer.subarray(headerEnd + 4);
    }
    while (buffer.length >= 2) {
      const first = buffer[0]!;
      const second = buffer[1]!;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let payloadLen = second & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buffer.length < offset + 2) return;
        payloadLen = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (buffer.length < offset + 8) return;
        const hi = buffer.readUInt32BE(offset);
        const lo = buffer.readUInt32BE(offset + 4);
        payloadLen = hi * 2 ** 32 + lo;
        offset += 8;
      }
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) return;
      const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
      offset += maskLen;
      const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
      buffer = buffer.subarray(offset + payloadLen);
      if (mask !== undefined) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] = payload[i]! ^ mask[i % 4]!;
        }
      }
      if (opcode === 1) {
        onTextFrame(payload.toString("utf8"));
      }
    }
  };
}

interface ToggleableCoordinatorProxy {
  readonly origin: string;
  readonly setAvailable: (available: boolean) => void;
  readonly outageRejections: () => number;
  readonly outboundAuthorizeRequests: () => number;
  readonly postRecoveryStatusRequests: () => number;
  readonly waitForOutageRejection: (timeoutMs: number) => Promise<boolean>;
  readonly waitForPostRecoveryStatus: (timeoutMs: number) => Promise<boolean>;
  readonly close: () => Promise<void>;
}

function isStaticAssetPath(pathname: string): boolean {
  return !(
    pathname.startsWith("/api/") ||
    pathname.startsWith("/ws") ||
    pathname.startsWith("/.well-known/") ||
    pathname.startsWith("/oauth/")
  );
}

function resolveStaticFile(webDistDir: string, urlPath: string): string {
  const cleanPath = decodeURIComponent(urlPath.split("?")[0] ?? "/");
  const relative = cleanPath === "/" ? "index.html" : cleanPath.replace(/^\/+/u, "");
  const candidate = NodePath.resolve(webDistDir, relative);
  if (
    candidate.startsWith(`${webDistDir}${NodePath.sep}`) &&
    NodeFS.existsSync(candidate) &&
    NodeFS.statSync(candidate).isFile()
  ) {
    return candidate;
  }
  return NodePath.join(webDistDir, "index.html");
}

async function startToggleableProxy(input: {
  readonly targetOrigin: string;
  readonly serveStaticDistDir?: string;
}): Promise<ToggleableCoordinatorProxy> {
  const backendUrl = new URL(input.targetOrigin);
  let available = true;
  let rejectedDuringOutage = 0;
  let outboundAuthorizeCount = 0;
  let recoveryArmed = false;
  let postRecoveryStatusCount = 0;
  const openSockets = new Set<NodeNet.Socket>();
  const outageWaiters: Array<() => void> = [];
  const recoveryWaiters: Array<() => void> = [];

  const notifyOutage = () => {
    rejectedDuringOutage += 1;
    while (outageWaiters.length > 0) outageWaiters.shift()!();
  };

  const inspectClientFrame = (text: string) => {
    if (text.includes("stableUpdates.authorize")) {
      outboundAuthorizeCount += 1;
    }
    if (recoveryArmed && available && text.includes("stableUpdates.status")) {
      postRecoveryStatusCount += 1;
      while (recoveryWaiters.length > 0) recoveryWaiters.shift()!();
    }
  };

  const server = NodeHttp.createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?")[0] ?? "/";
    if (input.serveStaticDistDir !== undefined && isStaticAssetPath(pathname)) {
      const filePath = resolveStaticFile(input.serveStaticDistDir, rawUrl);
      const ext = NodePath.extname(filePath).toLowerCase();
      res.writeHead(200, { "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream" });
      NodeFS.createReadStream(filePath).pipe(res);
      return;
    }
    if (!available) {
      notifyOutage();
      res.writeHead(503, {
        "content-type": "application/json; charset=utf-8",
        ...(typeof req.headers.origin === "string"
          ? {
              "access-control-allow-origin": req.headers.origin,
              "access-control-allow-credentials": "true",
            }
          : {}),
      });
      res.end(JSON.stringify({ error: "coordinator-temporarily-unreachable" }));
      return;
    }
    const proxyReq = NodeHttp.request(
      {
        hostname: backendUrl.hostname,
        port: Number(backendUrl.port || (backendUrl.protocol === "https:" ? 443 : 80)),
        path: rawUrl,
        method: req.method,
        headers: { ...req.headers },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
      }
      res.end(JSON.stringify({ error: "backend-unreachable" }));
    });
    req.pipe(proxyReq);
  });

  server.on("upgrade", (req, clientSocket, head) => {
    if (!available) {
      notifyOutage();
      clientSocket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const port = Number(backendUrl.port || (backendUrl.protocol === "https:" ? 443 : 80));
    const observeClient = createWsFrameObserver(inspectClientFrame);
    // Feed synthetic HTTP header separator since raw upgrade already consumed headers.
    observeClient(Buffer.from("\r\n\r\n"));
    const upstream = NodeNet.connect(port, backendUrl.hostname, () => {
      const lines = [`${req.method ?? "GET"} ${req.url ?? "/ws"} HTTP/1.1`];
      for (let index = 0; index < req.rawHeaders.length; index += 2) {
        const key = req.rawHeaders[index]!;
        const value = req.rawHeaders[index + 1] ?? "";
        // Disable permessage-deflate across the loopback observer proxy so RFC 6455 text frames
        // stay readable without altering application semantics.
        if (key.toLowerCase() === "sec-websocket-extensions") continue;
        lines.push(`${key}: ${value}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) {
        observeClient(head);
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.on("data", (chunk: Buffer) => {
        observeClient(chunk);
        upstream.write(chunk);
      });
    });
    openSockets.add(clientSocket as NodeNet.Socket);
    openSockets.add(upstream);
    const cleanup = () => {
      openSockets.delete(clientSocket as NodeNet.Socket);
      openSockets.delete(upstream);
      clientSocket.destroy();
      upstream.destroy();
    };
    clientSocket.on("close", cleanup);
    upstream.on("close", cleanup);
    upstream.on("error", cleanup);
    clientSocket.on("error", cleanup);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Failed to bind loopback browser reload proxy.");
  }

  return {
    origin: `http://127.0.0.1:${address.port}`,
    setAvailable: (next) => {
      const wasDown = !available;
      available = next;
      if (!next) {
        for (const socket of openSockets) socket.destroy();
        openSockets.clear();
      } else if (wasDown) {
        recoveryArmed = true;
      }
    },
    outageRejections: () => rejectedDuringOutage,
    outboundAuthorizeRequests: () => outboundAuthorizeCount,
    postRecoveryStatusRequests: () => postRecoveryStatusCount,
    waitForOutageRejection: (timeoutMs) =>
      rejectedDuringOutage > 0
        ? Promise.resolve(true)
        : new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(rejectedDuringOutage > 0), timeoutMs);
            timer.unref();
            outageWaiters.push(() => {
              clearTimeout(timer);
              resolve(true);
            });
          }),
    waitForPostRecoveryStatus: (timeoutMs) =>
      postRecoveryStatusCount > 0
        ? Promise.resolve(true)
        : new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(postRecoveryStatusCount > 0), timeoutMs);
            timer.unref();
            recoveryWaiters.push(() => {
              clearTimeout(timer);
              resolve(true);
            });
          }),
    close: async () => {
      for (const socket of openSockets) socket.destroy();
      openSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface ManagedServerProcess {
  readonly origin: string;
  readonly baseDir: string;
  readonly environmentId: string;
  readonly pairingToken: string;
  readonly stop: () => Promise<void>;
}

async function prepareIsolatedServerHome(baseDir: string, osHome: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.join(baseDir, "userdata"), { recursive: true, mode: 0o700 });
  await NodeFSP.mkdir(NodePath.join(baseDir, "bin"), { recursive: true, mode: 0o700 });
  await NodeFSP.mkdir(osHome, { recursive: true, mode: 0o700 });

  const noModelPath = NodePath.join(baseDir, "bin", "no-model");
  await NodeFSP.writeFile(
    noModelPath,
    '#!/bin/sh\necho "browser-reload isolated fixture disables live providers" >&2\nexit 1\n',
    { mode: 0o700 },
  );
  const settings = {
    defaultModelSelection: { instanceId: "devReplay", model: "multi-turn" },
    providerInstances: Object.fromEntries(
      DISABLED_REAL_PROVIDERS.map((driver) => [
        driver,
        {
          driver,
          enabled: false,
          ...(driver === "codex" ? { config: { binaryPath: noModelPath } } : {}),
        },
      ]),
    ),
  };
  await replaceFileDurably(
    NodePath.join(baseDir, "userdata", "settings.json"),
    `${JSON.stringify(settings, null, 2)}\n`,
  );
}

async function spawnIsolatedServer(input: {
  readonly baseDir: string;
  readonly osHome: string;
  readonly label: string;
  readonly port?: number;
  readonly devUrl?: string;
  readonly extraEnv?: Readonly<NodeJS.ProcessEnv>;
  readonly timeoutMs: number;
}): Promise<ManagedServerProcess> {
  const port = input.port ?? (await reserveLoopbackPort());
  const origin = `http://127.0.0.1:${port}`;
  const args = [
    SERVER_BIN_TS,
    "serve",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--base-dir",
    input.baseDir,
    "--no-browser",
    ...(input.devUrl === undefined ? [] : ["--dev-url", input.devUrl]),
  ];
  const child = NodeChildProcess.spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env: {
      PATH: `${NodePath.join(input.baseDir, "bin")}:${process.env.PATH ?? ""}`,
      HOME: input.osHome,
      T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
      T3CODE_ENVIRONMENT_LABEL: input.label,
      T3CODE_ENVIRONMENT_MACHINE_KIND: input.label === "Laptop" ? "laptop" : "server",
      ...input.extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4_000);
  });

  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        resolve();
      }, 4_000);
      timer.unref();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  let pairingToken: string | undefined;
  let lineBuffer = "";
  const tokenPromise = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Isolated ${input.label} server did not emit startup token within ${input.timeoutMs}ms: ${stderrTail.trim()}`,
        ),
      );
    }, input.timeoutMs);
    timer.unref();
    child.stdout?.on("data", (chunk: Buffer) => {
      lineBuffer += chunk.toString("utf8");
      const lines = lineBuffer.split(/\r?\n/u);
      lineBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const match = /^Token:\s*(\S+)/u.exec(line.trim());
        if (match?.[1] !== undefined && pairingToken === undefined) {
          pairingToken = match[1];
          clearTimeout(timer);
          resolve(pairingToken);
        }
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (pairingToken === undefined) {
        reject(
          new Error(
            `Isolated ${input.label} server exited before ready (exit=${String(code ?? signal)}): ${stderrTail.trim()}`,
          ),
        );
      }
    });
  });

  try {
    const token = await tokenPromise;
    // Wait until /.well-known/t3/environment answers cleanly and returns environmentId.
    const deadline = Date.now() + input.timeoutMs;
    let environmentId: string | undefined;
    while (Date.now() < deadline && environmentId === undefined) {
      const res = await fetch(`${origin}/.well-known/t3/environment`, {
        signal: AbortSignal.timeout(2_000),
      }).catch(() => undefined);
      if (res?.ok) {
        const body = (await res.json().catch(() => undefined)) as
          | { readonly environmentId?: unknown }
          | undefined;
        if (typeof body?.environmentId === "string" && body.environmentId.trim() !== "") {
          environmentId = body.environmentId.trim();
          break;
        }
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 60));
    }
    if (environmentId === undefined) {
      throw new Error(`Isolated ${input.label} server did not expose environmentId.`);
    }
    return { origin, baseDir: input.baseDir, environmentId, pairingToken: token, stop };
  } catch (cause) {
    await stop();
    throw cause;
  }
}

function runServerCliSync(input: {
  readonly args: ReadonlyArray<string>;
  readonly baseDir: string;
  readonly osHome: string;
  readonly stdin?: string;
}): string {
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [SERVER_BIN_TS, ...input.args, "--base-dir", input.baseDir],
    {
      cwd: REPO_ROOT,
      env: {
        PATH: `${NodePath.join(input.baseDir, "bin")}:${process.env.PATH ?? ""}`,
        HOME: input.osHome,
      },
      input: input.stdin,
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
    },
  );
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(
      `Server CLI (${input.args[0] ?? ""}) failed (exit=${String(result.status)}): ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return result.stdout;
}

async function seedProjectAndThreadOnLaptop(input: {
  readonly laptop: ManagedServerProcess;
  readonly osHome: string;
  readonly workspaceRoot: string;
}): Promise<{ readonly threadId: string }> {
  await NodeFSP.mkdir(input.workspaceRoot, { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(
    NodePath.join(input.workspaceRoot, "README.md"),
    "Mesura Phase 6 browser reload disposable workspace.\n",
  );
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: input.osHome,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "Browser Reload",
    GIT_AUTHOR_EMAIL: "reload@example.invalid",
    GIT_COMMITTER_NAME: "Browser Reload",
    GIT_COMMITTER_EMAIL: "reload@example.invalid",
  };
  for (const args of [
    ["init", "--quiet", "--initial-branch=main", input.workspaceRoot],
    ["-C", input.workspaceRoot, "add", "README.md"],
    ["-C", input.workspaceRoot, "commit", "--quiet", "-m", "init"],
  ]) {
    const res = NodeChildProcess.spawnSync("git", args, {
      env: gitEnv,
      encoding: "utf8",
      timeout: 10_000,
      killSignal: "SIGKILL",
    });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    }
  }

  const bearerToken = runServerCliSync({
    args: ["auth", "session", "issue", "--token-only", "--label", "browser-reload"],
    baseDir: input.laptop.baseDir,
    osHome: input.osHome,
  }).trim();

  const createRes = await fetch(`${input.laptop.origin}/api/projects/mutate`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${bearerToken}`,
    },
    body: JSON.stringify({
      type: "project.create",
      commandId: `browser-reload-project-${NodeCrypto.randomUUID()}`,
      projectId: `browser-reload-proj-${NodeCrypto.randomUUID().slice(0, 8)}`,
      title: "Reload Project",
      workspaceRoot: input.workspaceRoot,
    }),
  });
  if (!createRes.ok) {
    throw new Error(`Failed to seed project on isolated laptop (${createRes.status}).`);
  }

  // Until the first ACP probe finishes, devReplay advertises only its placeholder `default` model
  // (matching `scripts/scenarios/t3.ts`). Retry until `multi-turn` is advertised.
  let threadOut: string | undefined;
  let lastThreadErr = "";
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      threadOut = runServerCliSync({
        args: [
          "thread",
          "start",
          input.workspaceRoot,
          "Seed thread for browser reload verification",
          "--title",
          "Reload Draft Thread",
          "--provider",
          "devReplay",
          "--model",
          "multi-turn",
          "--wait",
          "--json",
        ],
        baseDir: input.laptop.baseDir,
        osHome: input.osHome,
      });
      break;
    } catch (cause) {
      lastThreadErr = cause instanceof Error ? cause.message : String(cause);
      if (!lastThreadErr.includes("is not advertised by provider devReplay")) {
        throw cause;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
  }
  if (threadOut === undefined) {
    throw new Error(lastThreadErr || "devReplay did not advertise multi-turn model in time.");
  }
  const parsed = JSON.parse(threadOut.trim().split("\n").at(-1) ?? "{}") as {
    readonly threadId?: unknown;
  };
  if (typeof parsed.threadId !== "string" || parsed.threadId.trim() === "") {
    throw new Error("Could not parse seeded threadId from isolated laptop server.");
  }
  return { threadId: parsed.threadId };
}

async function startLoopbackChecksStub(revision: string): Promise<{
  readonly origin: string;
  readonly trustedSource: string;
  readonly close: () => Promise<void>;
}> {
  const nowIso = new Date().toISOString();
  let stubOrigin = "";
  const server = NodeHttp.createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (pathname === "/mesura/mesura-code/info/refs") {
      // Dumb Git HTTP protocol response for `git ls-remote --heads origin refs/heads/main`.
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(`${revision}\trefs/heads/main\n`);
      return;
    }
    if (pathname === "/mesura/mesura-code/HEAD") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("ref: refs/heads/main\n");
      return;
    }
    if (pathname.endsWith("/actions/workflows/ci.yml/runs")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          total_count: 1,
          workflow_runs: [
            {
              id: 1001,
              name: "CI",
              path: ".github/workflows/ci.yml",
              head_sha: revision,
              head_branch: "main",
              event: "push",
              status: "completed",
              conclusion: "success",
              html_url: `${stubOrigin}/mesura/mesura-code/actions/runs/1001`,
              updated_at: nowIso,
              created_at: nowIso,
            },
          ],
        }),
      );
      return;
    }
    if (pathname.endsWith("/actions/runs/1001/jobs")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          total_count: 1,
          jobs: [
            {
              id: 2001,
              run_id: 1001,
              name: "Check",
              head_sha: revision,
              status: "completed",
              conclusion: "success",
              html_url: `${stubOrigin}/mesura/mesura-code/actions/runs/1001/job/2001`,
              completed_at: nowIso,
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Failed to bind loopback checks stub.");
  }
  stubOrigin = `http://127.0.0.1:${addr.port}`;
  return {
    origin: stubOrigin,
    trustedSource: `${stubOrigin}/mesura/mesura-code`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function prepareLoopbackSourceRepo(input: {
  readonly sourceRepoDir: string;
  readonly osHome: string;
  readonly trustedSource: string;
  readonly revision: string;
}): Promise<void> {
  await NodeFSP.mkdir(input.sourceRepoDir, { recursive: true, mode: 0o700 });
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: input.osHome,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const args of [
    ["init", "--quiet", "--initial-branch=main", input.sourceRepoDir],
    ["-C", input.sourceRepoDir, "remote", "add", "origin", input.trustedSource],
  ]) {
    const res = NodeChildProcess.spawnSync("git", args, {
      env: gitEnv,
      encoding: "utf8",
      timeout: 10_000,
      killSignal: "SIGKILL",
    });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    }
  }
  // If `revision` exists in this checkout, link its object store read-only via alternates so
  // `git cat-file -e <revision>^{commit}` succeeds instantaneously with zero fetches.
  const hasCommit = NodeChildProcess.spawnSync(
    "git",
    ["-C", REPO_ROOT, "cat-file", "-e", `${input.revision}^{commit}`],
    { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" },
  );
  if (hasCommit.status === 0) {
    const commonDirRes = NodeChildProcess.spawnSync(
      "git",
      ["-C", REPO_ROOT, "rev-parse", "--git-common-dir"],
      { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" },
    );
    const commonDir = commonDirRes.stdout.trim();
    if (commonDirRes.status === 0 && commonDir.length > 0) {
      const resolvedObjects = NodePath.resolve(REPO_ROOT, commonDir, "objects");
      const infoDir = NodePath.join(input.sourceRepoDir, ".git", "objects", "info");
      await NodeFSP.mkdir(infoDir, { recursive: true, mode: 0o700 });
      await NodeFSP.writeFile(NodePath.join(infoDir, "alternates"), `${resolvedObjects}\n`, {
        mode: 0o600,
      });
    }
  }
}

async function seedPreparedPackageForReload(input: {
  readonly packagesRoot: string;
  readonly role: "vigilia" | "desktop";
  readonly revision: string;
}) {
  const packageDirectory = NodePath.join(input.packagesRoot, input.role, input.revision);
  const entrypoint = input.role === "vigilia" ? "t3" : "Mesura.AppImage";
  const body = `#!/bin/sh\necho "reload-fixture:${input.role}:${input.revision}"\n`;
  await NodeFSP.mkdir(packageDirectory, { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(NodePath.join(packageDirectory, entrypoint), body, { mode: 0o700 });
  const sha256 = NodeCrypto.createHash("sha256").update(body).digest("hex");
  const manifestBody = JSON.stringify(
    {
      product: "mesura-code",
      channel: "stable",
      revision: input.revision,
      platform: "linux",
      arch: "x64",
      role: input.role,
      artifactKind: input.role === "vigilia" ? "server-runtime" : "linux-appimage",
      entrypoint,
      sha256,
    },
    null,
    2,
  );
  await NodeFSP.writeFile(NodePath.join(packageDirectory, "manifest.json"), `${manifestBody}\n`);
  const verified = await verifyStablePackage({
    packageDirectory,
    role: input.role,
    platform: "linux",
    arch: "x64",
  });
  if (!verified.ok) {
    throw new Error(
      `Failed to verify reload fixture package for ${input.role}: ${verified.reason}`,
    );
  }
  return verified.pkg;
}

function readCoordinatorAuthorizeSnapshot(coordinatorStatePath: string):
  | {
      readonly count: number;
      readonly attempts: ReadonlyArray<{
        readonly updateId?: string;
        readonly revision?: string;
        readonly idempotencyKey?: string;
      }>;
    }
  | undefined {
  try {
    const raw = JSON.parse(NodeFS.readFileSync(coordinatorStatePath, "utf8")) as {
      readonly attempts?: ReadonlyArray<{
        readonly updateId?: string;
        readonly revision?: string;
        readonly idempotencyKey?: string;
      }>;
    };
    if (!Array.isArray(raw.attempts)) return undefined;
    return { count: raw.attempts.length, attempts: raw.attempts };
  } catch {
    return undefined;
  }
}

/**
 * Runs disposable headless Chromium reload verification against built `apps/web/dist`.
 * Without `--backend-origin`, boots an isolated Laptop + Vigilia loopback pair, drops only
 * Vigilia across `page.reload()`, and verifies draft preservation and single authorization.
 */
export async function runBrowserReloadVerification(input: {
  readonly root: string;
  readonly webDistDir: string;
  readonly revision: string;
  readonly backendOrigin?: string;
  readonly pairingToken?: string;
  readonly coordinatorStateFile?: string;
  readonly vigiliaPackageDir?: string;
  readonly sourceRepoDir?: string;
  readonly candidatePathsFile?: string;
  readonly outputPath?: string;
  readonly timeoutMs?: number;
}): Promise<BrowserReloadEvidence | RefusalResult> {
  const rootCheck = validateIsolationRoot(input.root);
  if (!rootCheck.ok) return rootCheck.refusal;
  const realRoot = rootCheck.root;

  if (!isValidRevision(input.revision)) {
    return refuse("invalid-revision", "browser-reload requires a valid 40-char hex --revision.");
  }

  const resolvedDist = NodePath.resolve(input.webDistDir);
  if (!NodeFS.existsSync(NodePath.join(resolvedDist, "index.html"))) {
    return refuse(
      "web-dist-missing",
      `Built web assets not found at ${resolvedDist}. Build apps/web first before running browser-reload.`,
    );
  }

  const selfContained = input.backendOrigin === undefined;
  if (!selfContained) {
    let backendUrl: URL;
    try {
      backendUrl = new URL(input.backendOrigin!);
    } catch {
      return refuse(
        "invalid-backend-origin",
        `Invalid --backend-origin URL: ${input.backendOrigin}`,
      );
    }
    if (
      backendUrl.hostname !== "127.0.0.1" &&
      backendUrl.hostname !== "::1" &&
      backendUrl.hostname !== "localhost"
    ) {
      return refuse(
        "non-loopback-origin-refused",
        `Refusing non-loopback backend origin ${input.backendOrigin}; isolated loopback only.`,
      );
    }
    if (input.coordinatorStateFile === undefined) {
      return refuse(
        "missing-coordinator-state",
        "External --backend-origin mode requires --coordinator-state <path> inside --root to verify exact authorization count (never defaulted).",
      );
    }
  }

  let resolvedStateFile: string | undefined;
  if (input.coordinatorStateFile !== undefined) {
    const stateCheck = assertPathContainedInRoot(
      realRoot,
      input.coordinatorStateFile,
      "coordinatorStateFile",
    );
    if (!stateCheck.ok) return stateCheck.refusal;
    resolvedStateFile = stateCheck.resolved;
  }

  let resolvedOutput: string | undefined;
  if (input.outputPath !== undefined) {
    const outCheck = assertPathContainedInRoot(realRoot, input.outputPath, "output");
    if (!outCheck.ok) return outCheck.refusal;
    resolvedOutput = outCheck.resolved;
  }

  // P1-6: Verify both the checkout source tree running this probe AND the built web assets.
  const sourceRepoDir = NodePath.resolve(input.sourceRepoDir ?? REPO_ROOT);
  const sourceCheck = computeCheckoutSourceIdentity({
    expectedRevision: input.revision,
    repoRoot: sourceRepoDir,
    ...(input.candidatePathsFile === undefined
      ? {}
      : { candidatePathsFile: input.candidatePathsFile }),
  });
  if (!sourceCheck.ok) {
    return refuse(sourceCheck.reason, sourceCheck.message);
  }
  if (!sourceCheck.identity.matched) {
    return refuse(
      "source-revision-mismatch",
      `Checkout at ${sourceRepoDir} (workingTree=${sourceCheck.identity.workingTreeSha}, head=${sourceCheck.identity.headCommitSha}, dirty=${String(sourceCheck.identity.dirty)}) does not match requested --revision ${input.revision}.`,
    );
  }

  const webDistCheck = computeWebAssetsDigest(resolvedDist, {
    checkFreshnessAgainstRepoRoot: sourceRepoDir,
  });
  if (!webDistCheck.ok) {
    return refuse(webDistCheck.reason, webDistCheck.message);
  }
  if (webDistCheck.digest.freshAgainstSources === false) {
    return refuse(
      "stale-web-dist",
      `Built web assets at ${resolvedDist} are older than source file ${webDistCheck.digest.staleSourceFile ?? "unknown"}; rebuild apps/web before running browser-reload.`,
    );
  }

  let vigiliaClientDigest: WebAssetsDigest | undefined;
  if (input.vigiliaPackageDir !== undefined) {
    const pkgCheck = assertPathContainedInRoot(
      realRoot,
      input.vigiliaPackageDir,
      "vigiliaPackageDir",
    );
    if (!pkgCheck.ok) return pkgCheck.refusal;
    const clientDir = NodePath.join(pkgCheck.resolved, "client");
    const clientCheck = computeWebAssetsDigest(clientDir);
    if (!clientCheck.ok) {
      return refuse(
        "web-dist-package-mismatch",
        `Vigilia package client assets missing or invalid at ${clientDir}: ${clientCheck.message}`,
      );
    }
    if (
      clientCheck.digest.bundleSha256 !== webDistCheck.digest.bundleSha256 ||
      clientCheck.digest.indexHtmlSha256 !== webDistCheck.digest.indexHtmlSha256
    ) {
      return refuse(
        "web-dist-package-mismatch",
        `Built web dist (${webDistCheck.digest.bundleSha256}) does not match packaged Vigilia client assets (${clientCheck.digest.bundleSha256}).`,
      );
    }
    vigiliaClientDigest = clientCheck.digest;
  }

  const provenance = {
    sourceIdentity: sourceCheck.identity,
    webDist: webDistCheck.digest,
    ...(vigiliaClientDigest === undefined ? {} : { vigiliaClientDigest }),
  };

  const timeoutMs = input.timeoutMs ?? 60_000;
  const setupMode: BrowserReloadEvidence["setupMode"] = selfContained
    ? "self-contained-two-host"
    : "external-backend";

  let laptopServer: ManagedServerProcess | undefined;
  let laptopProxy: ToggleableCoordinatorProxy | undefined;
  let vigiliaServer: ManagedServerProcess | undefined;
  let checksStub:
    | {
        readonly origin: string;
        readonly trustedSource: string;
        readonly close: () => Promise<void>;
      }
    | undefined;
  let coordinatorProxy: ToggleableCoordinatorProxy | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>> | undefined;
  let observedBackendOrigin = input.backendOrigin ?? "self-contained";
  let ownedWorkRoot: string | undefined;

  try {
    let pageStartUrl: string;
    let laptopAppOrigin: string | undefined;
    let vigiliaProxyOrigin: string | undefined;
    let vigiliaPairingToken: string | undefined;
    let seededThreadId: string | undefined;
    let expectedCoordinatorEnvId: string | undefined;

    if (selfContained) {
      // Always allocate a fresh per-run directory via mkdtemp; never recursively delete any
      // preexisting operator directory named `browser-reload`.
      const workRoot = await NodeFSP.mkdtemp(NodePath.join(realRoot, "browser-reload-run-"));
      await NodeFSP.chmod(workRoot, 0o700);
      ownedWorkRoot = workRoot;
      const osHome = NodePath.join(workRoot, "os-home");
      const laptopHome = NodePath.join(workRoot, "laptop-home");
      const vigiliaHome = NodePath.join(workRoot, "vigilia-home");
      await prepareIsolatedServerHome(laptopHome, osHome);
      await prepareIsolatedServerHome(vigiliaHome, osHome);

      const laptopPort = await reserveLoopbackPort();
      laptopProxy = await startToggleableProxy({
        targetOrigin: `http://127.0.0.1:${laptopPort}`,
        serveStaticDistDir: resolvedDist,
      });
      laptopAppOrigin = laptopProxy.origin;

      laptopServer = await spawnIsolatedServer({
        baseDir: laptopHome,
        osHome,
        label: "Laptop",
        port: laptopPort,
        devUrl: laptopProxy.origin,
        timeoutMs,
      });
      observedBackendOrigin = laptopServer.origin;

      const seeded = await seedProjectAndThreadOnLaptop({
        laptop: laptopServer,
        osHome,
        workspaceRoot: NodePath.join(workRoot, "workspace", "reload-project"),
      });
      seededThreadId = seeded.threadId;

      // Mint a separate pairing code on Laptop and link Vigilia -> Laptop over stdin (zero secrets in argv).
      const pairOut = runServerCliSync({
        args: ["pair"],
        baseDir: laptopHome,
        osHome,
      });
      const laptopPeerToken =
        /#token=([^\s]+)/u.exec(pairOut)?.[1] ?? /Token:\s*(\S+)/u.exec(pairOut)?.[1];
      if (laptopPeerToken === undefined) {
        throw new Error("Could not mint peer-link pairing token on isolated laptop.");
      }

      // Give Vigilia a deterministic durable environment-id before linking and booting.
      const vigiliaEnvId = `env-reload-vigilia-${NodeCrypto.randomUUID().slice(0, 8)}`;
      await NodeFSP.writeFile(
        stableUpdatePaths(vigiliaHome).environmentIdFile,
        `${vigiliaEnvId}\n`,
        { mode: 0o600 },
      );
      await writeSelectedRevisionFile(vigiliaHome, PREVIOUS_REVISION);
      await writeSelectedRevisionFile(laptopHome, PREVIOUS_REVISION);

      runServerCliSync({
        args: ["environment", "link", "--from", "-"],
        baseDir: vigiliaHome,
        osHome,
        stdin: `${laptopServer.origin} ${laptopPeerToken}\n`,
      });

      const packagesRoot = NodePath.join(workRoot, "packages");
      const vigPkg = await seedPreparedPackageForReload({
        packagesRoot,
        role: "vigilia",
        revision: input.revision,
      });
      const deskPkg = await seedPreparedPackageForReload({
        packagesRoot,
        role: "desktop",
        revision: input.revision,
      });

      checksStub = await startLoopbackChecksStub(input.revision);
      const sourceRepoDir = NodePath.join(workRoot, "source-repo");
      await prepareLoopbackSourceRepo({
        sourceRepoDir,
        osHome,
        trustedSource: checksStub.trustedSource,
        revision: input.revision,
      });

      const nowIso = new Date().toISOString();
      const coordinatorStatePath = NodePath.join(
        vigiliaHome,
        "userdata",
        "stable-update-coordinator.json",
      );
      await replaceFileDurably(
        coordinatorStatePath,
        `${JSON.stringify(
          {
            version: 1,
            observedMain: { revision: input.revision, changedAtMs: Date.now() },
            knownHostRevisions: {
              [vigiliaEnvId]: PREVIOUS_REVISION,
              [laptopServer.environmentId]: PREVIOUS_REVISION,
            },
            preparedRevisions: {
              [input.revision]: {
                revision: input.revision,
                source: checksStub.trustedSource,
                priority: "interactive",
                preparedAt: nowIso,
                packages: {
                  [vigiliaEnvId]: {
                    packageDirectory: vigPkg.packageDirectory,
                    packageId: vigPkg.packageId,
                    sha256: vigPkg.sha256,
                    ...(vigPkg.manifestSha256 === undefined
                      ? {}
                      : { manifestSha256: vigPkg.manifestSha256 }),
                  },
                  [laptopServer.environmentId]: {
                    packageDirectory: deskPkg.packageDirectory,
                    packageId: deskPkg.packageId,
                    sha256: deskPkg.sha256,
                    ...(deskPkg.manifestSha256 === undefined
                      ? {}
                      : { manifestSha256: deskPkg.manifestSha256 }),
                  },
                },
              },
            },
            downloads: {},
            attempts: [],
          },
          null,
          2,
        )}\n`,
      );
      resolvedStateFile = coordinatorStatePath;

      vigiliaServer = await spawnIsolatedServer({
        baseDir: vigiliaHome,
        osHome,
        label: "Vigilia",
        devUrl: laptopAppOrigin,
        extraEnv: {
          MESURA_STABLE_UPDATE_ROLE: "vigilia",
          MESURA_STABLE_UPDATE_TRUSTED_SOURCE: checksStub.trustedSource,
          MESURA_STABLE_UPDATE_SOURCE_REPO: sourceRepoDir,
          MESURA_STABLE_UPDATE_LAPTOP_ENVIRONMENT_ID: laptopServer.environmentId,
          MESURA_STABLE_UPDATE_CHECKS_API_BASE_URL: checksStub.origin,
        },
        timeoutMs,
      });
      expectedCoordinatorEnvId = vigiliaServer.environmentId;

      coordinatorProxy = await startToggleableProxy({ targetOrigin: vigiliaServer.origin });
      vigiliaProxyOrigin = coordinatorProxy.origin;
      vigiliaPairingToken = vigiliaServer.pairingToken;
      pageStartUrl = `${laptopAppOrigin}/pair#token=${encodeURIComponent(laptopServer.pairingToken)}`;
    } else {
      coordinatorProxy = await startToggleableProxy({
        targetOrigin: input.backendOrigin!,
        serveStaticDistDir: resolvedDist,
      });
      pageStartUrl =
        input.pairingToken !== undefined
          ? `${coordinatorProxy.origin}/pair#token=${encodeURIComponent(input.pairingToken)}`
          : `${coordinatorProxy.origin}/`;
    }

    browser = await launchHeadlessBrowser();
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);

    await page.goto(pageStartUrl, { waitUntil: "domcontentloaded" });
    const hostsButton = page.getByRole("button", { name: "Hosts", exact: true });
    await hostsButton.waitFor({ state: "visible", timeout: timeoutMs });

    if (
      selfContained &&
      laptopAppOrigin !== undefined &&
      vigiliaProxyOrigin !== undefined &&
      vigiliaPairingToken !== undefined
    ) {
      // Link the remote Vigilia coordinator through the real UI Settings > Connections flow.
      await page.goto(`${laptopAppOrigin}/settings/connections`, {
        waitUntil: "domcontentloaded",
      });
      const addEnvButton = page
        .getByRole("button", { name: "Add environment", exact: true })
        .first();
      await addEnvButton.waitFor({ state: "visible", timeout: timeoutMs });
      await addEnvButton.click();
      const dialog = page.getByRole("dialog", { name: "Add Environment", exact: true });
      await dialog.waitFor({ state: "visible", timeout: timeoutMs });
      await dialog.getByPlaceholder("backend.example.com").fill(vigiliaProxyOrigin);
      await dialog.getByPlaceholder("PAIRCODE").fill(vigiliaPairingToken);
      await dialog.getByRole("button", { name: "Add environment", exact: true }).click();
      try {
        await dialog.waitFor({ state: "hidden", timeout: 15_000 });
      } catch (dialogErr) {
        const dialogText = ((await dialog.textContent().catch(() => "")) ?? "").trim();
        throw new Error(
          `Add Environment dialog did not close (${dialogText || (dialogErr instanceof Error ? dialogErr.message : String(dialogErr))})`,
          { cause: dialogErr },
        );
      }
      const settingsDialog = page.getByRole("dialog", { name: "Settings", exact: true });
      if (await settingsDialog.isVisible().catch(() => false)) {
        await settingsDialog.getByRole("button", { name: "Close", exact: true }).click();
      } else {
        await page.goto(`${laptopAppOrigin}/`, { waitUntil: "domcontentloaded" });
      }
      await hostsButton.waitFor({ state: "visible", timeout: timeoutMs });

      if (seededThreadId !== undefined) {
        const threadRow = page.locator(`[data-sidebar-row$=":${seededThreadId}"]`).first();
        await threadRow.waitFor({ state: "visible", timeout: timeoutMs });
        await threadRow.click();
      }
    }

    const composer = page.getByTestId("composer-editor");
    await composer.waitFor({ state: "visible", timeout: timeoutMs });
    await composer.click();
    await page.keyboard.type(DRAFT_TEXT);
    await page
      .waitForFunction(
        (expected) => {
          const el = document.querySelector('[data-testid="composer-editor"]');
          return el !== null && (el.textContent ?? "").includes(expected);
        },
        DRAFT_TEXT,
        { timeout: timeoutMs },
      )
      .catch((cause) => {
        throw new Error(
          `Step draft-typed failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        );
      });

    const beforeSnapshot = readCoordinatorAuthorizeSnapshot(resolvedStateFile!);
    if (beforeSnapshot === undefined) {
      throw new Error(`Could not read baseline coordinator state at ${resolvedStateFile}.`);
    }

    // Wait for the built web app to discover the Vigilia coordinator and enable the Update trigger.
    const updateControl = page.locator('[data-stable-update-trigger="true"]').first();
    await updateControl.waitFor({ state: "visible", timeout: timeoutMs }).catch((cause) => {
      throw new Error(
        `Step update-trigger-visible failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    });
    await page
      .waitForFunction(
        () => {
          const btn = document.querySelector('[data-stable-update-trigger="true"]');
          return (
            btn !== null &&
            !btn.hasAttribute("disabled") &&
            btn.getAttribute("aria-disabled") !== "true"
          );
        },
        undefined,
        { timeout: timeoutMs },
      )
      .catch(async (cause) => {
        const diag = await page
          .evaluate(() => {
            const btn = document.querySelector('[data-stable-update-trigger="true"]');
            return {
              hasBtn: btn !== null,
              disabled: btn?.hasAttribute("disabled") ?? null,
              ariaDisabled: btn?.getAttribute("aria-disabled") ?? null,
              text: btn?.textContent ?? null,
              sessionStorageKeys: Object.keys(window.sessionStorage),
            };
          })
          .catch(() => null);
        throw new Error(
          `Step update-trigger-enabled failed (${JSON.stringify(diag)}): ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        );
      });

    await updateControl.click();

    // Event-driven wait: await BOTH sessionStorage persistence with the real key AND durable
    // coordinator state commit matching `input.revision` (no timed sleeps).
    await page
      .waitForFunction(
        ({ storageKey, expectedRevision }) => {
          const raw = window.sessionStorage.getItem(storageKey);
          if (raw === null) return false;
          try {
            const parsed = JSON.parse(raw) as {
              readonly revision?: unknown;
              readonly updateId?: unknown;
              readonly idempotencyKey?: unknown;
            };
            return (
              parsed.revision === expectedRevision &&
              typeof parsed.updateId === "string" &&
              parsed.updateId.length > 0 &&
              typeof parsed.idempotencyKey === "string" &&
              parsed.idempotencyKey.length > 0
            );
          } catch {
            return false;
          }
        },
        { storageKey: STABLE_UPDATE_OPERATION_STORAGE_KEY, expectedRevision: input.revision },
        { timeout: timeoutMs },
      )
      .catch(async (cause) => {
        const raw = await page
          .evaluate(
            (key) => window.sessionStorage.getItem(key),
            STABLE_UPDATE_OPERATION_STORAGE_KEY,
          )
          .catch(() => null);
        const snap = readCoordinatorAuthorizeSnapshot(resolvedStateFile!);
        throw new Error(
          `Step persisted-operation-committed failed (sessionStorage=${String(raw)}, attempts=${String(snap?.count ?? null)}, outboundAuth=${String(coordinatorProxy?.outboundAuthorizeRequests() ?? 0)}): ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        );
      });

    const persistedBeforeRaw = await page.evaluate(
      (storageKey) => window.sessionStorage.getItem(storageKey),
      STABLE_UPDATE_OPERATION_STORAGE_KEY,
    );
    const parsedBefore: StableUpdatePersistedOperation | null =
      parsePersistedStableUpdateOperation(persistedBeforeRaw);

    // Block ONLY the remote coordinator while Laptop-primary stays reachable, then reload document.
    coordinatorProxy.setAvailable(false);
    await page.reload({ waitUntil: "domcontentloaded" });

    // Event-driven wait for the reloaded app to actually hit the blocked remote coordinator.
    const outageObserved = await coordinatorProxy.waitForOutageRejection(timeoutMs);

    // While coordinator is STILL unreachable: observe rendered unsent editor AND persisted operation.
    await composer.waitFor({ state: "visible", timeout: timeoutMs });
    await page.waitForFunction(
      (expected) => {
        const el = document.querySelector('[data-testid="composer-editor"]');
        return el !== null && (el.textContent ?? "").includes(expected);
      },
      DRAFT_TEXT,
      { timeout: timeoutMs },
    );
    const editorTextDuringOutage = (await composer.textContent()) ?? "";
    const persistedDuringOutageRaw = await page.evaluate(
      (storageKey) => window.sessionStorage.getItem(storageKey),
      STABLE_UPDATE_OPERATION_STORAGE_KEY,
    );
    const parsedDuringOutage = parsePersistedStableUpdateOperation(persistedDuringOutageRaw);

    // Restore remote coordinator availability and wait for an actual post-recovery status probe.
    coordinatorProxy.setAvailable(true);
    const recoveredStatusObserved = await coordinatorProxy.waitForPostRecoveryStatus(timeoutMs);

    // Observe the rendered editor text AFTER recovery as well (never substituting localStorage).
    await composer.waitFor({ state: "visible", timeout: timeoutMs });
    const editorTextAfterRecovery = (await composer.textContent()) ?? "";
    const persistedAfterRaw = await page.evaluate(
      (storageKey) => window.sessionStorage.getItem(storageKey),
      STABLE_UPDATE_OPERATION_STORAGE_KEY,
    );
    const parsedAfter = parsePersistedStableUpdateOperation(persistedAfterRaw);

    const afterSnapshot = readCoordinatorAuthorizeSnapshot(resolvedStateFile!);
    const authorizeDelta =
      afterSnapshot === undefined ? null : afterSnapshot.count - beforeSnapshot.count;
    const outboundAuthorizeRequests = coordinatorProxy.outboundAuthorizeRequests();
    const committedAttempt = afterSnapshot?.attempts.at(-1);

    const samePinnedOperation =
      parsedBefore !== null &&
      parsedDuringOutage !== null &&
      parsedAfter !== null &&
      parsedBefore.revision === input.revision &&
      parsedDuringOutage.revision === input.revision &&
      parsedAfter.revision === input.revision &&
      typeof parsedBefore.updateId === "string" &&
      parsedBefore.updateId.length > 0 &&
      parsedDuringOutage.updateId === parsedBefore.updateId &&
      parsedAfter.updateId === parsedBefore.updateId &&
      parsedDuringOutage.idempotencyKey === parsedBefore.idempotencyKey &&
      parsedAfter.idempotencyKey === parsedBefore.idempotencyKey &&
      parsedDuringOutage.coordinatorEnvironmentId === parsedBefore.coordinatorEnvironmentId &&
      parsedAfter.coordinatorEnvironmentId === parsedBefore.coordinatorEnvironmentId &&
      (expectedCoordinatorEnvId === undefined ||
        parsedAfter.coordinatorEnvironmentId === expectedCoordinatorEnvId) &&
      committedAttempt?.updateId === parsedBefore.updateId &&
      committedAttempt.revision === input.revision;

    const renderedEditorVerified =
      editorTextDuringOutage.includes(DRAFT_TEXT) && editorTextAfterRecovery.includes(DRAFT_TEXT);
    const noSecondAuthorization =
      recoveredStatusObserved && authorizeDelta === 1 && outboundAuthorizeRequests === 1;

    const checks = {
      "coordinator-temporarily-unreachable":
        outageObserved && coordinatorProxy.outageRejections() > 0,
      "same-pinned-operation": samePinnedOperation,
      "unsent-draft-preserved": renderedEditorVerified,
      "no-second-authorization": noSecondAuthorization,
    };
    const allPassed = Object.values(checks).every(Boolean);

    const evidence: BrowserReloadEvidence = {
      status: allPassed ? "passed" : "failed",
      mode: "built-web-playwright",
      setupMode,
      observedAt: new Date().toISOString(),
      webDistDir: resolvedDist,
      backendOrigin: observedBackendOrigin,
      revision: input.revision,
      authorizeCount: authorizeDelta,
      outboundAuthorizeRequests,
      outageRejections: coordinatorProxy.outageRejections(),
      renderedEditorVerified,
      checks,
      ...(parsedAfter?.updateId === undefined ? {} : { pinnedUpdateId: parsedAfter.updateId }),
      ...(parsedAfter?.idempotencyKey === undefined
        ? {}
        : { pinnedIdempotencyKey: parsedAfter.idempotencyKey }),
      ...(parsedAfter?.coordinatorEnvironmentId === undefined
        ? {}
        : { coordinatorEnvironmentId: parsedAfter.coordinatorEnvironmentId }),
      provenance,
      ...(allPassed ? {} : { reason: "browser-reload-checks-failed" }),
    };

    if (resolvedOutput !== undefined) {
      await NodeFSP.mkdir(NodePath.dirname(resolvedOutput), { recursive: true, mode: 0o700 });
      await replaceFileDurably(resolvedOutput, `${JSON.stringify(evidence, null, 2)}\n`);
    }
    return evidence;
  } catch (cause) {
    const evidence: BrowserReloadEvidence = {
      status: "failed",
      mode: "built-web-playwright",
      setupMode,
      observedAt: new Date().toISOString(),
      webDistDir: resolvedDist,
      backendOrigin: observedBackendOrigin,
      revision: input.revision,
      authorizeCount: null,
      outboundAuthorizeRequests: coordinatorProxy?.outboundAuthorizeRequests() ?? 0,
      outageRejections: coordinatorProxy?.outageRejections() ?? 0,
      renderedEditorVerified: false,
      checks: {
        "coordinator-temporarily-unreachable": (coordinatorProxy?.outageRejections() ?? 0) > 0,
        "same-pinned-operation": false,
        "unsent-draft-preserved": false,
        "no-second-authorization": false,
      },
      provenance,
      reason: cause instanceof Error ? cause.message : String(cause),
    };
    if (resolvedOutput !== undefined) {
      await NodeFSP.mkdir(NodePath.dirname(resolvedOutput), { recursive: true, mode: 0o700 });
      await replaceFileDurably(resolvedOutput, `${JSON.stringify(evidence, null, 2)}\n`);
    }
    return evidence;
  } finally {
    await browser?.close().catch(() => undefined);
    await coordinatorProxy?.close().catch(() => undefined);
    await laptopProxy?.close().catch(() => undefined);
    await vigiliaServer?.stop().catch(() => undefined);
    await laptopServer?.stop().catch(() => undefined);
    await checksStub?.close().catch(() => undefined);
    if (ownedWorkRoot !== undefined) {
      await NodeFSP.rm(ownedWorkRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export async function runBrowserReloadCli(argv: ReadonlyArray<string>): Promise<{
  readonly exitCode: number;
  readonly payload: BrowserReloadEvidence | RefusalResult;
}> {
  const { flags } = parseFlagArgs(argv);
  const root = readStringFlag(flags, "root");
  if (root === undefined) {
    return {
      exitCode: 1,
      payload: refuse("invalid-root", "browser-reload requires --root <dir>."),
    };
  }
  const revision = readStringFlag(flags, "revision");
  if (revision === undefined) {
    return {
      exitCode: 1,
      payload: refuse("invalid-revision", "browser-reload requires --revision <40-char-sha>."),
    };
  }
  const backendOrigin = readStringFlag(flags, "backend-origin");
  const webDistDir = readStringFlag(flags, "web-dist") ?? DEFAULT_WEB_DIST;
  const coordinatorStateFile = readStringFlag(flags, "coordinator-state");
  const vigiliaPackageDir = readStringFlag(flags, "vigilia-package");
  const sourceRepoDir = readStringFlag(flags, "source-repo");
  const candidatePathsFile = readStringFlag(flags, "candidate-paths-file");
  const outputPath = readStringFlag(flags, "output");

  // Prefer reading ephemeral pairing tokens from a contained file or env var instead of argv.
  let pairingToken = process.env.MESURA_BROWSER_RELOAD_PAIRING_TOKEN?.trim() || undefined;
  const tokenFile = readStringFlag(flags, "pairing-token-file");
  if (tokenFile !== undefined) {
    const rootCheck = validateIsolationRoot(root);
    if (!rootCheck.ok) return { exitCode: 1, payload: rootCheck.refusal };
    const fileCheck = assertPathContainedInRoot(rootCheck.root, tokenFile, "pairingTokenFile");
    if (!fileCheck.ok) return { exitCode: 1, payload: fileCheck.refusal };
    pairingToken = NodeFS.readFileSync(fileCheck.resolved, "utf8").trim() || undefined;
  }

  const result = await runBrowserReloadVerification({
    root,
    webDistDir,
    revision,
    ...(backendOrigin === undefined ? {} : { backendOrigin }),
    ...(pairingToken === undefined ? {} : { pairingToken }),
    ...(coordinatorStateFile === undefined ? {} : { coordinatorStateFile }),
    ...(vigiliaPackageDir === undefined ? {} : { vigiliaPackageDir }),
    ...(sourceRepoDir === undefined ? {} : { sourceRepoDir }),
    ...(candidatePathsFile === undefined ? {} : { candidatePathsFile }),
    ...(outputPath === undefined ? {} : { outputPath }),
  });
  return {
    exitCode: result.status === "passed" ? 0 : 1,
    payload: result,
  };
}

if (
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url))
) {
  void runBrowserReloadCli(process.argv.slice(2)).then(
    ({ exitCode, payload }) => {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      process.exitCode = exitCode;
    },
    (cause: unknown) => {
      process.stdout.write(
        `${JSON.stringify(refuse("unexpected-error", cause instanceof Error ? cause.message : String(cause)), null, 2)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
