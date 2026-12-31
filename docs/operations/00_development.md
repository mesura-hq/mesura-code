# Development

## First checkout

Install [Vite+](https://viteplus.dev/guide/). This fork pins Node 26.15.1 (`.nvmrc`, and `engines.node` in `package.json`); Bun is optional:

```sh
curl -fsSL https://vite.plus | bash
# Windows PowerShell: irm https://vite.plus/ps1 | iex
```

On Windows, clone with long paths enabled so `.repos/` checks out cleanly:

```powershell
git clone -c core.longpaths=true https://github.com/pingdotgg/t3code.git
```

From the repository root:

```sh
vp i
vp run dev
```

Open the pairing URL printed by the dev runner (the bare origin does not authenticate a new browser). Prefer a container? See [Dev container](./01_devcontainer.md).

## Forge mirror (optional)

GitHub is the source of truth; [source.tanstack.com/@pingdotgg/t3code](https://source.tanstack.com/@pingdotgg/t3code) is a two-way mirror for parallel agent work:

```sh
git remote set-url origin https://source.tanstack.com/@pingdotgg/t3code.git
git remote add github https://github.com/pingdotgg/t3code.git
src auth login --web && src auth setup-git
```

With `origin` on the mirror, use `src` instead of `gh`. PRs into `main` still merge on GitHub, and numbers can differ between forges—use the GitHub number in text that reaches GitHub.

## Running dev servers

- `vp run dev` (server + web), `vp run dev:desktop` (Electron), `vp run dev:server`, `vp run dev:web`. See [apps/mobile/README.md](../../apps/mobile/README.md) for mobile.
- To hot reload a trusted worktree in the desktop app you already have open, run `vp run dev:web` in that worktree and paste its **Local** URL into **View → Use Custom Frontend…**. This starts only Vite. The checkout needs the desktop frontend plugin in its Vite config and a compatible desktop bridge and server API. Leave T3 Connect settings unset to inherit the desktop build’s public configuration. See [custom frontends](../user/custom-frontends.md) for LAN and Tailscale setup, verification and recovery.
- Pass flags directly after the task name (e.g. `vp run dev --home-dir /tmp/t3code-dev`, `--browser`).
- **State and ports:** Linked worktrees default to `<worktree>/.t3/userdata` (outranking `T3CODE_HOME`). Plain clones and the main checkout default to `~/.mesura-code/dev`. An explicit `--home-dir` wins in both cases. Never point a dev server at the live `~/.mesura-code/userdata` or at installed T3 Code's `~/.t3/userdata`. See [test data](../../AGENTS.md#test-data) for copying a consistent database snapshot. Read actual ports from `[dev-runner]` output (`T3CODE_PORT_OFFSET` / `T3CODE_DEV_INSTANCE` override).
- **Seeding:** Automatic first-start seeding is off in this fork (upstream seeds from `~/.t3/userdata`). `--seed` or `T3CODE_DEV_SEED=1` seeds an empty worktree database from a read-only copy of `~/.mesura-code/userdata/statev2.sqlite`; `vp run migrate-dev-db` refreshes it with dev stopped. A copy can reach live providers, so follow [Isolating a copied home](#isolating-a-copied-home-from-live-providers) before its first start.
- **Resource monitor:** First start builds `native/resource-monitor` via Cargo when missing; without Rust, dev starts without process telemetry.
- **Sharing:** `vp run dev --share` exposes the web port over Tailscale and prints a pairing URL. Add `--built` to serve `apps/web/dist` via `vp build --watch` (no HMR, faster over slow links). Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev—Vite proxies `/api` and `/ws` single-origin.
- **Startup profiling:** `vp run profile:startup` captures the first 20 s of Node processes under `.t3/startup-profiles/<timestamp>`.

### Isolating a copied home from live providers

A server started on a copy of a live home can reach that home's live provider sessions: the copied
threads name sessions the developer's real agents own, and a provider started with the developer's
HOME, binary or credentials resumes them. Editing copied provider settings field by field leaves
paths open, so keep none of them. Before the copy's first start:

1. **Write `settings.json` fresh; do not copy it.** Add only what the test needs besides the
   providers. These must stay at their defaults, so do not carry them over from a copy:
   - `continueThreadsAfterServerUpdate: false`, with no `projectSettingsOverrides` entry turning it
     on: the restart continuation resumes threads with their last model selection.
   - `autoResumeLimitedThreads: false`: the usage-limit worker resumes limited threads.
   - `usageLimitSources: {}` and `cursorKeychainUsageEnabled: false`: both reach live accounts.
2. **Write `providerInstances` yourself, with stubs only.** One entry per built-in driver with a
   default instance — `codex`, `claudeAgent`, `cursor`, `grok`, `opencode`, `antigravity`, `pi`,
   `muse` — so the registry synthesizes no enabled default (`deriveProviderInstanceConfigMap`).
   Each entry gets a `binaryPath` to an absolute stub and a scratch `homePath` where the driver has
   one. Leave Codex's `shadowHomePath` empty or give it a second scratch directory: the server
   refuses a shadow home equal to `homePath` (`CodexShadowHomePathConflictError`). Add nothing
   else: no `environment` (it can restore `CURSOR_API_KEY`), no
   OpenCode `serverUrl`, no API key fields. Add no `acpRegistry` instance: it runs its own
   `commandPath` or a cached binary that no stub covers. `enabled: false` does not isolate an
   instance, because the session manager still calls a disabled instance's adapter.
3. **Do not rely on a stub directory on `PATH`.** The server prepends the login shell's `PATH` at
   start (`fixPath` in `apps/server/src/os-jank.ts`), so a real `claude` in `/usr/local/bin` still
   wins over a stub put first; the absolute stub `binaryPath`s of step 2 are what isolate.
4. **Leave the credentials behind.** Do not copy `secrets` or `provider-auth/`.
5. **Start the server with a cleared environment and a scratch home**: `env -i`, then only `PATH`,
   and `HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` all under
   one scratch directory. An inherited variable can carry a key (`CURSOR_API_KEY`, which Cursor's
   V2 SDK uses whatever `binaryPath` says) or point usage polling at live data
   (`OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`), and server and provider code read credential
   files from the real home (OpenCode's `auth.json`, Cursor's `~/.config/cursor/auth.json`,
   Antigravity's `~/.gemini`). Run Node and `vp` by absolute path (nvm's `~` no longer resolves),
   pass the copied state with an absolute `--base-dir` or `--home-dir`, and set
   `neovimConfigDirectory` to an absolute path if the editor is under test: its default
   `~/.neovim` now names the scratch home.

Before starting, read `settings.json` back and refuse to start unless `providerInstances` holds
exactly the stubbed entries above.

### Measure history reads locally

Set `T3CODE_DEBUG_HISTORY_READS=1` in the **server process** environment and restart that server. For a managed service, put the line in `service.env` under its T3 home. Only the exact value `1` enables the probe. Unset it and restart to stop. Existing files remain on disk.

Each minute and on clean shutdown, the server appends one aggregate to `debug/history-reads.ndjson` next to the database, with up to three numbered backups at 4 MiB per file. The probe has no upload path. It keeps source thread IDs in memory for a batched read-only lookup. It writes no IDs, titles, search terms, commands, tool names or content.

- `requests` counts calls by route. `open` counts accepted client open signals and skips receipt replays and plain read marks. Windows, snapshots, history and work pages can load automatically.
- `groups` counts rows by route, item kind, source thread (root, fork or subagent), item age and thread inactivity. Both ages use last update time. Inherited rows count against their source. Tasks delegated from a linked environment count as subagents. If the thread changed after the first read in a group, inactivity is unknown.
- `outputs` counts command and tool rows with output present on detail requests, completed command subscriptions and exports. Completed command subscriptions include guest reads and count the text returned. Results can be clipped. Keep exports separate. Agent rows count after response limits, task result lookups count internal reads, and handoffs count selected rows before delivery.
- Check `droppedRows`, `lostIntervals`, missing time ranges and unknown groups before using a low count. The probe limits each batch to 4,096 distinct counter keys. It cannot see local cache hits, prove a person read an output, or establish that deletion is safe.

### Replay provider

`vp run dev` registers `Replay (dev)` ([dev-replay-agent.ts](../../apps/server/scripts/dev-replay-agent.ts)), a local ACP agent that streams recorded transcripts without calling a paid model. Add scenarios under `SCENARIOS` pointing at a generic ACP fixture (`registry_transcript.ndjson`) or a file in `apps/server/scripts/dev-replay`.

Subagents and background shells only exist on ACP v2. To see them, add another local ACP agent in Settings → Providers with command `node` and arguments `apps/server/scripts/dev-replay-agent.ts --acp-v2` (absolute path), then pick its `Subagents` or `Background shell` model.

### Reusable dev credential

Only use this on a hostname where you trust every service (browsers share cookies across ports on the same hostname). Generate one secret once and put it in the main checkout's gitignored `.env` (which `t3.json` links into worktrees):

```sh
openssl rand -hex 32
# Add to .env: T3CODE_DEV_AUTH_TOKEN=<value>
```

Restart `vp run dev --share` and open its printed pairing URL once per browser profile. Never commit or publish the token or startup URLs. Desktop and non-dev servers ignore it; see [environment auth](../internals/04_environment-auth.md#reusable-dev-credential).

## Checks

- `vp run check:changed` — CI's fast checks for your branch (format, lint, knip, i18n catalogs, lint and type check of the affected packages, nearby tests, and React Compiler coverage).
- Focused iteration: `vp test run <files>`, `vp run check <paths>`, `vp run knip:check`, `vp run lint:mobile`.
- `apps/web` uses real Chromium (`*.browser.test.{ts,tsx}`) for DOM/React tests (no jsdom) and Node for `*.test.ts`.
- `vp run check` is the one static check: format, lint, type errors and the Effect rules in Oxlint's type-aware pass, plus `astro check` for `apps/marketing`. Pass paths to check part of the workspace. It runs `effect-tsgo vp check`, the Effect build of Oxlint; stock `vp lint` and `vp check` reject the config's `effecttsgo` plugin. On Windows, open the workspace through WSL for VS Code's `.vscode/tsdk/tsgo`.

## Desktop artifacts

Unsigned local builds write to `release/`:

```sh
vp run dist:desktop:dmg
vp run dist:desktop:linux
vp run dist:desktop:win
# Linux ARM64: vp run dist:desktop:artifact --platform linux --target AppImage --arch arm64
```

Run `vp run dist:desktop:artifact --help` for `--arch`, `--signed`, and `--keep-stage`.

### Linux AppImage prerequisites

Build on Linux (the browser-secret helper links against `libsecret`). Install Rust stable (`rustup`), C/C++ build tools, `libsecret` dev headers, `pkg-config`, ImageMagick, and Electron runtime libs (`gtk3`, `nss`, `alsa`, `gbm`):

```sh
# Ubuntu 24.04 / Debian 13 (on 22.04/Debian 12 use libgtk-3-0 and libasound2)
sudo apt-get install build-essential libsecret-1-dev pkg-config imagemagick libgtk-3-0t64 libnss3 libasound2t64 libgbm1

# Fedora
sudo dnf install gcc gcc-c++ make libsecret-devel pkgconf-pkg-config ImageMagick gtk3 nss alsa-lib mesa-libgbm

# Arch
sudo pacman -S base-devel libsecret pkgconf imagemagick gtk3 nss alsa-lib mesa
```

For a local build targeting glibc 2.44, set `T3CODE_GLIBC_BUILD_CEILING=2.44`. The default is 2.39.

### macOS DMG prerequisites

Install Xcode Command Line Tools (`xcode-select --install`) and Rust. For cross-arch/universal builds:

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
```

### Windows installer prerequisites

Install Rust, Python 3, and Visual Studio Build Tools (**Desktop development with C++**, Windows SDK, MSVC build tools, Spectre-mitigated libraries), then add the Rust target:

```powershell
rustup target add x86_64-pc-windows-msvc   # or aarch64-pc-windows-msvc
```

WSL support also requires passing the Linux CLI archive via `--wsl-runtime`; see [release runbook](./03_release.md#windows-payload-topology-and-update-validation). For signing and macOS passkeys, see [release](./03_release.md) and [Connect setup](./02_connect-setup.md#desktop-passkeys).
