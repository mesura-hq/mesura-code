// Entry point: the voice conversation HTTP operations through the real
// executeAuthenticatedEnvironmentHttpRequest. Authorization, proof signing and the
// environment's responses are synthetic.
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { RemoteEnvironmentAuthorization } from "./authorization/service.ts";
import { type PreparedConnection, RelayConnectionTarget } from "./connection/model.ts";
import { ManagedRelayDpopSigner } from "./relay/managedRelay.ts";
import { layerRemoteHttpClient } from "./rpc/http.ts";
import { endVoiceConversation, voiceConversationSettings } from "./voiceConversationHttp.ts";

const CURRENT_ORIGIN = "https://current.example.test";
const TARGET = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Remote environment",
});
/** Prepared before the relay moved the environment to `CURRENT_ORIGIN`. */
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: "https://previous.example.test",
  socketUrl: "wss://previous.example.test/ws",
  httpAuthorization: { _tag: "Dpop", accessToken: "expired-token", expiresAtEpochMs: 0 },
  target: TARGET,
};
const VOICE_SETTINGS = {
  configured: true,
  canConfigure: false,
  model: "gpt-live-1",
  maxDurationSeconds: 900,
};

function makeHarness(reply: () => Response) {
  const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
  const remoteAuthorization = RemoteEnvironmentAuthorization.of({
    authorizeBearer: () => Effect.die("Unexpected bearer connection preparation."),
    authorizeDpop: () => Effect.die("HTTP requests must not prepare a WebSocket connection."),
    authorizeDirectDpop: () => Effect.die("HTTP requests must not prepare a WebSocket connection."),
    authorizeDirectDpopHttp: () => Effect.die("Unexpected direct DPoP authorization."),
    rememberCheckedDescriptor: () => Effect.void,
    renewDpopBeforeExpiry: () => Effect.die("HTTP requests must not renew a socket's token."),
    authorizeDpopHttp: () =>
      Effect.succeed({
        environmentId: TARGET.environmentId,
        label: TARGET.label,
        httpBaseUrl: CURRENT_ORIGIN,
        httpAuthorization: {
          _tag: "Dpop" as const,
          accessToken: "current-token",
          expiresAtEpochMs: 3_600_000,
        },
      }),
  });
  const signer = ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("test-thumbprint"),
    createProof: () => Effect.succeed("synthetic-proof"),
  });
  const fetchFn: typeof fetch = async (request, init) => {
    calls.push({ url: String(request), init: init ?? {} });
    return reply();
  };
  return {
    calls,
    layer: Layer.mergeAll(
      Layer.succeed(RemoteEnvironmentAuthorization, remoteAuthorization),
      Layer.succeed(ManagedRelayDpopSigner, signer),
      layerRemoteHttpClient(fetchFn),
    ),
  };
}

describe("voice conversation HTTP requests", () => {
  it.effect("reads the settings with the current relay authorization and endpoint", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json(VOICE_SETTINGS));
      const settings = yield* voiceConversationSettings(PREPARED).pipe(
        Effect.provide(harness.layer),
      );
      expect(settings).toEqual(VOICE_SETTINGS);
      expect(harness.calls).toHaveLength(1);
      expect(harness.calls[0]?.url).toBe(`${CURRENT_ORIGIN}/api/voice/settings`);
      expect(new Headers(harness.calls[0]?.init.headers).get("authorization")).toBe(
        "DPoP current-token",
      );
    }),
  );

  it.effect("rejects a settings response of another shape", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json({}));
      const error = yield* voiceConversationSettings(PREPARED).pipe(
        Effect.provide(harness.layer),
        Effect.flip,
      );
      expect(error._tag).toBe("RemoteEnvironmentAuthInvalidJsonError");
      expect(harness.calls).toHaveLength(1);
    }),
  );

  it.effect.each([400, 404, 409, 502, 503, 504] as const)(
    "preserves a declared voice failure with status %s",
    (status) =>
      Effect.gen(function* () {
        const expected = {
          _tag: "VoiceConversationError",
          status,
          message: "The voice operation was rejected.",
        };
        const harness = makeHarness(() => Response.json(expected, { status }));
        const error = yield* endVoiceConversation(PREPARED, "voice-session-0001").pipe(
          Effect.provide(harness.layer),
          Effect.flip,
        );
        expect(error).toMatchObject(expected);
        expect(harness.calls).toHaveLength(1);
        expect(harness.calls[0]?.url).toBe(`${CURRENT_ORIGIN}/api/voice/sessions/end`);
        const payload = yield* Effect.promise(() =>
          new Response(harness.calls[0]?.init.body).json(),
        );
        expect(payload).toEqual({ sessionId: "voice-session-0001" });
      }),
  );
});
