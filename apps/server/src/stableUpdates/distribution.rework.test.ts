// oxlint-disable effecttsgo/node-builtin-import -- Exercises synthetic git repos, loopback HTTP servers, and isolated filesystem fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSessionId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts/environment";
import {
  STABLE_UPDATE_PEER_ROUTES,
  StableUpdateCoordinatorError,
} from "@t3tools/contracts/stableUpdates";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  readCurrentProcessIdentity,
  STABLE_UPDATE_ROLE_ENV,
  stableUpdatePaths,
  verifyStablePackage,
  writeSelectedRevisionFile,
  type StableUpdateAttemptState,
} from "@t3tools/shared/stableUpdateInstaller";
import { replaceFileDurably } from "@t3tools/shared/stableUpdateSnapshot";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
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
import {
  makeDatabase,
  makeRuntime,
  nodeLayer,
  projectId,
  updateLifecycle,
} from "../../testkit/story/StableUpdate.testkit.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, servePeer } from "../peer/PeerLinks.testkit.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { makeStableUpdateCoordinator } from "./coordinator.ts";
import { candidate, laptop, vigilia, vigiliaStart } from "./coordinator.testkit.ts";
import {
  checkCandidateReconnectCompatibility,
  clearHostAttemptClaim,
  evaluateAuthoritativeWorkflowChecks,
  inspectLocalHostAttemptState,
  readAuthoritativePullRequestsInterval,
  readLocalHostInstallationReceipt,
  validateInstallerReceipt,
  verifyHostPackageOnDisk,
  writeHostAttemptClaim,
  type StableUpdateInstallerReceipt,
} from "./distribution.ts";
import { layerControlAndReadiness } from "./http.ts";
import { startStableUpdateSupervisor } from "./supervisor.ts";
import { callTool, inspectTool, makeSupervisorPorts } from "./supervisor.testkit.ts";
import {
  layerStableUpdateRepairConfirmRegistry,
  StableUpdateRepairConfirmRegistry,
  type SupervisorPeerPort,
} from "./supervisorTools.ts";
import {
  COORDINATOR_ENVIRONMENT_ID_HEADER,
  makePeerStableUpdateClient,
  makePeerStableUpdateRoutes,
  pruneLaptopPreloadStorage,
  writeTrustedCoordinatorBinding,
  type PeerStableUpdateLocalHooks,
} from "./transport.ts";
import { makeStableUpdateWorkEvidence, StableUpdateWorkEvidence } from "./workEvidence.ts";

const start = Date.parse("2026-12-20T12:00:00Z");
const laterMerge = "b".repeat(40);
const newerBaseline = "2".repeat(40);
const actor = { sessionId: "user-rework", clientSurface: "desktop" };
// oxlint-disable-next-line t3code/no-global-process-runtime -- Synthetic test packages match running host OS/arch.
const hostPlatform = NodeOS.platform();
// oxlint-disable-next-line t3code/no-global-process-runtime -- Synthetic test packages match running host OS/arch.
const hostArch = NodeOS.arch();
let syntheticPkgCounter = 0;

function writeJsonFileSync(filePath: string, value: unknown): void {
  NodeFS.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readJsonFileSync(filePath: string): Record<string, unknown> {
  return JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Record<string, unknown>;
}

function sha256OfFileSync(filePath: string): string {
  return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(filePath)).digest("hex");
}

