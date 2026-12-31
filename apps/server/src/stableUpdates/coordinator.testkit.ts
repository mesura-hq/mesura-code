import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WsRpcGroupMesura } from "@t3tools/contracts/rpc";
import type { StableUpdatePullRequest } from "@t3tools/contracts/stableUpdates";
import {
  verifyStablePackage,
  type StableUpdateWorkState,
} from "@t3tools/shared/stableUpdateInstaller";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import {
  fixturePaths,
  writePackage,
} from "../../../../scripts/mesura-channel/stable/activation.fixture.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import { makeRpcInstrumentationLayer } from "../observability/RpcInstrumentation.ts";
import { layerWsRpcMesura, MesuraRpcSession } from "../wsMesura.ts";
import { makeMesuraServerScope } from "../wsMesura.testkit.ts";
import {
  makeStableUpdateCoordinator,
  StableUpdateCoordinator,
  type StableUpdateBuildRequest,
  type StableUpdateCoordinatorOptions,
} from "./coordinator.ts";
import type {
  StableUpdateCheckEvidence,
  StableUpdateHostObservation,
  StableUpdateInstallerReceipt,
  StableUpdateInstallerRequest,
} from "./distribution.ts";

export const vigilia = "p4-vigilia";
export const laptop = "p4-laptop";
export const vigiliaStart = "1".repeat(40);
export const laptopStart = "2".repeat(40);
export const superseded = "3".repeat(40);
export const candidate = "4".repeat(40);
export const laterMerge = "5".repeat(40);
export const source = "https://code.example.invalid/fixture/mesura";
export const laptopRun = RunId.make("p4-laptop-original");

type Host = typeof vigilia | typeof laptop;

const ManifestRecordJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeManifestRecord = Schema.decodeUnknownEffect(ManifestRecordJson);
const encodeManifestRecord = Schema.encodeEffect(ManifestRecordJson);

