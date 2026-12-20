# Glossary

Shared vocabulary across T3 Code. Architecture and lifecycle constraints belong in the
[architecture](./01_architecture.md).

## Workspace and conversation

| Term           | Meaning                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------- |
| Environment    | One running server and the machine, credentials, workspace access, and state it owns.             |
| Client         | A web, desktop, or mobile UI connected to an environment. The desktop app can also host a server. |
| Project        | An environment-local workspace record rooted at a directory.                                      |
| Workspace root | The project's base filesystem directory on the environment.                                       |
| Worktree       | A separate Git checkout a thread can use instead of the project's main checkout.                  |
| Thread         | The durable conversation and work history for a project. Survives provider process exits.         |
| Turn           | One user-to-agent cycle (a run). Provider work can end before checkpoint and diff work settles.   |
| T3 home        | The base data directory. Runtime state normally lives under its `userdata` directory.             |

## Orchestration

| Term                    | Meaning                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| Command                 | A request to change domain state. Accepting it means intent committed, not that side effects finished.    |
| Event                   | A persisted fact produced by a command.                                                                   |
| Orchestrator            | The service that serializes commands and decides their events from current state, without I/O.            |
| Projection / read model | A persisted view of current state, committed in the same transaction as the events that change it.        |
| Command receipt         | A durable record of a command's result, used to make retries idempotent.                                  |
| Outbox effect           | Side-effect intent committed with the events, such as starting a provider turn or capturing a checkpoint. |
| Effect worker           | The worker that runs outbox effects after commit and feeds their results back as commands.                |
| Restart continuation    | A new turn that resumes interrupted work in the same thread after a server restart.                       |

## Providers and checkpoints

| Term              | Meaning                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| Provider          | The agent runtime T3 Code controls, such as Codex or Claude Code.                                            |
| Driver            | The integration for a provider kind.                                                                         |
| Provider instance | One configured provider, with its own settings and lifecycle. Multiple instances can use the same driver.    |
| Adapter           | The boundary translating a provider's native protocol into T3 Code operations and events.                    |
| Session           | The provider runtime attached to a thread. A session can be stopped and resumed without deleting the thread. |
| Runtime mode      | The thread's permission policy. See [permission modes](../user/permission-modes.md).                         |
| Interaction mode  | How the agent approaches the task, such as planning. Separate from permission policy.                        |
| Checkpoint        | A saved workspace state used for diffs and restore, stored as a hidden Git ref.                              |

## Mesura Code terms

Vocabulary this fork adds. Each fork-owned doc linked here holds the constraints.

| Term                    | Meaning                                                                                                                                                                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The home                | This fork's base data directory, `~/.mesura-code`. Upstream's T3 home is `~/.t3`, which belongs to the installed T3 Code. `T3CODE_HOME` overrides both.                                                                                                |
| Project file watch      | A server watch on the one file a client has open. It watches the file's directory, because a replace-by-rename leaves a watch on the old inode. See `apps/server/src/workspace/WorkspaceFileWatcher.ts`.                                               |
| Dictation job           | One server transcription of one uploaded recording, kept in server memory and streamed to every client of the environment. See [dictation](./dictation.md).                                                                                            |
| Dictation marker        | The pending-transcription link (`t3-context://v1/dictation/<jobId>`) put into a draft at the caret when a recording stops. The job with that id replaces it with the transcript. Code also calls it a dictation slot.                                  |
| Armed draft             | A draft that sends itself once no dictation marker remains in its text. Send mode and a Send press with a pending marker both arm it.                                                                                                                  |
| File tree               | The Symmetria File Manager's tree in the right panel's files surface. It replaced T3 Code's `FileBrowserPanel` (ADR-005). See [file tree](./file-tree.md).                                                                                             |
| File manager            | The whole Symmetria File Manager, opened over the window at the thread's project. Its UI runs in the client and its privileged half in the server. See [file manager](./file-manager.md).                                                              |
| File manager session    | One mounted file manager's connection to the server registry, opened by its event stream and released with all its watches when the stream ends. See [file manager](./file-manager.md).                                                                |
| Preview token           | An unguessable grant for one path, so the browser can load a file manager preview as a same-origin URL. See [file manager](./file-manager.md).                                                                                                         |
| Vendor                  | `vendor/symmetria-file-manager`, the file manager's repository as a git subtree. See [the vendor runbook](../operations/vendor-symmetria-file-manager.md).                                                                                             |
| Pane                    | One of the four regions that can hold keyboard focus: sidebar, chat column, right panel, terminal drawer. A view position, never persisted and not a project. Derived from browser focus. See [pane focus](./pane-focus.md).                           |
| Pane chord              | `Ctrl+H`/`Ctrl+L` move focus across sidebar, chat and right panel; `Ctrl+J`/`Ctrl+K` move into the terminal drawer and back. Claimed on the window in the capture phase, so they mean the same thing in an editor or terminal.                         |
| Editor session          | One headless Neovim the server runs for a thread, so the developer's own configuration edits the file while Monaco stays on screen. It belongs to a thread, not a file, and is not event-sourced. See [editor session](./editor-session.md).           |
| Host plugin             | The Lua the server prepends to Neovim's runtimepath. It turns the gutter and highlighting off and routes `:w` to the host, which keeps grid column N equal to buffer column N. See [editor session](./editor-session.md).                              |
| Virtual cell            | A cell on Neovim's grid whose character differs from the buffer's at that column: something drawn over the text, such as flash labels or inline diagnostics. See [editor session](./editor-session.md).                                                |
| Modal editing           | The client setting `modalEditing` that turns editor delegation on. Without Neovim, the file panel falls back to plain Monaco and says what is missing. See [the file panel](../user/file-panel.md).                                                    |
| Stable update cut       | The admission-closed boundary where a host stops accepting new executions, checks active blockers, and records prior process identities before restarting into a prepared build. See `apps/server/src/stableUpdates/`.                                 |
| Stable update inventory | The durable per-environment, per-update record of active threads and turns that the server reconciles and explains across a stable update. See `apps/server/src/stableUpdates/inventory.ts`.                                                           |
| Verified recovery       | Post-cut startup verification that confirms prior process exit by identity and owner and tracks each inventory turn through provider activity or terminal outcome rather than mere outbox enqueueing. See `apps/server/src/stableUpdates/recovery.ts`. |
