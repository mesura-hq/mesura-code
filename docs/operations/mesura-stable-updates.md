# Stable Updates: Bootstrap, Rehearsal, and Recovery

This guide explains how to bootstrap, rehearse, verify, stop, and recover the stable update channel across the two Linux layouts that Mesura Code uses:

- **Vigilia host (`vigilia`)**: `~/.mesura-code` managed by user systemd unit `mesura-vigilia-stable.service` and `vigilia.env`.
- **Laptop host (`desktop`)**: `~/.local/state/mesura-sync-v046-test/home` launched by `~/.local/bin/mesura-sync-test`.

The Dev channel, the Lab channel, and upstream T3 Code (`~/.t3`) stay completely outside this workflow.

## Agent preflight

When the user asks to test an update, start with the disposable Linux rehearsal. From the repository root, record the checkout and run the two suites in order.

```bash
git status --short --branch
git rev-parse HEAD
(
  cd scripts || exit 1
  ../node_modules/.bin/vp test run --config ../vite.config.ts --dir . --max-workers=1 \
    mesura-channel/stable/install.fence.test.ts \
    mesura-channel/stable/rehearsal.fence.test.ts
)
```

Report the revision, any local changes, and the result for each suite. These fixtures exercise repeat installation, laptop reconnection, rollback, and interrupted recovery with synthetic packages. If a test fails, report the failed step and stop before activation. For a release candidate, use the isolated checks in section 4 and evaluate the evidence in section 3. A passing fixture alone cannot establish deployment readiness.

The first installation needs a stable coordinator and a paired laptop. Merging into `main` cannot add the button to an older running client. If the control is missing, check the connected coordinator and the session's maintenance permission. Keep the live services running. The upstream `t3 update` command installs a different product.

Once the managed installation is in place, the user selects **Update** (**Actualizar**) beside **Hosts** to authorize the displayed revision for both machines. If the revision changed after the rehearsal, tell the user which revision you tested. After reconnection, check each host in **Settings → About → Update history** before recommending a retry. An offline laptop can still have a pending installation.

## Safety boundaries

Every script under `scripts/mesura-channel/stable/` requires an explicit `--root <absolute-dir>` isolation root.

- Scripts reject `/`, live user homes, `~/.mesura-code`, `~/.t3`, Dev homes, and Lab homes when passed as `--root`.
- Scripts resolve symlinks and existing ancestors before writing. Any target path outside `--root` refuses before modifying either host.
- Scripts never invent `environment-id`, never fabricate `trusted-coordinator.json`, never run `systemctl enable` or `systemctl restart` on live units, and never invoke live Codex or Claude unless `--confirm-real-provider` is passed outside CI and Vitest.

## 1. Idempotent bootstrap (`install.ts`)

`scripts/mesura-channel/stable/install.ts` migrates an isolated pair of Vigilia and Laptop layouts into managed `runtime/stable-update/` directories.

```bash
node scripts/mesura-channel/stable/install.ts \
  --root /path/to/isolated-root \
  --plan /path/to/isolated-root/install-plan.json
```

### Tested `install-plan.json` schema

```json
{
  "coordinator": {
    "environmentId": "env-vigilia-id",
    "laptopEnvironmentId": "env-laptop-id",
    "sourceCheckout": "/path/to/isolated-root/checkout",
    "trustedSource": "https://example.invalid/mesura-code"
  },
  "hosts": [
    {
      "role": "vigilia",
      "environmentId": "env-vigilia-id",
      "userHome": "/path/to/isolated-root/vigilia",
      "baseDir": "/path/to/isolated-root/vigilia/.mesura-code",
      "packageDirectory": "/path/to/isolated-root/packages/vigilia/<40-char-sha>"
    },
    {
      "role": "desktop",
      "environmentId": "env-laptop-id",
      "userHome": "/path/to/isolated-root/desktop",
      "baseDir": "/path/to/isolated-root/desktop/.local/state/mesura-sync-v046-test/home",
      "packageDirectory": "/path/to/isolated-root/packages/desktop/<40-char-sha>"
    }
  ]
}
```

Before writing any file on either host, `install.ts` validates:

