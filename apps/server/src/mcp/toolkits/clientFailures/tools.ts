import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CLIENT_FAILURE_LIMITS,
  ClientFailureKind,
  ClientFailureLogError,
  ClientFailuresListResult,
} from "@t3tools/contracts/clientFailures";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ClientFailureLog from "../../../clientFailures/ClientFailureLog.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const CLIENT_FAILURES_DEFAULT_SINCE_MINUTES = 60;

export const ClientFailuresToolkit = Toolkit.make(
  Tool.make("t3_client_failures", {
    description:
      "Lists failures the user's Mesura Code clients recorded: images or files that showed as unavailable, failed connections, session errors and failed queries, with the exact reason and the client that saw it. Call it before you explain why the user cannot see an image, a file or another part of the app; do not infer the cause from the path. Newest first.",
    parameters: Schema.Struct({
      threadId: Schema.optional(
        ThreadId.annotate({ description: "Thread the failure belongs to. Omit for this thread." }),
      ),
      allThreads: Schema.optional(
        Schema.Boolean.annotate({
          description:
            "True lists every thread's failures plus the connection and session failures that belong to no thread. Ignored when threadId is given.",
        }),
      ),
      kind: Schema.optional(ClientFailureKind),
      sinceMinutes: Schema.optional(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 * 24 * 60 })).annotate({
          description: `How far back to look. Defaults to ${CLIENT_FAILURES_DEFAULT_SINCE_MINUTES}.`,
        }),
      ),
      limit: Schema.optional(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: CLIENT_FAILURE_LIMITS.listMax })),
      ),
    }),
    success: ClientFailuresListResult,
    // `OrchestratorMcpFailure` is the access gate's refusal (`McpToolAccess`).
    failure: Schema.Union([ClientFailureLogError, OrchestratorMcpFailure]),
    dependencies: [McpInvocationContext.McpInvocationContext, ClientFailureLog.ClientFailureLog],
  })
    .annotate(Tool.Title, "Client failures")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false)
    // Diagnostics need `diagnostics:read` over RPC; an outside client holds only its own grant.
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
