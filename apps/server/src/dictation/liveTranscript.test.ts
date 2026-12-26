import { assert, describe, it } from "vite-plus/test";

import { hearSpokenFrame, spokenFrame } from "./liveDictation.testFixtures.ts";
import { LiveTranscript } from "./liveTranscript.ts";

/** Ten words a second for `seconds`, with a pause after every `phraseSeconds`. */
function speak(transcript: LiveTranscript, seconds: number, phraseSeconds = 12) {
  let word = 0;
  for (let frame = 0; frame < seconds * 10; frame += 1) {
    const pausing = frame % (phraseSeconds * 10) >= phraseSeconds * 10 - 8;
    transcript.append(spokenFrame(pausing ? null : word++));
  }
  return word;
}

/** Answers everything outstanding, as one connection would, until `budget` messages. */
function answer(transcript: LiveTranscript, name: string, budget = Number.POSITIVE_INFINITY) {
  let item = 0;
  let heard: string[] = [];
  for (let sent = 0; sent < budget; sent += 1) {
    const next = transcript.nextOutgoing();
    if (next === null) return;
    if (next.type === "input_audio_buffer.append") {
      for (const word of hearSpokenFrame(Buffer.from(next.audio, "base64"))) {
        transcript.delta(`${name}-${item}`, heard.length === 0 ? word : ` ${word}`);
        heard.push(word);
      }
    } else {
      transcript.completed(`${name}-${item}`, heard.join(" "));
      item += 1;
      heard = [];
    }
  }
}

const everyWord = (count: number) => Array.from({ length: count }, (_, index) => `w${index}`);

describe("LiveTranscript", () => {
  it("shows words as provisional until their pause, then as confirmed", () => {
    const transcript = new LiveTranscript();
    speak(transcript, 5);
    answer(transcript, "a");
    assert.strictEqual(transcript.text, "");
    assert.strictEqual(transcript.provisional.split(" ").length, 50);
    speak(transcript, 12);
    answer(transcript, "a");
    assert.strictEqual(transcript.confirmedCount, 1);
    assert.include(transcript.text, "w0 w1 w2");
  });

  it("keeps every word once and in order when connections drop mid-segment for nine minutes", () => {
    const transcript = new LiveTranscript();
    const spoken = speak(transcript, 9 * 60);
    transcript.finish();
    for (let connection = 0; !transcript.isComplete; connection += 1) {
      assert.isBelow(connection, 200);
      answer(transcript, `c${connection}`, 170);
      if (!transcript.isComplete) transcript.rewind();
    }
    assert.deepStrictEqual(transcript.text.split(" "), everyWord(spoken));
  });

  it("keeps the provisional words on screen after a drop, and starts them over once", () => {
    const transcript = new LiveTranscript();
    speak(transcript, 2);
    answer(transcript, "a");
    const before = transcript.provisional;
    transcript.rewind();
    assert.strictEqual(transcript.provisional, before);
    answer(transcript, "b");
    assert.strictEqual(transcript.provisional, before);
  });

  it("orders segments that OpenAI completes out of order", () => {
    const transcript = new LiveTranscript();
    speak(transcript, 12);
    speak(transcript, 5);
    transcript.finish();
    let commits = 0;
    for (let next = transcript.nextOutgoing(); next; next = transcript.nextOutgoing()) {
      if (next.type === "input_audio_buffer.commit") transcript.committed(`item-${commits++}`);
    }
    assert.strictEqual(commits, 2);
    transcript.completed("item-1", "second");
    assert.strictEqual(transcript.text, "");
    assert.strictEqual(transcript.provisional, "second");
    transcript.completed("item-0", "first");
    assert.strictEqual(transcript.text, "first second");
  });

  it("does not start a sentence at a pause inside one", () => {
    const join = (...texts: string[]) => {
      const transcript = new LiveTranscript();
      speak(transcript, 12 * texts.length);
      transcript.finish();
      for (let next = transcript.nextOutgoing(); next; next = transcript.nextOutgoing());
      texts.forEach((_, index) => transcript.committed(`item-${index}`));
      texts.forEach((text, index) => transcript.completed(`item-${index}`, text));
      return transcript.text;
    };
    assert.strictEqual(join("revisá la agenda", "Porque falla."), "revisá la agenda porque falla.");
    assert.strictEqual(join("revisá", "Porque OpenAI falló"), "revisá porque OpenAI falló");
    assert.strictEqual(join("Ya está.", "Porque falla."), "Ya está. Porque falla.");
    assert.strictEqual(join("viajo a", "La Plata mañana"), "viajo a La Plata mañana");
    assert.strictEqual(join("hablé", "Con Marta ayer"), "hablé con Marta ayer");
    assert.strictEqual(join("hablé con", "Marta ayer"), "hablé con Marta ayer");
  });

  it("spells the user's words their way, and leaves confirmed text as clients got it", () => {
    const transcript = new LiveTranscript();
    transcript.spell = (text) => text.replaceAll(/vigilia/gi, "Vigilia");
    transcript.append(spokenFrame(0));
    transcript.nextOutgoing();
    transcript.delta("one", "revisá vigilia");
    assert.strictEqual(transcript.provisional, "revisá Vigilia");
    transcript.finish();
    while (transcript.nextOutgoing());
    transcript.completed("one", "Revisá vigilia.");
    assert.strictEqual(transcript.text, "Revisá Vigilia.");
    transcript.spell = (text) => text.toUpperCase();
    assert.strictEqual(transcript.text, "Revisá Vigilia.");
  });

  it("cuts a segment without a pause, and pads a tail too short for OpenAI", () => {
    const transcript = new LiveTranscript();
    for (let frame = 0; frame < 451; frame += 1) transcript.append(spokenFrame(frame));
    transcript.finish();
    let commits = 0;
    let tailBytes = 0;
    for (let next = transcript.nextOutgoing(); next; next = transcript.nextOutgoing()) {
      if (next.type === "input_audio_buffer.commit") commits += 1;
      else if (commits === 1) tailBytes += Buffer.from(next.audio, "base64").length;
    }
    assert.strictEqual(commits, 2);
    assert.isAtLeast(tailBytes, 0.1 * 48_000);
  });
});
