/**
 * Mesura: the machine code and display text a client failure is reported with. The code is the
 * error's `_tag`, so the server log groups failures the same way the client branches on them.
 */
import * as Cause from "effect/Cause";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { errorDisplayMessage } from "../errors/translatable.ts";

export interface ClientFailureReason {
  readonly code: string;
  readonly message: string;
  /** Facts the message cannot carry, such as the connection phase behind a blocked file. */
  readonly detail?: Readonly<Record<string, unknown>>;
}

/** The text a failed environment request shows: the error's own, or a generic sentence. */
export function failureDisplayMessage(error: unknown, resolve: MFunctionType = mFallback): string {
  return (
    (error instanceof Error ? errorDisplayMessage(error, resolve) : null) ??
    resolve(msg("The environment request failed."))
  );
}

function errorTag(error: unknown): string | null {
  return typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    typeof error._tag === "string" &&
    error._tag.length > 0
    ? error._tag
    : null;
}

export function clientFailureReasonFromError(
  error: unknown,
  resolve: MFunctionType = mFallback,
): ClientFailureReason {
  return { code: errorTag(error) ?? "defect", message: failureDisplayMessage(error, resolve) };
}

export function clientFailureReasonFromCause(
  cause: Cause.Cause<unknown>,
  resolve: MFunctionType = mFallback,
): ClientFailureReason {
  if (Cause.hasInterruptsOnly(cause)) {
    return { code: "interrupted", message: resolve(msg("The request was interrupted.")) };
  }
  return clientFailureReasonFromError(Cause.squash(cause), resolve);
}
