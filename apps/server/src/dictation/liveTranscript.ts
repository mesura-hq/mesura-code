import { DICTATION_LIVE_SAMPLE_RATE } from "@t3tools/contracts/dictation";

/**
 * One recording as the live transcription sees it: audio cut into segments at pauses, each kept
 * until OpenAI confirms its text. A dropped connection resends only unconfirmed segments, so text
 * is neither repeated nor lost. Pure state: `LiveDictation` moves the bytes.
 */

const BYTES_PER_SAMPLE = 2;
const seconds = (value: number) => value * DICTATION_LIVE_SAMPLE_RATE;

/** A pause this long ends a segment once it holds `MIN_SEGMENT`. */
const PAUSE = seconds(0.6);
const MIN_SEGMENT = seconds(8);
/** Past this, a shorter pause will do; past `MAX_SEGMENT`, none is needed. */
const LONG_SEGMENT = seconds(25);
const SHORT_PAUSE = seconds(0.2);
const MAX_SEGMENT = seconds(45);
/** OpenAI refuses to commit less audio than this. */
const MIN_COMMIT = seconds(0.12);

/** A frame quieter than this share of the recent speech level counts as a pause. */
const PAUSE_LEVEL_SHARE = 0.12;
const PAUSE_LEVEL_FLOOR = 0.002;
/** Per second of audio, so the reference level follows a speaker who lowers their voice. */
const SPEECH_LEVEL_DECAY = 0.9;

interface Segment {
  chunks: Uint8Array[];
  samples: number;
  committed: boolean;
  /** `null` until OpenAI confirms it. */
  text: string | null;
  partial: string;
  /** The confirmed text as clients got it, which does not change any more. */
  heard: string | null;
  // What the current connection has been sent, and the name it gave the segment.
  sentChunks: number;
  commitSent: boolean;
  itemId: string | null;
  /** The partial came from a connection that dropped; the next delta starts it over. */
  partialIsStale: boolean;
}

const newSegment = (): Segment => ({
  chunks: [],
  samples: 0,
  committed: false,
  text: null,
  partial: "",
  heard: null,
  sentChunks: 0,
  commitSent: false,
  itemId: null,
  partialIsStale: false,
});

function rootMeanSquare(pcm: Uint8Array): number {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const count = Math.floor(pcm.byteLength / BYTES_PER_SAMPLE);
  let sum = 0;
  for (let index = 0; index < count; index += 1) {
    const sample = view.getInt16(index * BYTES_PER_SAMPLE, true) / 0x8000;
    sum += sample * sample;
  }
  return count === 0 ? 0 : Math.sqrt(sum / count);
}

export type LiveOutgoing =
  | { readonly type: "input_audio_buffer.append"; readonly audio: string }
  | { readonly type: "input_audio_buffer.commit" };

export class LiveTranscript {
  private readonly segments: Segment[] = [newSegment()];
  private received = 0;
  private quietSamples = 0;
  private speechLevel = 0;
  private ended = false;
  /** Writes the user's own words their way. */
  spell: (text: string) => string = (text) => text;

