---
name: test-t3-app
description: Launch, retain, and test the Mesura Code web app in isolated development environments, including a paired headless browser for desktop and phone checks, first-try browser authentication with one-time pairing URLs, pairing-token recovery, worktree-safe state directories, cross-turn dev server lifecycle, and direct SQLite inspection or fixture seeding. Use when an agent needs to run T3 locally, screenshot or drive its UI headless, iteratively test UI behavior with a human, recover from an expired or consumed pairing token, isolate dev state, or prepare test data in state.sqlite.
---

# Test T3 web and desktop

Use this skill for the web client, including the phone-sized checks this fork relies on in place of native mobile clients (removed, see `docs/mesura/adr-008-remove-native-mobile.md`).

## Start the app

1. Run commands from the repository root.
2. Choose a base directory that belongs only to the current worktree or test:
   - Use the repository's ignored `.t3` directory for reusable worktree-local state.
   - Use `mktemp -d /tmp/t3code-test.XXXXXX` for disposable state and retain the printed absolute path.
3. Choose the arguments for `vp run dev`: add `--share` when the user needs to open it from another tailnet device. In a linked worktree it defaults to that worktree's gitignored `.t3`; add `--home-dir <base-dir>` only when the test needs a different isolated directory.
4. Start it once, so it outlives your turn: under the host's workload runner, never `&` or `nohup`. On vigilia hosts that is `mesura-agent-service <name> --memory 4G -- vp run dev <arguments>`; `--memory 2G` is enough for an empty base directory, and a copied database needs the 4G. Read the selected server port, web port, base directory, and pairing URL from its output (`journalctl --user -u mesura-workload-<name>`).

Test with meaningful project and thread data. Read
[references/sqlite-fixtures.md](references/sqlite-fixtures.md) only when
inspecting or seeding SQLite. Stop the test server before direct fixture writes.

## Share over the tailnet

1. Run `vp run dev --share` and wait for the `pairingUrl:` line in its output.
2. Give that full URL to the user, for a browser that is not paired yet. Never open it yourself: that consumes its one-time token.

On vigilia-home `--share` fails with `permission denied`, because a `tailscale serve` without root gets `401 Unauthorized`. Publish the web port yourself instead:

