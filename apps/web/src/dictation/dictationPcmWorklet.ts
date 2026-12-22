declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

/**
 * Mono PCM16 at the context's rate in tenth-of-a-second frames. The `t3-pcm-capture` worklet emits
 * half-second frames at 16 kHz: too slow for text while speaking, and a rate OpenAI refuses.
 */
class DictationPcmProcessor extends AudioWorkletProcessor {
  private frame = new Int16Array(sampleRate / 10);
  private length = 0;
  private recording = true;

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data === "pause") this.recording = false;
      if (data === "resume") this.recording = true;
      if (data === "flush") {
        this.recording = false;
        if (this.length > 0) this.publish();
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        this.port.postMessage("flushed");
      }
    };
  }

  private publish() {
    const frame = this.frame.slice(0, this.length);
    this.length = 0;
    this.port.postMessage(frame, [frame.buffer]);
  }

  process(inputs: Float32Array[][]): boolean {
    const channels = inputs[0];
    if (!this.recording || !channels?.[0]) return true;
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
