/**
 * Mesura: one Web Push request to one device. `web-push` signs (VAPID) and encrypts
 * (`aes128gcm`); the request goes through the Effect `HttpClient` rather than
 * `sendNotification`'s own `https.request`, so the server's HTTP stack and test fakes apply.
 */
import { PushNotificationPayload } from "@t3tools/contracts/pushNotifications";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import WebPush from "web-push";

import { VapidKeys } from "./vapidKeys.ts";

/** A device's push endpoint and the keys its browser encrypts for. */
export interface PushTarget {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

/** `gone`: the push service no longer knows the subscription (404 or 410). */
export type PushSendResult = { readonly _tag: "delivered" } | { readonly _tag: "gone" };

/** What the push service said, before a rejection becomes a `PushSendError`. */
type PushAnswer = PushSendResult | { readonly _tag: "rejected"; readonly status: number };

export class PushSendError extends Schema.TaggedError<PushSendError>()("PushSendError", {
  /** Readable, and free of the endpoint URL, which works as a bearer token. */
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const encodePayloadJson = Schema.encodeSync(Schema.fromJsonString(PushNotificationPayload));

/** A push only matters while the developer can still act on it. */
const PUSH_TTL_SECONDS = 60 * 60;
const PUSH_REQUEST_TIMEOUT = Duration.seconds(30);

const KNOWN_TRANSPORT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
]);

/** Map transport failures strictly to a closed allowlist of network error codes or the Effect reason tag. */
function controlledTransportCode(error: {
  readonly reason: { readonly _tag: string; readonly description?: string | undefined };
  readonly cause?: unknown;
}): string {
  const fromCause = (cause: unknown): string | undefined => {
    if (typeof cause === "object" && cause !== null) {
      const code = (cause as { readonly code?: unknown }).code;
      if (typeof code === "string" && KNOWN_TRANSPORT_CODES.has(code)) return code;
      if ("cause" in cause) return fromCause((cause as { readonly cause?: unknown }).cause);
    }
    return undefined;
  };
  const causeCode = fromCause(error.cause);
  if (causeCode !== undefined) return causeCode;
  const description = error.reason.description;
  if (description !== undefined) {
    const withoutUrls = description.replace(/https?:\/\/\S+/gi, "");
    for (const token of withoutUrls.split(/[^A-Za-z0-9_]+/)) {
      if (KNOWN_TRANSPORT_CODES.has(token)) return token;
    }
  }
  return error.reason._tag;
}

export class PushSender extends Context.Service<
  PushSender,
  {
    readonly send: (
      target: PushTarget,
      payload: PushNotificationPayload,
    ) => Effect.Effect<PushSendResult, PushSendError>;
  }
>()("t3/push/PushSender") {}

const make = Effect.gen(function* () {
  const vapid = yield* VapidKeys;
  const client = yield* HttpClient.HttpClient;

  const send = Effect.fn("PushSender.send")(function* (
    target: PushTarget,
    payload: PushNotificationPayload,
  ) {
    if (URL.canParse(target.endpoint)) {
      yield* Effect.annotateCurrentSpan("push.service.host", new URL(target.endpoint).host);
    }
    const details = yield* Effect.try({
      try: () =>
        WebPush.generateRequestDetails(
          {
            endpoint: target.endpoint,
            keys: { p256dh: target.keys.p256dh, auth: target.keys.auth },
          },
          encodePayloadJson(payload),
          {
            vapidDetails: {
              subject: vapid.subject,
              publicKey: vapid.publicKey,
              privateKey: vapid.privateKey,
            },
            TTL: PUSH_TTL_SECONDS,
            urgency: "high",
            contentEncoding: "aes128gcm",
          },
        ),
      catch: (cause) =>
        new PushSendError({
          detail: `Could not encrypt the push: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });

    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(details.headers)) {
      // fetch computes the length from the body itself.
      if (name.toLowerCase() !== "content-length") headers[name] = String(value);
    }
    const request = HttpClientRequest.post(details.endpoint).pipe(
      HttpClientRequest.setHeaders(headers),
      HttpClientRequest.bodyUint8Array(
        new Uint8Array(details.body ?? new Uint8Array()),
        "application/octet-stream",
      ),
    );

    // One deadline covers the request and body read; the scope aborts the request once the
    // answer is decided, so a held-open body cannot stall the send. No redirects: fetch turns
    // the POST into a GET and a page would read as accepted. No tracing: spans record the
    // endpoint URL, which works as a bearer token.
    const answer = yield* HttpClient.withScope(client)
      .execute(request)
      .pipe(
        Effect.flatMap((response): Effect.Effect<PushAnswer> => {
          if (response.status >= 200 && response.status < 300) {
            return Effect.succeed({ _tag: "delivered" } as const);
          }
          if (response.status === 404 || response.status === 410) {
            return Effect.succeed({ _tag: "gone" } as const);
          }
          // Do not include untrusted push-service response bodies in diagnostics: they can echo
          // the bearer endpoint URL into logs and `last_failure`.
          return Effect.succeed({ _tag: "rejected", status: response.status } as const);
        }),
        Effect.scoped,
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.withTracerEnabled(false),
        Effect.timeoutOrElse({
          duration: PUSH_REQUEST_TIMEOUT,
          orElse: () =>
            Effect.fail(new PushSendError({ detail: "The push service did not answer in time." })),
        }),
        Effect.catchTags({
          HttpClientError: (error) =>
            Effect.fail(
              new PushSendError({
                detail: `The push service could not be reached: ${controlledTransportCode(error)}`,
              }),
            ),
        }),
      );

    if (answer._tag !== "rejected") return answer;
    return yield* new PushSendError({
      detail: `The push service answered ${answer.status}.`,
    });
  });

  return PushSender.of({ send });
});

export const layer = Layer.effect(PushSender, make);
