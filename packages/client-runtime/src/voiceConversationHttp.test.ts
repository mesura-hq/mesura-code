// Entry point: the voice conversation HTTP operations through the real
// executeAuthenticatedEnvironmentHttpRequest. The host, the relay and the responses are synthetic.
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Story from "../testkit/story/Story.ts";
import {
  BearerConnectionTarget,
  type PreparedConnection,
  RelayConnectionTarget,
} from "./connection/model.ts";
import { layerRemoteHttpClient } from "./rpc/http.ts";
import { endVoiceConversation, voiceConversationSettings } from "./voiceConversationHttp.ts";

const { CURRENT_ORIGIN, PREVIOUS_ORIGIN } = Story.HttpAuth;
const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const LABEL = "Remote environment";
const PREPARED: PreparedConnection = {
  environmentId: ENVIRONMENT_ID,
  label: LABEL,
  httpBaseUrl: CURRENT_ORIGIN,
  socketUrl: "wss://current.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "token" },
  target: new BearerConnectionTarget({
    environmentId: ENVIRONMENT_ID,
    label: LABEL,
    connectionId: "connection-1",
  }),
};
const VOICE_SETTINGS = {
  configured: true,
  canConfigure: false,
  model: "gpt-live-1",
  maxDurationSeconds: 900,
};

function makeHarness(reply: () => Response) {
  const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
  const fetchFn: typeof fetch = async (request, init) => {
    calls.push({ url: String(request), init: init ?? {} });
    return reply();
  };
  return { calls, layer: layerRemoteHttpClient(fetchFn) };
}

describe("voice conversation HTTP requests", () => {
  it.effect("reads the settings with the current relay authorization and endpoint", () => {
    const host = Story.HttpAuth.host(ENVIRONMENT_ID, {
      httpBaseUrl: CURRENT_ORIGIN,
      aliasOrigins: [PREVIOUS_ORIGIN],
      dpopEnabled: true,
    });
    /** Prepared before the relay moved the environment to `CURRENT_ORIGIN`. */
    const stale: PreparedConnection = {
      environmentId: ENVIRONMENT_ID,
      label: LABEL,
      httpBaseUrl: PREVIOUS_ORIGIN,
      socketUrl: "wss://previous.example.test/ws",
      httpAuthorization: { _tag: "Dpop", accessToken: "expired-token", expiresAtEpochMs: 0 },
      target: new RelayConnectionTarget({ environmentId: ENVIRONMENT_ID, label: LABEL }),
    };
    return Story.make({
      name: "voice-settings-current-relay",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [host],
    })(
      Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
      Story.do("the client reads the voice settings", (state) =>
        Effect.gen(function* () {
          state
            .host(host)
            .setHttpHandler("/api/voice/settings", () =>
              Effect.succeed(Response.json(VOICE_SETTINGS)),
            );
          const settings = yield* voiceConversationSettings(stale).pipe(
            Effect.provide(state.runtimeLayer()),
          );
          expect(settings).toEqual(VOICE_SETTINGS);
          const requests = state
            .host(host)
            .httpRequests.filter((request) => request.pathname === "/api/voice/settings");
          expect(requests.map((request) => request.url)).toEqual([
            `${CURRENT_ORIGIN}/api/voice/settings`,
          ]);
          expect(requests[0]?.headers.authorization).toMatch(/^DPoP (?!expired-token$)/);
        }),
      ),
    );
  });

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
