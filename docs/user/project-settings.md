# Settings and project overrides

T3 Code separates **device preferences** (saved locally per browser/device, like Appearance and Confirmations) from **server settings** (stored on each environment, like Threads, Worktrees, and Source control).

## Scope and inheritance

Use the **"Applying settings for …"** selector at the top of Settings (web/desktop) or the header filter (mobile) to choose which **environment(s)** and **project** you are editing:

- **All environments**: Bulk-edits every currently connected environment (offline environments keep their values). Controls show **Mixed** where environments disagree. A model is saved only on the environments that have it.
- **Project scope**: Creates a project override for that setting without changing environment defaults. Settings that cannot be overridden appear read-only.
- **Inheritance order**: `Project override` → `Environment setting` → `t3.json` in the repo → `Built-in default`. Leave a setting on **Inherit** to defer to the next tier.
- Click the **layers icon** beside a server setting to inspect its inheritance chain, jump to overriding projects, or **Reset all** back to the environment default.
- Where environments disagree, the same menu groups them by value. **Apply to all** copies a group's value to every other connected environment.
- **Per-project providers**: With a project selected in **Settings → Providers**, toggling a provider enables or disables it for that project only (in either direction). Running turns finish; no new turns start on a disabled provider.

## Pin and archive projects

- **Pin**: Pinned projects sort first in project pickers, the command palette, the sidebar filter, and mobile (`mod+shift+p` on a highlighted row, or **Settings → Projects**).
- **Archive**: Archive finished projects in **Settings → Projects** (mobile: **Settings → Projects → Organize**). Archived projects leave pickers while keeping their threads, settings, and files; unarchive anytime from Settings.
- Pinning or archiving a project that exists on multiple machines requires all of those machines to be connected.

## Project icons and multi-repo projects

