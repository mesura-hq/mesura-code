// oxlint-disable effecttsgo/node-builtin-import -- Exercises the real loopback desktop handoff bridge with isolated temporary directories and a synthetic worker script.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  readCurrentProcessIdentity,
  stableUpdatePaths,
  writeSelectedRevisionFile,
} from "@t3tools/shared/stableUpdateInstaller";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { MESURA_DESKTOP_CHANNEL_IDENTITY } from "../../../../scripts/lib/brand-assets.ts";
import {
  fixturePaths,
  writePackage,
} from "../../../../scripts/mesura-channel/stable/activation.fixture.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import { startDesktopStableUpdateHandoffBridge } from "./StableUpdateDesktopBridge.ts";

const targetRevision = "c".repeat(40);
const previousRevision = "a".repeat(40);

it.live(
  "desktop main-process loopback handoff bridge enforces auth/origin, seals Phase 1 cut before stopping backends, and acknowledges 200 before shutdown",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-desktop-bridge-" });
      const baseDir = NodePath.join(root, "home");
      const stateDir = NodePath.join(baseDir, "userdata");
      NodeFS.mkdirSync(stateDir, { recursive: true });
      yield* Effect.promise(() => writeSelectedRevisionFile(baseDir, previousRevision));

      // Create a valid verified desktop package.
      const pkgDir = NodePath.join(root, "pkg");
      writePackage(pkgDir, "desktop");
      const { packageDirectory } = fixturePaths(pkgDir);
      const manifestPath = NodePath.join(packageDirectory, "manifest.json");
      const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as Record<
        string,
        unknown
      >;
      const packageId = `desktop:${targetRevision}:${String(manifest.sha256).slice(0, 12)}`;
      NodeFS.writeFileSync(
        manifestPath,
        JSON.stringify({ ...manifest, revision: targetRevision, packageId }),
      );

      // Synthetic worker that reads `--request-file` asynchronously (like StableUpdateLauncher.ts)
      // and speaks the real IPC coordinated handoff protocol (`handoff-ready` -> `handoff-ping`/`handoff-alive` -> `handoff-commit` -> `handoff-owned`).
      const workerCommitFile = NodePath.join(root, "worker-commit.json");
      const fakeWorker = NodePath.join(root, "fake-worker.mjs");
      NodeFS.writeFileSync(
        fakeWorker,
        `import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
const idx = process.argv.indexOf("--request-file");
const req = JSON.parse(await fsp.readFile(process.argv[idx + 1], "utf8"));
process.on("message", (msg) => {
  if (msg && msg.type === "handoff-confirm-alive") {
    process.send({ type: "handoff-alive", attemptId: req.attemptId });
    return;
  }
  if (msg && msg.type === "handoff-commit") {
    if (msg.ok) {
      fs.writeFileSync(${JSON.stringify(workerCommitFile)}, JSON.stringify({ startedAt: msg.startedAt, receivedAt: new Date().toISOString() }));
      process.send({ type: "handoff-owned", attemptId: req.attemptId });
    }
    process.disconnect();
    process.exit(0);
  }
});
setTimeout(() => {
  process.send({ type: "handoff-ready", attemptId: req.attemptId });
}, 25);
`,
      );

      // Local loopback seal-cut server simulating `apps/server/src/stableUpdates/http.ts`.
      const events: Array<string> = [];
      let refuseSealWith: string | undefined;
      const sealToken = "seal-secret-token";
      const sealServer = NodeHttp.createServer((req, res) => {
        if (req.headers["x-mesura-stable-update-token"] !== sealToken) {
          res.writeHead(403);
          res.end();
          return;
        }
        if (refuseSealWith !== undefined) {
          events.push(`seal-refused:${refuseSealWith}`);
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ sealed: false, reason: refuseSealWith }));
          return;
        }
        events.push("seal-cut");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ sealed: true }));
      });
      const sealPort = yield* Effect.promise(
        () =>
          new Promise<number>((resolve, reject) => {
            sealServer.once("error", reject);
            sealServer.listen(0, "127.0.0.1", () => {
              const addr = sealServer.address();
              if (addr === null || typeof addr === "string") reject(new Error("no addr"));
              else resolve(addr.port);
            });
          }),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              sealServer.closeAllConnections();
              sealServer.close(() => resolve());
            }),
        ),
      );

      const quittingRef = yield* Ref.make(false);
      const allowBackendStop = yield* Deferred.make<void>();
      const shutdownCompleted = yield* Deferred.make<void>();
      let backendStops = 0;
      let tunnelCloses = 0;
      let backendStopFinishedAtIso = "";
      const depsLayer = Layer.mergeAll(
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          platform: "linux",
          baseDir,
          stateDir,
          isDevelopment: false,
          mesuraChannel: MESURA_DESKTOP_CHANNEL_IDENTITY.stable,
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
          list: Effect.succeed([
            {
              stop: () =>
                Effect.gen(function* () {
                  // Gate backend shutdown until after the 202 provisional response is observed so
                  // we prove `202` returns before shutdown and `startedAt` precedes shutdown end.
                  yield* Deferred.await(allowBackendStop);
                  backendStops += 1;
                  backendStopFinishedAtIso = DateTime.formatIso(yield* DateTime.now);
                  events.push("stop-backend");
                  yield* Deferred.succeed(shutdownCompleted, undefined);
                }),
            },
          ]),
        } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
        Layer.succeed(DesktopSshEnvironment.DesktopSshEnvironment, {
          closeAllTunnels: Effect.sync(() => {
            tunnelCloses += 1;
            events.push("close-tunnels");
          }),
        } as unknown as DesktopSshEnvironment.DesktopSshEnvironment["Service"]),
        Layer.succeed(DesktopState.DesktopState, {
          quitting: quittingRef,
        } as unknown as DesktopState.DesktopState["Service"]),
      );

      const fakeAppImage = NodePath.join(root, "Applications", "Mesura-Code.AppImage");
      NodeFS.mkdirSync(NodePath.dirname(fakeAppImage), { recursive: true });
      NodeFS.writeFileSync(fakeAppImage, "v1-appimage", { mode: 0o700 });

      const bridgeRecord = yield* startDesktopStableUpdateHandoffBridge({
        workerEntryPath: fakeWorker,
        execPath: process.execPath,
        installArtifactPath: fakeAppImage,
      }).pipe(Effect.provide(depsLayer));
      expect(bridgeRecord).toBeDefined();
      if (bridgeRecord === undefined) return;

      const paths = stableUpdatePaths(baseDir, undefined, stateDir);
      expect(NodeFS.existsSync(paths.desktopHandoffBridgeFile)).toBe(true);

      const httpClient = yield* HttpClient.HttpClient;
      const endpoint = `${bridgeRecord.origin}/_mesura/desktop/stable-update/handoff`;

      // Missing token and browser Origin header are refused.
      const unauthRes = yield* httpClient.execute(HttpClientRequest.post(endpoint));
      expect(unauthRes.status).toBe(403);
      const browserOriginRes = yield* httpClient.execute(
        HttpClientRequest.post(endpoint).pipe(
          HttpClientRequest.setHeaders({
            "x-mesura-desktop-handoff-token": bridgeRecord.token,
            origin: "https://browser.example.invalid",
          }),
        ),
      );
      expect(browserOriginRes.status).toBe(403);

      const owner = readCurrentProcessIdentity();
      expect(owner).toBeDefined();
      if (owner === undefined) return;

      // Dev channel must NOT start the stable handoff bridge.
      const devBridge = yield* startDesktopStableUpdateHandoffBridge({
        workerEntryPath: fakeWorker,
        execPath: process.execPath,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              platform: "linux",
              baseDir,
              stateDir,
              isDevelopment: false,
              mesuraChannel: MESURA_DESKTOP_CHANNEL_IDENTITY.dev,
            } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
              list: Effect.succeed([]),
            } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
            Layer.succeed(DesktopSshEnvironment.DesktopSshEnvironment, {
              closeAllTunnels: Effect.void,
            } as unknown as DesktopSshEnvironment.DesktopSshEnvironment["Service"]),
            Layer.succeed(DesktopState.DesktopState, {
              quitting: quittingRef,
            } as unknown as DesktopState.DesktopState["Service"]),
          ),
        ),
      );
      expect(devBridge).toBeUndefined();

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const sealCallbackUrl = `http://127.0.0.1:${sealPort}/_mesura/stable-update/seal-cut`;

      // P1-14: Omitting sealCallbackUrl/sealCallbackToken MUST be rejected (400) before shutdown.
      const missingSealRes = yield* httpClient.execute(
        HttpClientRequest.post(endpoint).pipe(
          HttpClientRequest.setHeaders({
            "x-mesura-desktop-handoff-token": bridgeRecord.token,
          }),
          HttpClientRequest.bodyJsonUnsafe({
            attemptId: "u-bridge-missing-seal",
            packageDirectory,
            environmentId: "env-laptop",
            phase1UpdateId: "u-bridge-missing-seal",
            previousOwner: owner,
            preflightEvidence: {
              attemptId: "u-bridge-missing-seal",
              environmentId: "env-laptop",
              revision: targetRevision,
              packageId,
              owner,
              unsavedDrafts: [],
              activeTerminals: [],
              inUse: false,
              recordedAt: nowIso,
            },
          }),
        ),
      );
      expect(missingSealRes.status).toBe(400);
      expect(backendStops).toBe(0);

      // P1-14: Missing serverControlFile on disk refuses handoff (409 invalid-seal-callback) before shutdown.
      const unverifiedSealRes = yield* httpClient.execute(
        HttpClientRequest.post(endpoint).pipe(
          HttpClientRequest.setHeaders({
            "x-mesura-desktop-handoff-token": bridgeRecord.token,
          }),
          HttpClientRequest.bodyJsonUnsafe({
            attemptId: "u-bridge-unverified-seal",
            packageDirectory,
            environmentId: "env-laptop",
            phase1UpdateId: "u-bridge-unverified-seal",
            previousOwner: owner,
            preflightEvidence: {
              attemptId: "u-bridge-unverified-seal",
              environmentId: "env-laptop",
              revision: targetRevision,
              packageId,
              owner,
              unsavedDrafts: [],
              activeTerminals: [],
              inUse: false,
              recordedAt: nowIso,
            },
            sealCallbackUrl,
            sealCallbackToken: sealToken,
          }),
        ),
      );
      expect(unverifiedSealRes.status).toBe(409);
      expect(backendStops).toBe(0);

      // Write matching live server control record (as http.ts does in production).
      NodeFS.mkdirSync(NodePath.dirname(paths.serverControlFile), { recursive: true });
      NodeFS.writeFileSync(
        paths.serverControlFile,
        JSON.stringify({
          version: 1,
          pid: owner.pid,
          startTime: owner.startTime,
          baseDir,
          stateDir,
          environmentId: "env-laptop",
          origin: `http://127.0.0.1:${sealPort}`,
          token: sealToken,
          revision: previousRevision,
          role: "desktop",
          updatedAt: nowIso,
        }),
      );

      // Busy work evidence is refused (409) without stopping backends or setting quitting.
      const busyRes = yield* httpClient.execute(
        HttpClientRequest.post(endpoint).pipe(
          HttpClientRequest.setHeaders({
            "x-mesura-desktop-handoff-token": bridgeRecord.token,
          }),
          HttpClientRequest.bodyJsonUnsafe({
            attemptId: "u-bridge-1",
            packageDirectory,
            environmentId: "env-laptop",
            phase1UpdateId: "u-bridge-1",
            previousOwner: owner,
            preflightEvidence: {
              attemptId: "u-bridge-1",
              environmentId: "env-laptop",
              revision: targetRevision,
              packageId,
              owner,
              unsavedDrafts: ["draft-1"],
              activeTerminals: [],
              inUse: false,
              recordedAt: nowIso,
            },
            sealCallbackUrl,
            sealCallbackToken: sealToken,
          }),
        ),
      );
      expect(busyRes.status).toBe(409);
      expect(backendStops).toBe(0);
      expect(yield* Ref.get(quittingRef)).toBe(false);

      // P1-12 & P1-14: When local server refuses seal-cut (e.g. draft started during preflight),
      // bridge refuses 409 with that reason and NEVER stops backends or tunnels.
      refuseSealWith = "draft";
      const sealRefusedRes = yield* httpClient.execute(
        HttpClientRequest.post(endpoint).pipe(
          HttpClientRequest.setHeaders({
            "x-mesura-desktop-handoff-token": bridgeRecord.token,
          }),
          HttpClientRequest.bodyJsonUnsafe({
            attemptId: "u-bridge-seal-refused",
            packageDirectory,
            installArtifactPath: fakeAppImage,
            environmentId: "env-laptop",
            phase1UpdateId: "u-bridge-seal-refused",
            previousOwner: owner,
            preflightEvidence: {
              attemptId: "u-bridge-seal-refused",
              environmentId: "env-laptop",
              revision: targetRevision,
              packageId,
              owner,
              unsavedDrafts: [],
              activeTerminals: [],
              inUse: false,
              recordedAt: nowIso,
            },
            sealCallbackUrl,
            sealCallbackToken: sealToken,
          }),
        ),
      );
      expect(sealRefusedRes.status).toBe(409);
      expect(yield* sealRefusedRes.json).toMatchObject({ status: "refused", reason: "draft" });
      expect(backendStops).toBe(0);
      expect(yield* Ref.get(quittingRef)).toBe(false);
      refuseSealWith = undefined;

      // P1-15 & P1-21: Valid idle handoff seals Phase 1 cut first, returns 202 PROVISIONAL
      // (`handoff-committing`, never premature final `handed-off`), stops backends + tunnels,
      // and passes pre-shutdown `startedAt` to the installer worker.
      const okRes = yield* httpClient.execute(
        HttpClientRequest.post(endpoint).pipe(
          HttpClientRequest.setHeaders({
            "x-mesura-desktop-handoff-token": bridgeRecord.token,
          }),
          HttpClientRequest.bodyJsonUnsafe({
            attemptId: "u-bridge-1",
            packageDirectory,
            installArtifactPath: fakeAppImage,
            environmentId: "env-laptop",
            phase1UpdateId: "u-bridge-1",
            previousOwner: owner,
            preflightEvidence: {
              attemptId: "u-bridge-1",
              environmentId: "env-laptop",
              revision: targetRevision,
              packageId,
              owner,
              unsavedDrafts: [],
              activeTerminals: [],
              inUse: false,
              recordedAt: nowIso,
            },
            sealCallbackUrl,
            sealCallbackToken: sealToken,
          }),
        ),
      );
      expect(okRes.status).toBe(202);
      expect(yield* okRes.json).toEqual({ status: "handoff-committing" });
      expect(backendStops).toBe(0);
      yield* Deferred.succeed(allowBackendStop, undefined);
      yield* Deferred.await(shutdownCompleted);
      expect(events).toContain("seal-cut");
      expect(events.indexOf("seal-cut")).toBeLessThan(events.indexOf("stop-backend"));
      expect(backendStops).toBe(1);
      expect(tunnelCloses).toBe(1);
      expect(yield* Ref.get(quittingRef)).toBe(true);

      // Wait for worker to receive handoff-commit and verify startedAt preceded shutdown end.
      yield* Effect.promise(() =>
        expect.poll(() => NodeFS.existsSync(workerCommitFile), { timeout: 3_000 }).toBe(true),
      );
      const workerCommit = JSON.parse(NodeFS.readFileSync(workerCommitFile, "utf8")) as {
        startedAt: string;
        receivedAt: string;
      };
      expect(Date.parse(workerCommit.startedAt)).toBeLessThanOrEqual(
        Date.parse(backendStopFinishedAtIso),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(FetchHttpClient.layer, NodeServices.layer)),
    ),
);
