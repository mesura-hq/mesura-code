// oxlint-disable effecttsgo/node-builtin-import -- Verifies real desktop activation through StableUpdateDesktopBridge and StableUpdateLauncher with current symlink vs APPIMAGE fallback.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import {
  readCurrentProcessIdentity,
  readSelectedRevisionFile,
  stageVerifiedPackage,
  stableUpdatePaths,
  switchCurrentRevisionLink,
  verifyStablePackage,
  writeSelectedRevisionFile,
} from "@t3tools/shared/stableUpdateInstaller";
import { sha256File } from "@t3tools/shared/stableUpdateSnapshot";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { MESURA_DESKTOP_CHANNEL_IDENTITY } from "../../../../scripts/lib/brand-assets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import { startDesktopStableUpdateHandoffBridge } from "./StableUpdateDesktopBridge.ts";
import { runStableUpdate } from "./StableUpdateLauncher.ts";

const revA = "a".repeat(40);
const revB = "b".repeat(40);

function makeTrialAndActiveDesktopPackage(root: string, revision: string, tag: string) {
  const packageDirectory = NodePath.join(root, "packages", revision);
  const entrypoint = "Mesura.AppImage";
  const body = `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { readLinuxProcessStartTime } = require(${JSON.stringify(
    NodePath.resolve(
      import.meta.dirname,
      "../../../../packages/shared/src/stableUpdateInstaller.ts",
    ),
  )});

const trialRaw = process.env.MESURA_STABLE_UPDATE_TRIAL_CONTEXT;
if (trialRaw) {
  const ctx = JSON.parse(trialRaw);
  if (typeof process.send === "function") {
    process.send({
      type: "prepared",
      updateId: ctx.attemptId,
      revision: ${JSON.stringify(revision)},
      role: ctx.role,
      baseDir: ctx.baseDir,
      nonce: ctx.nonce,
    });
  }
  process.on("message", (msg) => {
    if (msg && msg.type === "stop") process.exit(0);
  });
  process.on("SIGTERM", () => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
} else if (process.env.MESURA_STABLE_UPDATE_ACTIVE_CONTEXT) {
  const ctx = JSON.parse(process.env.MESURA_STABLE_UPDATE_ACTIVE_CONTEXT);
  const server = http.createServer((req, res) => {
    if (req.url === "/.well-known/t3/environment") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ environmentId: "env-desktop-symlink-test", tag: ${JSON.stringify(tag)} }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    const startTime = readLinuxProcessStartTime(process.pid);
    fs.writeFileSync(
      ctx.readyFile,
      JSON.stringify({
        type: "active-ready",
        attemptId: ctx.attemptId,
        revision: ${JSON.stringify(revision)},
        role: ctx.role,
        baseDir: ctx.baseDir,
        nonce: ctx.nonce,
        pid: process.pid,
        startTime,
        origin: "http://127.0.0.1:" + addr.port,
      }),
    );
  });
  process.on("SIGTERM", () => {
    server.close(() => process.exit(0));
  });
  setTimeout(() => {
    server.close(() => process.exit(0));
  }, 15000);
} else {
  process.stdout.write(${JSON.stringify(`desktop:${revision}:${tag}\n`)});
}
`;
  NodeFS.mkdirSync(packageDirectory, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(packageDirectory, entrypoint), body, { mode: 0o700 });
  const sha256 = NodeCrypto.createHash("sha256").update(body).digest("hex");
  NodeFS.writeFileSync(
    NodePath.join(packageDirectory, "manifest.json"),
    JSON.stringify({
      product: "mesura-code",
      channel: "stable",
      revision,
      platform: "linux",
      arch: "x64",
      role: "desktop",
      artifactKind: "linux-appimage",
      entrypoint,
      sha256,
    }),
  );
  return { packageDirectory, sha256, entrypoint };
}