  get receivedSamples(): number {
    return this.received;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  /** Every segment is confirmed and no more audio will come. */
  get isComplete(): boolean {
    return this.ended && this.segments.every((segment) => segment.text !== null);
  }

  /** A sent segment still waits for its text: silence from OpenAI is then a fault. */
  get awaitsText(): boolean {
    return this.segments.some((segment) => segment.commitSent && segment.text === null);
  }

  get confirmedCount(): number {
    const pending = this.segments.findIndex((segment) => segment.text === null);
    return pending === -1 ? this.segments.length : pending;
  }

  /** The confirmed segments from `start` on, in spoken order. Silent ones are empty strings. */
  confirmedFrom(start: number): string[] {
    return this.heardTexts().slice(start, this.confirmedCount);
  }

  /** What was heard after the confirmed text, which may still change. */
  get provisional(): string {
    return joinTranscript(this.heardTexts().slice(this.confirmedCount));
  }

  get text(): string {
    return joinTranscript(this.confirmedFrom(0));
  }

  /** Each segment's text as it reads after the ones before it. */
  private heardTexts(): string[] {
    let before = "";
    const { confirmedCount } = this;
    return this.segments.map((segment, index) => {
      const text =
        segment.heard ??
        this.spell(continueSentence(before, segment.text ?? segment.partial.trim()));
      if (index < confirmedCount) segment.heard = text;
      if (text.length > 0) before = text;
      return text;
    });
  }

  append(pcm: Uint8Array): void {
    if (this.ended || pcm.byteLength < BYTES_PER_SAMPLE) return;
    const open = this.openSegment();
    const samples = Math.floor(pcm.byteLength / BYTES_PER_SAMPLE);
    open.chunks.push(pcm);
    open.samples += samples;
    this.received += samples;
    const level = rootMeanSquare(pcm);
    const decay = SPEECH_LEVEL_DECAY ** (samples / DICTATION_LIVE_SAMPLE_RATE);
    this.speechLevel = Math.max(level, this.speechLevel * decay);
    const quiet = level < Math.max(PAUSE_LEVEL_FLOOR, this.speechLevel * PAUSE_LEVEL_SHARE);
    this.quietSamples = quiet ? this.quietSamples + samples : 0;
    const pause = open.samples >= LONG_SEGMENT ? SHORT_PAUSE : PAUSE;
    if (
      open.samples >= MAX_SEGMENT ||
      (open.samples >= MIN_SEGMENT && this.quietSamples >= pause)
    ) {
      open.committed = true;
      this.segments.push(newSegment());
    }
  }

  /** The recording stopped: commits the tail, padded to the shortest length OpenAI takes. */
  finish(): void {
    if (this.ended) return;
    this.ended = true;
    const open = this.openSegment();
    if (open.samples === 0) {
      this.segments.pop();
      return;
    }
    if (open.samples < MIN_COMMIT) {
      open.chunks.push(new Uint8Array((MIN_COMMIT - open.samples) * BYTES_PER_SAMPLE));
    }
    open.committed = true;
  }

  /** The next message this connection has not been sent, in order; `null` when it is up to date. */
  nextOutgoing(): LiveOutgoing | null {
    for (const segment of this.segments) {
      if (segment.text !== null || segment.commitSent) continue;
      const chunk = segment.chunks[segment.sentChunks];
      if (chunk) {
        segment.sentChunks += 1;
        const audio = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        return { type: "input_audio_buffer.append", audio: audio.toString("base64") };
      }
      if (!segment.committed) return null;
      segment.commitSent = true;
      return { type: "input_audio_buffer.commit" };
    }
    return null;
  }

  get unconfirmedSamples(): number {
    return this.segments.reduce(
      (total, segment) => (segment.text === null ? total + segment.samples : total),
      0,
    );
  }

  /** No more text will come: keeps the confirmed text and frees the audio. */
  releaseAudio(): void {
    for (const segment of this.segments) segment.chunks = [];
  }

  /** Whether a new connection would have anything to send. */
  get hasUnconfirmedAudio(): boolean {
    return this.segments.some((segment) => segment.text === null && segment.samples > 0);
  }

  /** The connection dropped: everything unconfirmed goes again, under new names. */
  rewind(): void {
    for (const segment of this.segments) {
      if (segment.text !== null) continue;
      segment.sentChunks = 0;
      segment.commitSent = false;
      segment.itemId = null;
      segment.partialIsStale = true;
    }
  }

  delta(itemId: string, text: string): void {
    const segment = this.segmentFor(itemId);
    if (!segment || segment.text !== null) return;
    segment.partial = segment.partialIsStale ? text : segment.partial + text;
    segment.partialIsStale = false;
  }

  committed(itemId: string): void {
    this.segmentFor(itemId);
  }

  /** `false` when the item is not one of this connection's segments. */
  completed(itemId: string, text: string): boolean {
    const segment = this.segmentFor(itemId);
    if (!segment || segment.text !== null) return false;
    segment.text = text.trim();
    // Confirmed audio is never sent again.
    segment.chunks = [];
    return true;
  }

  private openSegment(): Segment {
    return this.segments.at(-1)!;
  }

  /**
   * OpenAI names an item on its first event, which may be a delta before the commit. It handles
   * audio in the order sent, so an unknown name belongs to the first segment without one.
   */
  private segmentFor(itemId: string): Segment | undefined {
    const known = this.segments.find((segment) => segment.itemId === itemId);
    if (known) return known;
    const next = this.segments.find(
      (segment) => segment.text === null && segment.itemId === null && segment.sentChunks > 0,
    );
    if (next) next.itemId = itemId;
    return next;
  }
}

/** Spanish words that open a clause and are never a name on their own. */
const CLAUSE_OPENERS = new Set(
  (
    "a al así aunque como con cuando de del desde donde e en entonces es esa ese eso esta este " +
    "esto hasta más mientras ni no o para pero por porque pues que se si sin sino sobre su sus " +
    "también u y ya"
  ).split(" "),
);
/** They also begin place names ("La Plata", "El Salvador"): the next word's capital tells. */
const ARTICLES = new Set(["el", "la", "las", "lo", "los", "un", "una"]);

/** OpenAI capitalizes every segment, even one cut at a pause inside a sentence. */
function continueSentence(before: string, text: string): string {
  if (!/[\p{L}\p{N},;]$/u.test(before)) return text;
  const [first = "", second = ""] = text.split(" ", 2);
  const word = first.toLowerCase().replace(/,$/, "");
  const opensClause = CLAUSE_OPENERS.has(word) || (ARTICLES.has(word) && !/^\p{Lu}/u.test(second));
  if (!opensClause) return text;
  return first.toLowerCase() + text.slice(first.length);
}

export function joinTranscript(parts: ReadonlyArray<string>): string {
  return parts.filter((part) => part.length > 0).join(" ");
}
