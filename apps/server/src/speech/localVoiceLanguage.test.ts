import { expect, it } from "@effect/vitest";

import { defaultLocalVoice } from "./localVoiceLanguage.ts";

const kokoro = ["af_heart", "bf_alice", "ef_dora", "pf_dora"].map((id) => ({ id }));

it.each([
  ["kokoro-82m", "es", "ef_dora"],
  ["kokoro-82m", "en", "af_heart"],
  ["kokoro-82m", "ja", "af_heart"],
  ["kokoro-82m", undefined, "af_heart"],
  // Other models' voices read every language, so a name starting with "e" means nothing.
  ["pocket-tts-english", "es", "af_heart"],
] as const)("%s reads %s with %s when no voice is chosen", (model, language, voice) => {
  expect(defaultLocalVoice(model, kokoro, language).id).toBe(voice);
});
