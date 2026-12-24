import { VoiceConversationError } from "@t3tools/contracts/voiceConversation";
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
  readonly now: () => number;
  readonly setInterval: (run: () => void, ms: number) => unknown;
  readonly clearInterval: (handle: unknown) => void;
  readonly setTimeout: (run: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
}

const browserTimers: CallHeartbeatTimers = {
  now: () => Date.now(),
  setInterval: (run, ms) => globalThis.setInterval(run, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
  setTimeout: (run, ms) => globalThis.setTimeout(run, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Keeps a call's session alive from the server's confirmation, beating at once and every 10 s.
 * Lost or stalled beats are ridden out; a deadline counted from the newest acknowledged beat's
 * send time (when the server renewed its lease) decides instead of any reply. A 404 is final.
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
  // Send time of the newest acknowledged beat: the moment the server last renewed the lease.
  let renewedAt = timers.now();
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
    const remaining = renewedAt + HEARTBEAT_GIVE_UP_MS - timers.now();
    if (remaining <= 0) lose(null);
    else deadline = timers.setTimeout(() => lose(null), remaining);
  };
  const beat = () => {
    const sentAt = timers.now();
    input.beat().then(
      () => {
        if (stopped || sentAt < renewedAt) return;
        renewedAt = sentAt;
        armDeadline();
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