export const makeStableFixture = Effect.fn("StableUpdateFence.makeFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p4-" });
  const quiet: StableUpdateWorkState = { unsavedDrafts: [], activeTerminals: [], inUse: false };
  const hosts: Record<
    Host,
    {
      readonly installedRevision: string;
      readonly connection: "offline" | "metered" | "unmetered";
      readonly work: StableUpdateWorkState;
    }
  > = {
    [vigilia]: { installedRevision: vigiliaStart, connection: "unmetered", work: quiet },
    [laptop]: { installedRevision: laptopStart, connection: "offline", work: quiet },
  };
  const builds: StableUpdateBuildRequest[] = [];
  const downloads: Array<{ environmentId: string; revision: string }> = [];
  const handoffs: Array<StableUpdateInstallerRequest & { startedAt: string }> = [];
  const receipts = new Map<string, StableUpdateInstallerReceipt>();
  const pullRequests = new Map<string, readonly StableUpdatePullRequest[]>();
  const facts = {
    main: superseded,
    source,
    checks: (revision: string): Effect.Effect<StableUpdateCheckEvidence | undefined> =>
      Effect.succeed({ revision, status: "passed" as const }),
    packageProblem: undefined as
      | undefined
      | "foreign"
      | "altered"
      | "wrong-revision"
      | "wrong-host"
      | "wrong-arch",
    duringBuild: undefined as (() => void) | undefined,
  };

  const makePackage = Effect.fn("StableUpdateFence.makePackage")(function* (
    request: StableUpdateBuildRequest,
    target: Host,
  ) {
    const role = target === vigilia ? "vigilia" : "desktop";
    const directory = path.join(root, "builds", String(builds.length), target);
    const problem = target === vigilia ? facts.packageProblem : undefined;
    yield* Effect.sync(() =>
      writePackage(
        directory,
        problem === "wrong-host" ? "desktop" : role,
        problem === "foreign"
          ? "package-identity"
          : problem === "altered"
            ? "package-integrity"
            : problem === "wrong-arch"
              ? "incompatible"
              : undefined,
      ),
    );
    const { packageDirectory } = fixturePaths(directory);
    const manifest = path.join(packageDirectory, "manifest.json");
    const manifestRecord = yield* fs
      .readFileString(manifest)
      .pipe(Effect.flatMap(decodeManifestRecord), Effect.orDie);
    expect(manifestRecord).toBeTypeOf("object");
    const rewritten = yield* encodeManifestRecord({
      ...manifestRecord,
      revision: problem === "wrong-revision" ? superseded : request.revision,
    }).pipe(Effect.orDie);
    yield* fs.writeFileString(manifest, rewritten);
    return packageDirectory;
  });

  const options: StableUpdateCoordinatorOptions = {
    stateDirectory: root,
    source,
    hosts: { vigilia, laptop },
    readMain: Effect.sync(() => facts.main),
    build: Effect.fn("StableUpdateFence.syntheticBuild")(function* (request) {
      builds.push(request);
      facts.duringBuild?.();
      const serverPackage = yield* makePackage(request, vigilia);
      const laptopPackage = yield* makePackage(request, laptop);
      return {
        source: facts.source,
        packages: { [vigilia]: serverPackage, [laptop]: laptopPackage },
      };
    }),
    readChecks: (revision) => Effect.suspend(() => facts.checks(revision)),
    readHost: (host): Effect.Effect<StableUpdateHostObservation> =>
      Effect.sync(() => hosts[host as Host]),
    download: Effect.fn("StableUpdateFence.syntheticDownload")(function* (request) {
      downloads.push({ environmentId: request.environmentId, revision: request.revision });
      const cached = path.join(root, "downloads", request.environmentId, request.revision);
      yield* fs.makeDirectory(path.dirname(cached), { recursive: true });
      yield* fs.copy(request.packageDirectory, cached, { overwrite: true });
      return cached;
    }),
    handoff: Effect.fn("StableUpdateFence.syntheticHandoff")(function* (request) {
      const now = yield* Clock.currentTimeMillis;
      handoffs.push({
        ...request,
        startedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      });
      const verified = yield* Effect.promise(() =>
        verifyStablePackage({
          packageDirectory: request.packageDirectory,
          role: request.environmentId === vigilia ? "vigilia" : "desktop",
          platform: "linux",
          arch: "x64",
        }),
      );
      expect(verified).toMatchObject({
        ok: true,
        pkg: { revision: request.revision, packageId: request.packageId },
      });
    }),
    readInstallation: (host, updateId) => Effect.sync(() => receipts.get(host + updateId)),
    readPullRequests: (from, to) => Effect.sync(() => pullRequests.get(from + to)),
  };

  const finish = Effect.fn("StableUpdateFence.finishSyntheticInstallation")(function* (
    host: Host,
    installation: StableUpdateInstallerReceipt["installation"] = "committed",
  ) {
    const request = handoffs.find((entry) => entry.environmentId === host);
    expect(request, "the installer must first receive an authorized handoff").toBeDefined();
    if (!request) return yield* Effect.die("No handoff for fixture host");
    const installedRevision =
      installation === "committed" ? request.revision : hosts[host].installedRevision;
    const now = yield* Clock.currentTimeMillis;
    const receipt: StableUpdateInstallerReceipt = {
      requestedRevision: request.revision,
      installedRevision,
      installation,
      startedAt: request.startedAt,
      finishedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      inventory: {
        environmentId: host,
        updateId: request.updateId,
        packageId: request.packageId,
        status: "recovering",
        blockers: [],
        turns:
          host === laptop
            ? [
                {
                  threadId: ThreadId.make("p4-laptop-thread"),
                  originalRunId: laptopRun,
                  outcome: "resumed",
                },
              ]
            : [],
      },
    };
    hosts[host] = { ...hosts[host], installedRevision };
    receipts.set(host + request.updateId, receipt);
    return receipt;
  });

  const boot = Effect.fn("StableUpdateFence.boot")(function* () {
    const server = yield* makeMesuraServerScope().pipe(Effect.provide(NodeCrypto.layer));
    const coordinator = yield* makeStableUpdateCoordinator(options);
    const context = Context.add(server.context, StableUpdateCoordinator, coordinator);

    const connect = Effect.fn("StableUpdateFence.connect")(function* (
      scopes: readonly AuthEnvironmentScope[] = [
        AuthEnvironmentMaintainScope,
        AuthOrchestrationReadScope,
      ],
      surface: "desktop" | "web" | null = "desktop",
    ) {
      const connection =
        surface === null
          ? undefined
          : {
              clientSurface: surface,
              sessionId: AuthSessionId.make(`p4-user-${surface}`),
            };
      const rpcLayer = layerWsRpcMesura.pipe(
        Layer.provide(Layer.succeedContext(Context.add(context, MesuraRpcSession, connection))),
        Layer.provideMerge(RpcAuthorization.layer(scopes)),
        Layer.provideMerge(
          makeRpcInstrumentationLayer({ userAgent: undefined, surface: undefined }),
        ),
        Layer.provide(NodeCrypto.layer),
      );
      return yield* RpcTest.makeClient(WsRpcGroupMesura).pipe(Effect.provide(rpcLayer));
    });

    return {
      reconcile: coordinator.reconcile,
      peerEvidence: coordinator.readPeerEvidence,
      connect,
    };
  });

  return { boot, facts, hosts, builds, downloads, handoffs, receipts, pullRequests, finish };
});

type StableUpdateRpcClient = Effect.Success<
  ReturnType<
    Effect.Success<
      ReturnType<Effect.Success<ReturnType<typeof makeStableFixture>>["boot"]>
    >["connect"]
  >
>;

export const click = (rpc: StableUpdateRpcClient, revision: string) =>
  rpc["stableUpdates.authorize"]({ revision });

export const history = (rpc: StableUpdateRpcClient) => rpc["stableUpdates.history"]({});
