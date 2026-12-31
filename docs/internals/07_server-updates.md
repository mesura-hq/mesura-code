# Server updates

## Launcher ownership and compatibility

A [stable launcher](../../apps/server/src/serviceLauncher.ts) owns the runtime selected by systemd,
launchd, or Task Scheduler and is the only runtime writer of durable service state. Server children
request updates over inherited IPC and never rewrite their service definition. Foreground CLI
processes do not self-update.

Remote updates replace only the server child, not the launcher, so every existing background service
lags behind after a launcher-protocol bump. Keep new server runtimes compatible with the previous
launcher protocol unless impossible, and validate protocol compatibility during preflight.

Older launchers give a trial a fixed deadline, and a fix to it never reaches a service that already
runs one. So a launcher that waits for migrations says so in its context, and without that the
staged target's preflight refuses a remote update that is likely to outlast the deadline and points
at `t3 update --yes`. Do not infer this from the protocol, which did not change, or from the
installed unit: a committed update repoints the unit while the old launcher keeps running. The first
nightlies that wait do not say so and are treated like older launchers. That refuses only a retry
after a timeout, since they have already run the migrations that are too slow. A local
`t3 update` passes the same arguments, but must never be refused this way: it has no deadline and is
the way out. Only the server's own request runs the preflight with the launcher's context and no
agent thread id. A local update clears the context, but older CLIs pass on what their shell
inherited. T3 terminals and most agents set the thread id, which covers those; an agent shell that
does not can still be refused, so the message says to use a terminal outside T3 Code.

Installations use exact versions and stage/preflight before publishing an immutable runtime so
restarts never depend on npm cache eviction or a moving tag.

## Commit boundary and database rollback

1. Record the pending update durably (atomic rename + fsync) before stopping the old child.
2. Refuse the update if a database snapshot will not fit on disk. The launcher copies the main file
   under a WAL read transaction while the server runs, reflinking it on Linux when the filesystem
   can. A reflink costs time per extent, so cloning a fragmented database can take as long as
   copying it; neither should count as downtime. The space check only covers a clone, so a failed
   reflink falls back to the offline copy instead of a full copy beside the live server. Before
   the clone, the launcher retries a best-effort checkpoint up to the snapshot. This makes it
   unlikely that a later checkpoint writes the main file mid-clone, which on XFS stalls every
   reader behind the clone. A long-running older reader can still prevent it, and the clone goes
   ahead anyway because correctness comes from the WAL. The offline backup clones after the stop
   where a clone can't run beside the server: macOS `cp -c`, XFS before Linux 6.7 and btrfs
   before 6.10, which block every read for the whole clone. The launcher copies the WAL after
   shutdown and checks that SQLite sees the same page count and latest event as the stopped
   database; a failed check falls back to an offline copy.
   Never overwrite a published snapshot on retry. Files outside SQLite (such as attachments) are
   outside rollback.
3. Start the new runtime as a trial. It must finish migrations, acquire fallible dependencies, bind
   HTTP, and hold long-running roots at the activation gate before reporting `prepared`.
   Migrations scale with the database, so the trial reports `migrating` while they run and the
   launcher restarts its deadline on each report. Launchers that predate the report ignore it.
4. Only after the launcher commits the new version durably and replies `committed` may the child
   release activation gates and accept work. A failed or timed-out trial stops and restores the
   snapshot before booting the old version. Another process (a CLI command, a duplicate server, a
   `sqlite3` session) can have the database open, and copying over files it holds corrupts the
   restore. Copy in place under SQLite's exclusive lock. SQLite grants it only when no other
   connection holds state for the database, and a connection that opens or first reads later
   waits. That needs a copy into the same file: macOS `cp -c` replaces the file, so there a
   connection opened earlier keeps the old one. If a process keeps the database open, restore
   into a new file and rename it into place, so that process keeps the old files. Copy in place
   without the lock only when nothing shows another process: SQLite cannot lock the file at all
   (a full disk, not a database), or on Windows, where the lock is untested. Keep that snapshot
   through service restarts in case the old version cannot open the restore. Mark it `.retained`
   only after recording the outcome.
   The next valid update request reclaims it even if a reinstall cleared the update record.

## Client acknowledgement

