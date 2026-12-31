# Client failures

Mesura keeps a record of what a client failed to show, on the machine that owns what failed. This page is the fork's own; upstream T3 Code has no equivalent.

## Why a separate log

Client traces already reach the server (`server.trace.ndjson`), but they do not answer "why was this image unavailable":

- The trace file rotates within hours, so a failure the user mentions the next morning is gone.
- Some failures never make a request. The file-access gate (`resolveFilesystemReadAccess`) blocks every host file of an environment when its session state fails, so the server sees nothing. Only the client knows.

Without the record, an agent shown "Image unavailable" guesses the cause from the path. That guess was wrong in the incident that started this work.

## Reason model

A report has a `kind` (what failed) and a `reasonCode` (why), plus the message the client showed. The contract is `packages/contracts/src/clientFailures.ts`.

- `asset-url` and `file-access`: the asset URL request failed or the gate blocked it. The code is the error `_tag` (`AssetWorkspaceAssetNotFoundError`), or `file-access` / `missing-file-access` for the gate, with the connection phase in `detail` because a session error and a disconnected environment block with the same text.
- `media-load`: the URL was issued but the image, video or audio element failed. The client probes that URL once per failed source (HEAD, then a one-byte GET, under one deadline) and reports `http-<status>` with `detail.httpStatus`, or `media-load-failed` when the probe gets no status. `detail.observedAt` is when the element failed, not when the probe answered. The signed URL itself is not reported.
- `session`, `connection`, `query`: the session state failed, a connection attempt failed, or an environment query failed. `session-unresolved` marks a session that stays without a value while the transport is connected, which was the 2026-12-06 suspect. Past that deadline, media waiting on the file-access gate show the reason instead of loading forever.
- `dictation`: the client refused a recording's live text, so the job falls back to the upload. `detail` holds the measured gaps when the recording got that far; [dictation.md](dictation.md) has the rule. Each recording is its own row.

The codes come from `packages/client-runtime/src/clientFailures/reasons.ts`, so the log groups failures the same way the client branches on them. The chat shows the same code: `MediaUnavailableReason` maps it to a short reason, and tapping the reason reveals the code, the environment and the time, so a screenshot can be matched to a log row.

Retry asks for the session state and a fresh asset URL. For a gate failure (`file-access`, `session-unresolved`) it asks for the session only: minting a host-file URL while the gate blocks would bypass it, and the gated read mints the URL itself once the session grants file access. `missing-file-access` has no Retry, because only a new pairing link grants the scope.

## Routing and aggregation

A report goes to the environment that owns the failing resource, not to the primary: the asset's host is where the agent that wrote the image runs. When that environment cannot be reached (often the very failure being reported), the batch goes to the primary environment instead, keeping each report's `environmentId`. Sends are never themselves reported.

The client aggregates repeats in a window and sends a `count`, so a broken environment with a hundred images produces one row per reason rather than a hundred. Constants are in `packages/client-runtime/src/clientFailures/reporter.ts`.

## Retention

The server keeps 7 days or 5000 rows, whichever is smaller (`apps/server/src/clientFailures/ClientFailureLog.ts`). A week covers "it broke over the weekend"; the row cap bounds a client stuck in a failure loop.

## Reading failures

Agents call the MCP tool `t3_client_failures`, which defaults to the calling thread and the last hour. Its description tells the agent to call it before explaining why the user cannot see something.

## Agent images after a restart

A provider can put screenshots in a temporary directory that disappears at reboot. The server copies images from committed replies and successful image reads outside the thread's effect lane. A slow copy there would delay the next turn.

The client asks for a thread and path, so a live file takes precedence. Only a missing source can use the latest saved copy for that path. This cannot select a historical version per message, restore bytes lost before capture, or grant guests access to the copy.