- **Icons**: In **Settings → Projects**, set an icon, emoji, monogram, or image (applies across checkouts). Without one, a two-character monogram (or single CJK character) is generated from the project name. Mesura Code adds commands and an agent tool for project images; see [Project icons](#project-icons).
- **Multiple repositories**: See [Projects with several repositories](./multi-repo-projects.md).

## Worktree settings

Configure worktrees in **Settings → Worktrees** (environment default or project override):

- **Projects inside another repository**: A project folder that sits inside a repository without being committed to it can't start a worktree; T3 Code names that repository's root instead of checking out the whole parent tree. Add the repository root as the project, or run `git init` in the folder and create an initial commit.

- **Branch naming**: Choose a static prefix (default `mesura/` in Mesura Code), model-selected semantic prefix (`feat/`, `fix/`), or custom instructions. With a static prefix, a thread or task that already has a title gets its branch name from that title. Falls back to the temporary branch name if generation fails or collides.
- **Submodules** (under Advanced): Defaults to recursive checkout; set to **Top level only** or **Skip** (or `"worktreeSubmodules"` in `t3.json`) for repos with heavy nested submodules.
- **Sparse checkout**: Set `"worktreeSparsePatternsPath"` in `t3.json` to a repo-relative file of Git sparse-checkout patterns (non-cone syntax; requires Git 2.35+; enables `extensions.worktreeConfig`). Set Submodules to **Skip** if you don't want submodules initialized under excluded paths.
- **Worktree location** (per machine): Set an absolute path (e.g. `D:\worktrees` or `~/worktrees`) to store new worktrees elsewhere. Existing worktrees stay where they are; cleanup covers both folders.
- **Fast worktree checkout (macOS beta)**: Enable **Settings → Labs → Fast worktree checkout** (Git 2.42+) to clone new worktrees via APFS copy-on-write from a local cache. Falls back to normal checkout for cross-drive paths, sparse checkouts, or Git LFS/filter repos.

### Storage cleanup

Enable automatic cleanup in **Settings → Worktrees → Cleanup** (off by default; runs on startup, on change, and hourly). Projects can set **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.

- **Triggers**: Inactive days, days after settlement (`0` = next cleanup), merged PRs (including GitHub squash/rebase merges into the default branch), or settled/archived threads with no commits beyond the default branch.
- **Safety**: Active sessions and shared worktrees are never removed. **Keep worktrees with local changes** defaults to **Uncommitted changes** (protects tracked edits and untracked files; removes ignored files like `.env`/build output). Choose **Any local files** (also protects ignored files except `node_modules`) or **Edited tracked files** (protects tracked edits only).
- **Delete with deleted threads**: Enable **Delete worktrees with deleted threads** to automatically clean up safe worktrees once their last thread is deleted.
- **Scratch folders**: Inactive and settled rules also apply to [no-project scratch folders](./thread-sidebar.md#start-without-a-project) (skipped if they contain a Git repo or enabled scheduled task). Because scratch files aren't in Git, deleted files cannot be recovered.
- **Manual run**: Click **Delete now** in **Settings → Maintenance → Cleanup** to run rules immediately and inspect what was removed, kept, or orphaned (untracked folders are listed but never auto-deleted).
- **Captures and logs**: Browser captures and rotated logs have separate machine-wide retention periods.

## Keep the default branch current

Enable **Settings → Source control & issues → Automatically pull** to fast-forward clean default-branch checkouts from their configured upstream. Skips checkouts with local changes, untracked files, local commits, other branches, or no upstream.

## Scheduled tasks and webhooks

Create and manage scheduled tasks in **Settings → Scheduled tasks** (web, desktop, and mobile).

- **Schedules**: Recurring fixed-time schedules use the target environment's time zone. **Once** uses your local time zone (runs on reconnect if offline).
- **Destination**: Choose **New thread each run**, **One thread (continue conversation)**, or **One thread (fresh session each run)**. Deleting a target thread deletes tasks bound to it; archiving a target thread causes runs to fail (settle it instead).
- **Delivery** applies when runs continue a conversation in one thread. **Queue** waits for the current turn to finish. This is the default. Choose **Steer or start** to reach an agent that stays in one long turn. It sends the prompt to the active turn if the agent can accept it without interrupting work. It queues the prompt during approvals, questions, compaction, or a queue pause. Both modes start a turn if the thread is idle. Web and desktop show **Queued** while the prompt waits.
- **Quiet runs**: A successful run with no reply (for example, a check that found nothing) moves its thread to Settled without a completion alert, even if the thread was active. The thread stays if, for example, it is pinned, snoozed, has auto-settle turned off for that thread, watches a pull request, or waits on you or on work. If that changes later, the earlier check does not settle it. A reply, a failure, or a question works as usual.
- **Controls**: Edit, pause, resume, run now (except webhook tasks), or delete from the list.

### Webhook automations

Choose **On webhook** as a task's schedule to trigger runs from external services (e.g., GitHub PR or CI events). A public URL requires a [T3 Connect](./remote-access.md) tunnel; click **Rotate** to invalidate and replace the URL.

- **Prompt placeholders**: Insert `{{body.path}}`, `{{headers.name}}`, `{{query.name}}`, `{{body}}`, or `{{request}}`. Missing values render empty.
- **Untrusted input protection**: Placeholder values are wrapped in `<webhook-data-…>` tags, and `$`/`@`/leading `/` tokens are neutralized so untrusted payloads can't invoke skills or commands.
- **Signatures** (web/desktop setup): Enable **Require signature** to verify HMAC signatures (for GitHub, keep `x-hub-signature-256`, hex, and `sha256=` prefix with the same secret and `application/json`).
- **Filters**: Add conditions (using paths without braces, e.g. `headers.x-github-event` equals `pull_request`, or `body.action` is one of `opened, reopened`). All filters must match; non-matching requests are logged as **Filtered**.
- **Deduplication & coalescing**: Set a **Duplicate request key** (e.g. `{{headers.delivery-id}}`; ignores repeats for 7 days) or a **Coalesce key** with a 10–3600s window (default 120s; runs once with the latest payload when the window closes). Coalesced updates are rate-limited to 60/min (`HTTP 429`).
- **Offline delivery**: By default, offline environments return an error. Enable **Settings → Sharing & access → Hold webhooks while offline** to buffer T3 Connect webhooks for up to 24 hours, and optionally set **Skip requests older than** on the task.
- **Debugging**: Open **Deliveries** from a task's menu (web/desktop) to inspect recent payloads and rendered prompts.

## Portable repository defaults

Create `.mesura.json` at the repository root in your code editor. For example:

```json
{
  "version": 1,
  "iconPath": "assets/logo.svg",
  "defaultModelSelection": {
    "provider": "codex",
    "model": "gpt-6-astra",
    "options": [{ "id": "reasoningEffort", "value": "high" }]
  },
  "defaultThreadEnvMode": "worktree"
}
```

Keep `version` set to `1`. The other fields are optional. Set `iconPath` to an existing
image inside the checkout, relative to its root. Use forward slashes, not an absolute path.
Set `defaultThreadEnvMode` to `"worktree"` for a new Git worktree or `"local"` for the current checkout.

Use a provider kind, such as `codex`, and a model available on each environment where you use
the project. Mesura Code resolves the model through that environment's enabled default provider
instance and keeps only supported options. If the model is unavailable there, it uses an available
fallback. If no usable model exists, select or configure a provider before starting work.

Commit `.mesura.json` and the referenced image to carry these defaults with the repository.
They apply on machines and checkouts that contain the file. Each environment still needs its own
provider setup. Mesura Code reads the file. It does not create, edit, commit, or synchronize it.

Save changes in your code editor, then start a new thread from that checkout. Existing threads
keep their selections. Choosing a model in one thread does not change `.mesura.json` or set the
repository default.

New-thread defaults resolve each field in this order:

1. An explicit choice in the draft.
2. The field in `.mesura.json`.
3. The machine-local project default.
4. The field in `t3.json`, where supported, such as `defaultThreadEnvMode`.
5. The environment default, then the built-in default.

The model and workspace controls in **Settings** still save machine-local values on the selected
environments. They do not edit `.mesura.json` or show its values. A valid file field takes priority.
Omitting a field preserves its fallback. Keep scripts in `t3.json`; they continue to work alongside
`.mesura.json`. A missing or invalid `.mesura.json` uses the existing defaults and icon detection.
An invalid value in any field makes Mesura Code ignore the whole file, including its other valid fields.

## Project icons

Select the project and open Project to choose an icon, emoji, monogram, or image for the project group.
To choose a project image directly, open the command palette and run **Update project icon…**.
Choose the project, search its image files, and select a file. This saves the choice for the project group.
Use **Find project icon with agent…** to search one developed project for an existing image.
Use **Find missing project icons with agent…** to search projects without icons on one selected environment.
The search uses the shared quick-model default. Both commands inspect local files first and show
a preview before the agent runs. Projects with icons or no candidate images are skipped.
Searches run only when you start them. Adding a project, starting a thread, restarting the server, or resetting an icon does not start the agent. A batch can stop after its
current project. Run the command again to retry a search that found no match.

For images, each checkout uses the first available file: `iconPath` in `.mesura.json`, the saved image,
`iconPath` in `t3.json`, then automatic detection. Thus, a valid repository image overrides an image
chosen in Settings. After you save an image, the confirmation says when a repository image still
displays instead. Use **Reset to default** beside Project icon to clear the saved choice and use
repository images or detection. Reset never starts an agent search. A search never replaces an icon
that already displays, so a search after a reset runs only when no repository image or detected
favicon displays either. To show a different image while a repository image displays, change
`iconPath` in `.mesura.json`.

Choosing or resetting an image does not need an agent. If a project moves to another folder
or is removed while you choose an image, the save fails instead of applying a path chosen for the
old folder. When the checkouts of a project group show different icons after a save, the
confirmation names each environment with the icon it shows.

You can also ask the agent in a thread to set the icon of that thread's project. Give it a path to
an image in the project or the thread's worktree, or attach the image to a message in the same
thread. Images from a worktree or an attachment are copied into the project's
`.mesura/project-icons` folder; Mesura Code does not commit that copy. The agent can only change the
project its thread belongs to, and cannot use images attached to other threads. It reports which
icon actually displays. Codex, Claude, Cursor, Grok and Antigravity threads receive this tool when
their session starts. OpenCode threads receive it when Mesura Code starts the OpenCode server. A
thread on an external OpenCode server you configured does not receive it; set the icon from the
command palette or Settings instead.

On web and desktop, an explicit icon, emoji, or monogram choice takes priority over these images.

Choose **Monogram** in the icon picker to set one or two letters or numbers and a color.

When no image is found, web and desktop show a two-character monogram with a color
from the icon palette, derived from the saved project name. For example, `Nebula` becomes `NA`,
`Silver Orchard` becomes `SO`, and `M7 Forge` becomes `M7`.