An accepted update RPC is only pending. Clients correlate the launcher's update ID with the
reconnected ready state to distinguish commit from rollback. Desktop updates use a two-phase handoff
(prepare token while connected, commit after receiving it) because installing stops the bundled
backend.

## Recovering interrupted threads

- On startup, retire effects tied to the lost process before admitting new work.
- Persist restart-continuation intent in the durable outbox and wait for activation before running
  it so slow providers never delay readiness or the launcher's commit boundary.
- Cap consecutive crash recoveries per unfinished turn so a crashing turn cannot loop forever.
- Never auto-continue a turn that is archived, settled, snoozed, user-stopped, or waiting on a
  blocking user action (approval, question, or secret).

## This fork publishes no server

The server workspace is still named `t3`, upstream's npm package, and the release-archive fallback
origin is upstream's GitHub releases. Any path that installs a server by package name or by
release URL would therefore download upstream's server and run it in place of this one: self-update,
`t3 service install`, the desktop SSH launcher, and a `npx t3@<version> service update` hint.
`PUBLISHED_SERVER_PACKAGE_NAME` and `PUBLISHED_RELEASE_BASE_URL` in
[`stateHome.ts`](../../packages/shared/src/stateHome.ts) are `null` while the fork publishes
nothing. Code that resolves a package or builds a download URL must refuse on `null` and offer a
path that works, never fall back to upstream's.

## Local stable activation and rollback (Mesura)

Both the Vigilia service launcher ([`activation.ts`](../../apps/server/src/stableUpdates/activation.ts))
and the Linux desktop launcher ([`StableUpdateLauncher.ts`](../../apps/desktop/src/updates/StableUpdateLauncher.ts))
share one Effect-free, Electron-free installer core ([`stableUpdateInstaller.ts`](../../packages/shared/src/stableUpdateInstaller.ts))
and SQLite snapshot engine ([`stableUpdateSnapshot.ts`](../../packages/shared/src/stableUpdateSnapshot.ts)).
Because the desktop launcher must run in plain Node (or `ELECTRON_RUN_AS_NODE=1`) after Electron exits,
keep Electron imports out of `StableUpdateLauncher.ts` and the shared modules.

Cross-component invariants that a maintainer must preserve:

- **Confirmation barrier before recovery and writes.** In [`serverRuntimeStartup.ts`](../../apps/server/src/serverRuntimeStartup.ts),
  a local stable-update trial (`stableTrial === true`, signaled through `MESURA_STABLE_UPDATE_TRIAL_CONTEXT`
  in [`serviceLauncherClient.ts`](../../apps/server/src/cloud/serviceLauncherClient.ts)) runs SQLite
  migrations, binds HTTP on loopback port `0`, parks auxiliary roots, and waits at `launcher.prepareTrial`
  before running legacy shell import, V2 recovery, delegated-task recovery, the effect worker, or
  bootstrap writes. An aborted trial skips shutdown reconciliation so it cannot mutate orchestration
  state while exiting, and a trial whose IPC channel is absent or disconnects aborts immediately rather
  than falling back to unmanaged mode. Ordinary service-launcher updates keep their confirmation
  barrier after legacy shell import and recovery.
- **Direct startup guard and single-instance ordering.** In [`server.ts`](../../apps/server/src/server.ts),
  direct server startup checks `assertStableUpdateStartupAllowed` immediately after acquiring
  `server-owner.sqlite` and before opening any SQLite database or running migrations, refusing any
  unfinished attempt or `.restore-pending` marker unless authorized by a live installer's
  `trial-launch.json` (with connected IPC) or `active-launch.json` ticket. On Linux desktop,
  [`DesktopClerk.ts`](../../apps/desktop/src/app/DesktopClerk.ts) checks for a pending desktop attempt
  synchronously before `app.requestSingleInstanceLock()`, handing startup-driven recovery to the
  detached worker and quitting before taking the lock so the replacement AppImage can acquire it.
- **Immutable pre-trial snapshots across both SQLite families.** After confirmed shutdown, the installer
  snapshots `state.sqlite` and `statev2.sqlite` (recording absent database families in the manifest so
  `statev2.sqlite`-only homes succeed) with their `-wal` and `-shm` sidecars into a staged directory
  with checksums before atomic publication, preferring Linux reflinks (`COPYFILE_FICLONE_FORCE`) with
  safe-copy fallback. Retries never overwrite a published snapshot; rollback writes `.restore-pending`
  first, deletes files and sidecars absent from the snapshot so trial artifacts cannot mix with an old
  database, verifies `PRAGMA integrity_check` on present databases, and persists `phase: "rollback-restored"`
  before booting the previous revision so recovery never restores twice over writes accepted by the
  previous runtime.
