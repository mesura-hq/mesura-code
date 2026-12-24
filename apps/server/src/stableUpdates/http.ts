// oxlint-disable effecttsgo/node-builtin-import -- Dedicated loopback control server and atomic control/ready file IO match the standalone launcher format.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  parseActiveLaunchContextJson,
  readCurrentProcessIdentity,
  readSelectedRevisionFile,
  STABLE_UPDATE_ACTIVE_CONTEXT_ENV,
  STABLE_UPDATE_REVISION_ENV,
  STABLE_UPDATE_ROLE_ENV,
  stableUpdatePaths,
  verifyActiveLaunchTicket,
  type StableUpdateActiveReadyRecord,
  type StableUpdateHostRole,
  type StableUpdateServerControlRecord,
} from "@t3tools/shared/stableUpdateInstaller";
import { replaceFileDurably, syncDirectory } from "@t3tools/shared/stableUpdateSnapshot";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { collectRealLocalWorkSnapshot } from "./distribution.ts";
import { StableUpdateWorkEvidence } from "./workEvidence.ts";

const MAX_CONTROL_BODY_BYTES = 64 * 1024;
const LOOPBACK_REMOTE_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePath(target: string): string {
  try {
    return NodeFS.realpathSync(target);
  } catch {
    return NodePath.resolve(target);
  }
}

function formatJsonPretty(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function removeControlRecordIfOwned(
  filePath: string,
  pid: number,
  startTime: string,
): Promise<void> {
  try {
    const raw: unknown = JSON.parse(await NodeFSP.readFile(filePath, "utf8"));
    if (isRecord(raw) && raw.pid === pid && raw.startTime === startTime) {
      await NodeFSP.rm(filePath, { force: true });
      await syncDirectory(NodePath.dirname(filePath));
    }
  } catch {}
}

function constantTimeEquals(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.length !== rightBuf.length) return false;
  return NodeCrypto.timingSafeEqual(leftBuf, rightBuf);
}

function resolveRunningRevision(
  env: Readonly<NodeJS.ProcessEnv>,
  baseDir: string,
): Effect.Effect<string> {
  const fromEnv = env[STABLE_UPDATE_REVISION_ENV]?.trim();
  if (fromEnv && /^[0-9a-f]{40}$/.test(fromEnv)) {
    return Effect.succeed(fromEnv);
  }
  return Effect.promise(() => readSelectedRevisionFile(baseDir));
}

function resolveRunningRole(
  env: Readonly<NodeJS.ProcessEnv>,
  mode: "web" | "desktop",
): StableUpdateHostRole {
  const fromEnv = env[STABLE_UPDATE_ROLE_ENV]?.trim();
  if (fromEnv === "vigilia" || fromEnv === "desktop") return fromEnv;
  return mode === "desktop" ? "desktop" : "vigilia";
}

function isAuthorizedLoopbackRequest(
  req: NodeHttp.IncomingMessage,
  expectedToken: string,
): boolean {
  const remoteAddress = req.socket.remoteAddress;
  if (remoteAddress === undefined || !LOOPBACK_REMOTE_ADDRESSES.has(remoteAddress)) {
    return false;
  }
  if (
    req.headers["cf-ray"] !== undefined ||
    req.headers["x-forwarded-for"] !== undefined ||
    req.headers["forwarded"] !== undefined
  ) {
    return false;
  }
  const presented = req.headers["x-mesura-stable-update-token"];
  return typeof presented === "string" && constantTimeEquals(presented, expectedToken);
}

async function readJsonRequestBody(
  req: NodeHttp.IncomingMessage,
): Promise<Record<string, unknown> | undefined> {
  const chunks: Array<Buffer> = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    totalBytes += buffer.byteLength;
    if (totalBytes > MAX_CONTROL_BODY_BYTES) return undefined;
    chunks.push(buffer);
  }
  if (chunks.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function sendJson(res: NodeHttp.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(body)),
  });
  res.end(body);
}

