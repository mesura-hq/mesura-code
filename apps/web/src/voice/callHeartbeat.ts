import { VoiceConversationError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * How long a call keeps beating through failures. The server ends a session 60 s after its last
 * heartbeat (HEARTBEAT_LEASE_MS in apps/server/src/voice/VoiceSessionManager.ts); the client gives
 * up first so it can say why, instead of learning it from a closed session.
 */
export const HEARTBEAT_GIVE_UP_MS = 45_000;

const isVoiceConversationError = Schema.is(VoiceConversationError);

/**
 * Whether a failed heartbeat ends the call. Only the server's 404 is final: the session is gone.
 * A lost request is what a locked phone or a dead zone produces, and the next beat may succeed.
 */
export function heartbeatFailureEndsCall(input: {
  readonly cause: unknown;
  readonly lastSuccessAt: number;
  readonly now: number;
}): boolean {
  if (isVoiceConversationError(input.cause) && input.cause.status === 404) return true;
  return input.now - input.lastSuccessAt >= HEARTBEAT_GIVE_UP_MS;
}
