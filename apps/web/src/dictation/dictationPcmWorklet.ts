declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

export interface DictationPcmFrame {
  readonly samples: Int16Array<ArrayBuffer>;
  /** When the frame ended, on a clock that stands still while the recording is paused. */
  readonly recordingMs: number;
}

/**
 * Mono PCM16 at the context's rate in tenth-of-a-second frames. The `t3-pcm-capture` worklet emits
 * half-second frames at 16 kHz: too slow for text while speaking, and a rate OpenAI refuses. Frames
 * carry the clock as well: the context's own time stands still while the device renders nothing.
 */
class DictationPcmProcessor extends AudioWorkletProcessor {
  private frame = new Int16Array(sampleRate / 10);
  private length = 0;
  private stoppedAt: number | null = null;
  private pausedMs = 0;
  /** Set when audio is taken: a flush handled late must not make the last frame look late. */
  private recordingMs = 0;

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data === "pause") this.stoppedAt ??= Date.now();
      if (data === "resume" && this.stoppedAt !== null) {
        this.pausedMs += Date.now() - this.stoppedAt;
        this.stoppedAt = null;
      }
      if (data === "flush") {
        this.stoppedAt ??= Date.now();
        if (this.length > 0) this.publish();
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        this.port.postMessage("flushed");
      }
    };
  }

  private publish() {
    const samples = this.frame.slice(0, this.length);
    this.length = 0;
    const frame: DictationPcmFrame = { samples, recordingMs: this.recordingMs };
    this.port.postMessage(frame, [samples.buffer]);
  }

  process(inputs: Float32Array[][]): boolean {
    const channels = inputs[0];
    if (this.stoppedAt !== null || !channels?.[0]) return true;
    this.recordingMs = Date.now() - this.pausedMs;
    for (let index = 0; index < channels[0].length; index += 1) {
      let sample = 0;
      for (const channel of channels) sample += channel[index]! / channels.length;
      this.frame[this.length++] = Math.round(Math.max(-1, Math.min(1, sample)) * 0x7fff);
      if (this.length === this.frame.length) this.publish();
    }
    return true;
  }
}

registerProcessor("mesura-dictation-pcm", DictationPcmProcessor);
