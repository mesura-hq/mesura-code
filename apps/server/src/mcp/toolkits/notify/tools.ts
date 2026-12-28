import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { PushNotificationError } from "@t3tools/contracts/pushNotifications";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { ClientPresence } from "../../../push/ClientPresence.ts";
import { PushSubscriptions } from "../../../push/PushSubscriptions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const NOTIFY_TITLE_MAX_LENGTH = 120;
export const NOTIFY_BODY_MAX_LENGTH = 300;
export const NOTIFY_TAG_MAX_LENGTH = 80;

const NotifyTitle = Schema.String.check(
  Schema.isPattern(/\S/),
  Schema.isMinLength(1),
  Schema.isMaxCodePoints(NOTIFY_TITLE_MAX_LENGTH),
);
const NotifyBody = Schema.String.check(
  Schema.isPattern(/\S/),
  Schema.isMinLength(1),
  Schema.isMaxCodePoints(NOTIFY_BODY_MAX_LENGTH),
);
const NotifyTag = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9:_-]+$/),
  Schema.isMinLength(1),
  Schema.isMaxLength(NOTIFY_TAG_MAX_LENGTH),
);

export const NotifyOutcome = Schema.Literals([
  "delivered",
  "suppressed_active_client",
  "no_subscriptions",
  "failed",
]);
export type NotifyOutcome = typeof NotifyOutcome.Type;

export const NotifyTool = Tool.make("t3_notify", {
  description:
    "Send a Web Push notification to the user's subscribed phone or device, linking directly to this thread. Use only when the user genuinely needs an alert or urgent decision (for example, critical monitoring or security incidents, or an explicit user request). Never use it for routine turn completions or subagent handbacks. Never include secrets, tokens, credentials, or sensitive personal data in `title` or `body`, because push payloads transit push relays and appear on lock screens. Set `respectPresence: false` only for urgent background alerts that should buzz even while the user works in another client.",
  parameters: Schema.Struct({
    body: NotifyBody.annotate({
      description: "Concise plain-text notification body (1–300 chars). No secrets or PII.",
    }),
    title: Schema.optional(
      NotifyTitle.annotate({
        description:
          "Optional short title (1–120 chars). Defaults to this thread's project title or 'Mesura Code'.",
      }),
    ),
    tag: Schema.optional(
      NotifyTag.annotate({
        description:
          "Optional dedup/replace key (letters, digits, :, _, -; max 80 chars), namespaced to this thread.",
      }),
    ),
    respectPresence: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "Default true: skip pushing when a Mesura Code client is actively used. Pass false only for urgent alerts.",
      }),
    ),
  }),
  success: Schema.Struct({
    outcome: NotifyOutcome,
    attempted: Schema.Number,
    delivered: Schema.Number,
    gone: Schema.Number,
    failed: Schema.Number,
    tag: Schema.String,
  }),
  failure: Schema.Union([PushNotificationError, OrchestratorMcpFailure]),
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ServerEnvironment.ServerEnvironment,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    PushSubscriptions,
    ClientPresence,
  ],
})
  .annotate(Tool.Title, "Notify the user on their phone")
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const NotifyToolkit = Toolkit.make(NotifyTool);
