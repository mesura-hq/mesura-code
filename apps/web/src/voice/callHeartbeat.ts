import { VoiceConversationError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * How long a call keeps beating without an acknowledged beat. The server ends a session 60 s
 * after its last heartbeat (HEARTBEAT_LEASE_MS in apps/server/src/voice/VoiceSessionManager.ts);
 * the client gives up first so it can say why, instead of learning it from a closed session.
 */
export const HEARTBEAT_GIVE_UP_MS = 45_000;
/** Short enough that a beat after three failed ones still lands before the 45 s deadline. */
export const HEARTBEAT_INTERVAL_MS = 10_000;

const isVoiceConversationError = Schema.is(VoiceConversationError);

/** The server's 404: it no longer has the session, so no later beat can succeed. */
export function heartbeatSessionGone(cause: unknown): boolean {
  return isVoiceConversationError(cause) && cause.status === 404;
}

export interface CallHeartbeatTimers {
  readonly setInterval: (run: () => void, ms: number) => unknown;
  readonly clearInterval: (handle: unknown) => void;
  readonly setTimeout: (run: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
}

const browserTimers: CallHeartbeatTimers = {
  setInterval: (run, ms) => globalThis.setInterval(run, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
  setTimeout: (run, ms) => globalThis.setTimeout(run, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Keeps a call's server session alive from the moment the server confirms it. It beats at once
 * and every 10 s. A lost or stalled beat, which a locked phone or a dead zone produces, is ridden
 * out: a separate deadline, reset by each acknowledged beat, decides, so a request that never
 * settles cannot push the decision past the server's lease. Only the server's 404 is final at once.
 */
export function startCallHeartbeat(input: {
  readonly beat: () => Promise<unknown>;
  /** The session is lost: `cause` is the 404, or null when the deadline passed. */
  readonly onLost: (cause: unknown) => void;
  readonly timers?: CallHeartbeatTimers;
}): { readonly stop: () => void } {
  const timers = input.timers ?? browserTimers;
  let stopped = false;
  let deadline: unknown;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    timers.clearInterval(interval);
    timers.clearTimeout(deadline);
  };
  const lose = (cause: unknown) => {
    if (stopped) return;
    stop();
    input.onLost(cause);
  };
  const armDeadline = () => {
    timers.clearTimeout(deadline);
    deadline = timers.setTimeout(() => lose(null), HEARTBEAT_GIVE_UP_MS);
  };
  const beat = () => {
    input.beat().then(
      () => {
        if (!stopped) armDeadline();
      },
      (cause: unknown) => {
        if (heartbeatSessionGone(cause)) lose(cause);
      },
    );
  };
  armDeadline();
  const interval = timers.setInterval(beat, HEARTBEAT_INTERVAL_MS);
  beat();
  return { stop };
}
