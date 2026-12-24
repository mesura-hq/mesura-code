import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";

export const VOICE_OPENAI_KEY_SECRET_NAME = "voice-openai-api-key";

/** Reads the OpenAI key saved for voice calls, else `OPENAI_API_KEY`; empty when neither is set. */
export const makeReadVoiceOpenAiKey = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore;
  const fallbackApiKey = yield* Config.Redacted("OPENAI_API_KEY").pipe(
    Config.withDefault(Redacted.make("")),
    Effect.orDie,
  );
  return Effect.gen(function* () {
    const saved = yield* secrets.get(VOICE_OPENAI_KEY_SECRET_NAME);
    return Option.isSome(saved)
      ? new TextDecoder().decode(saved.value)
      : Redacted.value(fallbackApiKey).trim();
  });
});