1. `sudo tailscale serve --bg --https=<webPort> http://localhost:<webPort>`. Use `localhost`, because Vite binds `::1`. Never use port 443.
2. Mint a token as in [Recover a consumed or expired pairing token](#recover-a-consumed-or-expired-pairing-token), which also covers `--base-dir` and token scopes. The command prints a localhost URL. The token is not bound to an origin, so hand over `https://<tailnet name>:<webPort>/pair#token=<token>`.
3. When you stop the server, run `sudo tailscale serve --https=<webPort> off`.

A browser that holds the reusable dev cookie can use the bare origin.

## Drive agent turns for free

Do not spend a paid model to see a turn render. `vp run dev` registers the
`Replay (dev)` provider, which replays recorded turns with simulated streaming
through the real adapter and orchestration. Its models are scenarios:
`showcase` covers thinking, a plan, tool calls, an approval, and markdown.
Press `Ctrl+Alt+Shift+R` for a picker (GNOME takes that key for screen
recording), call `window.t3dev.replay("showcase")`
with `preview_evaluate`, or run
`node apps/server/src/bin.ts thread start --base-dir .t3 --provider devReplay --model showcase <project> "go"`.
When the test needs real provider behavior, use that provider's cheapest
model, such as Haiku for Claude or Luna for Codex.

## Use the Browser panel

Call `preview_status`. If no tab can be automated, call `preview_open`, including
when status reports `available: false` or `tabId: null`. Status can report
unavailable simply because no tab exists yet; opening a tab needs no user action.
Stop verification and explain the blocker only if the tools are absent or
`preview_open` reports unavailable or fails.

Navigate to the complete startup pairing URL once with
`preview_navigate`, then use `preview_snapshot` and T3's interaction tools.
If the token was consumed or expired, run `node apps/server/src/bin.ts pair`
for a fresh one. Keep using the same tab.

## Verify and retain

Exercise the affected flow and capture the state that proves it works. Actually
look at the rendered result and think as a user using the feature—check layout,
visual hierarchy, alignment, and end-to-end flow—and iterate on anything that
feels awkward or unfinished until you are satisfied before handing back. Keep
the server, state, and panel available while the user inspects or iterates.
An assistant turn ending is not teardown. Stop only processes you started,
using retained terminal sessions or captured PIDs.

### Verify a shared environment before human handoff

When another person will use the printed pairing URL, first open the shared origin without the pairing path or fragment in the controlled browser and confirm the Mesura Code app loads. This browser navigation is required even when curl succeeds because browsers block some otherwise reachable ports before making a network request.

Do not open the other person's complete pairing URL during this reachability check; doing so consumes its one-time token. If the agent also needs an authenticated browser, create and consume a separate pairing token, then leave a fresh token for the other person.

## Preserve the environment while iterating

Treat the overall testing or implementation loop—not an assistant turn or one verification pass—as the environment lifecycle boundary.

- Keep the dev process, base directory, selected ports, the harness's browser profile, registered projects, and seeded fixtures alive while the user may inspect the result or request follow-up changes. The profile keeps the pairing; a browser process does not need to stay open between probes.
- Do not stop the server merely because one verification pass completed or because you are yielding a response to the user.
- Before starting another environment, check whether the existing process and browser tab still serve the task. Reuse them when healthy instead of discarding useful state.
- On a later turn, verify that the existing process is alive and reuse its printed ports and base directory. If it exited, restart with the same base directory; create a new pairing token only when the browser session is no longer valid.
- Tell the user when a test environment remains available, including its non-secret web URL when useful. Include a pairing token only when the user still needs to pair (see below).

## Authenticate the browser on the first navigation

This is the manual path. The harness below mints its own standard-scope token instead. A probe of admin-only controls (Settings → Connections) needs the startup URL's admin scopes, which the harness cannot get: authenticate that browser by this path with the unused startup URL, then restart the server so a fresh startup URL remains for the human.

1. Wait for the server log that says authentication is required and includes a URL ending in `/pair#token=...`.
2. Use the controlled in-app browser or browser-automation surface available to the agent. Do not use a system-browser launch command during automated testing.
3. Open that complete URL exactly once as the controlled browser's first navigation. Preserve the fragment and token verbatim.
4. Wait for the pairing exchange and redirect to finish before navigating elsewhere.
5. Continue in the same browser context so its stored bearer session remains available.

Keep pairing URLs out of screenshots, committed files, and durable logs. When the user asked for a shared environment, the deliverable IS the full pairing URL — paste it in your reply, token and all; a bare origin is useless to them. A pairing token is short-lived and single-use; opening the URL in another browser or opening it twice can consume it, so never open a URL you handed to the user.

## Drive the app in a headless browser

Use the repository's harness instead of writing a Playwright script from scratch. It resolves a Chromium headless shell, mints its own pairing token against this worktree's `.t3`, pairs once into `.t3/browser-profile` (it survives reboots), and opens the app at desktop size or as a Pixel 7. `--theme` (default dark) sets the browser's color-scheme preference; an appearance saved in the app's Settings overrides it, so check the rendered theme before you judge a visual.

- Screenshot: `node scripts/mesura-browser.ts shot <route> <file.png> [--device phone] [--theme light] [--selector <css>]`. Prefer `--selector`: a crop costs a fraction of a full-page PNG in context.
- Interactions: in your script, `import { openMesuraPage } from "<repo>/scripts/lib/mesura-browser.ts"`, then `const { page, close } = await openMesuraPage({ route, device })` and `await close()` in a `finally`. One process may hold the profile at a time, so close it before the next probe.
- A server started with `--home-dir` needs the same directory: `--base-dir <dir>` (`baseDir`). After the origin changes, a new port or `--share`, pass `--origin <url>` (`origin`); the origin alone does not choose which server's home mints the token.
- Open a thread by its route (`/<environmentId>/<threadId>`), not by its position in the sidebar: list order drifts.

Traps that produced false verdicts before:

- **Keyboard criteria:** only the entry point may be focused with `locator.focus()`. Every later move must be a real key press, or the probe skips the route it claims to test.
- **Shifted symbols:** `page.keyboard.press("Shift+/")` sends key `/` with `shiftKey`, which no keyboard produces. Press the glyph: `press("?")`.
- **Pixels over styles:** assert visual changes on a screenshot, in the dark theme. A computed-style check once passed a focus ring that Chromium drew in system blue.
- **Shadow roots:** the Tree diff panel's rows are inside a shadow root, so `innerText` misses them. Use role locators (`getByRole("treeitem")`), which pierce it.

## Recover a consumed or expired pairing token

Run `node apps/server/src/bin.ts pair` from the repository root. It discovers the running dev server (worktree `.t3` first, same precedence as the dev runner) and prints a fresh `Pairing URL` against the server's current web origin, including a `--share` tailnet origin. Pass `--base-dir <base-dir>` only when the server was started with `--home-dir`, using the identical path.

Tokens from `pair` carry standard client scopes. The startup pairing URL carries admin scopes; if the user needs Settings → Connections management (`access:write`), restart the server and hand over the new startup URL instead.

## Inspect or seed SQLite state

Read [references/sqlite-fixtures.md](references/sqlite-fixtures.md) before changing the database.

- Use `node apps/server/scripts/t3-sqlite-state.ts query` for schema discovery and read-only checks.
- Stop the dev server before using `node apps/server/scripts/t3-sqlite-state.ts exec`, then restart it with the same base directory.
- Seed projection tables only for disposable UI fixtures. Use application commands and APIs when testing business behavior or projection correctness.
- Use the auth CLI, not direct `auth_*` table edits, for pairing and sessions.

The helper refuses to write to the shared `~/.t3` directory by default and creates a database backup before each mutation.

## Tear down only when the testing loop is finished

Tear down when the user explicitly asks, confirms the iteration is finished, or the overall task is genuinely complete with no pending human review. Do not infer completion from the end of an assistant turn.

When teardown is appropriate:

1. Stop the dev process: `systemctl --user stop mesura-workload-<name>` for a workload, its terminal interrupt otherwise. Remove a `tailscale serve` mapping you added, by its HTTPS port.
2. Preserve the isolated base directory when it contains useful reproduction evidence or state for a likely follow-up.
3. Otherwise remove only a path created for this test after resolving and verifying the exact target.

If completion is uncertain, keep the environment alive and mention that it is retained for further iteration. A fresh isolated base directory remains the safest reset when authentication, migrations, or fixture state becomes ambiguous.

## Troubleshoot predictably

- If the browser shows an unauthenticated pairing screen, issue a new token instead of retrying the consumed URL.
- If the pairing URL is no longer visible, create a replacement token with both `--dev-url` and `--base-url`.
- If the replacement token is rejected, verify that the CLI and server use the identical absolute base directory and web URL.
- If the UI shows unexpected data, verify that every command uses the identical explicit base directory before editing anything.
- If ports move because another instance is running, trust the current dev-runner output rather than assuming ports `13773` and `5733`.