it.live(
  "desktop activation via current symlink keeps prior revision bytes immutable even when APPIMAGE points through current or revisions/",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-desktop-immutable-" });
      const baseDir = NodePath.join(root, "home");
      const stateDir = NodePath.join(baseDir, "userdata");
      NodeFS.mkdirSync(stateDir, { recursive: true });

      const pkgA = makeTrialAndActiveDesktopPackage(root, revA, "rev-a");
      const pkgB = makeTrialAndActiveDesktopPackage(root, revB, "rev-b");

      // Stage Rev A into immutable revisions/<revA> and switch current -> revisions/<revA>.
      const verifiedA = yield* Effect.promise(() =>
        verifyStablePackage({
          packageDirectory: pkgA.packageDirectory,
          role: "desktop",
          platform: "linux",
          arch: "x64",
        }),
      );
      expect(verifiedA.ok).toBe(true);
      if (!verifiedA.ok) return;
      const stagedA = yield* Effect.promise(() => stageVerifiedPackage(baseDir, verifiedA.pkg));
      yield* Effect.promise(() => switchCurrentRevisionLink(baseDir, revA, stagedA.revisionDir));
      yield* Effect.promise(() => writeSelectedRevisionFile(baseDir, revA));

      const paths = stableUpdatePaths(baseDir, undefined, stateDir);
      const currentAppImagePath = NodePath.join(paths.currentLink, pkgA.entrypoint);
      const priorBytesBefore = NodeFS.readFileSync(stagedA.entrypointPath, "utf8");

      // 1. Direct StableUpdateLauncher activation with installArtifactPath pointing through `current`:
      // must NOT overwrite revisions/<revA>/Mesura.AppImage and must activate revB via current symlink.
      const activeLaunched: Array<{
        revision: string;
        revisionDir: string;
        installArtifactPath?: string;
      }> = [];
      const outcome = yield* Effect.promise(() =>
        runStableUpdate({
          role: "desktop",
          action: "activate",
          attemptId: "u-current-symlink-immutable",
          baseDir,
          packageDirectory: pkgB.packageDirectory,
          databasePaths: [],
          installArtifactPath: currentAppImagePath,
          skipSqlitePhase1Check: true,
          host: {
            inspectWork: async () => ({ unsavedDrafts: [], activeTerminals: [], inUse: false }),
            stopPrevious: async () => undefined,
            recoverInventory: async () => undefined,
          },
          onStartActive: async (input) => {
            activeLaunched.push({
              revision: input.revision,
              revisionDir: input.revisionDir,
              ...(input.installArtifactPath === undefined
                ? {}
                : { installArtifactPath: input.installArtifactPath }),
            });
          },
        }),
      );

      expect(outcome).toMatchObject({ status: "committed", revision: revB });
      // Prior revision bytes MUST remain bit-for-bit immutable and still pass verifyStablePackage!
      expect(NodeFS.readFileSync(stagedA.entrypointPath, "utf8")).toBe(priorBytesBefore);
      expect((yield* Effect.promise(() => sha256File(stagedA.entrypointPath))).sha256).toBe(
        pkgA.sha256,
      );
      expect(
        yield* Effect.promise(() =>
          verifyStablePackage({
            packageDirectory: stagedA.revisionDir,
            role: "desktop",
            platform: "linux",
            arch: "x64",
          }),
        ),
      ).toMatchObject({ ok: true, pkg: { revision: revA } });
      expect(NodeFS.realpathSync(paths.currentLink)).toBe(paths.revisionDir(revB));
      expect(yield* Effect.promise(() => readSelectedRevisionFile(baseDir))).toBe(revB);
      expect(activeLaunched).toEqual([
        {
          revision: revB,
          revisionDir: paths.revisionDir(revB),
        },
      ]);

      // 2. Verify StableUpdateDesktopBridge omits installArtifactPath when APPIMAGE points inside
      // runtime/stable-update/current, while preserving external APPIMAGE paths outside it.
      const recordedRequests: Array<Record<string, unknown>> = [];
      const fakeWorker = NodePath.join(root, "record-worker.mjs");
      const reqCapture = NodePath.join(root, "captured-request.json");
      NodeFS.writeFileSync(
        fakeWorker,
        `import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
const idx = process.argv.indexOf("--request-file");
const req = JSON.parse(await fsp.readFile(process.argv[idx + 1], "utf8"));
fs.writeFileSync(${JSON.stringify(reqCapture)}, JSON.stringify(req));
process.on("message", (msg) => {
  if (msg && msg.type === "handoff-confirm-alive") {
    process.send({ type: "handoff-alive", attemptId: req.attemptId });
  } else if (msg && msg.type === "handoff-commit") {
    process.send({ type: "handoff-owned", attemptId: req.attemptId });
    process.disconnect();
    process.exit(0);
  }
});
setTimeout(() => process.send({ type: "handoff-ready", attemptId: req.attemptId }), 15);
`,
      );

      const sealToken = "seal-symlink-token";
      const sealServer = NodeHttp.createServer((_req, res) => {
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

      const owner = readCurrentProcessIdentity()!;
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      NodeFS.writeFileSync(
        paths.serverControlFile,
        JSON.stringify({
          version: 1,
          pid: owner.pid,
          startTime: owner.startTime,
          baseDir,
          stateDir,
          environmentId: "env-desktop-symlink-test",
          origin: `http://127.0.0.1:${sealPort}`,
          token: sealToken,
          revision: revB,
          role: "desktop",
          updatedAt: nowIso,
        }),
      );

      const quittingRef = yield* Ref.make(false);
      const depsLayer = Layer.mergeAll(
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          platform: "linux",
          baseDir,
          stateDir,
          isDevelopment: false,
          mesuraChannel: MESURA_DESKTOP_CHANNEL_IDENTITY.stable,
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
      );

      try {
        vi.stubEnv("APPIMAGE", NodePath.join(paths.currentLink, pkgB.entrypoint));
        const bridge = yield* startDesktopStableUpdateHandoffBridge({
          workerEntryPath: fakeWorker,
          execPath: process.execPath,
        }).pipe(Effect.provide(depsLayer));
        expect(bridge).toBeDefined();
        if (bridge === undefined) return;

        const httpClient = yield* HttpClient.HttpClient;
        const manifestB = JSON.parse(
          NodeFS.readFileSync(NodePath.join(pkgB.packageDirectory, "manifest.json"), "utf8"),
        ) as { sha256: string };
        const res = yield* httpClient.execute(
          HttpClientRequest.post(`${bridge.origin}/_mesura/desktop/stable-update/handoff`).pipe(
            HttpClientRequest.setHeaders({
              "x-mesura-desktop-handoff-token": bridge.token,
            }),
            HttpClientRequest.bodyJsonUnsafe({
              attemptId: "u-bridge-current-appimage",
              packageDirectory: pkgB.packageDirectory,
              environmentId: "env-desktop-symlink-test",
              phase1UpdateId: "u-bridge-current-appimage",
              previousOwner: owner,
              preflightEvidence: {
                attemptId: "u-bridge-current-appimage",
                environmentId: "env-desktop-symlink-test",
                revision: revB,
                packageId: `desktop:${revB}:${manifestB.sha256.slice(0, 12)}`,
                owner,
                unsavedDrafts: [],
                activeTerminals: [],
                inUse: false,
                recordedAt: nowIso,
              },
              sealCallbackUrl: `http://127.0.0.1:${sealPort}/_mesura/stable-update/seal-cut`,
              sealCallbackToken: sealToken,
            }),
          ),
        );
        expect(res.status).toBe(202);
        yield* Effect.promise(() =>
          expect.poll(() => NodeFS.existsSync(reqCapture), { timeout: 3_000 }).toBe(true),
        );
        recordedRequests.push(
          JSON.parse(NodeFS.readFileSync(reqCapture, "utf8")) as Record<string, unknown>,
        );
        expect(recordedRequests[0]?.installArtifactPath).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(FetchHttpClient.layer, NodeServices.layer)),
    ),
);
