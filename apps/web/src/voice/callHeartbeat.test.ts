// Entry point: startCallHeartbeat, which keeps a call's server session alive and decides when it
// is lost.
import { VoiceConversationError } from "@t3tools/contracts/voiceConversation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { HEARTBEAT_GIVE_UP_MS, startCallHeartbeat } from "./callHeartbeat";

const networkError = new Error("Failed to fetch");
const sessionGone = new VoiceConversationError({
  message: "That voice session is unavailable.",
  status: 404,
});

describe("call heartbeat", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("beats as soon as the session exists, then every 10 s", async () => {
    const beat = vi.fn(async () => undefined);
    const heartbeat = startCallHeartbeat({ beat, onLost: vi.fn() });
    // The server's lease starts at session creation, so the first beat cannot wait.
    expect(beat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(beat).toHaveBeenCalledTimes(3);
    heartbeat.stop();
  });

  it("rides out about 40 s of failed beats when a later one gets through", async () => {
    const onLost = vi.fn();
    const beat = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(networkError)
      .mockRejectedValueOnce(networkError)
      .mockRejectedValueOnce(networkError)
      .mockResolvedValue(undefined);
    const heartbeat = startCallHeartbeat({ beat, onLost });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onLost).not.toHaveBeenCalled();
    heartbeat.stop();
  });

  it("gives up 45 s after the last acknowledged beat, even when a beat never settles", async () => {
    const onLost = vi.fn();
    // A dead zone can leave a request hanging; the deadline must not wait for it.
    const beat = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(undefined)
      .mockReturnValue(new Promise(() => undefined));
    startCallHeartbeat({ beat, onLost });
    await vi.advanceTimersByTimeAsync(HEARTBEAT_GIVE_UP_MS - 1);
    expect(onLost).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onLost).toHaveBeenCalledWith(null);
    // Below the server's 60 s lease, so the client says why the call ended.
    expect(HEARTBEAT_GIVE_UP_MS).toBeLessThan(60_000);
  });

  it("counts the deadline from when an acknowledged beat was sent, not when its reply came", async () => {
    const onLost = vi.fn();
    let acknowledge!: () => void;
    // The beat at 10 s renews the lease on the server, but its reply arrives at 30 s.
    const beat = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise<void>((resolve) => (acknowledge = resolve)))
      .mockReturnValue(new Promise(() => undefined));
    startCallHeartbeat({ beat, onLost });
    await vi.advanceTimersByTimeAsync(30_000);
    acknowledge();
    await vi.advanceTimersByTimeAsync(24_999);
    expect(onLost).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // 55 s: 45 s after that beat was sent, before the server's lease from it ends at 70 s.
    expect(onLost).toHaveBeenCalledWith(null);
  });

  it("ends at once when the server no longer has the session", async () => {
    const onLost = vi.fn();
    startCallHeartbeat({ beat: vi.fn(async () => Promise.reject(sessionGone)), onLost });
    await vi.advanceTimersByTimeAsync(0);
    expect(onLost).toHaveBeenCalledWith(sessionGone);
  });

  it("ignores results after the call stopped it", async () => {
    const onLost = vi.fn();
    let rejectBeat!: (cause: unknown) => void;
    const heartbeat = startCallHeartbeat({
      beat: () => new Promise((_resolve, reject) => (rejectBeat = reject)),
      onLost,
    });
    heartbeat.stop();
    rejectBeat(sessionGone);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onLost).not.toHaveBeenCalled();
  });
});
