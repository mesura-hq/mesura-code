# ADR-011 — One assistant: Kosmos Agent answers and dispatches

**Status:** Accepted on 2026-12-13.

## Decision

Kosmos Agent is the only assistant thread. It keeps its notes, its project and its model
preference, and it takes over what the General thread did: it resolves a destination thread
across all projects and queues the user's request there. The General thread, its RPC, its
sidebar button and its command are removed. `thread.openGeneral` is renamed to
`thread.openKosmos` in `RENAMED_KEYBINDING_COMMANDS`, so a saved chord opens Kosmos Agent. A
thread the General assistant left behind is an ordinary thread.

Two rules changed with the merge, both decided by the developer:

- Kosmos Agent sends a clear request at once. The old Kosmos Agent sent only on an explicit
  request, which made a dictated "tell the payments thread to…" a two-step exchange.
- When no existing thread fits, Kosmos Agent starts one in the project that fits best. It asks
  only when several existing threads fit equally.

## A thread Kosmos Agent starts takes its project's defaults

`t3_thread_launch` gives a thread launched by another thread the caller's model, and keeps it in
the project checkout. Kosmos Agent prefers Codex Sol and runs in the Kosmos project, so every
thread it started would run on Sol in the root checkout, whatever the project's settings say.
A Kosmos Agent caller is therefore treated like a caller outside a thread: the new thread takes
the project's default model, runtime mode and new-threads-in-a-worktree setting, as a thread
the user starts in the composer does. The caller's runtime mode stays the ceiling.

Two limits keep that safe:

- A project's saved options can pick an agent's own mode, which T3 cannot rank against a runtime
  mode. Below full access the new thread keeps only the options the provider's catalog shows not
  to be a mode (`projectDefaultWithinCallerMode`). An option the catalog does not list is dropped
  too, because the adapter can still apply it as a mode.
- A project with no usable default model does not refuse the launch: the new thread keeps Kosmos
  Agent's own model, unless the project disables that provider (`callerModelAllowedInProject`).

The launch reads the project's settings on the server, which does not resolve the portable model
of `.mesura.json` or the composer's automatic model. That gap is older than this change and also
applies to a caller outside a thread.

The alternative was to tell Kosmos Agent, in its instructions, to pass a model and a workspace
strategy on every launch. That needs the model to read each project's settings first, and one
missed call puts work in the wrong checkout.

## The phone entry is a launch page, not an assistant app

Android offers the long press of the side button only to an app that declares a
`VoiceInteractionService`. The WebAPK that Chrome builds for the installed web app declares URL
intent filters only, so the web app cannot take that role. A native shim that takes the role and
opens the web app was rejected for now: it brings back a native Android build
([ADR-008](adr-008-remove-native-mobile.md)), and Android clears the assistant role on every
reinstall of the shim. A home-screen widget has the same requirement: Chrome on Android gives an
installed web app no widget surface.

The entry is `/kosmos?dictate=1`, a route that opens Kosmos Agent and starts a dictation in its
composer, published as a `shortcuts` entry of the web manifest. The user pins the shortcut to
the home screen, or maps the side button's double press to the installed app.

The dictation start crosses a navigation, so the route leaves a one-shot request with the
dictation controller (`startDictationWhenComposerMounts`). The next thread composer to mount
spends it, whether or not it is Kosmos Agent's. The request also belongs to one visit: the launch
watches the history from before the navigation (`onLeavingPath`) and withdraws the request on the
first move off the thread, on a redirect, and for a thread shown in its own window. An abandoned
launch therefore cannot open the microphone on a later visit.

## Accepted upstream merge cost

Measured with `git log --oneline --since="3 months ago" upstream/main -- <path>` on 2026-12-13.
Every other file of the change is this fork's own.

| File                                                    | Upstream commits | Fork edit                            |
| ------------------------------------------------------- | ---------------: | ------------------------------------ |
| `apps/server/src/mcp/toolkits/project/handlers.ts`      |               69 | 2 imports, 1 constant, 5 expressions |
| `apps/server/src/mcp/toolkits/project/handlers.test.ts` |               59 | 1 import, 1 test in the middle       |
| `apps/server/src/mcp/toolkits/thread/tools.ts`          |               25 | 1 description string, already forked |
| `apps/web/public/manifest.webmanifest`                  |                2 | 1 appended `shortcuts` array         |

`project/handlers.ts` had no fork edit before this change. The three conditions sit in the block
that resolves the launch's model and workspace, which upstream edits often, so a sync can
conflict there. Resolve it by keeping upstream's block, then replacing its `caller === undefined`
tests and its `caller?.modelSelection` with the `inheritsCaller` forms, adding the
`callerModelAllowedInProject` fallback after the project default, and passing the launch's
`modelSelection` through `projectDefaultWithinCallerMode` again. The Kosmos Agent test in
`handlers.test.ts` fails when one of them is missing.