- **No rollback past durable confirmation and live-runtime reconciliation.** The installer persists
  `phase: "confirmed"` atomically before activating the candidate or enabling effects. Any crash or
  recovery after that fsync moves forward on the candidate revision using the immutable staged target
  (verifying both entrypoint and all listed `manifest.json` files without needing the source directory),
  reconciles against a verified live runtime (adopting a matching healthy owner or discarding stale
  readiness and relaunching a dead one without overwriting an active runtime), updates the durable
  selection honored by [`serviceLauncher.ts`](../../apps/server/src/serviceLauncher.ts) on restart and
  reclaim, preserves accepted writes, refuses rollback (`already-committed`), and refuses old-attempt
  retries targeting a superseded revision.
- **Verified compatibility, owner identity, and off-thread preflight.** Preflight enforces declared
  `minCompatibleVersion` against the installed version and optional `minSchemaVersion`/`maxSchemaVersion`
  against applied SQLite migrations before sealing. `checkSqliteMigrationReadiness` executes off the
  main event loop in a worker thread, and detached handoff delegates the single authoritative SQLite
  preflight check to the worker so the live server and Electron main process stay responsive. In-process
  handoff preflight verifies the calling server's own `server-owner.sqlite` lock (`allowSelf: true`)
  while `stopVerifiedServerOwner` keeps self-signaling forbidden. Before stopping a running server, the
  installer checks `mesura_stable_update_attempts` and `mesura_stable_update_turns` for matching
  environment, update, and package identity, requires a sealed `cut` for live work, ignores unrelated
  historical `deferred` rows, verifies boot-qualified process identity (`<bootId>:<startTicks>`) plus
  `server-owner.sqlite` inode ownership before every signal, and holds `server-owner.sqlite` exclusively
  through snapshot creation and rollback restoration.
- **Coordinated two-phase handoff before sealing cut or quitting.** Both [`handoff.ts`](../../apps/server/src/stableUpdates/handoff.ts)
  and [`StableUpdateDesktopBridge.ts`](../../apps/desktop/src/updates/StableUpdateDesktopBridge.ts)
  require explicit work evidence (`unsavedDrafts`, `activeTerminals`, `inUse`) and preflight before
  sealing Phase 1 `cut` or setting `desktopState.quitting`. The detached worker persists durable
  `phase: "handoff-pending"` and `active-attempt.json` before sending `handoff-ready`, answers a
  liveness confirmation before the parent commits `cut`, and sends `handoff-owned` only after
  transitioning to `preparing-shutdown`; `coordinateDetachedInstallerHandoff` rejects on exit,
  disconnect, or timeout without `handoff-owned`. Pre-cut failures cancel `draining` and reopen
  admission, whereas admission stays closed once `cut` is sealed.
- **Positive trial, active launch ticket, and dedicated local control server.** Both launchers require
  matching IPC `prepared` evidence (`updateId`, `revision`, `role`, `baseDir`, `nonce`) during trial
  (never accepting silent exit 0), strip `ELECTRON_RUN_AS_NODE` before spawning real desktop AppImage
  processes, and wait for trial exit and lock release on timeout before any restore. For active launches,
  the installer writes `active-launch.json`, verifies that `active-ready` belongs to the spawned process
  or its live descendant, and coordinates `status`, `recover`, and `retry-turn` exclusively through a
  dedicated `127.0.0.1:0` loopback control server ([`http.ts`](../../apps/server/src/stableUpdates/http.ts))
  that checks socket peer address, rejects forwarding headers, removes unused `begin`/`read`/`cancel`/`seal-cut`
  routes from the main HTTP server, and keys its control record to `<stateDir>/stable-update-control.json`.
  On Linux desktop, `--mesura-stable-update-trial` resolves the packaged server entry matching
  `DesktopEnvironment.backendEntryPath` and omits `--port` so the trial server binds loopback port `0`
  directly (preserving public CLI `PortSchema` validation) while ordinary GUI launches refuse trial context.
