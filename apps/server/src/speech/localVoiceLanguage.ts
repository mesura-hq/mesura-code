/** Kokoro names a voice by its language, then its gender: `ef_dora` is a Spanish woman. */
const KOKORO_LANGUAGE_LETTERS: Readonly<Record<string, string>> = {
  en: "a",
  es: "e",
  fr: "f",
  hi: "h",
  it: "i",
  pt: "p",
};

/**
 * Mesura: the voice to use when none was chosen. A Kokoro voice pronounces every text in its own
 * language, so its first voice, an American one, would read Spanish with English sounds.
 */
export function defaultLocalVoice<Voice extends { readonly id: string }>(
  modelId: string,
  voices: ReadonlyArray<Voice>,
  language: string | undefined,
): Voice {
  const letter = modelId.startsWith("kokoro") && language && KOKORO_LANGUAGE_LETTERS[language];
  const native = letter ? voices.find((voice) => voice.id[0] === letter) : undefined;
  return native ?? voices[0]!;
}
