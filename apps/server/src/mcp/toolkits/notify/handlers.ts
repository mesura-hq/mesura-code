import {
  type PushNotificationPayload,
  PushNotificationError,
} from "@t3tools/contracts/pushNotifications";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { ClientPresence } from "../../../push/ClientPresence.ts";
import { PushSubscriptions } from "../../../push/PushSubscriptions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { NOTIFY_TITLE_MAX_LENGTH, NotifyToolkit, type NotifyOutcome } from "./tools.ts";

const DEFAULT_TITLE = "Mesura Code";

function replaceControlChars(text: string, preserveNewline: boolean): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (preserveNewline && code === 0x0a) {
      out += "\n";
    } else if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      out += " ";
    } else {
      out += text[i]!;
    }
  }
  return out;
}

/** Strip control characters so lock-screen rendering stays clean. */
function normalizeSingleLine(text: string): string {
  return replaceControlChars(text, false).replace(/\s+/g, " ").trim();
}

function normalizeBody(text: string): string {
  return replaceControlChars(text.replace(/\r\n?/g, "\n"), true).trim();
}

const make = Effect.gen(function* () {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const subscriptions = yield* PushSubscriptions;
  const presence = yield* ClientPresence;

  const notify = Effect.fn("NotifyToolkit.t3_notify")(function* (input: {
    readonly body: string;
    readonly title?: string | undefined;
    readonly tag?: string | undefined;
    readonly respectPresence?: boolean | undefined;
  }) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const threadId = scope.thread?.threadId;
    if (threadId === undefined) {
      return yield* new PushNotificationError({
        detail: "This tool needs a calling thread.",
      });
    }

    const cleanBody = normalizeBody(input.body);
    if (cleanBody.length === 0) {
      return yield* new PushNotificationError({
        detail: "Notification body must contain visible text.",
      });
    }

    const explicitTitle = input.title === undefined ? undefined : normalizeSingleLine(input.title);
    if (input.title !== undefined && explicitTitle === "") {
      return yield* new PushNotificationError({
        detail: "Notification title must contain visible text.",
      });
    }

    const environmentId = yield* environment.getEnvironmentId;
    const tag =
      input.tag === undefined
        ? `agent-notify:${environmentId}:${threadId}`
        : `agent-notify:${environmentId}:${threadId}:${input.tag}`;

    const respectPresence = input.respectPresence ?? true;
    if (respectPresence && (yield* presence.isAnyClientActive())) {
      return {
        outcome: "suppressed_active_client" as NotifyOutcome,
        attempted: 0,
        delivered: 0,
        gone: 0,
        failed: 0,
        tag,
      };
    }

    let resolvedTitle = explicitTitle;
    if (resolvedTitle === undefined) {
      const thread = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
      if (thread !== null) {
        const project = yield* projects
          .getShell(thread.projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(project)) {
          const projectTitle = normalizeSingleLine(project.value.title)
            .slice(0, NOTIFY_TITLE_MAX_LENGTH)
            .trim();
          if (projectTitle.length > 0) resolvedTitle = projectTitle;
        }
      }
    }

    const payload: PushNotificationPayload = {
      title: resolvedTitle ?? DEFAULT_TITLE,
      body: cleanBody,
      tag,
      url: `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`,
    };

    const summary = yield* subscriptions.broadcastDirect(payload);
    const outcome: NotifyOutcome =
      summary.attempted === 0 ? "no_subscriptions" : summary.delivered > 0 ? "delivered" : "failed";

    return {
      outcome,
      attempted: summary.attempted,
      delivered: summary.delivered,
      gone: summary.gone,
      failed: summary.failed,
      tag,
    };
  });

  return {
    t3_notify: McpToolAccess.actsAsCaller(notify),
  } satisfies McpToolAccess.Handlers<typeof NotifyToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(NotifyToolkit, make);