1. Exact host pair (`vigilia` and `desktop`), distinct `environmentId` values, and containment of all host and derived `userdata`/`runtime` paths under `--root`.
2. Existing durable `userdata/environment-id` files on both hosts matching the plan.
3. Existing git checkout at `coordinator.sourceCheckout` whose `remote.origin.url` matches `coordinator.trustedSource`.
4. Laptop `userdata/stable-updates/trusted-coordinator.json` matching Phase 4 (`version: 1`, `coordinatorEnvironmentId`, `sessionId`, `maintenanceAuthorized: true`).
5. Package verification through `verifyStablePackage` for both hosts.
6. Authoritative existing managed selection (`selected-revision`, `current`, `active-runtime.json`): if either host already runs a different managed revision, `install.ts` refuses with `conflicting-managed-revision` before mutating either host.

When all checks pass:

- Both packages stage under `<baseDir>/runtime/stable-update/revisions/<revision>`, `<baseDir>/runtime/stable-update/current` switches atomically, and `selected-revision` updates.
- Vigilia writes `vigilia.env`, `runtime/stable-update/active-runtime.json`, and `mesura-vigilia-stable.service` pointing `ExecStart` at `<current>/<entrypoint> __service-launcher --base-dir <baseDir>`.
- Desktop saves a one-time pre-bootstrap copy inside `runtime/stable-update/bootstrap-previous-launcher.sh` and writes an executable POSIX launcher at `launcherPath` that resolves `<current>/manifest.json` at launch time.
- Desktop handoff omits `installArtifactPath` whenever `APPIMAGE` resolves inside `runtime/stable-update/`, so prior staged revisions stay immutable.
- Repeat runs are idempotent and leave existing SQLite data, `trusted-coordinator.json`, Dev, Lab, and `.t3` files untouched.

## 2. Isolated end-to-end synthetic rehearsal (`rehearse.ts`)

`scripts/mesura-channel/stable/rehearse.ts` composes the Phase 4 coordinator (`coordinatorCore.ts`), Phase 2 host installers (`activation.ts` and `StableUpdateLauncher.ts`), SQLite snapshots, and Phase 1 orchestration recovery (`OrchestratorV2` and `ProviderRuntimeRecoveryService`).

```bash
# Run full synthetic rehearsal
node scripts/mesura-channel/stable/rehearse.ts run \
  --root /path/to/isolated-root \
  --scenario /path/to/isolated-root/scenario.json

# Pause laptop before cut, stop pending rollout, then recover Vigilia
node scripts/mesura-channel/stable/rehearse.ts run \
  --root /path/to/isolated-root \
  --scenario /path/to/isolated-root/scenario.json \
  --pause-before-cut <laptop-env-id>

node scripts/mesura-channel/stable/rehearse.ts stop \
  --root /path/to/isolated-root \
  --update-id <update-id>

node scripts/mesura-channel/stable/rehearse.ts recover \
  --root /path/to/isolated-root \
  --update-id <update-id> \
  --host <vigilia-env-id>
```

### Tested `scenario.json` schema

```json
{
  "hosts": [
    {
      "role": "vigilia",
      "environmentId": "env-vigilia-id",
      "userHome": "/path/to/isolated-root/vigilia",
      "baseDir": "/path/to/isolated-root/vigilia/.mesura-code",
      "packageDirectory": "/path/to/isolated-root/packages/vigilia/<40-char-sha-a>"
    },
    {
      "role": "desktop",
      "environmentId": "env-laptop-id",
      "userHome": "/path/to/isolated-root/desktop",
      "baseDir": "/path/to/isolated-root/desktop/.local/state/mesura-sync-v046-test/home",
      "packageDirectory": "/path/to/isolated-root/packages/desktop/<40-char-sha-a>"
    }
  ],
  "candidate": {
    "revision": "<40-char-sha-b>",
    "packages": {
      "vigilia": "/path/to/isolated-root/packages/vigilia/<40-char-sha-b>",
      "desktop": "/path/to/isolated-root/packages/desktop/<40-char-sha-b>"
    }
  },
  "nextMain": {
    "revision": "<40-char-sha-c>",
    "packages": {
      "vigilia": "/path/to/isolated-root/packages/vigilia/<40-char-sha-c>",
      "desktop": "/path/to/isolated-root/packages/desktop/<40-char-sha-c>"
    }
  },
  "disconnectAfterAuthorization": "env-laptop-id",
  "migrationFailureOn": "desktop",
  "interruptRecoveryOn": "vigilia",
  "providerScript": {
    "parent": {
      "threadId": "rehearsal-parent",
      "originalRunId": "rehearsal-parent-original"
    },
    "delegation": {
      "parentThreadId": "rehearsal-parent",
      "threadId": "rehearsal-child",
      "originalRunId": "rehearsal-child-original"
    },
    "queuedMessageId": "rehearsal-queued-follow-up",
    "approval": {
      "threadId": "rehearsal-approval",
      "originalRunId": "rehearsal-approval-original",
      "requestId": "rehearsal-unanswered-approval"
    },
    "confirmedWriteId": "rehearsal-confirmed-write"
  }
}
```

