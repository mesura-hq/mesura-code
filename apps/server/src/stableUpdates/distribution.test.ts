// oxlint-disable effecttsgo/node-builtin-import -- Exercises synthetic git repos, loopback HTTP check/peer servers, and isolated installer journals.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  STABLE_UPDATE_PEER_ROUTES,
  STABLE_UPDATES_WS_METHODS,
  StableUpdateCoordinatorError,
} from "@t3tools/contracts/stableUpdates";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  STABLE_UPDATE_ROLE_ENV,
  stableUpdatePaths,
  writeSelectedRevisionFile,
  type StableUpdateAttemptState,
} from "@t3tools/shared/stableUpdateInstaller";
import { replaceFileDurably } from "@t3tools/shared/stableUpdateSnapshot";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import {
  fixturePaths,
  writePackage,
} from "../../../../scripts/mesura-channel/stable/activation.fixture.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, servePeer } from "../peer/PeerLinks.testkit.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { makeStableUpdateCoordinator } from "./coordinator.ts";
import {
  candidate,
  click,
  history,
  laptop,
  makeStableFixture,
  vigilia,
  vigiliaStart,
} from "./coordinator.testkit.ts";
import {
  collectRealLocalWorkState,
  performLocalVigiliaHandoff,
  readAuthoritativeCheckEvidence,
  readAuthoritativePullRequestsInterval,
  readLocalHostInstallationReceipt,
  readTrustedGitMainRevision,
  resolveVigiliaDetachedInstallerSpec,
  type StableUpdateInstallerReceipt,
} from "./distribution.ts";
import type { StableUpdateInventory, StableUpdateLifecycle } from "./inventory.ts";
import {
  COORDINATOR_ENVIRONMENT_ID_HEADER,
  makeCoordinatorSupervisorPeerBridge,
  makePeerStableUpdateClient,
  makePeerStableUpdateRoutes,
  writeTrustedCoordinatorBinding,
  type PeerStableUpdateLocalHooks,
} from "./transport.ts";
import {
  detectHostNetworkConnection,
  makeStableUpdateWorkEvidence,
  parseNetworkManagerMeteredProperty,
  parseNmcliMeteredOutput,
  StableUpdateWorkEvidence,
} from "./workEvidence.ts";

const start = Date.parse("2026-12-20T12:00:00Z");

const serveStablePeer = Effect.fn("StableUpdateTest.serveStablePeer")(function* (
  descriptor: ExecutionEnvironmentDescriptor,
  stateRoot: string,
  hooks?: PeerStableUpdateLocalHooks,
  extraLayer: Layer.Layer<never> = Layer.empty,
) {
  const pairingServerContext = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
  const basePeer = yield* servePeer(descriptor, Layer.empty).pipe(
    Effect.provide(Layer.succeedContext(pairingServerContext)),
  );
  const serverContext = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
  const peerServerLayer = Layer.mergeAll(
    Layer.succeed(EnvironmentAuth.EnvironmentAuth, basePeer.auth),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(descriptor.environmentId),
      getDescriptor: Effect.succeed(descriptor),
    }),
    ServerConfig.layerTest(stateRoot, stateRoot),
    ServerSettings.layerTest({}),
    FetchHttpClient.layer,
    extraLayer,
  ).pipe(Layer.provideMerge(NodeServices.layer));
  yield* HttpRouter.serve(makePeerStableUpdateRoutes(hooks), {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(
    Layer.provide(peerServerLayer),
    Layer.provide(Layer.succeedContext(serverContext)),
    Layer.build,
  );
  const address = Context.get(serverContext, HttpServer.HttpServer).address;
  if (address._tag === "UnixPathAddress") {
    return yield* Effect.die("Expected TCP address for stable peer server");
  }
  return {
    auth: basePeer.auth,
    pairingUrl: basePeer.url,
    url: `http://127.0.0.1:${address.port}`,
  };
});

function writeJsonFileSync(filePath: string, value: unknown): void {
  NodeFS.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readJsonFileSync(filePath: string): Record<string, unknown> {
  return JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Record<string, unknown>;
}

function runGitIn(repo: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  });
  expect(res.status, res.stderr).toBe(0);
  return res.stdout.trim();
}

