import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { connectLiveVoiceWithPlatform, type LiveVoicePlatform } from "./browserTransport.ts";

class FakeMediaTrack {
  enabled = true;
  stopped = false;

  stop(): void {
    this.stopped = true;
  }
}

class FakeMediaStream {
  readonly audioTrack = new FakeMediaTrack();

  getTracks(): FakeMediaTrack[] {
    return [this.audioTrack];
  }

  getAudioTracks(): FakeMediaTrack[] {
    return [this.audioTrack];
  }
}

class FakeDataChannel extends EventTarget {
  readyState: RTCDataChannelState = "open";
  readonly sent: string[] = [];
  onSend: ((data: string) => void) | null = null;
  throwOnSend = false;

  send(data: string): void {
    if (this.throwOnSend) throw new Error("data channel is closed");
    this.sent.push(data);
    this.onSend?.(data);
  }

  close(): void {
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
  }

  receive(event: unknown): void {
    const message = new MessageEvent("message", { data: JSON.stringify(event) });
    this.dispatchEvent(message);
  }
}

class FakePeerConnection extends EventTarget {
  connectionState: RTCPeerConnectionState = "new";
  iceGatheringState: RTCIceGatheringState = "complete";
  localDescription: RTCSessionDescription | null = null;
  remoteDescription: RTCSessionDescription | null = null;
  readonly channel = new FakeDataChannel();
  readonly addedTracks: MediaStreamTrack[] = [];
  closed = false;

  createDataChannel(): RTCDataChannel {
    return this.channel as unknown as RTCDataChannel;
  }

  addTrack(track: MediaStreamTrack): RTCRtpSender {
    this.addedTracks.push(track);
    return {} as RTCRtpSender;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: "offer-sdp" };
  }

  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description as RTCSessionDescription;
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = description as RTCSessionDescription;
    this.channel.receive({ type: "session.started" });
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }

  setConnectionState(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    this.dispatchEvent(new Event("connectionstatechange"));
  }
}

class FakeAudioElement {
  srcObject: MediaProvider | null = null;
  paused = false;
  play = vi.fn(async (): Promise<void> => undefined);
  pause = vi.fn(() => {
    this.paused = true;
  });
}