Stopping a rollout cancels only pending hosts that have not crossed the durable confirmation barrier. Hosts that already confirmed stay on the candidate revision and preserve post-confirmation SQLite writes. Repeating `recover` after a host completes recovery is idempotent and leaves the journal and timings unchanged.

## 3. Reading timings, targets, and deployment readiness

`rehearse.ts report` evaluates four timing intervals:

- `timing.preparation`: package build and verification interval.
- `timing.hosts.<id>.transfer`: package transfer or local staging interval.
- `timing.hosts.<id>.downtime`: stop-previous through active-start interval.
- `timing.hosts.<id>.lastAgentRecovery`: post-confirmation recovery until the last agent turn settles (`pending` while interrupted, `unknown` when a host did not cut).

`deployment.ready` stays `false` unless ALL three independent real-evidence inputs exist, match `--revision` and each other's build/source provenance, pass every check, and are non-stale:

1. `--packaged-evidence`: full Stage B `verify-packaged` output with `runKind: "packaged-real"`, `mode: "packaged-real"`, `verifiedForDeployment: true`, verified `buildIdentity` (matched checkout `workingTreeSha` + Vigilia `client/` web assets digest), measured build `preparation` timing, distinct verified real baseline packages (`priorPackageVerified: true`, `priorPackageImmutable: true`), both canonical launcher records (`state.json` and `active-ready.json`) correlated with `verified-receipt.json`, non-overlapping host timings, durable before/after SQLite data and per-thread recovery outcomes, `coordinatedRollout` (`authorized` -> `peer-offline` -> `main-advanced` -> `peer-reconnected`), and both real packaged fault scenarios (`migrationRollback` and `interruptedRecovery`).
2. `--browser-reload-evidence`: `browser-reload` output with `status: "passed"`, `mode: "built-web-playwright"`, matching `revision`, verified `provenance` (`sourceIdentity.workingTreeSha` and fresh `webDist` bundle digest matching the packaged Vigilia `client/` assets), `renderedEditorVerified: true`, `authorizeCount === 1`, `outboundAuthorizeRequests === 1`, and all four reload checks `true`.
3. `--provider-evidence`: `probe-providers` output with `mode: "real-provider"`, `synthetic: false`, matching `revision`, verified `provenance.sourceIdentity.workingTreeSha` matching the packaged build, and both `codex` and `claude` passing all five checks (`reattachment`, `stopControl` including correlated `delegated-tasks.stop` and child Stop outcome, `delegation`, `queuedMessage`, `pendingApproval`).

Evaluate all three evidence files together without re-running the synthetic rehearsal:

```bash
node scripts/mesura-channel/stable/rehearse.ts report \
  --root /path/to/isolated-root \
  --revision <40-char-sha> \
  --packaged-evidence /path/to/isolated-root/packaged-evidence.json \
  --browser-reload-evidence /path/to/isolated-root/browser-reload-evidence.json \
  --provider-evidence /path/to/isolated-root/provider-evidence.json
```

If an existing synthetic rehearsal journal lives in `--root`, you may also pass `--update-id <update-id>`. Synthetic runs, `--inspect-only` outputs, `scripted-probe` outputs, stale timestamps, mismatched revisions, missing counts, or tampered host proofs always keep `deployment.ready: false`.

## 4. Real isolated verifications before live deployment

Before enabling live stable updates on Vigilia or the laptop, run these three isolated verifications for the exact target `<40-char-sha>` revision:

### A. Packaged fork artifacts and Phase 2 launcher verification (`verify-packaged`)

Build the real Vigilia server package (`artifactKind: "server-runtime"`, ELF binary) and the real Linux desktop AppImage (`artifactKind: "linux-appimage"`, ELF binary) for `<40-char-sha>`.