function buildSyntheticPackage(
  root: string,
  role: "vigilia" | "desktop",
  revision: string,
  extraManifest?: Record<string, unknown>,
): {
  readonly packageDirectory: string;
  readonly packageId: string;
  readonly sha256: string;
  readonly manifestSha256: string;
} {
  syntheticPkgCounter += 1;
  const dir = NodePath.join(root, `pkg-${role}-${revision.slice(0, 8)}-${syntheticPkgCounter}`);
  writePackage(dir, role);
  const { packageDirectory } = fixturePaths(dir);
  const manifestPath = NodePath.join(packageDirectory, "manifest.json");
  const manifest = readJsonFileSync(manifestPath);
  const sha256 = String(manifest.sha256);
  const packageId = `${role}:${revision}:${sha256.slice(0, 12)}`;
  writeJsonFileSync(manifestPath, {
    ...manifest,
    revision,
    packageId,
    supportedProtocolVersions: [ORCHESTRATION_PROTOCOL_VERSION],
    ...extraManifest,
  });
  return {
    packageDirectory,
    packageId,
    sha256,
    manifestSha256: sha256OfFileSync(manifestPath),
  };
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

const serveStablePeer = Effect.fn("ReworkTest.serveStablePeer")(function* (
  descriptor: ExecutionEnvironmentDescriptor,
  stateRoot: string,
  hooks?: PeerStableUpdateLocalHooks,
  extraLayer: Layer.Layer<never> = Layer.empty,
  onAuthenticate?: () => void,
) {
  const pairingServerContext = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
  const basePeer = yield* servePeer(descriptor, Layer.empty).pipe(
    Effect.provide(Layer.succeedContext(pairingServerContext)),
  );
  const wrappedAuth: EnvironmentAuth.EnvironmentAuth["Service"] =
    onAuthenticate === undefined
      ? basePeer.auth
      : {
          ...basePeer.auth,
          authenticateMcpClient: (req) =>
            basePeer.auth
              .authenticateMcpClient(req)
              .pipe(Effect.tap(() => Effect.sync(onAuthenticate))),
        };
  const serverContext = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
  const peerServerLayer = Layer.mergeAll(
    Layer.succeed(EnvironmentAuth.EnvironmentAuth, wrappedAuth),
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
    return yield* Effect.die("Expected TCP address");
  }
  return {
    auth: basePeer.auth,
    pairingUrl: basePeer.url,
    url: `http://127.0.0.1:${address.port}`,
  };
});

it.effect(
  "P1-4 & P1-5: authorize and cancel never block behind slow builds or peer IO, builds deduplicate, blocker clocks start at observation, and authorize persists durably before slow work",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p4-rework-p1-4-" });
      const vigPkg = buildSyntheticPackage(root, "vigilia", candidate);
      const lapPkg = buildSyntheticPackage(root, "desktop", candidate);
      const stateDir = NodePath.join(root, "coord-state");

      const buildStarted = yield* Deferred.make<void>();
      const buildGate = yield* Deferred.make<void>();
      let buildCount = 0;
      let mainHead = candidate;

      const coordinator = yield* makeStableUpdateCoordinator({
        stateDirectory: stateDir,
        source: "https://code.example.invalid/fixture/mesura",
        hosts: { vigilia, laptop },
        readMain: Effect.sync(() => mainHead),
        build: () =>
          Effect.gen(function* () {
            buildCount += 1;
            yield* Deferred.succeed(buildStarted, undefined);
            yield* Deferred.await(buildGate);
            return {
              source: "https://code.example.invalid/fixture/mesura",
              packages: { [vigilia]: vigPkg.packageDirectory, [laptop]: lapPkg.packageDirectory },
            };
          }),
        readChecks: (rev) => Effect.succeed({ revision: rev, status: "passed" as const }),
        readHost: () =>
          Effect.succeed({
            installedRevision: vigiliaStart,
            connection: "unmetered" as const,
            // Hold both hosts on a draft during part 1 so restarting tests persistence before cut!
            work: { unsavedDrafts: ["hold-part-1"], activeTerminals: [], inUse: false },
          }),
        download: ({ packageDirectory }) => Effect.succeed(packageDirectory),
        handoff: () => Effect.void,
        readInstallation: () => Effect.undefined,
        readPullRequests: () => Effect.succeed([]),
      });

      // Trigger quiet-window background preparation and block inside `build()`.
      yield* coordinator.reconcile;
      yield* TestClock.adjust("15 minutes");
      const bgReconcile = yield* Effect.forkChild(coordinator.reconcile);
      yield* Deferred.await(buildStarted);

      // P1-4 & P1-5: `authorize()` completes IMMEDIATELY while background build is blocked,
      // and persists the authorized attempt durably on disk BEFORE build completes!
      const authorized = yield* coordinator.authorize({ revision: candidate, actor });
      expect(authorized.revision).toBe(candidate);
      expect(yield* coordinator.history).toHaveLength(1);

      // Release build gate and finish bgReconcile; build ran ONLY ONCE (deduplicated!).
      mainHead = laterMerge;
      yield* Deferred.succeed(buildGate, undefined);
      yield* Fiber.join(bgReconcile);
      expect(buildCount).toBe(1);

      // Part 2: Restart coordinator on same stateDir while `main` moved to `laterMerge`.
      // Laptop `readHost` blocks on a gate while Vigilia returns a fresh draft blocker after 4m!
      const laptopReadStarted = yield* Deferred.make<void>();
      const laptopReadGate = yield* Deferred.make<void>();
      let blockLaptopRead = true;
      let adjustClockOnVigiliaRead = true;

      const restarted = yield* makeStableUpdateCoordinator({
        stateDirectory: stateDir,
        source: "https://code.example.invalid/fixture/mesura",
        hosts: { vigilia, laptop },
        readMain: Effect.sync(() => mainHead),
        build: () =>
          Effect.sync(() => {
            buildCount += 1;
            return {
              source: "https://code.example.invalid/fixture/mesura",
              packages: { [vigilia]: vigPkg.packageDirectory, [laptop]: lapPkg.packageDirectory },
            };
          }),
        readChecks: (rev) => Effect.succeed({ revision: rev, status: "passed" as const }),
        readHost: (envId) =>
          envId === laptop && blockLaptopRead
            ? Effect.gen(function* () {
                yield* Deferred.succeed(laptopReadStarted, undefined);
                yield* Deferred.await(laptopReadGate);
                return {
                  installedRevision: vigiliaStart,
                  connection: "unmetered" as const,
                  work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
                };
              })
            : Effect.gen(function* () {
                if (envId === vigilia && adjustClockOnVigiliaRead) {
                  adjustClockOnVigiliaRead = false;
                  // Blocker first observed after 4 minutes of slow I/O.
                  yield* TestClock.adjust("4 minutes");
                }
                return {
                  installedRevision: vigiliaStart,
                  connection: "unmetered" as const,
                  work: { unsavedDrafts: ["draft-fresh"], activeTerminals: [], inUse: false },
                };
              }),
        download: ({ packageDirectory }) => Effect.succeed(packageDirectory),
        handoff: () => Effect.void,
        readInstallation: () => Effect.undefined,
        readPullRequests: () => Effect.succeed([]),
      });

      const slowReconcile = yield* Effect.forkChild(restarted.reconcile);
      yield* Deferred.await(laptopReadStarted);

      // P1-4: `cancel()` on laptop completes IMMEDIATELY while laptop's `readHost` is still blocked!
      const cancelled = yield* restarted.cancel({
        updateId: authorized.updateId,
        environmentId: laptop,
        actor,
      });
      expect(cancelled.hosts.find((h) => h.environmentId === laptop)?.status).toBe("cancelled");

      yield* Deferred.succeed(laptopReadGate, undefined);
      yield* Fiber.join(slowReconcile);
      blockLaptopRead = false;

      // Vigilia's authorized revision stayed `candidate` across restart despite `main` moving to `laterMerge`.
      expect((yield* restarted.history)[0]?.revision).toBe(candidate);
      // Blocker was recorded with fresh observation clock (+4m); wait 1 more minute -> STILL pending
      // (total 5m since reconcile started, only 1m since observation!).
      // Note: blocker was first observed during bgReconcile at T+15m, so verify a brand new attempt's
      // fresh blocker clock directly!
      const freshStateDir = NodePath.join(root, "fresh-clock-state");
      let slowVigReadDone = false;
      const freshCoord = yield* makeStableUpdateCoordinator({
        stateDirectory: freshStateDir,
        source: "https://code.example.invalid/fixture/mesura",
        hosts: { vigilia, laptop },
        readMain: Effect.succeed(candidate),
        build: () =>
          Effect.succeed({
            source: "https://code.example.invalid/fixture/mesura",
            packages: { [vigilia]: vigPkg.packageDirectory, [laptop]: lapPkg.packageDirectory },
          }),
        readChecks: (rev) => Effect.succeed({ revision: rev, status: "passed" as const }),
        readHost: (envId) =>
          Effect.gen(function* () {
            if (envId === vigilia && !slowVigReadDone) {
              slowVigReadDone = true;
              yield* TestClock.adjust("4 minutes");
            }
            return {
              installedRevision: vigiliaStart,
              connection: "unmetered" as const,
              work: { unsavedDrafts: ["draft-fresh-2"], activeTerminals: [], inUse: false },
            };
          }),
        download: ({ packageDirectory }) => Effect.succeed(packageDirectory),
        handoff: () => Effect.void,
        readInstallation: () => Effect.undefined,
        readPullRequests: () => Effect.succeed([]),
      });
      yield* freshCoord.authorize({ revision: candidate, actor });
      yield* freshCoord.reconcile;
      yield* TestClock.adjust("1 minute");
      yield* freshCoord.reconcile;
      expect(
        (yield* freshCoord.history)[0]?.hosts.find((h) => h.environmentId === vigilia),
      ).toMatchObject({ status: "pending", pendingReason: "draft" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "P1-6, P1-7 & P1-15: dispatching reconciles automatically across not-received/in-progress/terminal/unreachable, durable idempotencyKey survives completion+restart, and already-installed host skips cut",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p4-rework-p1-6-" });
      const vigPkg = buildSyntheticPackage(root, "vigilia", candidate);
      const lapPkg = buildSyntheticPackage(root, "desktop", candidate);

      // Local durable attempt claim check (P1-6): live owner -> `in-progress`; cleared or dead owner -> `not-received`.
      const claimBase = NodePath.join(root, "claim-host");
      NodeFS.mkdirSync(NodePath.join(claimBase, "userdata"), { recursive: true });
      const liveOwner = readCurrentProcessIdentity();
      expect(liveOwner).toBeDefined();
      yield* Effect.promise(() =>
        writeHostAttemptClaim(claimBase, {
          version: 1,
          updateId: "u-claim-1",
          environmentId: laptop,
          revision: candidate,
          packageId: lapPkg.packageId,
          manifestSha256: lapPkg.manifestSha256,
          status: "claimed",
          ...(liveOwner === undefined ? {} : { owner: liveOwner }),
          updatedAt: DateTime.formatIso(DateTime.makeUnsafe(start)),
        }),
      );
      expect(
        (yield* inspectLocalHostAttemptState({
          baseDir: claimBase,
          environmentId: laptop,
          updateId: "u-claim-1",
        })).state,
      ).toBe("in-progress");
      yield* Effect.promise(() => clearHostAttemptClaim(claimBase, "u-claim-1"));
      expect(
        (yield* inspectLocalHostAttemptState({
          baseDir: claimBase,
          environmentId: laptop,
          updateId: "u-claim-1",
        })).state,
      ).toBe("not-received");

      // Coordinator test for dispatching reconciliation + idempotencyKey + already-installed skip.
      const stateDir = NodePath.join(root, "coord-state");
      let laptopHandoffs = 0;
      let vigiliaHandoffs = 0;
      let laptopAttemptState: "not-received" | "in-progress" | "terminal" | "unreachable" =
        "not-received";
      let laptopMode: "drop" | "provisional" | "ok" = "drop";
      let laptopReceipt: StableUpdateInstallerReceipt | undefined;
      let vigiliaInstalledRev = candidate;
      let vigiliaInstalledManifest = vigPkg.manifestSha256;

      const makeCoord = () =>
        makeStableUpdateCoordinator({
          stateDirectory: stateDir,
          source: "https://code.example.invalid/fixture/mesura",
          hosts: { vigilia, laptop },
          readMain: Effect.succeed(candidate),
          build: () =>
            Effect.succeed({
              source: "https://code.example.invalid/fixture/mesura",
              packages: { [vigilia]: vigPkg.packageDirectory, [laptop]: lapPkg.packageDirectory },
            }),
          readChecks: (rev) => Effect.succeed({ revision: rev, status: "passed" as const }),
          readHost: (envId) =>
            Effect.succeed(
              envId === vigilia
                ? {
                    installedRevision: vigiliaInstalledRev,
                    installedPackageId: vigPkg.packageId,
                    installedManifestSha256: vigiliaInstalledManifest,
                    connection: "unmetered" as const,
                    work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
                  }
                : {
                    installedRevision: vigiliaStart,
                    connection: "unmetered" as const,
                    work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
                  },
            ),
          download: ({ packageDirectory }) => Effect.succeed(packageDirectory),
          handoff: (req) =>
            Effect.gen(function* () {
              if (req.environmentId === vigilia) {
                vigiliaHandoffs += 1;
                return { status: "handed-off" as const };
              }
              laptopHandoffs += 1;
              if (laptopMode === "drop") {
                return yield* new StableUpdateCoordinatorError({
                  reason: "transport-dropped",
                  message: "transport dropped mid-handoff",
                });
              }
              if (laptopMode === "provisional") {
                return { status: "provisional" as const };
              }
              return { status: "handed-off" as const };
            }),
          readHostAttemptState: (envId) =>
            Effect.succeed(envId === laptop ? laptopAttemptState : "not-received"),
          readInstallation: (envId) =>
            Effect.sync(() => (envId === laptop ? laptopReceipt : undefined)),
          readPullRequests: () => Effect.succeed([]),
        });

      const coord1 = yield* makeCoord();
      const first = yield* coord1.authorize({
        revision: candidate,
        actor,
        idempotencyKey: "stable-btn-42",
      });

      // 1. Vigilia is ALREADY on candidate + expectedManifestSha256 -> skips cut (P1-7)!
      //    Laptop transport drops -> enters dispatching/uncertain-handoff.
      yield* coord1.reconcile;
      expect(vigiliaHandoffs).toBe(0);
      expect(laptopHandoffs).toBe(1);
      const afterDrop = (yield* coord1.history)[0]!;
      expect(afterDrop.hosts.find((h) => h.environmentId === vigilia)?.status).toBe("committed");
      expect(afterDrop.hosts.find((h) => h.environmentId === laptop)?.pendingReason).toBe(
        "uncertain-handoff",
      );

      // 2. Next reconcile with `not-received` automatically replays the SAME updateId (P1-6),
      //    and provisional `202` keeps it in dispatching (`handoff-in-flight`, P1-15) until `in-progress` is observed!
      laptopMode = "provisional";
      laptopAttemptState = "not-received";
      yield* coord1.reconcile;
      expect(laptopHandoffs).toBe(2);
      expect(
        (yield* coord1.history)[0]?.hosts.find((h) => h.environmentId === laptop)?.pendingReason,
      ).toBe("handoff-in-flight");

      // 3. `in-progress` promotes provisional dispatching -> awaiting-receipt without replaying!
      laptopAttemptState = "in-progress";
      yield* coord1.reconcile;
      expect(laptopHandoffs).toBe(2);
      expect(
        (yield* coord1.history)[0]?.hosts.find((h) => h.environmentId === laptop)?.pendingReason,
      ).toBe("awaiting-receipt");

      // 4. Terminal receipt completes laptop -> both hosts committed!
      laptopAttemptState = "terminal";
      laptopReceipt = {
        requestedRevision: candidate,
        installedRevision: candidate,
        installation: "committed",
        startedAt: DateTime.formatIso(DateTime.makeUnsafe(start)),
        finishedAt: DateTime.formatIso(DateTime.makeUnsafe(start + 5_000)),
        inventory: {
          environmentId: laptop,
          updateId: first.updateId,
          packageId: lapPkg.packageId,
          status: "recovering",
          blockers: [],
          turns: [],
        },
      };
      yield* coord1.reconcile;
      expect(
        (yield* coord1.history)[0]?.hosts.find((h) => h.environmentId === laptop)?.status,
      ).toBe("committed");

      // 5. P1-7: Replay the SAME `idempotencyKey` after completion AND coordinator restart ->
      //    returns the exact original completed attempt without creating a second attempt or cut!
      vigiliaInstalledRev = vigiliaStart;
      vigiliaInstalledManifest = "0".repeat(64);
      const coord2 = yield* makeCoord();
      const replayed = yield* coord2.authorize({
        revision: candidate,
        actor,
        idempotencyKey: "stable-btn-42",
      });
      expect(replayed.updateId).toBe(first.updateId);
      expect(yield* coord2.history).toHaveLength(1);
      expect(vigiliaHandoffs).toBe(0);
      expect(laptopHandoffs).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "P1-8 & P1-9: catches unmanifested sidecars and manifest tampering via pinned manifestSha256, and blocks incompatible protocol versions on BOTH Vigilia and laptop",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p4-rework-p1-8-" });

      // P1-8a: Unmanifested sidecar file is rejected by `verifyStablePackage`.
      const pkgUnmanifested = buildSyntheticPackage(root, "vigilia", candidate);
      NodeFS.writeFileSync(NodePath.join(pkgUnmanifested.packageDirectory, "rogue.bin"), "evil");
      const unmanifestedResult = yield* Effect.promise(() =>
        verifyStablePackage({
          packageDirectory: pkgUnmanifested.packageDirectory,
          role: "vigilia",
          platform: hostPlatform,
          arch: hostArch,
        }),
      );
      expect(unmanifestedResult.ok).toBe(false);

      // P1-8b: Tampered sidecar + rewritten manifest.json (same packageId & main binary sha256!)
      // is caught by pinned `expectedManifestSha256`.
      const pkgMutated = buildSyntheticPackage(root, "desktop", candidate);
      const pinnedManifestSha = pkgMutated.manifestSha256;
      const sidecarPath = NodePath.join(pkgMutated.packageDirectory, "sidecar.txt");
      NodeFS.writeFileSync(sidecarPath, "tampered-payload");
      const manifestPath = NodePath.join(pkgMutated.packageDirectory, "manifest.json");
      const manifest = readJsonFileSync(manifestPath);
      const files = Array.isArray(manifest.files)
        ? (manifest.files as Array<Record<string, unknown>>)
        : [];
      writeJsonFileSync(manifestPath, {
        ...manifest,
        files: [
          ...files,
          {
            path: "sidecar.txt",
            sha256: sha256OfFileSync(sidecarPath),
            executable: false,
          },
        ],
      });
      const verifiedMutated = yield* verifyHostPackageOnDisk({
        packageDirectory: pkgMutated.packageDirectory,
        role: "desktop",
        platform: hostPlatform,
        arch: hostArch,
        expectedRevision: candidate,
        expectedPackageId: pkgMutated.packageId,
        expectedSha256: pkgMutated.sha256,
        expectedManifestSha256: pinnedManifestSha,
      });
      expect(verifiedMutated.ok).toBe(false);
      if (!verifiedMutated.ok) {
        expect(verifiedMutated.reason).toBe("package-integrity");
      }

      // P1-9: Protocol compatibility check rejects incompatible candidate (`[99]`) on BOTH hosts,
      // and accepts dual-protocol (`[ORCHESTRATION_PROTOCOL_VERSION, 99]`).
      expect(
        checkCandidateReconnectCompatibility({
          targetRole: "vigilia",
          candidateProtocolVersions: [99],
          clientProtocolVersions: [ORCHESTRATION_PROTOCOL_VERSION],
          peerProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        }),
      ).toBe(false);
      expect(
        checkCandidateReconnectCompatibility({
          targetRole: "desktop",
          candidateProtocolVersions: [99],
          peerProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        }),
      ).toBe(false);
      expect(
        checkCandidateReconnectCompatibility({
          targetRole: "vigilia",
          candidateProtocolVersions: [ORCHESTRATION_PROTOCOL_VERSION, 99],
          clientProtocolVersions: [ORCHESTRATION_PROTOCOL_VERSION],
          peerProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        }),
      ).toBe(true);

      const incompatibleVig = buildSyntheticPackage(root, "vigilia", candidate, {
        supportedProtocolVersions: [99],
      });
      const incompatibleLap = buildSyntheticPackage(root, "desktop", candidate, {
        supportedProtocolVersions: [99],
      });
      const compatHandoffs: Array<string> = [];
      const compatCoord = yield* makeStableUpdateCoordinator({
        stateDirectory: NodePath.join(root, "compat-coord"),
        source: "https://code.example.invalid/fixture/mesura",
        hosts: { vigilia, laptop },
        readMain: Effect.succeed(candidate),
        build: () =>
          Effect.succeed({
            source: "https://code.example.invalid/fixture/mesura",
            packages: {
              [vigilia]: incompatibleVig.packageDirectory,
              [laptop]: incompatibleLap.packageDirectory,
            },
          }),
        readChecks: (rev) => Effect.succeed({ revision: rev, status: "passed" as const }),
        readHost: () =>
          Effect.succeed({
            installedRevision: vigiliaStart,
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            supportedProtocolVersions: [ORCHESTRATION_PROTOCOL_VERSION],
            connection: "unmetered" as const,
            work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
          }),
        download: ({ packageDirectory }) => Effect.succeed(packageDirectory),
        handoff: (req) =>
          Effect.sync(() => {
            compatHandoffs.push(req.environmentId);
          }),
        readInstallation: () => Effect.undefined,
        readPullRequests: () => Effect.succeed([]),
      });

      yield* compatCoord.authorize({ revision: candidate, actor });
      yield* compatCoord.reconcile;
      expect(compatHandoffs).toEqual([]);
      const hist = (yield* compatCoord.history)[0]!;
      expect(hist.hosts.find((h) => h.environmentId === vigilia)?.pendingReason).toBe(
        "incompatible",
      );
      expect(hist.hosts.find((h) => h.environmentId === laptop)?.pendingReason).toBe(
        "incompatible",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "P1-10, P1-11, P1-12 & P1-14: durable remote cancel reopens Phase 1 drain after offline reconnect, multi-tab work evidence never clobbers sibling drafts, observedAt is preserved, and seal-cut re-checks live work",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p4-rework-p1-10-" });

      // P1-11 & P1-12: Per-connection work evidence preserves sibling drafts, fails closed when
      // an active connection has not reported, observes explicit empty connections, and preserves observedAt!
      const workStore = yield* makeStableUpdateWorkEvidence({
        defaultMaxAgeMs: 60_000,
        observeEmptyConnections: true,
      });
      const emptyObs = yield* workStore.readFresh();
      expect(emptyObs?.unsavedDrafts).toEqual([]);
      expect(emptyObs?.inUse).toBe(false);

      // Register two tabs sharing one AuthSessionId.
      yield* workStore.registerConnection("sess-1:tab-a", {
        protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      });
      yield* workStore.registerConnection("sess-1:tab-b", {
        protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      });
      yield* workStore.report("sess-1:tab-a", { unsavedDrafts: ["draft-A"], inUse: false });
      // tab-b has not reported yet -> fail closed (`undefined`).
      expect(yield* workStore.readFresh()).toBeUndefined();

      yield* TestClock.adjust("5 seconds");
      yield* workStore.report("sess-1:tab-b", { unsavedDrafts: [], inUse: false });
      yield* TestClock.adjust("10 seconds");
      const combined = yield* workStore.readFresh();
      expect(combined?.unsavedDrafts).toEqual(["draft-A"]);
      // P1-12: `observedAt` is the earliest report timestamp (start), NOT current time (start + 15s)!
      expect(combined?.observedAtMs).toBe(start);

      // Closing tab-b does NOT wipe tab-a's draft.
      yield* workStore.clear("sess-1:tab-b");
      expect((yield* workStore.readFresh())?.unsavedDrafts).toEqual(["draft-A"]);
      // Closing tab-a returns explicit empty idle state.
      yield* workStore.clear("sess-1:tab-a");
      expect((yield* workStore.readFresh())?.unsavedDrafts).toEqual([]);

      // P1-12 & P1-14: Real `layerControlAndReadiness` `/_mesura/stable-update/seal-cut` re-checks
      // live work/terminals right before sealing and refuses with 409 if a draft appears after preflight!
      const sealBase = NodePath.join(root, "seal-host");
      const sealUserdata = NodePath.join(sealBase, "userdata");
      NodeFS.mkdirSync(sealUserdata, { recursive: true });
      yield* Effect.promise(() => writeSelectedRevisionFile(sealBase, vigiliaStart));

      let sealCalls = 0;
      const sealWorkStore = yield* makeStableUpdateWorkEvidence({
        defaultMaxAgeMs: 24 * 60 * 60 * 1_000,
        observeEmptyConnections: true,
      });
      yield* sealWorkStore.registerConnection("sess-1:tab-1");
      yield* sealWorkStore.report("sess-1:tab-1", { unsavedDrafts: ["late-draft"], inUse: false });

      const sealDesc = descriptorOf(laptop, "Seal Host");
      const controlLayer = layerControlAndReadiness.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(sealBase, sealBase),
            Layer.succeed(HostProcess.Environment, { [STABLE_UPDATE_ROLE_ENV]: "desktop" }),
            Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
              awaitCommandReady: Effect.void,
              markHttpListening: Effect.void,
              enqueueCommand: (eff) => eff,
            }),
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(sealDesc.environmentId),
              getDescriptor: Effect.succeed(sealDesc),
            }),
            Layer.succeed(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService, {
              stableUpdates: {
                begin: () => Effect.void,
                read: () =>
                  Effect.succeed({
                    environmentId: sealDesc.environmentId,
                    updateId: "u-seal-1",
                    packageId: "desktop:pkg",
                    status: "draining" as const,
                    blockers: [],
                    turns: [],
                  }),
                cancel: () => Effect.void,
                sealCut: () =>
                  Effect.sync(() => {
                    sealCalls += 1;
                  }),
                recover: () => Effect.void,
                retryTurn: () => Effect.void,
              },
            } as unknown as ProviderRuntimeRecovery.ProviderRuntimeRecoveryService["Service"]),
            Layer.succeed(StableUpdateWorkEvidence, sealWorkStore),
            Layer.succeed(TerminalManager.TerminalManager, {
              listMetadata: Effect.succeed([]),
            } as unknown as TerminalManager.TerminalManager["Service"]),
          ),
        ),
        Layer.provide(NodeServices.layer),
      );
      yield* Layer.build(controlLayer);

      // Wait for control server file to appear on loopback.
      const controlFile = stableUpdatePaths(sealBase, undefined, sealUserdata).serverControlFile;
      yield* Effect.promise(() =>
        expect.poll(() => NodeFS.existsSync(controlFile), { timeout: 3_000 }).toBe(true),
      );
      const controlRecord = JSON.parse(NodeFS.readFileSync(controlFile, "utf8")) as {
        origin: string;
        token: string;
        pid: number;
        startTime: string;
      };

      const httpClient = yield* HttpClient.HttpClient;
      const refusedSeal = yield* httpClient.execute(
        HttpClientRequest.post(`${controlRecord!.origin}/_mesura/stable-update/seal-cut`).pipe(
          HttpClientRequest.setHeaders({
            "x-mesura-stable-update-token": controlRecord!.token,
          }),
          HttpClientRequest.bodyJsonUnsafe({
            updateId: "u-seal-1",
            environmentId: sealDesc.environmentId,
            owner: { pid: controlRecord!.pid, startTime: controlRecord!.startTime },
          }),
        ),
      );
      expect(refusedSeal.status).toBe(409);
      const refusedBody = (yield* refusedSeal.json) as { reason?: string };
      expect(refusedBody.reason).toBe("draft");
      expect(sealCalls).toBe(0);

      // P1-10: Remote cancel across offline time persists `cancelPending` and reopens laptop Phase 1 on reconnect.
      const vigPkg = buildSyntheticPackage(root, "vigilia", candidate);
      const lapPkg = buildSyntheticPackage(root, "desktop", candidate);
      let cancelRemoteCalls = 0;
      let laptopOnline = false;
      const cancelCoord = yield* makeStableUpdateCoordinator({
        stateDirectory: NodePath.join(root, "cancel-coord"),
        source: "https://code.example.invalid/fixture/mesura",
        hosts: { vigilia, laptop },
        readMain: Effect.succeed(candidate),
        build: () =>
          Effect.succeed({
            source: "https://code.example.invalid/fixture/mesura",
            packages: { [vigilia]: vigPkg.packageDirectory, [laptop]: lapPkg.packageDirectory },
          }),
        readChecks: (rev) => Effect.succeed({ revision: rev, status: "passed" as const }),
        readHost: (envId) =>
          Effect.succeed(
            envId === vigilia
              ? {
                  installedRevision: vigiliaStart,
                  connection: "unmetered" as const,
                  work: { unsavedDrafts: ["busy"], activeTerminals: [], inUse: false },
                }
              : laptopOnline
                ? {
                    installedRevision: vigiliaStart,
                    connection: "unmetered" as const,
                    work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
                  }
                : {
                    installedRevision: vigiliaStart,
                    connection: "offline" as const,
                    work: undefined,
                  },
          ),
        download: ({ packageDirectory }) => Effect.succeed(packageDirectory),
        handoff: () => Effect.void,
        cancelHostCut: () =>
          Effect.gen(function* () {
            if (!laptopOnline) {
              return yield* new StableUpdateCoordinatorError({
                reason: "host-offline",
                message: "laptop offline",
              });
            }
            cancelRemoteCalls += 1;
          }),
        readInstallation: () => Effect.undefined,
        readPullRequests: () => Effect.succeed([]),
      });

      const attempt = yield* cancelCoord.authorize({ revision: candidate, actor });
      yield* cancelCoord.reconcile;
      const cancellingAttempt = yield* cancelCoord.cancel({
        updateId: attempt.updateId,
        environmentId: laptop,
        actor,
      });
      expect(cancellingAttempt.hosts.find((h) => h.environmentId === laptop)).toMatchObject({
        status: "pending",
        pendingReason: "cancelling",
      });

      laptopOnline = true;
      yield* cancelCoord.reconcile;
      expect(cancelRemoteCalls).toBe(1);
      expect(
        (yield* cancelCoord.history)[0]?.hosts.find((h) => h.environmentId === laptop)?.status,
      ).toBe("cancelled");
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
  "P1-13, P1-22, P1-23 & P2-1: host network ignores browser claim, mid-transfer metered abort & disk ENOSPC/chunked-oversize clean up .tmp files, damaged preload recovers via re-transfer, and laptop preload pruning retains required revisions",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p4-rework-p1-13-" });

      const vigiliaDesc = descriptorOf("env-vig-13", "Vigilia 13");
      const laptopDesc = descriptorOf("env-lap-13", "Laptop 13");
      const peerStateRoot = NodePath.join(root, "laptop-peer");
      const peerUserdata = NodePath.join(peerStateRoot, "userdata");
      NodeFS.mkdirSync(peerUserdata, { recursive: true });

      const workEvidence = yield* makeStableUpdateWorkEvidence({
        defaultMaxAgeMs: 24 * 60 * 60 * 1_000,
        observeEmptyConnections: true,
      });
      // Browser falsely claims `"unmetered"`, while host OS reports `"metered"` (P1-13)!
      yield* workEvidence.registerConnection("browser-1");
      yield* workEvidence.report("browser-1", {
        unsavedDrafts: [],
        inUse: false,
        connection: "unmetered",
      });

      let hostLink: "offline" | "metered" | "unmetered" | "unknown" = "metered";
      let failWriteWithEnospc = false;
      let flipToMeteredAfterFirstChunk = false;
      let chunkCount = 0;
      let resolveFirstChunkFlipped: (() => void) | undefined;

      const served = yield* serveStablePeer(
        laptopDesc,
        peerStateRoot,
        {
          role: "desktop",
          platform: hostPlatform,
          arch: hostArch,
          maxPreloadFileBytes: 128 * 1024,
          readInstalledRevision: () => Effect.succeed(vigiliaStart),
          readConnectionKind: () => Effect.sync(() => hostLink),
          readWorkState: () =>
            Effect.succeed({ unsavedDrafts: [], activeTerminals: [], inUse: false }),
          onWritePreloadChunk: async () => {
            chunkCount += 1;
            if (failWriteWithEnospc) {
              const err = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
              err.code = "ENOSPC";
              throw err;
            }
            if (flipToMeteredAfterFirstChunk && chunkCount === 1) {
              hostLink = "metered";
              resolveFirstChunkFlipped?.();
            }
          },
          performHandoff: () => Effect.succeed({ status: "handed-off" as const }),
        },
        Layer.succeed(StableUpdateWorkEvidence, workEvidence) as Layer.Layer<never>,
      );

      const vigCtx = yield* Layer.build(layerLinkingEnvironment(vigiliaDesc));
      const vigPeerLinks = Context.get(vigCtx, PeerLinks.PeerLinks);
      const pairing = yield* served.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      yield* vigPeerLinks.link({
        url: served.pairingUrl,
        pairingCode: pairing.credential,
        access: "full-access",
      });
      const sessions = yield* served.auth.listClientSessions(AuthSessionId.make("inspection"));
      yield* writeTrustedCoordinatorBinding(peerUserdata, {
        version: 1,
        coordinatorEnvironmentId: vigiliaDesc.environmentId,
        sessionId: sessions[0]!.sessionId,
        maintenanceAuthorized: true,
      });

      const httpClient = yield* HttpClient.HttpClient;
      const routedPeerLinks: PeerLinks.PeerLinks["Service"] = {
        ...vigPeerLinks,
        resolve: (envId) =>
          vigPeerLinks.resolve(envId).pipe(Effect.map((r) => ({ ...r, url: served.url }))),
      };
      const client = makePeerStableUpdateClient({
        coordinatorEnvironmentId: vigiliaDesc.environmentId,
        peerLinks: routedPeerLinks,
        httpClient,
      });
      const resolved = yield* routedPeerLinks.resolve(laptopDesc.environmentId);

      // P1-13a: Browser `"unmetered"` report CANNOT override host-probed `"metered"` link!
      const status = yield* client.readHostStatus(laptopDesc.environmentId, "");
      expect(status.connection).toBe("metered");

      const preloadedBase = NodePath.join(peerUserdata, "stable-updates", "preloaded");
      const listTmpFiles = () => {
        const incoming = NodePath.join(preloadedBase, ".incoming", candidate);
        if (!NodeFS.existsSync(incoming)) return [];
        return NodeFS.readdirSync(incoming).filter((entry) => entry.includes(".tmp-"));
      };

      // P1-23a: Disk write ENOSPC returns HTTP 500 cleanly (no crash) and cleans up `.tmp-*`.
      hostLink = "unmetered";
      failWriteWithEnospc = true;
      const enospcRes = yield* httpClient.execute(
        HttpClientRequest.post(
          `${served.url}${STABLE_UPDATE_PEER_ROUTES.preloadFile}?revision=${candidate}&file=disk.bin&executable=0`,
        ).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${resolved.token}`,
            [COORDINATOR_ENVIRONMENT_ID_HEADER]: vigiliaDesc.environmentId,
            "content-type": "application/octet-stream",
          }),
          HttpClientRequest.bodyUint8Array(new Uint8Array(16 * 1024), "application/octet-stream"),
        ),
      );
      expect(enospcRes.status).toBe(500);
      expect(listTmpFiles()).toEqual([]);
      failWriteWithEnospc = false;

      // P1-23b: Chunked streaming request WITHOUT Content-Length exceeding limit -> 413 + no `.tmp-*`.
      const chunkedStatus = yield* Effect.promise(
        () =>
          new Promise<number>((resolve, reject) => {
            const url = new URL(
              `${served.url}${STABLE_UPDATE_PEER_ROUTES.preloadFile}?revision=${candidate}&file=chunked.bin&executable=0`,
            );
            const req = NodeHttp.request(
              {
                hostname: url.hostname,
                port: url.port,
                path: `${url.pathname}${url.search}`,
                method: "POST",
                headers: {
                  authorization: `Bearer ${resolved.token}`,
                  [COORDINATOR_ENVIRONMENT_ID_HEADER]: vigiliaDesc.environmentId,
                  "content-type": "application/octet-stream",
                  "transfer-encoding": "chunked",
                },
              },
              (res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
              },
            );
            req.on("error", reject);
            for (let i = 0; i < 6; i += 1) {
              req.write(Buffer.alloc(32 * 1024, 65));
            }
            req.end();
          }),
      );
      expect(chunkedStatus).toBe(413);
      expect(listTmpFiles()).toEqual([]);

      // P1-13b: Switching from unmetered to metered MID-UPLOAD aborts transfer (409) and cleans `.tmp-*`.
      hostLink = "unmetered";
      chunkCount = 0;
      flipToMeteredAfterFirstChunk = true;
      const midMeteredStatus = yield* Effect.promise(
        () =>
          new Promise<number>((resolve, reject) => {
            const url = new URL(
              `${served.url}${STABLE_UPDATE_PEER_ROUTES.preloadFile}?revision=${candidate}&file=mid.bin&executable=0`,
            );
            const firstChunkDone = new Promise<void>((done) => {
              resolveFirstChunkFlipped = done;
            });
            const req = NodeHttp.request(
              {
                hostname: url.hostname,
                port: url.port,
                path: `${url.pathname}${url.search}`,
                method: "POST",
                headers: {
                  authorization: `Bearer ${resolved.token}`,
                  [COORDINATOR_ENVIRONMENT_ID_HEADER]: vigiliaDesc.environmentId,
                  "content-type": "application/octet-stream",
                  "transfer-encoding": "chunked",
                },
              },
              (res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
              },
            );
            req.on("error", reject);
            req.write(Buffer.alloc(16 * 1024, 66));
            void firstChunkDone.then(() => {
              if (!req.destroyed) {
                req.write(Buffer.alloc(16 * 1024, 67));
                req.end();
              }
            });
          }),
      );
      expect(midMeteredStatus).toBe(409);
      expect(listTmpFiles()).toEqual([]);
      flipToMeteredAfterFirstChunk = false;
      resolveFirstChunkFlipped = undefined;

      // P1-22: Damaged preloaded package returns 422 (`preload-damaged`), causing coordinator to
      // invalidate cached download, wait while metered, and re-transfer cleanly when unmetered!
      hostLink = "unmetered";
      const lapPkg = buildSyntheticPackage(root, "desktop", candidate);
      const vigPkg = buildSyntheticPackage(root, "vigilia", candidate);
      const stagedDir = yield* client.preloadPackage({
        environmentId: laptopDesc.environmentId,
        revision: candidate,
        packageDirectory: lapPkg.packageDirectory,
        role: "desktop",
        platform: hostPlatform,
        arch: hostArch,
        expectedManifestSha256: lapPkg.manifestSha256,
      });
      NodeFS.writeFileSync(NodePath.join(stagedDir, "manifest.json"), "{corrupt");
      const damagedHandoff = yield* client
        .handoff({
          environmentId: laptopDesc.environmentId,
          updateId: "u-damaged-1",
          revision: candidate,
          packageId: lapPkg.packageId,
          expectedManifestSha256: lapPkg.manifestSha256,
          packageDirectory: stagedDir,
        })
        .pipe(Effect.result);
      expect(damagedHandoff._tag).toBe("Failure");
      if (damagedHandoff._tag === "Failure") {
        expect(damagedHandoff.failure._tag).toBe("StableUpdatePreCutBlockerError");
        if (damagedHandoff.failure._tag === "StableUpdatePreCutBlockerError") {
          expect(damagedHandoff.failure.kind).toBe("preload-damaged");
        }
      }

      let downloadCalls = 0;
      const recoveryCoord = yield* makeStableUpdateCoordinator({
        stateDirectory: NodePath.join(root, "damaged-coord"),
        source: "https://code.example.invalid/fixture/mesura",
        hosts: { vigilia, laptop: laptopDesc.environmentId },
        readMain: Effect.succeed(candidate),
        build: () =>
          Effect.succeed({
            source: "https://code.example.invalid/fixture/mesura",
            packages: {
              [vigilia]: vigPkg.packageDirectory,
              [laptopDesc.environmentId]: lapPkg.packageDirectory,
            },
          }),
        readChecks: (rev) => Effect.succeed({ revision: rev, status: "passed" as const }),
        readHost: (envId) =>
          envId === vigilia
            ? Effect.succeed({
                installedRevision: vigiliaStart,
                connection: "unmetered" as const,
                work: { unsavedDrafts: ["hold-vig"], activeTerminals: [], inUse: false },
              })
            : Effect.succeed({
                installedRevision: vigiliaStart,
                connection: hostLink,
                work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
              }),
        download: (req) =>
          Effect.gen(function* () {
            downloadCalls += 1;
            const out = yield* client.preloadPackage({
              environmentId: laptopDesc.environmentId,
              revision: req.revision,
              packageDirectory: req.packageDirectory,
              role: "desktop",
              platform: hostPlatform,
              arch: hostArch,
              ...(req.expectedManifestSha256 === undefined
                ? {}
                : { expectedManifestSha256: req.expectedManifestSha256 }),
            });
            if (downloadCalls === 1) {
              NodeFS.rmSync(NodePath.join(out, "manifest.json"), { force: true });
            }
            return out;
          }),
        handoff: (req) =>
          req.environmentId === laptopDesc.environmentId
            ? client.handoff({
                environmentId: laptopDesc.environmentId,
                updateId: req.updateId,
                revision: req.revision,
                packageId: req.packageId,
                ...(req.expectedManifestSha256 === undefined
                  ? {}
                  : { expectedManifestSha256: req.expectedManifestSha256 }),
                packageDirectory: req.packageDirectory,
              })
            : Effect.void,
        readInstallation: () => Effect.undefined,
        readPullRequests: () => Effect.succeed([]),
      });

      yield* recoveryCoord.authorize({ revision: candidate, actor });
      yield* recoveryCoord.reconcile;
      expect(downloadCalls).toBe(1);
      hostLink = "metered";
      yield* recoveryCoord.reconcile;
      expect(
        (yield* recoveryCoord.history)[0]?.hosts.find(
          (h) => h.environmentId === laptopDesc.environmentId,
        )?.pendingReason,
      ).toBe("metered");
      hostLink = "unmetered";
      yield* recoveryCoord.reconcile;
      expect(downloadCalls).toBe(2);
      expect(
        (yield* recoveryCoord.history)[0]?.hosts.find(
          (h) => h.environmentId === laptopDesc.environmentId,
        )?.pendingReason,
      ).toBe("awaiting-receipt");

      // P2-1: Preload storage pruning removes superseded revisions & expired `.incoming` partials
      // while preserving retained authorized revisions, selected revision, and current candidate.
      const pruneBase = NodePath.join(root, "prune-home");
      const pruneState = NodePath.join(pruneBase, "userdata");
      const prunePreloaded = NodePath.join(pruneState, "stable-updates", "preloaded");
      const oldRev = "1".repeat(40);
      const retainedRev = "3".repeat(40);
      const selectedRev = "4".repeat(40);
      NodeFS.mkdirSync(NodePath.join(prunePreloaded, oldRev), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(prunePreloaded, retainedRev), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(prunePreloaded, selectedRev), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(prunePreloaded, `${oldRev}.incoming`), { recursive: true });
      const oldTimeSec = (start - 8 * 60 * 60 * 1000) / 1000;
      NodeFS.utimesSync(
        NodePath.join(prunePreloaded, `${oldRev}.incoming`),
        oldTimeSec,
        oldTimeSec,
      );
      yield* Effect.promise(() => writeSelectedRevisionFile(pruneBase, selectedRev));

      yield* Effect.promise(() =>
        pruneLaptopPreloadStorage({
          baseDir: pruneBase,
          stateDir: pruneState,
          retainRevisions: new Set([candidate, retainedRev]),
          nowMs: start,
        }),
      );
      expect(NodeFS.existsSync(NodePath.join(prunePreloaded, oldRev))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(prunePreloaded, `${oldRev}.incoming`))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(prunePreloaded, retainedRev))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(prunePreloaded, selectedRev))).toBe(true);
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
  "P1-16, P1-17 & P1-18: repair re-validates expiry and live revocation inside repairLock, laptop-only receipt opens supervisor audit with typed installation and merges later local journal",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p4-rework-p1-16-" });

      // P1-16: Verify commit-time live revocation while queued on `repairLock`.
      const vigiliaDesc = descriptorOf("env-vig-16", "Vigilia 16");
      const laptopDesc = descriptorOf("env-lap-16", "Laptop 16");
      const laptopStateRoot = NodePath.join(root, "lap-16");
      const laptopUserdata = NodePath.join(laptopStateRoot, "userdata");
      NodeFS.mkdirSync(laptopUserdata, { recursive: true });

      const firstEntered = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const secondAuthenticated = yield* Deferred.make<void>();
      let authCalls = 0;
      const executedRepairs: Array<string> = [];
      let grantAuthorized = true;

      const served = yield* serveStablePeer(
        laptopDesc,
        laptopStateRoot,
        {
          role: "desktop",
          platform: hostPlatform,
          arch: hostArch,
          confirmRepairAuthorization: (req) =>
            Effect.sync(() =>
              grantAuthorized
                ? { authorized: true }
                : { authorized: false, reason: `revoked:${req.requestId}` },
            ),
          retryTurn: (input) =>
            Effect.gen(function* () {
              executedRepairs.push(`${input.threadId}:${input.originalRunId}`);
              if (input.originalRunId === RunId.make("r-hold")) {
                yield* Deferred.succeed(firstEntered, undefined);
                yield* Deferred.await(releaseFirst);
              }
            }),
        },
        Layer.empty,
        () => {
          authCalls += 1;
          if (authCalls >= 2) {
            Deferred.doneUnsafe(secondAuthenticated, Exit.succeed(undefined));
          }
        },
      );

      const vigCtx = yield* Layer.build(layerLinkingEnvironment(vigiliaDesc));
      const vigPeerLinks = Context.get(vigCtx, PeerLinks.PeerLinks);
      const pairing = yield* served.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      yield* vigPeerLinks.link({
        url: served.pairingUrl,
        pairingCode: pairing.credential,
        access: "full-access",
      });
      const sessions = yield* served.auth.listClientSessions(AuthSessionId.make("inspection"));
      yield* writeTrustedCoordinatorBinding(laptopUserdata, {
        version: 1,
        coordinatorEnvironmentId: vigiliaDesc.environmentId,
        sessionId: sessions[0]!.sessionId,
        maintenanceAuthorized: true,
      });

      const httpClient = yield* HttpClient.HttpClient;
      const routedPeerLinks: PeerLinks.PeerLinks["Service"] = {
        ...vigPeerLinks,
        resolve: (envId) =>
          vigPeerLinks.resolve(envId).pipe(Effect.map((r) => ({ ...r, url: served.url }))),
      };
      const client = makePeerStableUpdateClient({
        coordinatorEnvironmentId: vigiliaDesc.environmentId,
        peerLinks: routedPeerLinks,
        httpClient,
      });

      const futureExpiresAt = DateTime.formatIso(
        DateTime.add(DateTime.nowUnsafe(), { minutes: 5 }),
      );
      const firstFiber = yield* Effect.forkChild(
        client.repairTurn(
          {
            updateId: "u-16",
            environmentId: laptopDesc.environmentId,
            threadId: ThreadId.make("t-1"),
            originalRunId: RunId.make("r-hold"),
          },
          {
            attemptId: "a-1",
            requestId: "req-hold",
            expiresAt: futureExpiresAt,
            isStillAuthorized: Effect.succeed(true),
          },
        ),
      );
      yield* Deferred.await(firstEntered);

      // Queue second repair behind `repairLock`, then revoke authorization BEFORE releasing lock!
      const secondFiber = yield* Effect.forkChild(
        client
          .repairTurn(
            {
              updateId: "u-16",
              environmentId: laptopDesc.environmentId,
              threadId: ThreadId.make("t-2"),
              originalRunId: RunId.make("r-revoked-in-queue"),
            },
            {
              attemptId: "a-1",
              requestId: "req-revoked-in-queue",
              expiresAt: futureExpiresAt,
              isStillAuthorized: Effect.succeed(true),
            },
          )
          .pipe(Effect.result),
      );
      yield* Deferred.await(secondAuthenticated);
      grantAuthorized = false;
      yield* Deferred.succeed(releaseFirst, undefined);

      yield* Fiber.join(firstFiber);
      const secondResult = yield* Fiber.join(secondFiber);
      expect(secondResult._tag).toBe("Failure");
      expect(executedRepairs).toEqual(["t-1:r-hold"]);

      // P1-17 & P1-18: Real `startStableUpdateSupervisor` creates an audit for a laptop-only
      // terminal receipt (NO local Vigilia installer journal!), exposes typed `installation: "rolled-back"`,
      // merges a later local Vigilia journal into the SAME audit identity, and sees later laptop
      // continuation updates!
      const supBase = NodePath.join(root, "sup-home");
      NodeFS.mkdirSync(NodePath.join(supBase, "userdata"), { recursive: true });
      const database = yield* makeDatabase.pipe(Effect.provide(nodeLayer));
      const runtime = yield* makeRuntime(database, "rework-p1-17").pipe(Effect.provide(nodeLayer));
      const portsFixture = makeSupervisorPorts();
      let laptopTurnOutcome: "pending" | "resumed" = "pending";
      const peerPort: SupervisorPeerPort = {
        environmentId: laptopDesc.environmentId,
        listAvailableUpdates: Effect.succeed([
          {
            updateId: "u-laptop-only-1",
            revision: candidate,
            attemptedRevision: candidate,
            previousRevision: vigiliaStart,
            installation: "rolled-back" as const,
          },
        ]),
        read: (updateId) =>
          Effect.succeed(
            updateId === "u-laptop-only-1"
              ? {
                  revision: candidate,
                  installation: "rolled-back" as const,
                  findings: [],
                  rawLog: "",
                  inventory: {
                    environmentId: laptopDesc.environmentId,
                    updateId,
                    packageId: `desktop:${candidate}:abcdef012345`,
                    status: "recovering" as const,
                    blockers: [],
                    turns: [
                      {
                        threadId: ThreadId.make("t-lap-1"),
                        originalRunId: RunId.make("r-lap-1"),
                        outcome: laptopTurnOutcome,
                      },
                    ],
                  },
                }
              : undefined,
          ),
        repair: () => Effect.void,
      };

      const sup = yield* startStableUpdateSupervisor({
        baseDir: supBase,
        environmentId: vigiliaDesc.environmentId,
        projectId,
        orchestrator: runtime.orchestrator,
        localRecovery: updateLifecycle(runtime.recovery),
        sql: runtime.sql,
        provider: portsFixture.ports.provider,
        peer: peerPort,
        watchAttemptsDir: false,
      });

      // Observe with NO local Vigilia installer journal -> laptop-only audit opens!
      yield* sup.reconcile;
      const report1 = yield* sup.report("u-laptop-only-1");
      expect(report1).toBeDefined();
      const firstThreadId = report1!.threadId;
      expect(
        report1!.hosts.find((h) => h.environmentId === laptopDesc.environmentId)?.installation,
      ).toBe("rolled-back");

      // Inspect tool exposes typed `installation: "rolled-back"` (P1-18).
      const launch1 = portsFixture.latestLaunch();
      const inspect1 = (yield* callTool(sup, launch1, inspectTool, {})) as {
        readonly hosts?: ReadonlyArray<{
          readonly environmentId: string;
          readonly installation?: string;
          readonly inventory?: { readonly turns: ReadonlyArray<{ readonly outcome: string }> };
        }>;
      };
      expect(
        inspect1.hosts?.find((h) => h.environmentId === laptopDesc.environmentId)?.installation,
      ).toBe("rolled-back");

      // Later local Vigilia journal for the SAME `updateId` merges into the SAME audit identity!
      const localPaths = stableUpdatePaths(supBase, "u-laptop-only-1");
      const localState: StableUpdateAttemptState = {
        version: 1,
        attemptId: "u-laptop-only-1",
        role: "vigilia",
        previousRevision: vigiliaStart,
        targetRevision: candidate,
        packageId: `vigilia:${candidate}:abcdef012345`,
        packageDirectory: "/tmp/pkg",
        databasePaths: [],
        phase: "committed",
        shutdownConfirmed: true,
        snapshotComplete: true,
        startedAt: DateTime.formatIso(DateTime.makeUnsafe(start)),
        readyAt: DateTime.formatIso(DateTime.makeUnsafe(start + 5_000)),
        retriedThreadIds: [],
        updatedAt: DateTime.formatIso(DateTime.makeUnsafe(start + 6_000)),
      };
      yield* Effect.promise(() =>
        replaceFileDurably(
          localPaths.attemptStateFile!,
          `${JSON.stringify(localState, null, 2)}\n`,
        ),
      );
      yield* sup.reconcile;
      const report2 = yield* sup.report("u-laptop-only-1");
      expect(report2?.threadId).toBe(firstThreadId);
      expect(
        report2?.hosts.find((h) => h.environmentId === vigiliaDesc.environmentId)?.installation,
      ).toBe("committed");

      // Later laptop continuation transition (`pending` -> `resumed`) updates evidence!
      laptopTurnOutcome = "resumed";
      const inspect2 = (yield* callTool(sup, launch1, inspectTool, {})) as {
        readonly hosts?: ReadonlyArray<{
          readonly environmentId: string;
          readonly inventory?: { readonly turns: ReadonlyArray<{ readonly outcome: string }> };
        }>;
      };
      expect(
        inspect2.hosts?.find((h) => h.environmentId === laptopDesc.environmentId)?.inventory
          ?.turns[0]?.outcome,
      ).toBe("resumed");

      // P1-16: `confirmPeerRepairGrant` rejects unknown/revoked requestId, and registry fails closed when empty.
      const badConfirm = yield* sup.confirmPeerRepairGrant({
        updateId: "u-laptop-only-1",
        environmentId: laptopDesc.environmentId,
        threadId: ThreadId.make("t-lap-1"),
        originalRunId: RunId.make("r-lap-1"),
        requestId: "req-never-issued",
        attemptId: "a-none",
      });
      expect(badConfirm.authorized).toBe(false);

      const reg = yield* StableUpdateRepairConfirmRegistry.pipe(
        Effect.provide(layerStableUpdateRepairConfirmRegistry),
      );
      const unregisteredConfirm = yield* reg.confirm({
        updateId: "u-laptop-only-1",
        environmentId: laptopDesc.environmentId,
        threadId: ThreadId.make("t-lap-1"),
        originalRunId: RunId.make("r-lap-1"),
        requestId: "req-unregistered",
        attemptId: "a-1",
      });
      expect(unregisteredConfirm.authorized).toBe(false);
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
  "P1-19, P1-20, P1-21 & P1-24: stale offline laptop baseline refreshes before cut & rollback validation, authoritative PR interval handles rebased/edited commits and incomplete backfill, unknown startedAt stays explicit, and CI checks reject wrong workflow/event/branch/pagination",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p4-rework-p1-19-" });

      // P1-19: Laptop initially observed on `vigiliaStart` (metered, caching stale baseline and PR),
      // goes offline, manually upgrades to `newerBaseline`, then reconnects unmetered ->
      // baseline refreshes BEFORE claim, stale PR is replaced, and rollback receipt
      // naming `newerBaseline` is accepted!
      const vigPkg = buildSyntheticPackage(root, "vigilia", candidate);
      const lapPkg = buildSyntheticPackage(root, "desktop", candidate);
      let laptopConn: "offline" | "metered" | "unmetered" = "metered";
      let laptopInstalledRev = vigiliaStart;
      let laptopReceipt: StableUpdateInstallerReceipt | undefined;
      const newerPr = {
        number: 205,
        title: "Refresh stale offline laptop baseline before cut",
        url: "https://code.example.invalid/fixture/mesura/pull/205",
      };

      const baselineCoord = yield* makeStableUpdateCoordinator({
        stateDirectory: NodePath.join(root, "baseline-coord"),
        source: "https://code.example.invalid/fixture/mesura",
        hosts: { vigilia, laptop },
        readMain: Effect.succeed(candidate),
        build: () =>
          Effect.succeed({
            source: "https://code.example.invalid/fixture/mesura",
            packages: { [vigilia]: vigPkg.packageDirectory, [laptop]: lapPkg.packageDirectory },
          }),
        readChecks: (rev) => Effect.succeed({ revision: rev, status: "passed" as const }),
        readHost: (envId) =>
          envId === vigilia
            ? Effect.succeed({
                installedRevision: vigiliaStart,
                connection: "unmetered" as const,
                work: { unsavedDrafts: ["hold"], activeTerminals: [], inUse: false },
              })
            : Effect.succeed(
                laptopConn === "offline"
                  ? {
                      installedRevision: "",
                      connection: "offline" as const,
                      work: undefined,
                    }
                  : {
                      installedRevision: laptopInstalledRev,
                      connection: laptopConn,
                      work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
                    },
              ),
        download: ({ packageDirectory }) => Effect.succeed(packageDirectory),
        handoff: () => Effect.void,
        readInstallation: (envId) =>
          Effect.sync(() => (envId === laptop ? laptopReceipt : undefined)),
        readPullRequests: (from, to) =>
          Effect.succeed(
            from === newerBaseline && to === candidate
              ? [newerPr]
              : from === vigiliaStart && to === candidate
                ? [
                    {
                      number: 100,
                      title: "Stale PR from old baseline",
                      url: "https://code.example.invalid/fixture/mesura/pull/100",
                    },
                  ]
                : undefined,
          ),
      });

      const attempt = yield* baselineCoord.authorize({ revision: candidate, actor });
      // First reconcile observes laptop on `vigiliaStart` (metered) -> records stale baseline and PR.
      yield* baselineCoord.reconcile;
      const beforeOffline = (yield* baselineCoord.history)[0]?.hosts.find(
        (h) => h.environmentId === laptop,
      );
      expect(beforeOffline?.previousRevision).toBe(vigiliaStart);
      expect(beforeOffline?.pullRequests.entries.map((e) => e.number)).toEqual([100]);

      // Laptop goes offline, upgrades externally to `newerBaseline`, then reconnects unmetered!
      laptopConn = "offline";
      yield* baselineCoord.reconcile;
      laptopInstalledRev = newerBaseline;
      laptopConn = "unmetered";
      yield* baselineCoord.reconcile;

      const refreshedLaptop = (yield* baselineCoord.history)[0]?.hosts.find(
        (h) => h.environmentId === laptop,
      );
      expect(refreshedLaptop?.previousRevision).toBe(newerBaseline);
      expect(refreshedLaptop?.pullRequests).toEqual({ complete: true, entries: [newerPr] });

      laptopReceipt = {
        requestedRevision: candidate,
        installedRevision: newerBaseline,
        installation: "rolled-back",
        startedAt: DateTime.formatIso(DateTime.makeUnsafe(start)),
        finishedAt: DateTime.formatIso(DateTime.makeUnsafe(start + 7_000)),
        inventory: {
          environmentId: laptop,
          updateId: attempt.updateId,
          packageId: lapPkg.packageId,
          status: "recovering",
          blockers: [],
          turns: [],
        },
      };
      yield* baselineCoord.reconcile;
      expect(
        (yield* baselineCoord.history)[0]?.hosts.find((h) => h.environmentId === laptop)?.status,
      ).toBe("rolled-back");

      // P1-20: Authoritative PR interval resolves rebased/edited commit without `(#N)` via forge
      // `/commits/{sha}/pulls`, rejects non-ancestors, and returns `complete: false` when forge fails.
      const gitRepo = NodePath.join(root, "pr-repo");
      NodeFS.mkdirSync(gitRepo, { recursive: true });
      runGitIn(gitRepo, ["init", "-q", "-b", "main"]);
      NodeFS.writeFileSync(NodePath.join(gitRepo, "f.txt"), "0\n");
      runGitIn(gitRepo, ["add", "f.txt"]);
      runGitIn(gitRepo, ["commit", "-q", "-m", "base commit"]);
      const shaBase = runGitIn(gitRepo, ["rev-parse", "HEAD"]);
      NodeFS.writeFileSync(NodePath.join(gitRepo, "f.txt"), "1\n");
      runGitIn(gitRepo, ["add", "f.txt"]);
      runGitIn(gitRepo, ["commit", "-q", "-m", "rebased commit with edited title"]);
      const shaRebased = runGitIn(gitRepo, ["rev-parse", "HEAD"]);

      let forgeFail = true;
      const forgeServer = NodeHttp.createServer((req, res) => {
        if (forgeFail) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end("{}");
          return;
        }
        if ((req.url ?? "").includes(`/commits/${shaRebased}/pulls`)) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify([
              {
                number: 404,
                title: "Verbatim forge title for rebased PR without commit-message number",
                html_url: "https://github.com/mesura-hq/mesura-code/pull/404",
              },
            ]),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("[]");
      });
      const forgePort = yield* Effect.promise(
        () =>
          new Promise<number>((resolve, reject) => {
            forgeServer.once("error", reject);
            forgeServer.listen(0, "127.0.0.1", () => {
              const addr = forgeServer.address();
              if (addr === null || typeof addr === "string") reject(new Error("no addr"));
              else resolve(addr.port);
            });
          }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => new Promise<void>((resolve) => forgeServer.close(() => resolve()))),
      );

      const httpClient = yield* HttpClient.HttpClient;
      const incompletePrs = yield* readAuthoritativePullRequestsInterval({
        httpClient,
        repoPath: gitRepo,
        trustedSource: "https://github.com/mesura-hq/mesura-code",
        fromRevision: shaBase,
        toRevision: shaRebased,
        apiBaseUrl: `http://127.0.0.1:${forgePort}`,
      });
      expect(incompletePrs).toEqual({ complete: false, entries: [] });

      expect(
        yield* readAuthoritativePullRequestsInterval({
          httpClient,
          repoPath: gitRepo,
          trustedSource: "https://github.com/mesura-hq/mesura-code",
          fromRevision: shaRebased,
          toRevision: shaBase,
          apiBaseUrl: `http://127.0.0.1:${forgePort}`,
        }),
      ).toBeUndefined();

      forgeFail = false;
      const completePrs = yield* readAuthoritativePullRequestsInterval({
        httpClient,
        repoPath: gitRepo,
        trustedSource: "https://github.com/mesura-hq/mesura-code",
        fromRevision: shaBase,
        toRevision: shaRebased,
        apiBaseUrl: `http://127.0.0.1:${forgePort}`,
      });
      expect(completePrs).toEqual({
        complete: true,
        entries: [
          {
            number: 404,
            title: "Verbatim forge title for rebased PR without commit-message number",
            url: "https://github.com/mesura-hq/mesura-code/pull/404",
          },
        ],
      });

      // P1-21: Unknown `startedAt` in local journal stays `undefined` (never fabricated as `finishedAt`)
      // and passes `validateInstallerReceipt`.
      const noStartBase = NodePath.join(root, "no-start-host");
      const noStartPaths = stableUpdatePaths(noStartBase, "u-no-start");
      const noStartState: StableUpdateAttemptState = {
        version: 1,
        attemptId: "u-no-start",
        role: "vigilia",
        previousRevision: vigiliaStart,
        targetRevision: candidate,
        packageId: vigPkg.packageId,
        packageDirectory: vigPkg.packageDirectory,
        databasePaths: [],
        phase: "committed",
        shutdownConfirmed: true,
        snapshotComplete: true,
        readyAt: "2026-12-20T12:00:15.000Z",
        retriedThreadIds: [],
        updatedAt: "2026-12-20T12:00:15.000Z",
      };
      yield* Effect.promise(() =>
        replaceFileDurably(
          noStartPaths.attemptStateFile!,
          `${JSON.stringify(noStartState, null, 2)}\n`,
        ),
      );
      const noStartReceipt = yield* readLocalHostInstallationReceipt({
        baseDir: noStartBase,
        environmentId: vigilia,
        updateId: "u-no-start",
        lifecycle: {
          begin: () => Effect.void,
          read: () =>
            Effect.succeed({
              environmentId: vigilia,
              updateId: "u-no-start",
              packageId: vigPkg.packageId,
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
      expect(noStartReceipt).toBeDefined();
      expect(noStartReceipt?.startedAt).toBeUndefined();
      expect(noStartReceipt?.finishedAt).toBe("2026-12-20T12:00:15.000Z");
      expect(
        validateInstallerReceipt({
          receipt: noStartReceipt!,
          expectedEnvironmentId: vigilia,
          expectedUpdateId: "u-no-start",
          expectedRevision: candidate,
          expectedPreviousRevision: vigiliaStart,
          expectedPackageId: vigPkg.packageId,
        }),
      ).toEqual({ ok: true });

      // P1-24: `evaluateAuthoritativeWorkflowChecks` rejects wrong workflow/event/branch/pagination/run_id.
      const baseRun = {
        id: 77,
        name: "CI",
        path: ".github/workflows/ci.yml",
        head_sha: candidate,
        head_branch: "main",
        event: "push",
        status: "completed",
        conclusion: "success",
        html_url: "https://github.com/mesura-hq/mesura-code/actions/runs/77",
      };
      const baseJob = {
        id: 771,
        run_id: 77,
        name: "Check",
        head_sha: candidate,
        status: "completed",
        conclusion: "success",
        html_url: "https://github.com/mesura-hq/mesura-code/actions/runs/77/job/771",
      };
      expect(
        evaluateAuthoritativeWorkflowChecks({
          expectedRevision: candidate,
          expectedOwner: "mesura-hq",
          expectedRepo: "mesura-code",
          workflowRun: { ...baseRun, event: "pull_request" },
          totalJobCount: 1,
          jobs: [baseJob],
        }),
      ).toBeUndefined();
      expect(
        evaluateAuthoritativeWorkflowChecks({
          expectedRevision: candidate,
          expectedOwner: "mesura-hq",
          expectedRepo: "mesura-code",
          workflowRun: { ...baseRun, path: ".github/workflows/other.yml" },
          totalJobCount: 1,
          jobs: [baseJob],
        }),
      ).toBeUndefined();
      expect(
        evaluateAuthoritativeWorkflowChecks({
          expectedRevision: candidate,
          expectedOwner: "mesura-hq",
          expectedRepo: "mesura-code",
          workflowRun: baseRun,
          totalJobCount: 2,
          jobs: [baseJob],
        }),
      ).toBeUndefined();
      expect(
        evaluateAuthoritativeWorkflowChecks({
          expectedRevision: candidate,
          expectedOwner: "mesura-hq",
          expectedRepo: "mesura-code",
          workflowRun: baseRun,
          totalJobCount: 1,
          jobs: [{ ...baseJob, run_id: 999 }],
        }),
      ).toBeUndefined();
      expect(
        evaluateAuthoritativeWorkflowChecks({
          expectedRevision: candidate,
          expectedOwner: "mesura-hq",
          expectedRepo: "mesura-code",
          workflowRun: baseRun,
          totalJobCount: 1,
          jobs: [baseJob],
        }),
      ).toEqual({ revision: candidate, status: "passed" });
    }).pipe(
      Effect.scoped,
      Effect.provide(FetchHttpClient.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);