/**
 * Dedicated `127.0.0.1:0` local-only control server and `active-ready` publisher.
 * Never registers routes on the main HTTP server (which may listen on LAN/Tailnet/relay),
 * limits operations strictly to `status`, `recover`, and `retry-turn`, keys its control record
 * under `config.stateDir`, and starts only after `ServerRuntimeStartup.awaitCommandReady` succeeds.
 */
export const layerControlAndReadiness = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const env = yield* HostProcess.Environment;
    const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const terminalManager = yield* Effect.serviceOption(TerminalManager.TerminalManager);
    const workEvidence = yield* Effect.serviceOption(StableUpdateWorkEvidence);
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const token = NodeCrypto.randomBytes(32).toString("hex");

    yield* startup.awaitCommandReady.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const identity = readCurrentProcessIdentity();
          if (identity === undefined) return;
          const environmentId = yield* serverEnvironment.getEnvironmentId;
          const revision = yield* resolveRunningRevision(env, config.baseDir);
          const role = resolveRunningRole(env, config.mode);

          const controlServer = NodeHttp.createServer((req, res) => {
            void (async () => {
              if (!isAuthorizedLoopbackRequest(req, token)) {
                res.writeHead(403);
                res.end();
                return;
              }
              const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

              if (req.method === "GET" && pathname === "/_mesura/stable-update/status") {
                sendJson(res, 200, {
                  ok: true,
                  pid: identity.pid,
                  startTime: identity.startTime,
                  baseDir: config.baseDir,
                  stateDir: config.stateDir,
                  environmentId,
                  revision,
                  role,
                });
                return;
              }

              if (req.method === "POST" && pathname === "/_mesura/stable-update/recover") {
                const body = await readJsonRequestBody(req);
                if (
                  body === undefined ||
                  typeof body.updateId !== "string" ||
                  body.updateId.trim() === ""
                ) {
                  sendJson(res, 400, { error: "updateId is required." });
                  return;
                }
                const updateId = body.updateId.trim();
                const key = { environmentId, updateId };
                const result = await runPromise(
                  recovery.stableUpdates.recover(key).pipe(
                    Effect.andThen(recovery.stableUpdates.read(key)),
                    Effect.map((inventory) => ({
                      status: 200,
                      payload: {
                        recovered: true,
                        present: true,
                        environmentId,
                        updateId,
                        revision,
                        inventory,
                      },
                    })),
                    Effect.catchTags({
                      StableUpdateNotFoundError: () =>
                        Effect.succeed({
                          status: 200,
                          payload: {
                            recovered: true,
                            present: false,
                            environmentId,
                            updateId,
                            revision,
                          },
                        }),
                    }),
                    Effect.catch((error) =>
                      Effect.succeed({
                        status: 409,
                        payload: {
                          recovered: false,
                          errorTag: error._tag,
                          error: error.message,
                        },
                      }),
                    ),
                  ),
                );
                sendJson(res, result.status, result.payload);
                return;
              }

              if (req.method === "POST" && pathname === "/_mesura/stable-update/retry-turn") {
                const body = await readJsonRequestBody(req);
                if (
                  body === undefined ||
                  typeof body.updateId !== "string" ||
                  body.updateId.trim() === "" ||
                  typeof body.threadId !== "string" ||
                  body.threadId.trim() === ""
                ) {
                  sendJson(res, 400, { error: "updateId and threadId are required." });
                  return;
                }
                const updateId = body.updateId.trim();
                const threadId = ThreadId.make(body.threadId.trim());
                const requestedRunId =
                  typeof body.originalRunId === "string" && body.originalRunId.trim() !== ""
                    ? RunId.make(body.originalRunId.trim())
                    : undefined;
                const key = { environmentId, updateId };
                const result = await runPromise(
                  Effect.gen(function* () {
                    const inventory = yield* recovery.stableUpdates.read(key);
                    const matching = inventory.turns.filter(
                      (turn) =>
                        turn.threadId === threadId &&
                        (requestedRunId === undefined
                          ? turn.outcome === "pending"
                          : turn.originalRunId === requestedRunId),
                    );
                    if (matching.length !== 1) {
                      return {
                        status: 409,
                        payload: {
                          retried: false,
                          error:
                            matching.length === 0
                              ? `No matching retryable turn found for thread ${threadId}.`
                              : `Multiple pending runs exist for thread ${threadId}; specify originalRunId.`,
                        } as unknown,
                      };
                    }
                    const target = matching[0]!;
                    yield* recovery.stableUpdates.retryTurn(key, {
                      threadId: target.threadId,
                      originalRunId: target.originalRunId,
                    });
                    const updated = yield* recovery.stableUpdates.read(key);
                    return {
                      status: 200,
                      payload: {
                        retried: true,
                        environmentId,
                        updateId,
                        revision,
                        threadId: target.threadId,
                        originalRunId: target.originalRunId,
                        inventory: updated,
                      } as unknown,
                    };
                  }).pipe(
                    Effect.catch((error) =>
                      Effect.succeed({
                        status: 409,
                        payload: {
                          retried: false,
                          errorTag: error._tag,
                          error: error.message,
                        } as unknown,
                      }),
                    ),
                  ),
                );
                sendJson(res, result.status, result.payload);
                return;
              }

              if (req.method === "POST" && pathname === "/_mesura/stable-update/seal-cut") {
                const body = await readJsonRequestBody(req);
                if (
                  body === undefined ||
                  typeof body.updateId !== "string" ||
                  body.updateId.trim() === ""
                ) {
                  sendJson(res, 400, { error: "updateId is required." });
                  return;
                }
                if (
                  body.environmentId !== undefined &&
                  (typeof body.environmentId !== "string" ||
                    body.environmentId.trim() !== environmentId)
                ) {
                  sendJson(res, 403, {
                    sealed: false,
                    reason: "environment-mismatch",
                    error: "seal-cut environmentId does not match this server.",
                  });
                  return;
                }
                if (body.owner !== undefined) {
                  if (
                    !isRecord(body.owner) ||
                    body.owner.pid !== identity.pid ||
                    body.owner.startTime !== identity.startTime
                  ) {
                    sendJson(res, 403, {
                      sealed: false,
                      reason: "owner-mismatch",
                      error: "seal-cut owner identity does not match this server.",
                    });
                    return;
                  }
                }
                const updateId = body.updateId.trim();
                const key = { environmentId, updateId };
                const result = await runPromise(
                  Effect.gen(function* () {
                    // Re-read authoritative local work state right before sealing Phase 1 `cut`
                    // so drafts, terminals, or active use started during preflight cannot be cut.
                    if (workEvidence._tag === "Some" || terminalManager._tag === "Some") {
                      const terminals =
                        terminalManager._tag === "Some"
                          ? yield* terminalManager.value.listMetadata.pipe(
                              Effect.orElseSucceed(() => undefined),
                            )
                          : [];
                      const clientWork =
                        workEvidence._tag === "Some"
                          ? yield* workEvidence.value.readFresh()
                          : undefined;
                      const snapshot = collectRealLocalWorkSnapshot({
                        terminals,
                        clientWorkEvidence: clientWork,
                      });
                      if (snapshot === undefined) {
                        return {
                          status: 409,
                          payload: {
                            sealed: false,
                            reason: "active-use",
                            error: "Authoritative local work evidence is missing or stale at seal.",
                          } as unknown,
                        };
                      }
                      if (snapshot.work.unsavedDrafts.length > 0) {
                        return {
                          status: 409,
                          payload: {
                            sealed: false,
                            reason: "draft",
                            error: "Unsaved drafts present at seal.",
                          } as unknown,
                        };
                      }
                      if (snapshot.work.activeTerminals.length > 0) {
                        return {
                          status: 409,
                          payload: {
                            sealed: false,
                            reason: "terminal",
                            error: "Active terminals running at seal.",
                          } as unknown,
                        };
                      }
                      if (snapshot.work.inUse) {
                        return {
                          status: 409,
                          payload: {
                            sealed: false,
                            reason: "active-use",
                            error: "Host became active before seal.",
                          } as unknown,
                        };
                      }
                    }
                    yield* recovery.stableUpdates.sealCut(key);
                    const inventory = yield* recovery.stableUpdates.read(key);
                    return {
                      status: 200,
                      payload: {
                        sealed: true,
                        environmentId,
                        updateId,
                        inventory,
                      } as unknown,
                    };
                  }).pipe(
                    Effect.catch((error) =>
                      Effect.succeed({
                        status: 409,
                        payload: {
                          sealed: false,
                          reason: "active-use",
                          errorTag: error._tag,
                          error: error.message,
                        } as unknown,
                      }),
                    ),
                  ),
                );
                sendJson(res, result.status, result.payload);
                return;
              }

              res.writeHead(404);
              res.end();
            })().catch(() => {
              if (!res.headersSent) {
                res.writeHead(500);
                res.end();
              }
            });
          });

          const controlPort = yield* Effect.promise(
            () =>
              new Promise<number>((resolve, reject) => {
                controlServer.once("error", reject);
                controlServer.listen(0, "127.0.0.1", () => {
                  controlServer.off("error", reject);
                  const addr = controlServer.address();
                  if (addr === null || typeof addr === "string") {
                    reject(new Error("Could not bind dedicated loopback control server."));
                    return;
                  }
                  resolve(addr.port);
                });
              }),
          );
          controlServer.unref();

          yield* Effect.addFinalizer(() =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  controlServer.close(() => resolve());
                }),
            ),
          );

          const origin = `http://127.0.0.1:${controlPort}`;
          const paths = stableUpdatePaths(config.baseDir, undefined, config.stateDir);
          const updatedAt = DateTime.formatIso(yield* DateTime.now);
          const controlRecord: StableUpdateServerControlRecord = {
            version: 1,
            pid: identity.pid,
            startTime: identity.startTime,
            baseDir: config.baseDir,
            stateDir: config.stateDir,
            environmentId,
            origin,
            token,
            revision,
            role,
            updatedAt,
          };
          yield* Effect.promise(() =>
            replaceFileDurably(paths.serverControlFile, formatJsonPretty(controlRecord)),
          );
          yield* Effect.addFinalizer(() =>
            Effect.promise(() =>
              removeControlRecordIfOwned(paths.serverControlFile, identity.pid, identity.startTime),
            ),
          );

          const activeContext = parseActiveLaunchContextJson(env[STABLE_UPDATE_ACTIVE_CONTEXT_ENV]);
          if (
            activeContext !== undefined &&
            activeContext.role === role &&
            activeContext.revision === revision &&
            normalizePath(activeContext.baseDir) === normalizePath(config.baseDir) &&
            verifyActiveLaunchTicket({
              baseDir: config.baseDir,
              attemptId: activeContext.attemptId,
              revision,
              role,
              nonce: activeContext.nonce,
              readyFile: activeContext.readyFile,
            })
          ) {
            const readyRecord: StableUpdateActiveReadyRecord = {
              type: "active-ready",
              attemptId: activeContext.attemptId,
              revision,
              role,
              baseDir: config.baseDir,
              stateDir: config.stateDir,
              nonce: activeContext.nonce,
              pid: identity.pid,
              startTime: identity.startTime,
              environmentId,
              origin,
              controlToken: token,
              phase1Recovered: true,
            };
            yield* Effect.promise(() =>
              replaceFileDurably(activeContext.readyFile, formatJsonPretty(readyRecord)),
            );
          }
        }),
      ),
      Effect.ignoreCause({ log: true }),
      Effect.forkScoped,
    );
  }),
);