#### Arch Linux local-host packaging notes (Vigilia)

- **Server CLI archive (`scripts/build-cli-archive.ts`)**: Upstream default packaging bundles `libatomic.so.1` using Ubuntu `dpkg-query` + `patchelf` and records Ubuntu package provenance in `lib/libatomic.so.1.LICENSE`. That default CI path stays unchanged. On a local Arch Linux x64 host (where neither `dpkg-query` nor `patchelf` is installed), `scripts/mesura-channel/stable/prepare.ts` passes `--use-system-libatomic` to `scripts/build-cli-archive.ts`. That explicit flag is gated on `platform === "linux"`, `targetKey === hostKey`, and `/etc/os-release` reporting `ID=arch`; it verifies `ldd` resolution of `libatomic.so.1` and `pacman -Qo` package ownership without copying or redistributing the library and without inventing Ubuntu metadata. Do not use `--use-system-libatomic` for portable cross-distro archives.
- **Desktop AppImage glibc ceiling (`scripts/linux-glibc.ts`)**: Upstream enforces a default `GLIBC_2.39` build ceiling for Linux AppImages. On the current Arch Linux build host, native addons such as `node-pty` can link against a newer host glibc (for example `GLIBC_2.42`). Per [Development](./00_development.md#linux-appimage-prerequisites), pass `T3CODE_GLIBC_BUILD_CEILING=2.44` explicitly per build (or pass `desktopGlibcBuildCeiling: "2.44"` to `planStablePreparation` / `prepareStableRevision`) only after confirming the target laptop runs a compatible glibc. Stable preparation never raises `T3CODE_GLIBC_BUILD_CEILING` implicitly.

Then write a two-host `packaged-plan.json` supplying the measured build `preparation` interval, distinct verified baseline packages (`baselinePackageDirectory`), candidate packages (`packageDirectory`), and a distinct `nextMain.revision`:

```json
{
  "targetRevision": "<40-char-sha-b>",
  "seedIsolatedTurn": true,
  "preparation": {
    "status": "measured",
    "startedAt": "2026-12-20T21:41:11.181Z",
    "finishedAt": "2026-12-20T21:47:29.148Z",
    "durationMs": 377967,
    "source": "local-linux-build"
  },
  "nextMain": {
    "revision": "<40-char-sha-c>"
  },
  "migrationFailureOn": "desktop",
  "interruptRecoveryOn": "vigilia",
  "hosts": [
    {
      "role": "vigilia",
      "environmentId": "env-vigilia-id",
      "baseDir": "/path/to/isolated-root/vigilia/.mesura-code",
      "baselinePackageDirectory": "/path/to/isolated-root/packages/vigilia/<40-char-sha-a>",
      "packageDirectory": "/path/to/isolated-root/packages/vigilia/<40-char-sha-b>"
    },
    {
      "role": "desktop",
      "environmentId": "env-laptop-id",
      "baseDir": "/path/to/isolated-root/desktop/.local/state/mesura-sync-v046-test/home",
      "baselinePackageDirectory": "/path/to/isolated-root/packages/desktop/<40-char-sha-a>",
      "packageDirectory": "/path/to/isolated-root/packages/desktop/<40-char-sha-b>"
    }
  ]
}
```

Notes on `packaged-plan.json`:

- Each host entry uses `packageDirectory` and `baselinePackageDirectory` (not `packageDir` or `previousPackageDir`).
- `verify-packaged` refuses copied `userdata/secrets`, non-Replay `userdata/settings.json`, or copied live provider sessions before launching either binary, and launches every child process with a fresh isolated OS `HOME` and allowlisted environment.
- Supply a real non-`file-inspection` `preparation` timing interval from the actual package build, distinct verified baseline packages, and `nextMain.revision`. Omitting any of them keeps `verifiedForDeployment: false` and marks `mode: "packaged-launch-only"`.

Run Stage A (`--inspect-only`) for static manifest, hash, and ELF inspection without launching binaries (this ALWAYS sets `verifiedForDeployment: false` and `runKind: "synthetic-rehearsal"`):

```bash
node scripts/mesura-channel/stable/rehearse.ts verify-packaged \
  --root /path/to/isolated-root \
  --plan /path/to/isolated-root/packaged-plan.json \
  --revision <40-char-sha> \
  --inspect-only \
  --output /path/to/isolated-root/packaged-inspect.json
```

Run full Stage B verification to execute the real Phase 2 default launchers (`apps/server/src/stableUpdates/activation.ts` and `apps/desktop/src/updates/StableUpdateLauncher.ts`) with trial IPC, active `/.well-known/t3/environment` readiness, durable `verified-receipt.json`, `selected-revision`, `current` symlink, staged payload hash, and prior-revision immutability:

```bash
node scripts/mesura-channel/stable/rehearse.ts verify-packaged \
  --root /path/to/isolated-root \
  --plan /path/to/isolated-root/packaged-plan.json \
  --revision <40-char-sha> \
  --output /path/to/isolated-root/packaged-evidence.json
```

### B. Built-web document reload while remote coordinator is unreachable (`browser-reload`)

Build `apps/web` (`vp run --filter @t3tools/web build`), then run self-contained two-host headless Chromium verification against `apps/web/dist`:

```bash
node scripts/mesura-channel/stable/rehearse.ts browser-reload \
  --root /path/to/isolated-root \
  --web-dist apps/web/dist \
  --vigilia-package /path/to/isolated-root/packages/vigilia \
  --revision <40-char-sha> \
  --output /path/to/isolated-root/browser-reload-evidence.json
```

Self-contained mode boots an isolated Laptop-primary server (seeded with a real project and thread) behind a loopback proxy serving `apps/web/dist`, plus an isolated remote Vigilia coordinator behind a toggleable loopback proxy. It types an unsent draft in the composer, clicks Update once, drops only the remote Vigilia coordinator (`503` + WebSocket close), executes a real `page.reload()`, observes the rendered editor and `mesura:stable-update:operation:v1` during the outage, restores Vigilia, and verifies `authorizeCount === 1` and `outboundAuthorizeRequests === 1`.

To attach to an external isolated loopback backend instead, pass `--backend-origin http://127.0.0.1:<port>` and `--coordinator-state <path-inside-root>`, and supply any ephemeral pairing token via `--pairing-token-file <path-inside-root>` or `MESURA_BROWSER_RELOAD_PAIRING_TOKEN` (never in process argv).

### C. Opt-in real Codex and Claude isolated-thread probes (`probe-providers`)

Real provider probes are disabled in CI and automated test suites. Run them explicitly with `--confirm-real-provider` outside CI/Vitest:

```bash
node scripts/mesura-channel/stable/rehearse.ts probe-providers \
  --root /path/to/isolated-root \
  --provider both \
  --revision <40-char-sha> \
  --confirm-real-provider \
  --output /path/to/isolated-root/provider-evidence.json
```

Optional flags: `--codex-model <model>`, `--claude-model <model>`, `--timeout-ms <ms>`.

The probe driver creates isolated disposable workspaces and SQLite runtimes inside `--root` and runs the production `CodexAdapterV2` and `ClaudeAdapterV2` adapters through Generation 1 -> cut -> shutdown -> SQLite reopen -> Generation 2 recovery. Both providers must independently confirm:

1. `reattachment`: `continuationRunId !== originalRunId` and real provider activity observed after restart.
2. `delegation`: child thread linked to parent thread with post-restart activity observed.
3. `stopControl`: Stop request reaches the provider and transitions the inventory outcome to `"stopped"`.
4. `queuedMessage`: follow-up queued before cut is accepted once and delivered once (`acceptedCount: 1, deliveryCount: 1`).
5. `pendingApproval`: unanswered approval request blocks cut (`cutBlocked: true`) and receives zero synthetic responses (`outcome: "pending", responseCount: 0`).

## 5. Residual limits

- Automated tests exercise synthetic fixtures (`run`), Stage B launcher rehearsal with bounded fixture executables (`verify-packaged`), built-web Chromium reload against `apps/web/dist` (`browser-reload`), and scripted Phase 1 lifecycle probes (`--scripted-scenario`).
- Full deployment readiness (`deployment.ready: true`) still requires an operator run of:
  1. Real fork packaging builds (`server-runtime` and `linux-appimage` ELF artifacts) verified through Stage B `verify-packaged`.
  2. Real opt-in `--confirm-real-provider` Codex and Claude probes with live provider CLIs and credentials.
  3. Final `rehearse.ts report` combining all three real evidence files for the same target revision.