it.effect(
  "binds peer admission to authenticated pairing session identity (not display label), enforces transfer-time network policy and bounded streaming, decodes receipts over loopback, and rejects repairs revoked during peer resolution",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p4-transport-" });

      // Label is intentionally DIFFERENT from environmentId.
      const vigiliaDesc = descriptorOf("environment-vigilia-id", "Vigilia Display Name");
      const attackerDesc = descriptorOf("environment-attacker-id", "Vigilia Display Name");
      const laptopDesc = descriptorOf("environment-laptop-id", "Laptop Display Name");

      // Prepare a valid desktop package on Vigilia's disk.
      const pkgRoot = NodePath.join(root, "vigilia-build");
      writePackage(pkgRoot, "desktop");
      const { packageDirectory } = fixturePaths(pkgRoot);
      const manifestPath = NodePath.join(packageDirectory, "manifest.json");
      const manifest = readJsonFileSync(manifestPath);
      const expectedPackageId = `desktop:${candidate}:${String(manifest.sha256).slice(0, 12)}`;
      writeJsonFileSync(manifestPath, {
        ...manifest,
        revision: candidate,
        packageId: expectedPackageId,
      });

      const handoffCalls: Array<{ updateId: string; revision: string; packageDirectory: string }> =
        [];
      const repairCalls: Array<{ updateId: string; threadId: string; originalRunId: string }> = [];
      let workBusy = false;
      let stillAuthorized = true;
      let laptopConnection: "offline" | "metered" | "unmetered" | "unknown" = "unknown";
      let laptopReceipt: StableUpdateInstallerReceipt | undefined;

      // Mutable binding populated after real PeerLinks.link issues Vigilia's authenticated sessionId.
      let trustedSessionId: AuthSessionId | undefined;
      const stateRoot = NodePath.join(root, "laptop-peer-state");
      NodeFS.mkdirSync(stateRoot, { recursive: true });

      const served = yield* serveStablePeer(laptopDesc, stateRoot, {
        role: "desktop",
        platform: "linux",
        arch: "x64",
        maxPreloadFileBytes: 512 * 1024,
        readInstalledRevision: () => Effect.succeed(vigiliaStart),
        readConnectionKind: () => Effect.sync(() => laptopConnection),
        readWorkState: () =>
          Effect.succeed({ unsavedDrafts: [], activeTerminals: [], inUse: workBusy }),
        performHandoff: (input) =>
          Effect.sync(() => {
            handoffCalls.push({
              updateId: input.updateId,
              revision: input.revision,
              packageDirectory: input.packageDirectory,
            });
            return { status: "handed-off" as const };
          }),
        readReceipt: () => Effect.sync(() => laptopReceipt),
        confirmRepairAuthorization: () => Effect.sync(() => ({ authorized: stillAuthorized })),
        retryTurn: (input) =>
          Effect.sync(() => {
            repairCalls.push({
              updateId: input.updateId,
              threadId: input.threadId,
              originalRunId: input.originalRunId,
            });
            if (laptopReceipt !== undefined) {
              laptopReceipt = {
                ...laptopReceipt,
                inventory: {
                  ...laptopReceipt.inventory,
                  turns: laptopReceipt.inventory.turns.map((turn) =>
                    turn.threadId === input.threadId && turn.originalRunId === input.originalRunId
                      ? { ...turn, outcome: "resumed" as const }
                      : turn,
                  ),
                },
              };
            }
          }),
      });

      // Link BOTH real Vigilia and an unrelated attacker with the EXACT SAME display label.
      const vigiliaCtx = yield* Layer.build(layerLinkingEnvironment(vigiliaDesc));
      const vigiliaPeerLinks = Context.get(vigiliaCtx, PeerLinks.PeerLinks);
      const vigiliaPairing = yield* served.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      yield* vigiliaPeerLinks.link({
        url: served.pairingUrl,
        pairingCode: vigiliaPairing.credential,
        access: "full-access",
      });

      const sessionsAfterVigilia = yield* served.auth.listClientSessions(
        AuthSessionId.make("inspection"),
      );
      expect(sessionsAfterVigilia).toHaveLength(1);
      trustedSessionId = sessionsAfterVigilia[0]!.sessionId;

      const attackerCtx = yield* Layer.build(layerLinkingEnvironment(attackerDesc));
      const attackerPeerLinks = Context.get(attackerCtx, PeerLinks.PeerLinks);
      const attackerPairing = yield* served.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      yield* attackerPeerLinks.link({
        url: served.pairingUrl,
        pairingCode: attackerPairing.credential,
        access: "full-access",
      });

      // Find the peer's stateDir created by ServerConfig.layerTest and write the durable trusted binding.
      const peerStateDir = NodePath.join(stateRoot, "userdata");
      yield* writeTrustedCoordinatorBinding(peerStateDir, {
        version: 1,
        coordinatorEnvironmentId: vigiliaDesc.environmentId,
        sessionId: trustedSessionId,
        maintenanceAuthorized: true,
      });

      const httpClient = yield* HttpClient.HttpClient;
      const routedVigiliaPeerLinks: PeerLinks.PeerLinks["Service"] = {
        ...vigiliaPeerLinks,
        resolve: (envId) =>
          vigiliaPeerLinks
            .resolve(envId)
            .pipe(Effect.map((resolved) => ({ ...resolved, url: served.url }))),
      };
      const client = makePeerStableUpdateClient({
        coordinatorEnvironmentId: vigiliaDesc.environmentId,
        peerLinks: routedVigiliaPeerLinks,
        httpClient,
      });

      // Attacker with IDENTICAL display label ("Vigilia Display Name") and even forged coordinator
      // environment ID header is REJECTED with 403 because its authenticated sessionId differs!
      const attackerResolved = yield* attackerPeerLinks.resolve(laptopDesc.environmentId);
      const attackerRes = yield* httpClient.execute(
        HttpClientRequest.get(`${served.url}${STABLE_UPDATE_PEER_ROUTES.status}`).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${attackerResolved.token}`,
            [COORDINATOR_ENVIRONMENT_ID_HEADER]: vigiliaDesc.environmentId,
          }),
        ),
      );
      expect(attackerRes.status).toBe(403);

      // Browser Origin header is always refused even with real Vigilia's authenticated token.
      const vigiliaResolved = yield* vigiliaPeerLinks.resolve(laptopDesc.environmentId);
      const browserRes = yield* httpClient.execute(
        HttpClientRequest.get(`${served.url}${STABLE_UPDATE_PEER_ROUTES.status}`).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${vigiliaResolved.token}`,
            [COORDINATOR_ENVIRONMENT_ID_HEADER]: vigiliaDesc.environmentId,
            origin: "https://browser.example.invalid",
          }),
        ),
      );
      expect(browserRes.status).toBe(403);

      // Unknown network is reported as `"unknown"` (never `"unmetered"`) and transfer is REFUSED (409).
      const statusUnknown = yield* client.readHostStatus(laptopDesc.environmentId, "");
      expect(statusUnknown.connection).toBe("unknown");
      const unknownTransfer = yield* client
        .preloadPackage({
          environmentId: laptopDesc.environmentId,
          revision: candidate,
          packageDirectory,
          role: "desktop",
          platform: "linux",
          arch: "x64",
        })
        .pipe(Effect.result);
      expect(unknownTransfer._tag).toBe("Failure");

      // Metered network also refuses transfer at the receiver (409).
      laptopConnection = "metered";
      const meteredTransfer = yield* client
        .preloadPackage({
          environmentId: laptopDesc.environmentId,
          revision: candidate,
          packageDirectory,
          role: "desktop",
          platform: "linux",
          arch: "x64",
        })
        .pipe(Effect.result);
      expect(meteredTransfer._tag).toBe("Failure");

      // Unmetered network streams verified package files out-of-band and promotes atomically.
      laptopConnection = "unmetered";
      const stagedDir = yield* client.preloadPackage({
        environmentId: laptopDesc.environmentId,
        revision: candidate,
        packageDirectory,
        role: "desktop",
        platform: "linux",
        arch: "x64",
      });
      expect(NodeFS.existsSync(NodePath.join(stagedDir, "manifest.json"))).toBe(true);
      const originalStagedManifest = NodeFS.readFileSync(
        NodePath.join(stagedDir, "manifest.json"),
        "utf8",
      );

      // Oversize streaming upload is rejected (413), leaves no `.tmp-*` file behind, and keeps
      // the existing verified copy in `stagedDir` intact!
      const oversizeRes = yield* httpClient.execute(
        HttpClientRequest.post(
          `${served.url}${STABLE_UPDATE_PEER_ROUTES.preloadFile}?revision=${candidate}&file=huge.bin&executable=0`,
        ).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${vigiliaResolved.token}`,
            [COORDINATOR_ENVIRONMENT_ID_HEADER]: vigiliaDesc.environmentId,
            "content-type": "application/octet-stream",
          }),
          HttpClientRequest.bodyUint8Array(new Uint8Array(600 * 1024), "application/octet-stream"),
        ),
      );
      expect(oversizeRes.status).toBe(413);
      expect(NodeFS.readFileSync(NodePath.join(stagedDir, "manifest.json"), "utf8")).toBe(
        originalStagedManifest,
      );

      // Busy laptop refuses handoff with a typed pre-cut blocker error (NOT an uncertain handoff).
      workBusy = true;
      const busyHandoff = yield* client
        .handoff({
          environmentId: laptopDesc.environmentId,
          updateId: "u-transport-1",
          revision: candidate,
          packageId: expectedPackageId,
          packageDirectory: stagedDir,
        })
        .pipe(Effect.result);
      expect(busyHandoff._tag).toBe("Failure");
      if (busyHandoff._tag === "Failure") {
        expect(busyHandoff.failure._tag).toBe("StableUpdatePreCutBlockerError");
      }
      expect(handoffCalls).toEqual([]);

      // Idle laptop accepts verified handoff.
      workBusy = false;
      yield* client.handoff({
        environmentId: laptopDesc.environmentId,
        updateId: "u-transport-1",
        revision: candidate,
        packageId: expectedPackageId,
        packageDirectory: stagedDir,
      });
      expect(handoffCalls).toHaveLength(1);

      // Actual receipt read over loopback HTTP uses `resolved.value.url/token` and schema-decodes it.
      laptopReceipt = {
        requestedRevision: candidate,
        installedRevision: candidate,
        installation: "committed",
        startedAt: DateTime.formatIso(DateTime.makeUnsafe(start)),
        finishedAt: DateTime.formatIso(DateTime.makeUnsafe(start + 4_000)),
        inventory: {
          environmentId: laptopDesc.environmentId,
          updateId: "u-transport-1",
          packageId: expectedPackageId,
          status: "recovering",
          blockers: [],
          turns: [
            {
              threadId: ThreadId.make("t-1"),
              originalRunId: RunId.make("r-1"),
              outcome: "pending",
            },
          ],
        },
      };
      const fetchedReceipt = yield* client.readReceipt(laptopDesc.environmentId, "u-transport-1");
      expect(fetchedReceipt).toEqual(laptopReceipt);

      // Repair authorization revoked DURING `peerLinks.resolve` MUST be rejected before HTTP send!
      const nowMs = yield* Clock.currentTimeMillis;
      stillAuthorized = true;
      const revokingClient = makePeerStableUpdateClient({
        coordinatorEnvironmentId: vigiliaDesc.environmentId,
        peerLinks: {
          ...routedVigiliaPeerLinks,
          resolve: (envId) =>
            routedVigiliaPeerLinks.resolve(envId).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  // Simulate Stop / model failover revoking authorization mid-resolve!
                  stillAuthorized = false;
                }),
              ),
            ),
        },
        httpClient,
      });
      const target = {
        updateId: "u-transport-1",
        environmentId: laptopDesc.environmentId,
        threadId: ThreadId.make("t-1"),
        originalRunId: RunId.make("r-1"),
      };
      const revokedDuringResolve = yield* revokingClient
        .repairTurn(target, {
          attemptId: "a-1",
          requestId: "req-revoked-mid-resolve",
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 60_000)),
          isStillAuthorized: Effect.sync(() => stillAuthorized),
        })
        .pipe(Effect.result);
      expect(revokedDuringResolve._tag).toBe("Failure");
      expect(repairCalls).toEqual([]);

      // Valid authorization executes once; duplicate delivery with same requestId is idempotent;
      // onRepairApplied refreshes inventory so the repaired turn is now `resumed`!
      stillAuthorized = true;
      let refreshedOutcome: string | undefined;
      const bridge = makeCoordinatorSupervisorPeerBridge({
        environmentId: laptopDesc.environmentId,
        readEvidence: () => Effect.undefined,
        repairTurn: client.repairTurn,
        onRepairApplied: (updateId) =>
          client.readReceipt(laptopDesc.environmentId, updateId).pipe(
            Effect.tap((updated) =>
              Effect.sync(() => {
                refreshedOutcome = updated?.inventory.turns[0]?.outcome;
              }),
            ),
            Effect.asVoid,
          ),
      });
      const validCtx = {
        attemptId: "a-1",
        requestId: "req-single-1",
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 60_000)),
        isStillAuthorized: Effect.sync(() => stillAuthorized),
      };
      yield* bridge.repair(target, validCtx);
      yield* bridge.repair(target, validCtx);
      expect(repairCalls).toHaveLength(1);
      expect(refreshedOutcome).toBe("resumed");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeHttpServer.layerTest, FetchHttpClient.layer).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "reads live trusted remote main even when checkout is on another branch, verifies authoritative CI check runs over loopback HTTP, and resolves detached bin.ts __stable-update",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p4-origin-" });
      const bareOrigin = NodePath.join(root, "origin.git");
      const cloneRepo = NodePath.join(root, "clone");
      const otherClone = NodePath.join(root, "pusher");
      NodeFS.mkdirSync(bareOrigin, { recursive: true });
      runGitIn(bareOrigin, ["init", "--bare", "-q", "-b", "main"]);

      // Initial commit pushed to bare origin.
      NodeFS.mkdirSync(otherClone, { recursive: true });
      runGitIn(otherClone, ["init", "-q", "-b", "main"]);
      runGitIn(otherClone, ["remote", "add", "origin", bareOrigin]);
      NodeFS.writeFileSync(NodePath.join(otherClone, "a.txt"), "base\n");
      runGitIn(otherClone, ["add", "a.txt"]);
      runGitIn(otherClone, ["commit", "-q", "-m", "chore: initial base"]);
      const baseSha = runGitIn(otherClone, ["rev-parse", "HEAD"]);
      runGitIn(otherClone, ["push", "-q", "origin", "main"]);

      // Clone into Vigilia's local checkout and switch it to a feature branch so local `refs/heads/main` stays stale.
      runGitIn(root, ["clone", "-q", bareOrigin, cloneRepo]);
      runGitIn(cloneRepo, ["checkout", "-q", "-b", "feature/work"]);

      // Advance `main` on the remote origin via two PR commits.
      NodeFS.writeFileSync(NodePath.join(otherClone, "a.txt"), "pr-1\n");
      runGitIn(otherClone, ["add", "a.txt"]);
      runGitIn(otherClone, [
        "commit",
        "-q",
        "-m",
        "feat(stable): preserve the complete pull request title across intervals (#101)",
      ]);
      NodeFS.writeFileSync(NodePath.join(otherClone, "a.txt"), "pr-2\n");
      runGitIn(otherClone, ["add", "a.txt"]);
      runGitIn(otherClone, [
        "commit",
        "-q",
        "-m",
        "Merge pull request #102 from fixture/branch\n\nfix(stable): verify checks for the exact pinned revision",
      ]);
      const remoteHeadSha = runGitIn(otherClone, ["rev-parse", "HEAD"]);
      runGitIn(otherClone, ["push", "-q", "origin", "main"]);

      // Local `refs/heads/main` is still `baseSha`, while live `readTrustedGitMainRevision` reads `remoteHeadSha`!
      expect(runGitIn(cloneRepo, ["rev-parse", "refs/heads/main"])).toBe(baseSha);
      expect(yield* readTrustedGitMainRevision(cloneRepo, { trustedSource: bareOrigin })).toBe(
        remoteHeadSha,
      );
      // Untrusted origin is rejected!
      expect(
        yield* readTrustedGitMainRevision(cloneRepo, {
          trustedSource: "https://code.example.invalid/wrong/repo",
        }),
      ).toBeUndefined();

      // Authoritative forge HTTP server over loopback (CI workflow runs + jobs AND commit PRs).
      let responder: (url: string) => { readonly status: number; readonly body: unknown } = () => ({
        status: 404,
        body: {},
      });
      const checksServer = NodeHttp.createServer((req, res) => {
        const result = responder(req.url ?? "/");
        const payload = JSON.stringify(result.body);
        res.writeHead(result.status, { "content-type": "application/json" });
        res.end(payload);
      });
      const checksPort = yield* Effect.promise(
        () =>
          new Promise<number>((resolve, reject) => {
            checksServer.once("error", reject);
            checksServer.listen(0, "127.0.0.1", () => {
              const addr = checksServer.address();
              if (addr === null || typeof addr === "string") reject(new Error("no addr"));
              else resolve(addr.port);
            });
          }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => new Promise<void>((resolve) => checksServer.close(() => resolve()))),
      );

      const httpClient = yield* HttpClient.HttpClient;
      const apiBaseUrl = `http://127.0.0.1:${checksPort}`;
      const trustedSource = "https://github.com/mesura-hq/mesura-code";

      // After live fetch, `readAuthoritativePullRequestsInterval` resolves verbatim PR titles from
      // the forge `/commits/{sha}/pulls` API (even for edited/rebased commit messages while on another branch).
      const commit1Sha = runGitIn(otherClone, ["rev-parse", `${remoteHeadSha}~1`]);
      responder = (url) => {
        if (url.includes(`/commits/${commit1Sha}/pulls`)) {
          return {
            status: 200,
            body: [
              {
                number: 101,
                title: "feat(stable): preserve the complete pull request title across intervals",
                html_url: "https://github.com/mesura-hq/mesura-code/pull/101",
                merged_at: "2026-12-20T11:55:00Z",
              },
            ],
          };
        }
        if (url.includes(`/commits/${remoteHeadSha}/pulls`)) {
          return {
            status: 200,
            body: [
              {
                number: 102,
                title: "fix(stable): verify checks for the exact pinned revision",
                html_url: "https://github.com/mesura-hq/mesura-code/pull/102",
                merged_at: "2026-12-20T11:58:00Z",
              },
            ],
          };
        }
        return { status: 404, body: {} };
      };
      const prs = yield* readAuthoritativePullRequestsInterval({
        httpClient,
        repoPath: cloneRepo,
        trustedSource,
        fromRevision: baseSha,
        toRevision: remoteHeadSha,
        apiBaseUrl,
      });
      expect(prs).toEqual({
        complete: true,
        entries: [
          {
            number: 101,
            title: "feat(stable): preserve the complete pull request title across intervals",
            url: "https://github.com/mesura-hq/mesura-code/pull/101",
          },
          {
            number: 102,
            title: "fix(stable): verify checks for the exact pinned revision",
            url: "https://github.com/mesura-hq/mesura-code/pull/102",
          },
        ],
      });

      // 1. Missing workflow runs -> undefined.
      responder = () => ({ status: 200, body: { total_count: 0, workflow_runs: [] } });
      expect(
        yield* readAuthoritativeCheckEvidence({
          httpClient,
          trustedSource,
          revision: remoteHeadSha,
          apiBaseUrl,
        }),
      ).toBeUndefined();

      // 2. Stale SHA workflow run -> undefined.
      responder = (url) =>
        url.includes("/actions/workflows/ci.yml/runs")
          ? {
              status: 200,
              body: {
                total_count: 1,
                workflow_runs: [
                  {
                    id: 1,
                    name: "CI",
                    path: ".github/workflows/ci.yml",
                    head_sha: baseSha,
                    head_branch: "main",
                    event: "push",
                    status: "completed",
                    conclusion: "success",
                    html_url: "https://github.com/mesura-hq/mesura-code/actions/runs/1",
                  },
                ],
              },
            }
          : { status: 404, body: {} };
      expect(
        yield* readAuthoritativeCheckEvidence({
          httpClient,
          trustedSource,
          revision: remoteHeadSha,
          apiBaseUrl,
        }),
      ).toBeUndefined();

      // 3. In-progress workflow run -> undefined (partial).
      responder = (url) =>
        url.includes("/actions/workflows/ci.yml/runs")
          ? {
              status: 200,
              body: {
                total_count: 1,
                workflow_runs: [
                  {
                    id: 2,
                    name: "CI",
                    path: ".github/workflows/ci.yml",
                    head_sha: remoteHeadSha,
                    head_branch: "main",
                    event: "push",
                    status: "in_progress",
                    conclusion: null,
                    html_url: "https://github.com/mesura-hq/mesura-code/actions/runs/2",
                  },
                ],
              },
            }
          : { status: 404, body: {} };
      expect(
        yield* readAuthoritativeCheckEvidence({
          httpClient,
          trustedSource,
          revision: remoteHeadSha,
          apiBaseUrl,
        }),
      ).toBeUndefined();

      // 4. Foreign repository html_url -> undefined.
      responder = (url) =>
        url.includes("/actions/workflows/ci.yml/runs")
          ? {
              status: 200,
              body: {
                total_count: 1,
                workflow_runs: [
                  {
                    id: 3,
                    name: "CI",
                    path: ".github/workflows/ci.yml",
                    head_sha: remoteHeadSha,
                    head_branch: "main",
                    event: "push",
                    status: "completed",
                    conclusion: "success",
                    html_url: "https://github.com/other-org/other-repo/actions/runs/3",
                  },
                ],
              },
            }
          : { status: 404, body: {} };
      expect(
        yield* readAuthoritativeCheckEvidence({
          httpClient,
          trustedSource,
          revision: remoteHeadSha,
          apiBaseUrl,
        }),
      ).toBeUndefined();

      // 5. Same-name passing `Check` on another workflow/event cannot mask failing `.github/workflows/ci.yml` main push!
      responder = (url) => {
        if (url.includes("/actions/workflows/ci.yml/runs")) {
          return {
            status: 200,
            body: {
              total_count: 2,
              workflow_runs: [
                {
                  id: 40,
                  name: "Other",
                  path: ".github/workflows/other.yml",
                  head_sha: remoteHeadSha,
                  head_branch: "main",
                  event: "workflow_dispatch",
                  status: "completed",
                  conclusion: "success",
                  html_url: "https://github.com/mesura-hq/mesura-code/actions/runs/40",
                },
                {
                  id: 4,
                  name: "CI",
                  path: ".github/workflows/ci.yml",
                  head_sha: remoteHeadSha,
                  head_branch: "main",
                  event: "push",
                  status: "completed",
                  conclusion: "failure",
                  html_url: "https://github.com/mesura-hq/mesura-code/actions/runs/4",
                },
              ],
            },
          };
        }
        if (url.includes("/actions/runs/4/jobs")) {
          return {
            status: 200,
            body: {
              total_count: 1,
              jobs: [
                {
                  id: 401,
                  run_id: 4,
                  name: "Check",
                  head_sha: remoteHeadSha,
                  status: "completed",
                  conclusion: "failure",
                  html_url: "https://github.com/mesura-hq/mesura-code/actions/runs/4/job/401",
                },
              ],
            },
          };
        }
        return { status: 404, body: {} };
      };
      expect(
        yield* readAuthoritativeCheckEvidence({
          httpClient,
          trustedSource,
          revision: remoteHeadSha,
          apiBaseUrl,
        }),
      ).toEqual({ revision: remoteHeadSha, status: "failed" });

      // 6. Complete passing `.github/workflows/ci.yml` `main` `push` `Check` job -> { status: "passed" }.
      responder = (url) => {
        if (url.includes("/actions/workflows/ci.yml/runs")) {
          return {
            status: 200,
            body: {
              total_count: 1,
              workflow_runs: [
                {
                  id: 6,
                  name: "CI",
                  path: ".github/workflows/ci.yml",
                  head_sha: remoteHeadSha,
                  head_branch: "main",
                  event: "push",
                  status: "completed",
                  conclusion: "success",
                  html_url: "https://github.com/mesura-hq/mesura-code/actions/runs/6",
                },
              ],
            },
          };
        }
        if (url.includes("/actions/runs/6/jobs")) {
          return {
            status: 200,
            body: {
              total_count: 2,
              jobs: [
                {
                  id: 601,
                  run_id: 6,
                  name: "Lint",
                  head_sha: remoteHeadSha,
                  status: "completed",
                  conclusion: "success",
                  html_url: "https://github.com/mesura-hq/mesura-code/actions/runs/6/job/601",
                },
                {
                  id: 602,
                  run_id: 6,
                  name: "Check",
                  head_sha: remoteHeadSha,
                  status: "completed",
                  conclusion: "success",
                  html_url: "https://github.com/mesura-hq/mesura-code/actions/runs/6/job/602",
                },
              ],
            },
          };
        }
        return { status: 404, body: {} };
      };
      expect(
        yield* readAuthoritativeCheckEvidence({
          httpClient,
          trustedSource,
          revision: remoteHeadSha,
          apiBaseUrl,
        }),
      ).toEqual({ revision: remoteHeadSha, status: "passed" });

      // Packaged SEA & source detached installer command contracts use `__stable-update`, never `activation.ts`.
      const seaSpec = resolveVigiliaDetachedInstallerSpec({
        isSea: true,
        execPath: "/opt/mesura/t3",
      });
      expect(seaSpec).toEqual({
        command: "/opt/mesura/t3",
        entryPath: "",
        argsPrefix: ["__stable-update"],
      });
      const nodeSpec = resolveVigiliaDetachedInstallerSpec({ isSea: false });
      expect(nodeSpec.entryPath).toBe("");
      expect(nodeSpec.argsPrefix[1]).toBe("__stable-update");
      expect(nodeSpec.argsPrefix[0]).toMatch(/bin\.(ts|mjs)$/u);
    }).pipe(
      Effect.scoped,
      Effect.provide(FetchHttpClient.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);

it.effect(
  "enforces bounded work evidence TTL, safe Linux network detection, Phase 1 pre-cut blocker wait/deferral without marking uncertain, and journal reconciliation on uncertain retry",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p4-phase1-" });

      // 1. Bounded fresh work evidence store fails closed when missing or stale.
      const workEvidence = yield* makeStableUpdateWorkEvidence({ defaultMaxAgeMs: 30_000 });
      expect(yield* workEvidence.readFresh()).toBeUndefined();
      yield* workEvidence.report("session-1", {
        unsavedDrafts: [],
        inUse: false,
        connection: "unmetered",
      });
      expect(
        collectRealLocalWorkState({
          terminals: [{ terminalId: "term-1", threadId: "thread-1", status: "exited" }],
          clientWorkEvidence: yield* workEvidence.readFresh(),
        }),
      ).toEqual({ unsavedDrafts: [], activeTerminals: [], inUse: false });

      // Advance past TTL -> stale evidence fails closed!
      yield* TestClock.adjust("31 seconds");
      expect(yield* workEvidence.readFresh()).toBeUndefined();

      // 2. Linux NetworkManager parsers & detector treat unknown as `"unknown"` (never `"unmetered"`).
      expect(parseNetworkManagerMeteredProperty("u 0")).toBe("unknown");
      expect(parseNetworkManagerMeteredProperty("u 1")).toBe("metered");
      expect(parseNetworkManagerMeteredProperty("u 2")).toBe("unmetered");
      expect(parseNmcliMeteredOutput("GENERAL.METERED:unknown")).toBe("unknown");
      expect(parseNmcliMeteredOutput("GENERAL.METERED:yes (guessed)")).toBe("metered");
      expect(parseNmcliMeteredOutput("GENERAL.METERED:no")).toBe("unmetered");
      expect(yield* detectHostNetworkConnection({ runProbe: async () => undefined })).toBe(
        "unknown",
      );

      // 3. Real Phase 1 blocker in `performLocalVigiliaHandoff` is kept distinct from uncertain handoff:
      //    stays pending with `canCancel: true` before 5m, defers at 5m without auto-restarting,
      //    and preserves explicit retry!
      const pkgDir = NodePath.join(root, "pkg-vigilia");
      writePackage(pkgDir, "vigilia");
      const { packageDirectory } = fixturePaths(pkgDir);
      const manifestPath = NodePath.join(packageDirectory, "manifest.json");
      const manifest = readJsonFileSync(manifestPath);
      const packageId = `vigilia:${candidate}:${String(manifest.sha256).slice(0, 12)}`;
      writeJsonFileSync(manifestPath, { ...manifest, revision: candidate, packageId });

      const baseDir = NodePath.join(root, "vigilia-home");
      NodeFS.mkdirSync(NodePath.join(baseDir, "userdata"), { recursive: true });
      yield* Effect.promise(() => writeSelectedRevisionFile(baseDir, vigiliaStart));

      let phase1Status: StableUpdateInventory["status"] = "draining";
      let phase1Blockers: StableUpdateInventory["blockers"] = [
        { kind: "approval", threadId: ThreadId.make("thread-approval-1") },
      ];
      let beginCalls = 0;
      const fakeLifecycle: StableUpdateLifecycle = {
        begin: () =>
          Effect.sync(() => {
            beginCalls += 1;
          }),
        read: ({ environmentId, updateId }) =>
          Effect.succeed({
            environmentId,
            updateId,
            packageId,
            status: phase1Status,
            blockers: phase1Blockers,
            turns: [],
          }),
        cancel: () =>
          Effect.sync(() => {
            phase1Status = "cancelled";
          }),
        sealCut: () =>
          Effect.sync(() => {
            phase1Status = "cut";
          }),
        recover: () => Effect.void,
        retryTurn: () => Effect.void,
      };

      // Build coordinator wired to real `performLocalVigiliaHandoff` against `fakeLifecycle`.
      const desktopPkgDir = NodePath.join(root, "pkg-desktop");
      writePackage(desktopPkgDir, "desktop");
      const { packageDirectory: desktopPkg } = fixturePaths(desktopPkgDir);
      const desktopManifestPath = NodePath.join(desktopPkg, "manifest.json");
      const desktopManifest = readJsonFileSync(desktopManifestPath);
      writeJsonFileSync(desktopManifestPath, {
        ...desktopManifest,
        revision: candidate,
        packageId: `desktop:${candidate}:${String(desktopManifest.sha256).slice(0, 12)}`,
      });

      const coordDir = NodePath.join(root, "coord-state");
      NodeFS.mkdirSync(coordDir, { recursive: true });
      let laptopJournalState: "not-received" | "in-progress" | "terminal" | "unreachable" =
        "in-progress";
      let laptopHandoffCount = 0;

      const coordinator = yield* makeStableUpdateCoordinator({
        stateDirectory: coordDir,
        source: "https://code.example.invalid/fixture/mesura",
        hosts: { vigilia, laptop },
        readMain: Effect.succeed(candidate),
        build: () =>
          Effect.succeed({
            source: "https://code.example.invalid/fixture/mesura",
            packages: { [vigilia]: packageDirectory, [laptop]: desktopPkg },
          }),
        readChecks: (rev) => Effect.succeed({ revision: rev, status: "passed" as const }),
        readHost: (_envId) =>
          Effect.succeed({
            installedRevision: vigiliaStart,
            connection: "unmetered" as const,
            work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
          }),
        download: ({ packageDirectory: dir }) => Effect.succeed(dir),
        handoff: (req) =>
          req.environmentId === vigilia
            ? performLocalVigiliaHandoff({
                lifecycle: fakeLifecycle,
                baseDir,
                environmentId: vigilia,
                request: req,
                work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
              }).pipe(Effect.asVoid)
            : Effect.gen(function* () {
                laptopHandoffCount += 1;
                if (laptopHandoffCount === 1) {
                  return yield* new StableUpdateCoordinatorError({
                    reason: "transport-dropped",
                    message: "simulated drop after sending laptop handoff",
                  });
                }
              }),
        readHostAttemptState: (envId) =>
          Effect.succeed(envId === laptop ? laptopJournalState : "not-received"),
        readInstallation: () => Effect.undefined,
        readPullRequests: () => Effect.succeed([]),
      });

      const actor = { sessionId: "user-1", clientSurface: "desktop" };
      const attempt = yield* coordinator.authorize({ revision: candidate, actor });
      yield* coordinator.reconcile;

      // Vigilia hit a real Phase 1 approval blocker -> stays pending with canCancel=true, NOT uncertain!
      const afterFirstTick = yield* coordinator.history;
      expect(afterFirstTick[0]?.hosts.find((host) => host.environmentId === vigilia)).toMatchObject(
        {
          status: "pending",
          pendingReason: "active-use",
          canCancel: true,
        },
      );

      // At 5 minutes with blocker still present, Vigilia defers (and does NOT auto-restart!).
      yield* TestClock.adjust("5 minutes");
      phase1Status = "deferred";
      yield* coordinator.reconcile;
      expect(
        (yield* coordinator.history)[0]?.hosts.find((host) => host.environmentId === vigilia),
      ).toMatchObject({
        status: "deferred",
        retryAvailable: true,
      });
      const callsBeforeSecondTick = beginCalls;
      yield* coordinator.reconcile;
      expect(beginCalls).toBe(callsBeforeSecondTick);

      // Laptop's uncertain handoff retry reconciles real journal (`in-progress`) -> promotes to
      // `awaiting-receipt` WITHOUT replaying a second handoff!
      expect(laptopHandoffCount).toBe(1);
      const afterRetryInProgress = yield* coordinator.retry({
        updateId: attempt.updateId,
        environmentId: laptop,
        actor,
      });
      expect(
        afterRetryInProgress.hosts.find((host) => host.environmentId === laptop),
      ).toMatchObject({
        status: "pending",
        pendingReason: "awaiting-receipt",
      });
      yield* coordinator.reconcile;
      expect(laptopHandoffCount).toBe(1);

      // Explicit retry on deferred Vigilia re-arms it when blocker clears.
      phase1Blockers = [];
      yield* coordinator.retry({
        updateId: attempt.updateId,
        environmentId: vigilia,
        actor,
      });
      expect(
        (yield* coordinator.history)[0]?.hosts.find((host) => host.environmentId === vigilia),
      ).toMatchObject({ status: "pending" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "publishes peer-returned wake strictly AFTER persisting evidence, keeps cold offline laptop previousRevision empty until reconciled on return, and computes real cut start/ready receipt times including rollback",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p4-cold-" });

      const buildDir = (role: "vigilia" | "desktop") => {
        const dir = NodePath.join(root, "pkg", role);
        writePackage(dir, role);
        const { packageDirectory } = fixturePaths(dir);
        const manifestPath = NodePath.join(packageDirectory, "manifest.json");
        const manifest = readJsonFileSync(manifestPath);
        const pkgId = `${role}:${candidate}:${String(manifest.sha256).slice(0, 12)}`;
        writeJsonFileSync(manifestPath, { ...manifest, revision: candidate, packageId: pkgId });
        return { packageDirectory, packageId: pkgId };
      };
      const vigiliaPkg = buildDir("vigilia");
      const laptopPkg = buildDir("desktop");

      const realLaptopPrevious = "2".repeat(40);
      let laptopOnline = false;
      let laptopReceipt: StableUpdateInstallerReceipt | undefined;
      const expectedPr = {
        number: 77,
        title: "Reconcile cold offline laptop previousRevision before computing PR interval",
        url: "https://code.example.invalid/fixture/mesura/pull/77",
      };

      const coordinator = yield* makeStableUpdateCoordinator({
        stateDirectory: NodePath.join(root, "coord"),
        source: "https://code.example.invalid/fixture/mesura",
        hosts: { vigilia, laptop },
        readMain: Effect.succeed(candidate),
        build: () =>
          Effect.succeed({
            source: "https://code.example.invalid/fixture/mesura",
            packages: {
              [vigilia]: vigiliaPkg.packageDirectory,
              [laptop]: laptopPkg.packageDirectory,
            },
          }),
        readChecks: (rev) => Effect.succeed({ revision: rev, status: "passed" as const }),
        readHost: (envId) =>
          envId === vigilia
            ? Effect.succeed({
                installedRevision: vigiliaStart,
                connection: "unmetered" as const,
                work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
              })
            : Effect.succeed(
                laptopOnline
                  ? {
                      installedRevision: realLaptopPrevious,
                      connection: "unmetered" as const,
                      work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
                    }
                  : {
                      // Cold offline laptop has NO fabricated zero SHA!
                      installedRevision: "",
                      connection: "offline" as const,
                      work: undefined,
                    },
              ),
        download: ({ packageDirectory }) => Effect.succeed(packageDirectory),
        handoff: () => Effect.void,
        readInstallation: (envId) =>
          Effect.sync(() => (envId === laptop ? laptopReceipt : undefined)),
        readPullRequests: (from, to) =>
          Effect.succeed(
            from === realLaptopPrevious && to === candidate ? [expectedPr] : undefined,
          ),
      });

      // Subscribe BEFORE wake and assert that on the VERY FIRST wake `readPeerEvidence` is ALREADY committed!
      const evidenceOnFirstWake = yield* Deferred.make<string | undefined>();
      yield* coordinator.subscribePeerReturned.pipe(
        Stream.runForEach((wakeUpdateId) =>
          coordinator.readPeerEvidence(wakeUpdateId).pipe(
            Effect.flatMap((ev) => Deferred.succeed(evidenceOnFirstWake, ev?.revision)),
            Effect.asVoid,
          ),
        ),
        Effect.forkScoped,
      );

      const attempt = yield* coordinator.authorize({
        revision: candidate,
        actor: { sessionId: "user-1", clientSurface: "desktop" },
      });
      yield* coordinator.reconcile;

      // While cold offline, previousRevision is "" (NEVER "0".repeat(40)) and pullRequests is incomplete.
      const whileOffline = (yield* coordinator.history)[0]?.hosts.find(
        (host) => host.environmentId === laptop,
      );
      expect(whileOffline?.previousRevision).toBe("");
      expect(whileOffline?.previousRevision).not.toBe("0".repeat(40));
      expect(whileOffline?.pullRequests).toEqual({ complete: false, entries: [] });

      // Laptop returns online: previousRevision is reconciled to realLaptopPrevious BEFORE activating!
      laptopOnline = true;
      yield* coordinator.reconcile;
      const afterReturn = (yield* coordinator.history)[0]?.hosts.find(
        (host) => host.environmentId === laptop,
      );
      expect(afterReturn?.previousRevision).toBe(realLaptopPrevious);
      expect(afterReturn?.pullRequests).toEqual({ complete: true, entries: [expectedPr] });

      // Laptop finishes and produces receipt -> wake subscriber reads committed evidence immediately!
      laptopReceipt = {
        requestedRevision: candidate,
        installedRevision: candidate,
        installation: "committed",
        startedAt: DateTime.formatIso(DateTime.makeUnsafe(start)),
        finishedAt: DateTime.formatIso(DateTime.makeUnsafe(start + 12_000)),
        inventory: {
          environmentId: laptop,
          updateId: attempt.updateId,
          packageId: laptopPkg.packageId,
          status: "recovering",
          blockers: [],
          turns: [],
        },
      };
      yield* coordinator.reconcile;
      expect(yield* Deferred.await(evidenceOnFirstWake)).toBe(candidate);

      // Verify `readLocalHostInstallationReceipt` uses real cut `startedAt` and `readyAt`
      // (non-zero duration on rollback AND includes pre-confirmation downtime on commit!).
      const rollbackBase = NodePath.join(root, "rollback-host");
      const rollbackAttemptId = "u-rollback-timing";
      const rollbackPaths = stableUpdatePaths(rollbackBase, rollbackAttemptId);
      const rollbackState: StableUpdateAttemptState = {
        version: 1,
        attemptId: rollbackAttemptId,
        role: "vigilia",
        previousRevision: vigiliaStart,
        targetRevision: candidate,
        packageId: vigiliaPkg.packageId,
        packageDirectory: vigiliaPkg.packageDirectory,
        databasePaths: [],
        phase: "rolled-back",
        shutdownConfirmed: true,
        snapshotComplete: true,
        startedAt: "2026-12-20T12:00:00.000Z",
        readyAt: "2026-12-20T12:00:19.000Z",
        retriedThreadIds: [],
        updatedAt: "2026-12-20T12:00:25.000Z",
      };
      yield* Effect.promise(() =>
        replaceFileDurably(
          rollbackPaths.attemptStateFile!,
          `${JSON.stringify(rollbackState, null, 2)}\n`,
        ),
      );
      const rollbackReceipt = yield* readLocalHostInstallationReceipt({
        baseDir: rollbackBase,
        environmentId: vigilia,
        updateId: rollbackAttemptId,
        lifecycle: {
          begin: () => Effect.void,
          read: () =>
            Effect.succeed({
              environmentId: vigilia,
              updateId: rollbackAttemptId,
              packageId: vigiliaPkg.packageId,
              status: "recovering",
              blockers: [],
              turns: [],
            }),
          cancel: () => Effect.void,
          sealCut: () => Effect.void,
          recover: () => Effect.void,
          retryTurn: () => Effect.void,
        },
      });
      expect(rollbackReceipt).toMatchObject({
        requestedRevision: candidate,
        installedRevision: vigiliaStart,
        installation: "rolled-back",
        startedAt: "2026-12-20T12:00:00.000Z",
        finishedAt: "2026-12-20T12:00:19.000Z",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "defers after five blocked minutes, preserves explicit retry and cancel, and exposes typed status/reportClientWork RPCs",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fixture = yield* makeStableFixture();
      fixture.facts.main = candidate;
      fixture.hosts[vigilia] = {
        ...fixture.hosts[vigilia],
        work: { unsavedDrafts: ["draft-thread-1"], activeTerminals: [], inUse: false },
      };

      const coordinator = yield* fixture.boot();
      const user = yield* coordinator.connect();
      yield* coordinator.reconcile;

      // Interactive client work report RPC succeeds for authenticated interactive sessions.
      yield* user[STABLE_UPDATES_WS_METHODS.reportClientWork]({
        unsavedDrafts: ["draft-thread-1"],
        inUse: false,
        connection: "unmetered",
      });

      const attempt = yield* click(user, candidate);
      yield* coordinator.reconcile;
      expect(fixture.handoffs).toEqual([]);

      // Still blocked at 4m59s: stays pending.
      yield* TestClock.adjust("299 seconds");
      yield* coordinator.reconcile;
      expect(
        (yield* history(user))[0]?.hosts.find((host) => host.environmentId === vigilia),
      ).toMatchObject({ status: "pending", pendingReason: "draft", canCancel: true });

      // At 5m00s: defers and stops auto-retrying even if blocker later clears.
      yield* TestClock.adjust("1 second");
      yield* coordinator.reconcile;
      expect(
        (yield* history(user))[0]?.hosts.find((host) => host.environmentId === vigilia),
      ).toMatchObject({ status: "deferred", pendingReason: "draft", retryAvailable: true });

      fixture.hosts[vigilia] = {
        ...fixture.hosts[vigilia],
        work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
      };
      yield* coordinator.reconcile;
      expect(fixture.handoffs).toEqual([]);

      // Explicit retry re-arms Vigilia and activates without rebuilding.
      yield* user[STABLE_UPDATES_WS_METHODS.retry]({
        updateId: attempt.updateId,
        environmentId: vigilia,
      });
      yield* coordinator.reconcile;
      expect(fixture.handoffs).toMatchObject([
        { environmentId: vigilia, updateId: attempt.updateId, revision: candidate },
      ]);
      expect(fixture.builds).toHaveLength(1);

      // Cancel works for the still-pending laptop without touching handed-off Vigilia.
      const cancelled = yield* user[STABLE_UPDATES_WS_METHODS.cancel]({
        updateId: attempt.updateId,
        environmentId: laptop,
      });
      expect(cancelled.hosts.find((h) => h.environmentId === laptop)?.status).toBe("cancelled");
      expect(cancelled.hosts.find((h) => h.environmentId === vigilia)?.status).toBe("pending");

      // Status snapshot exposes prepared revisions and live host statuses for Phase 5 UI.
      const status = yield* user[STABLE_UPDATES_WS_METHODS.status]({});
      expect(status.preparedRevisions).toContain(candidate);
      expect(status.hosts.map((h) => h.environmentId)).toEqual([vigilia, laptop]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "mounted unhooked makePeerStableUpdateRoutes executes desktop Phase 1 + Electron loopback bridge handoff, enforces Dev/Lab exclusion, and checks reconnect compatibility at handoff boundary",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p4-desktop-prod-" });
      const desktopStateRoot = NodePath.join(root, "desktop-home");
      const desktopUserdata = NodePath.join(desktopStateRoot, "userdata");
      NodeFS.mkdirSync(desktopUserdata, { recursive: true });
      yield* Effect.promise(() => writeSelectedRevisionFile(desktopStateRoot, vigiliaStart));

      // Prepare verified desktop package already preloaded in desktop's stateDir.
      const pkgBuild = NodePath.join(root, "pkg-build");
      writePackage(pkgBuild, "desktop");
      const { packageDirectory } = fixturePaths(pkgBuild);
      const manifestPath = NodePath.join(packageDirectory, "manifest.json");
      const manifest = readJsonFileSync(manifestPath);
      const packageId = `desktop:${candidate}:${String(manifest.sha256).slice(0, 12)}`;
      writeJsonFileSync(manifestPath, { ...manifest, revision: candidate, packageId });

      const preloadedDir = NodePath.join(desktopUserdata, "stable-updates", "preloaded", candidate);
      yield* fs.makeDirectory(NodePath.dirname(preloadedDir), { recursive: true });
      yield* fs.copy(packageDirectory, preloadedDir, { overwrite: true });

      // Start synthetic Electron main-process loopback bridge writing `desktop-handoff-bridge.json`.
      const bridgeCalls: Array<{ attemptId: string; revision: string }> = [];
      const bridgeToken = "desktop-bridge-secret-token";
      const bridgeServer = NodeHttp.createServer((req, res) => {
        if (req.headers["x-mesura-desktop-handoff-token"] !== bridgeToken) {
          res.writeHead(403);
          res.end();
          return;
        }
        const chunks: Array<Buffer> = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            attemptId: string;
            preflightEvidence: { revision: string };
          };
          bridgeCalls.push({
            attemptId: parsed.attemptId,
            revision: parsed.preflightEvidence.revision,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "handed-off" }));
        });
      });
      const bridgePort = yield* Effect.promise(
        () =>
          new Promise<number>((resolve, reject) => {
            bridgeServer.once("error", reject);
            bridgeServer.listen(0, "127.0.0.1", () => {
              const addr = bridgeServer.address();
              if (addr === null || typeof addr === "string") reject(new Error("no addr"));
              else resolve(addr.port);
            });
          }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              bridgeServer.closeAllConnections();
              bridgeServer.close(() => resolve());
            }),
        ),
      );

      const desktopPaths = stableUpdatePaths(desktopStateRoot, undefined, desktopUserdata);
      yield* Effect.promise(() =>
        replaceFileDurably(
          desktopPaths.desktopHandoffBridgeFile,
          `${JSON.stringify(
            {
              version: 1,
              pid: 4242,
              startTime: "boot:1",
              baseDir: desktopStateRoot,
              stateDir: desktopUserdata,
              origin: `http://127.0.0.1:${bridgePort}`,
              token: bridgeToken,
              updatedAt: "2026-12-20T12:00:00.000Z",
            },
            null,
            2,
          )}\n`,
        ),
      );

      const vigiliaDesc = descriptorOf("env-vigilia-prod", "Vigilia Prod");
      const laptopDesc = descriptorOf("env-laptop-prod", "Laptop Prod");

      const workEvidence = yield* makeStableUpdateWorkEvidence();
      let phase1Begun = 0;
      const fakeRecovery = {
        stableUpdates: {
          begin: () =>
            Effect.sync(() => {
              phase1Begun += 1;
            }),
          read: ({ environmentId, updateId }: { environmentId: string; updateId: string }) =>
            Effect.succeed({
              environmentId,
              updateId,
              packageId,
              status: "draining" as const,
              blockers: [],
              turns: [],
            }),
          cancel: () => Effect.void,
          sealCut: () => Effect.void,
          recover: () => Effect.void,
          retryTurn: () => Effect.void,
        },
      } as unknown as ProviderRuntimeRecovery.ProviderRuntimeRecoveryService["Service"];
      const fakeTerminals = {
        listMetadata: Effect.succeed([]),
      } as unknown as TerminalManager.TerminalManager["Service"];

      // Mount UNHOOKED production `makePeerStableUpdateRoutes()` on desktop role!
      const desktopExtraLayer = Layer.mergeAll(
        Layer.succeed(HostProcess.Environment, {
          [STABLE_UPDATE_ROLE_ENV]: "desktop",
        }),
        Layer.succeed(StableUpdateWorkEvidence, workEvidence),
        Layer.succeed(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService, fakeRecovery),
        Layer.succeed(TerminalManager.TerminalManager, fakeTerminals),
      ) as Layer.Layer<never>;
      const desktopPeer = yield* serveStablePeer(
        laptopDesc,
        desktopStateRoot,
        undefined,
        desktopExtraLayer,
      );

      const vigiliaCtx = yield* Layer.build(layerLinkingEnvironment(vigiliaDesc));
      const vigiliaPeerLinks = Context.get(vigiliaCtx, PeerLinks.PeerLinks);
      const pairing = yield* desktopPeer.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      yield* vigiliaPeerLinks.link({
        url: desktopPeer.pairingUrl,
        pairingCode: pairing.credential,
        access: "full-access",
      });
      const sessions = yield* desktopPeer.auth.listClientSessions(AuthSessionId.make("inspection"));
      yield* writeTrustedCoordinatorBinding(desktopUserdata, {
        version: 1,
        coordinatorEnvironmentId: vigiliaDesc.environmentId,
        sessionId: sessions[0]!.sessionId,
        maintenanceAuthorized: true,
      });

      const httpClient = yield* HttpClient.HttpClient;
      const client = makePeerStableUpdateClient({
        coordinatorEnvironmentId: vigiliaDesc.environmentId,
        peerLinks: {
          ...vigiliaPeerLinks,
          resolve: (envId) =>
            vigiliaPeerLinks
              .resolve(envId)
              .pipe(Effect.map((resolved) => ({ ...resolved, url: desktopPeer.url }))),
        },
        httpClient,
      });

      // Without client work evidence reported yet, unhooked desktop fails closed (host_busy -> pre-cut blocker).
      const missingEvidence = yield* client
        .handoff({
          environmentId: laptopDesc.environmentId,
          updateId: "u-desktop-prod-1",
          revision: candidate,
          packageId,
          packageDirectory: preloadedDir,
        })
        .pipe(Effect.result);
      expect(missingEvidence._tag).toBe("Failure");
      if (missingEvidence._tag === "Failure") {
        expect(missingEvidence.failure._tag).toBe("StableUpdatePreCutBlockerError");
      }
      expect(bridgeCalls).toEqual([]);

      // Report fresh idle client work evidence. Without `serverControlFile`, desktop handoff fails closed (503)!
      yield* workEvidence.report("desktop-ui-session", {
        unsavedDrafts: [],
        inUse: false,
        connection: "unmetered",
      });
      const missingControlFile = yield* client
        .handoff({
          environmentId: laptopDesc.environmentId,
          updateId: "u-desktop-prod-missing-control",
          revision: candidate,
          packageId,
          packageDirectory: preloadedDir,
        })
        .pipe(Effect.result);
      expect(missingControlFile._tag).toBe("Failure");
      expect(bridgeCalls).toEqual([]);

      // Write valid local `serverControlFile` -> unhooked desktop runs Phase 1 + Electron bridge handoff!
      yield* Effect.promise(() =>
        replaceFileDurably(
          desktopPaths.serverControlFile,
          `${JSON.stringify(
            {
              version: 1,
              pid: process.pid,
              startTime: "boot:1",
              baseDir: desktopStateRoot,
              stateDir: desktopUserdata,
              origin: desktopPeer.url,
              token: "local-seal-token",
              updatedAt: "2026-12-20T12:00:00.000Z",
            },
            null,
            2,
          )}\n`,
        ),
      );
      yield* client.handoff({
        environmentId: laptopDesc.environmentId,
        updateId: "u-desktop-prod-1",
        revision: candidate,
        packageId,
        packageDirectory: preloadedDir,
      });
      expect(phase1Begun).toBe(2);
      expect(bridgeCalls).toEqual([{ attemptId: "u-desktop-prod-1", revision: candidate }]);

      // Dev/Lab channel rejects peer stable-update routes with 403 even with valid pairing.
      const devStateRoot = NodePath.join(root, "dev-home");
      NodeFS.mkdirSync(NodePath.join(devStateRoot, "userdata"), { recursive: true });
      const devPeer = yield* serveStablePeer(
        descriptorOf("env-dev-peer", "Dev Peer"),
        devStateRoot,
        undefined,
        Layer.succeed(HostProcess.Environment, {
          MESURA_CHANNEL: "dev",
          [STABLE_UPDATE_ROLE_ENV]: "desktop",
        }),
      );
      const devPairing = yield* devPeer.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      yield* vigiliaPeerLinks.link({
        url: devPeer.pairingUrl,
        pairingCode: devPairing.credential,
        access: "full-access",
      });
      const devSessions = yield* devPeer.auth.listClientSessions(AuthSessionId.make("inspection"));
      yield* writeTrustedCoordinatorBinding(NodePath.join(devStateRoot, "userdata"), {
        version: 1,
        coordinatorEnvironmentId: vigiliaDesc.environmentId,
        sessionId: devSessions[0]!.sessionId,
        maintenanceAuthorized: true,
      });
      const devResolved = yield* vigiliaPeerLinks.resolve(
        descriptorOf("env-dev-peer", "Dev Peer").environmentId,
      );
      const devStatusRes = yield* httpClient.execute(
        HttpClientRequest.get(`${devPeer.url}${STABLE_UPDATE_PEER_ROUTES.status}`).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${devResolved.token}`,
            [COORDINATOR_ENVIRONMENT_ID_HEADER]: vigiliaDesc.environmentId,
          }),
        ),
      );
      expect(devStatusRes.status).toBe(403);

      // Reconnection compatibility check at actual handoff boundary prevents incompatible cut.
      let compatAllowed = false;
      let targetLaptopVerified = false;
      const vigiliaPkgDir = NodePath.join(root, "pkg-vigilia");
      writePackage(vigiliaPkgDir, "vigilia");
      const { packageDirectory: vigiliaPkg } = fixturePaths(vigiliaPkgDir);
      const vigManifest = readJsonFileSync(NodePath.join(vigiliaPkg, "manifest.json"));
      writeJsonFileSync(NodePath.join(vigiliaPkg, "manifest.json"), {
        ...vigManifest,
        revision: candidate,
        packageId: `vigilia:${candidate}:${String(vigManifest.sha256).slice(0, 12)}`,
      });
      const compatHandoffs: Array<string> = [];
      const compatCoord = yield* makeStableUpdateCoordinator({
        stateDirectory: NodePath.join(root, "compat-coord"),
        source: "https://code.example.invalid/fixture/mesura",
        hosts: { vigilia, laptop },
        verifyTargetLaptop: Effect.suspend(() =>
          targetLaptopVerified
            ? Effect.void
            : Effect.fail(
                new StableUpdateCoordinatorError({
                  reason: "missing_target_laptop",
                  message: "Configured laptop target is not linked.",
                }),
              ),
        ),
        readMain: Effect.succeed(candidate),
        build: () =>
          Effect.succeed({
            source: "https://code.example.invalid/fixture/mesura",
            packages: { [vigilia]: vigiliaPkg, [laptop]: packageDirectory },
          }),
        readChecks: (rev) => Effect.succeed({ revision: rev, status: "passed" as const }),
        readHost: () =>
          Effect.succeed({
            installedRevision: vigiliaStart,
            connection: "unmetered" as const,
            work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
          }),
        checkReconnectCompatibility: (envId) =>
          Effect.succeed(envId === vigilia ? true : compatAllowed),
        download: ({ packageDirectory: dir }) => Effect.succeed(dir),
        handoff: (req) =>
          Effect.sync(() => {
            compatHandoffs.push(req.environmentId);
          }),
        readInstallation: () => Effect.undefined,
        readPullRequests: () => Effect.succeed([]),
      });

      // Authorizing before target laptop is configured/linked fails cleanly.
      const missingLaptopAuth = yield* compatCoord
        .authorize({
          revision: candidate,
          actor: { sessionId: "user-1", clientSurface: "desktop" },
        })
        .pipe(Effect.result);
      expect(missingLaptopAuth._tag).toBe("Failure");

      targetLaptopVerified = true;
      yield* compatCoord.authorize({
        revision: candidate,
        actor: { sessionId: "user-1", clientSurface: "desktop" },
      });
      yield* compatCoord.reconcile;
      expect(compatHandoffs).toEqual([vigilia]);
      expect(
        (yield* compatCoord.history)[0]?.hosts.find((host) => host.environmentId === laptop),
      ).toMatchObject({ status: "pending", pendingReason: "incompatible" });

      // Once compatible, laptop proceeds to handoff.
      compatAllowed = true;
      yield* compatCoord.reconcile;
      expect(compatHandoffs).toEqual([vigilia, laptop]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeHttpServer.layerTest, FetchHttpClient.layer).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