const makeHarness = (options: { readonly playbackBlocked?: boolean } = {}) => {
  const stream = new FakeMediaStream();
  const peer = new FakePeerConnection();
  const audio = new FakeAudioElement();
  const onSession = vi.fn();
  const onEvent = vi.fn();
  const onDisconnect = vi.fn();
  const onPlaybackBlocked = vi.fn();
  const onConnectionInterrupted = vi.fn();
  if (options.playbackBlocked) {
    audio.play.mockRejectedValue(new Error("autoplay blocked"));
  }
  const platform: LiveVoicePlatform = {
    getUserMedia: vi.fn(async () => stream as unknown as MediaStream),
    createPeerConnection: () => peer as unknown as RTCPeerConnection,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  const input = {
    audio: audio as unknown as HTMLAudioElement,
    signal: new AbortController().signal,
    createSession: vi.fn(async (sdp: string) => {
      expect(sdp).toBe("offer-sdp");
      return { sessionId: "voice-session-1", sdp: "answer-sdp" };
    }),
    onSession,
    onEvent,
    onDisconnect,
    onPlaybackBlocked,
    onConnectionInterrupted,
  };
  return {
    audio,
    input,
    onConnectionInterrupted,
    onDisconnect,
    onEvent,
    onPlaybackBlocked,
    onSession,
    peer,
    platform,
    stream,
  };
};

describe("live voice transport", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("starts the readiness deadline after a slow microphone permission decision", async () => {
    const harness = makeHarness();
    let resolveMedia!: (stream: MediaStream) => void;
    const connectionPromise = connectLiveVoiceWithPlatform(harness.input, {
      ...harness.platform,
      getUserMedia: () =>
        new Promise((resolve) => {
          resolveMedia = resolve;
        }),
    });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(harness.input.createSession).not.toHaveBeenCalled();
    resolveMedia(harness.stream as unknown as MediaStream);
    await vi.advanceTimersByTimeAsync(0);
    const connection = await connectionPromise;
    expect(harness.input.createSession).toHaveBeenCalledOnce();
    harness.peer.channel.onSend = (data) => {
      if (JSON.parse(data).type === "session.close")
        harness.peer.channel.receive({ type: "session.closed" });
    };
    await connection.close();
    expect(harness.stream.audioTrack.stopped).toBe(true);
  });

  it("negotiates WebRTC, forwards known events, mutes, and waits for session closure", async () => {
    const harness = makeHarness();
    const connectionPromise = connectLiveVoiceWithPlatform(harness.input, harness.platform);
    await vi.advanceTimersByTimeAsync(0);
    const connection = await connectionPromise;

    expect(harness.onSession).toHaveBeenCalledWith("voice-session-1");
    expect(harness.peer.addedTracks).toHaveLength(1);
    expect(harness.peer.remoteDescription?.sdp).toBe("answer-sdp");

    harness.peer.channel.receive({
      type: "session.input_transcript.delta",
      delta: "hello",
      start_ms: 1,
      end_ms: 2,
    });
    harness.peer.channel.receive({
      type: "session.delegation.created",
      offset_ms: 42,
      delegation: { id: "delegation-1", target: "coding-agent" },
    });
    harness.peer.channel.receive({ type: "future.unrecognized.event", payload: 1 });
    expect(harness.onEvent.mock.calls.map(([event]) => event.type)).toEqual([
      "session.started",
      "session.input_transcript.delta",
      "session.delegation.created",
    ]);

    connection.setMuted(true);
    expect(harness.stream.audioTrack.enabled).toBe(false);
    connection.setMuted(false);
    expect(harness.stream.audioTrack.enabled).toBe(true);
    connection.send({ type: "session.commentary.append", content: "Ready." });
    expect(JSON.parse(harness.peer.channel.sent[0]!)).toEqual({
      type: "session.commentary.append",
      content: "Ready.",
    });

    harness.peer.channel.onSend = (data) => {
      if (JSON.parse(data).type === "session.close") {
        harness.peer.channel.receive({ type: "session.closed" });
      }
    };
    await connection.close();
    expect(JSON.parse(harness.peer.channel.sent.at(-1)!)).toEqual({ type: "session.close" });
    expect(harness.stream.audioTrack.stopped).toBe(true);
    expect(harness.peer.closed).toBe(true);
    expect(harness.audio.srcObject).toBeNull();
  });

  it("stops a microphone stream that resolves after abort", async () => {
    const harness = makeHarness();
    let resolveMedia!: (stream: MediaStream) => void;
    const platform: LiveVoicePlatform = {
      ...harness.platform,
      getUserMedia: () =>
        new Promise((resolve) => {
          resolveMedia = resolve;
        }),
    };
    const controller = new AbortController();
    const connectPromise = connectLiveVoiceWithPlatform(
      { ...harness.input, signal: controller.signal },
      platform,
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await expect(connectPromise).rejects.toMatchObject({ name: "AbortError" });

    resolveMedia(harness.stream as unknown as MediaStream);
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.stream.audioTrack.stopped).toBe(true);
    expect(harness.peer.closed).toBe(true);
  });

  it("reports blocked playback and unexpected network loss", async () => {
    const harness = makeHarness({ playbackBlocked: true });
    const connectionPromise = connectLiveVoiceWithPlatform(harness.input, harness.platform);
    await vi.advanceTimersByTimeAsync(0);
    const connection = await connectionPromise;
    const trackEvent = new Event("track") as RTCTrackEvent;
    Object.defineProperty(trackEvent, "streams", { value: [harness.stream] });
    harness.peer.dispatchEvent(trackEvent);
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.onPlaybackBlocked).toHaveBeenCalledOnce();

    harness.peer.setConnectionState("failed");
    expect(harness.onDisconnect).toHaveBeenCalledWith("The audio connection dropped.");
    await expect(connection.close()).resolves.toBeUndefined();
  });

  it("keeps the call through a dropped connection that recovers", async () => {
    // A screen lock or a cell handover drops packets; WebRTC reports "disconnected" and recovers.
    const harness = makeHarness();
    const connectionPromise = connectLiveVoiceWithPlatform(harness.input, harness.platform);
    await vi.advanceTimersByTimeAsync(0);
    const connection = await connectionPromise;
    harness.peer.setConnectionState("connected");

    harness.peer.setConnectionState("disconnected");
    expect(harness.onConnectionInterrupted).toHaveBeenLastCalledWith(true);
    await vi.advanceTimersByTimeAsync(20_000);
    harness.peer.setConnectionState("connected");
    expect(harness.onConnectionInterrupted).toHaveBeenLastCalledWith(false);
    await vi.advanceTimersByTimeAsync(120_000);

    expect(harness.onDisconnect).not.toHaveBeenCalled();
    expect(harness.peer.closed).toBe(false);
    const closing = connection.close();
    harness.peer.channel.receive({ type: "session.closed" });
    await expect(closing).resolves.toBeUndefined();
  });

  it("leaves no grace timer when the caller closes during an interruption", async () => {
    const harness = makeHarness();
    const connectionPromise = connectLiveVoiceWithPlatform(harness.input, harness.platform);
    await vi.advanceTimersByTimeAsync(0);
    const connection = await connectionPromise;
    harness.peer.setConnectionState("connected");
    // The provider confirms inside close(), so the transport closes before the callback returns.
    harness.peer.channel.onSend = (data) => {
      if (JSON.parse(data).type === "session.close")
        harness.peer.channel.receive({ type: "session.closed" });
    };
    // The caller hangs up as soon as it hears of the interruption.
    harness.onConnectionInterrupted.mockImplementationOnce(() => void connection.close());
    harness.peer.setConnectionState("disconnected");
    await vi.advanceTimersByTimeAsync(0);
    // No grace timer outlives the closed transport.
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(harness.onDisconnect).not.toHaveBeenCalled();
    // Closing is not a recovery, so no "false" follows the "true".
    expect(harness.onConnectionInterrupted.mock.calls).toEqual([[true]]);
  });

  it("ends the call when the connection stays dropped past the grace period", async () => {
    const harness = makeHarness();
    const connectionPromise = connectLiveVoiceWithPlatform(harness.input, harness.platform);
    await vi.advanceTimersByTimeAsync(0);
    await connectionPromise;
    harness.peer.setConnectionState("connected");

    harness.peer.setConnectionState("disconnected");
    await vi.advanceTimersByTimeAsync(29_000);
    expect(harness.onDisconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(harness.onDisconnect).toHaveBeenCalledWith("The audio connection dropped.");
    expect(harness.peer.closed).toBe(true);
  });

  it("ignores an autoplay rejection that arrives after the transport closes", async () => {
    const harness = makeHarness();
    let rejectPlayback!: (cause: Error) => void;
    harness.audio.play.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectPlayback = reject;
        }),
    );
    const connectionPromise = connectLiveVoiceWithPlatform(harness.input, harness.platform);
    await vi.advanceTimersByTimeAsync(0);
    const connection = await connectionPromise;
    const trackEvent = new Event("track") as RTCTrackEvent;
    Object.defineProperty(trackEvent, "streams", { value: [harness.stream] });
    harness.peer.dispatchEvent(trackEvent);
    harness.peer.channel.onSend = (data) => {
      if (JSON.parse(data).type === "session.close") {
        harness.peer.channel.receive({ type: "session.closed" });
      }
    };

    await connection.close();
    rejectPlayback(new Error("autoplay blocked"));
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.onPlaybackBlocked).not.toHaveBeenCalled();
  });

  it("live voice transport preserves the provider error code for closing classification", async () => {
    const harness = makeHarness();
    const connection = await connectLiveVoiceWithPlatform(harness.input, harness.platform);
    harness.peer.channel.receive({
      type: "error",
      error: { code: "context_injection_incomplete", message: "Context injection was cancelled." },
    });
    expect(harness.onEvent).toHaveBeenCalledWith({
      type: "error",
      error: { code: "context_injection_incomplete", message: "Context injection was cancelled." },
    });
    harness.peer.channel.onSend = (data) => {
      if (JSON.parse(data).type === "session.close")
        harness.peer.channel.receive({ type: "session.closed" });
    };
    await connection.close();
  });

  it("cleans up and rejects when the provider reports an error before readiness", async () => {
    const harness = makeHarness();
    harness.peer.setRemoteDescription = async (description) => {
      harness.peer.remoteDescription = description as RTCSessionDescription;
      harness.peer.channel.receive({ type: "error", error: { message: "Provider setup failed." } });
    };
    const connectionPromise = connectLiveVoiceWithPlatform(harness.input, harness.platform);
    const rejectedConnection = expect(connectionPromise).rejects.toThrow("Provider setup failed.");

    await vi.advanceTimersByTimeAsync(0);
    await rejectedConnection;

    expect(harness.onEvent).toHaveBeenCalledWith({
      type: "error",
      error: { message: "Provider setup failed." },
    });
    expect(harness.stream.audioTrack.stopped).toBe(true);
    expect(harness.peer.closed).toBe(true);
  });

  it("cleans up when ICE gathering does not complete", async () => {
    const harness = makeHarness();
    harness.peer.iceGatheringState = "gathering";
    const connectionPromise = connectLiveVoiceWithPlatform(harness.input, harness.platform);
    const rejectedConnection = expect(connectionPromise).rejects.toThrow(
      "Microphone connection setup timed out.",
    );

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(ICE_GATHERING_TIMEOUT_MS_FOR_TEST);
    await rejectedConnection;

    expect(harness.input.createSession).not.toHaveBeenCalled();
    expect(harness.stream.audioTrack.stopped).toBe(true);
    expect(harness.peer.closed).toBe(true);
  });

  it("reports an unexpected data-channel close and releases browser resources", async () => {
    const harness = makeHarness();
    const connectionPromise = connectLiveVoiceWithPlatform(harness.input, harness.platform);
    await vi.advanceTimersByTimeAsync(0);
    await connectionPromise;

    harness.peer.channel.close();

    expect(harness.onDisconnect).toHaveBeenCalledWith("The voice connection closed.");
    expect(harness.stream.audioTrack.stopped).toBe(true);
    expect(harness.peer.closed).toBe(true);
  });

  it("releases browser resources if sending the provider close event throws", async () => {
    const harness = makeHarness();
    const connectionPromise = connectLiveVoiceWithPlatform(harness.input, harness.platform);
    await vi.advanceTimersByTimeAsync(0);
    const connection = await connectionPromise;
    harness.peer.channel.throwOnSend = true;

    await expect(connection.close()).resolves.toBeUndefined();

    expect(harness.stream.audioTrack.stopped).toBe(true);
    expect(harness.peer.closed).toBe(true);
    expect(harness.audio.srcObject).toBeNull();
  });

  it("releases browser resources when the provider does not confirm close", async () => {
    const harness = makeHarness();
    const connectionPromise = connectLiveVoiceWithPlatform(harness.input, harness.platform);
    await vi.advanceTimersByTimeAsync(0);
    const connection = await connectionPromise;

    const closePromise = connection.close();
    // The drain keeps the data channel open; capture release is pinned by the next test.
    expect(harness.peer.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    await closePromise;
    expect(harness.stream.audioTrack.stopped).toBe(true);
    expect(harness.peer.closed).toBe(true);
  });

  it("live voice transport releases the microphone at close and forwards final transcript until session.closed", async () => {
    const harness = makeHarness();
    const connectionPromise = connectLiveVoiceWithPlatform(harness.input, harness.platform);
    await vi.advanceTimersByTimeAsync(0);
    const connection = await connectionPromise;
    let closed = false;

    const closePromise = connection.close().then(() => {
      closed = true;
    });

    expect(harness.stream.audioTrack.stopped).toBe(true);
    harness.peer.channel.receive({ type: "session.output_transcript.delta", delta: "Adiós." });
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toBe(false);
    expect(harness.onEvent).toHaveBeenLastCalledWith({
      type: "session.output_transcript.delta",
      delta: "Adiós.",
    });

    harness.peer.channel.receive({ type: "session.closed" });
    await closePromise;
    expect(harness.peer.closed).toBe(true);
    expect(harness.onDisconnect).not.toHaveBeenCalled();
  });

  it("fails when the provider never starts the session", async () => {
    const harness = makeHarness();
    harness.peer.setRemoteDescription = async (description) => {
      harness.peer.remoteDescription = description as RTCSessionDescription;
    };
    const connectPromise = connectLiveVoiceWithPlatform(harness.input, harness.platform);
    const rejectedConnection = expect(connectPromise).rejects.toThrow("voice connection timed out");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(SESSION_READY_TIMEOUT_MS_FOR_TEST);
    await rejectedConnection;
    expect(harness.peer.closed).toBe(true);
  });
});

const SESSION_READY_TIMEOUT_MS_FOR_TEST = 30_000;
const ICE_GATHERING_TIMEOUT_MS_FOR_TEST = 10_000;
