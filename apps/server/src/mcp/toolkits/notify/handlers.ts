import {
  PushNotificationError,
  PushNotificationPayload,
} from "@t3tools/contracts/pushNotifications";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { ClientPresence } from "../../../push/ClientPresence.ts";
import { buildThreadNotificationUrl } from "../../../push/pushPayload.ts";
import { PushSubscriptions } from "../../../push/PushSubscriptions.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { NOTIFY_TITLE_MAX_LENGTH, NotifyToolkit, type NotifyOutcome } from "./tools.ts";

const DEFAULT_TITLE = "Mesura Code";
/** Keep serialized JSON well below RFC 8291's 4096-byte ciphertext ceiling (104+ bytes overhead). */
export const MAX_NOTIFY_PAYLOAD_BYTES = 3_800;
const encodePayloadJson = Schema.encodeEffect(Schema.fromJsonString(PushNotificationPayload));

function truncateCodePoints(text: string, maxCodePoints: number): string {
  return Array.from(text).slice(0, maxCodePoints).join("");
}

function stripControlChars(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      out += " ";
    } else {
      out += text[i]!;
    }
  }
  return out;
}

/** Strip C0 and C1 control characters (including CR/LF) so lock-screen rendering stays clean. */
function normalizeNotificationText(text: string): string {
  return stripControlChars(text).replace(/\s+/g, " ").trim();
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

    const cleanBody = normalizeNotificationText(input.body);
    if (cleanBody.length === 0) {
      return yield* new PushNotificationError({
        detail: "Notification body must contain visible text.",
      });
    }

    const explicitTitle =
      input.title === undefined ? undefined : normalizeNotificationText(input.title);
    if (input.title !== undefined && explicitTitle === "") {
      return yield* new PushNotificationError({
        detail: "Notification title must contain visible text.",
      });
    }

    const environmentId = yield* environment.getEnvironmentId;
    const url = buildThreadNotificationUrl(environmentId, threadId);
    if (url === null) {
      return yield* new PushNotificationError({
        detail: "Calling thread identifier cannot be represented as a notification route.",
      });
    }
    const encodedEnvironmentId = encodeURIComponent(environmentId);
    const encodedThreadId = encodeURIComponent(threadId);
    const tag =
      input.tag === undefined
        ? `agent-notify:${encodedEnvironmentId}:${encodedThreadId}`
        : `agent-notify:${encodedEnvironmentId}:${encodedThreadId}:${input.tag}`;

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
          const projectTitle = truncateCodePoints(
            normalizeNotificationText(project.value.title),
            NOTIFY_TITLE_MAX_LENGTH,
          ).trim();
          if (projectTitle.length > 0) resolvedTitle = projectTitle;
        }
      }
    }

    const payload: PushNotificationPayload = {
      title: resolvedTitle ?? DEFAULT_TITLE,
      body: cleanBody,
      tag,
      url,
    };

    const encodedPayload = yield* encodePayloadJson(payload).pipe(
      Effect.tapError((cause) => Effect.logError("NotifyToolkit: could not encode payload", cause)),
      Effect.mapError(
        () => new PushNotificationError({ detail: "Notification payload could not be encoded." }),
      ),
    );
    const payloadBytes = new TextEncoder().encode(encodedPayload).byteLength;
    if (payloadBytes > MAX_NOTIFY_PAYLOAD_BYTES) {
      return yield* new PushNotificationError({
        detail: "Notification payload exceeds the Web Push size limit.",
      });
    }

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
    t3_notify: McpToolAccess.actsAsCaller(notify, {
      linkedCallers: { refused: "notify this environment's subscribed devices" },
    }),
  } satisfies McpToolAccess.Handlers<typeof NotifyToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(NotifyToolkit, make);
