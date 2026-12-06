import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ClientFailureLog from "../../../clientFailures/ClientFailureLog.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { CLIENT_FAILURES_DEFAULT_SINCE_MINUTES, ClientFailuresToolkit } from "./tools.ts";

const make = Effect.gen(function* () {
  const log = yield* ClientFailureLog.ClientFailureLog;

  return {
    // Thread agents only: the log holds paths and session labels that an outside client's
    // `orchestration:read` grant does not cover. Without threadId or allThreads, the caller's thread.
    t3_client_failures: McpToolAccess.readsAsCaller((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const threadId =
          input.threadId ?? (input.allThreads === true ? undefined : scope.thread?.threadId);
        const sinceMinutes = input.sinceMinutes ?? CLIENT_FAILURES_DEFAULT_SINCE_MINUTES;
        const now = yield* DateTime.now;
        const records = yield* log.list({
          ...(threadId === undefined ? {} : { threadId }),
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          since: DateTime.formatIso(DateTime.subtract(now, { minutes: sinceMinutes })),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        });
        return { records };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof ClientFailuresToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(ClientFailuresToolkit, make);
