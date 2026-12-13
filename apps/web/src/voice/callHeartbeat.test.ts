// Entry point: heartbeatFailureEndsCall, which the call's heartbeat consults on each failed beat.
import { VoiceConversationError } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { HEARTBEAT_GIVE_UP_MS, heartbeatFailureEndsCall } from "./callHeartbeat";

const lastSuccessAt = 1_000_000;
const networkError = new Error("Failed to fetch");

describe("call heartbeat", () => {
  it("rides out a network failure while the server still holds the session", () => {
    // A locked phone or a dead zone loses requests; the server keeps the call for 60 s.
    expect(
      heartbeatFailureEndsCall({ cause: networkError, lastSuccessAt, now: lastSuccessAt + 30_000 }),
    ).toBe(false);
  });

  it("ends the call before the server's lease would end it anyway", () => {
    expect(
      heartbeatFailureEndsCall({
        cause: networkError,
        lastSuccessAt,
        now: lastSuccessAt + HEARTBEAT_GIVE_UP_MS,
      }),
    ).toBe(true);
    expect(HEARTBEAT_GIVE_UP_MS).toBeLessThan(60_000);
  });

  it("ends the call at once when the server no longer has the session", () => {
    const gone = new VoiceConversationError({
      message: "That voice session is unavailable.",
      status: 404,
    });
    expect(heartbeatFailureEndsCall({ cause: gone, lastSuccessAt, now: lastSuccessAt + 1 })).toBe(
      true,
    );
  });

  it("treats a server error as transient", () => {
    const busy = new VoiceConversationError({ message: "Try again.", status: 503 });
    expect(heartbeatFailureEndsCall({ cause: busy, lastSuccessAt, now: lastSuccessAt + 1 })).toBe(
      false,
    );
  });
});
