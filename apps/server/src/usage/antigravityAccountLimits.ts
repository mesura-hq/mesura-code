/**
 * Mesura: Antigravity's quota, read by the usage dock through the same `agy usage` probe the
 * composer already shows, so the dock opens no second route to Google.
 *
 * @module usage/antigravityAccountLimits
 */
import {
  ACCOUNT_LIMITS_IDENTIFIER_MAX_LENGTH,
  accountLimitsSubscriptionKey,
  boundedAccountLimitsLabel,
  type AccountLimitsWindow,
} from "@t3tools/contracts/accountLimits";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { AccountLimitsRead } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type NormalizedAccountLimits, windowIdAndLabel } from "./accountLimitsNormalize.ts";

const decodeUsageLimits = Schema.decodeUnknownOption(ServerProviderUsageLimits);

/** The quota probe's answer, with the address it saw for the token it read. */
type AntigravityUsageProbeResult = ServerProviderUsageLimits & {
  readonly cliEmail?: string | undefined;
};

/** How long a probe that found nothing to read (no sign-in, old agy) is not repeated. */
const UNSUPPORTED_QUIET_MS = 5 * 60_000;

/**
 * One instance's dock reader, keyed by Google address so an account folds across machines.
 * No access, no sign-in or an old `agy` report no subscription. Such a probe is not repeated
 * for a quiet window, unless the access or the signed-in address changes.
 */
export function makeAntigravityAccountLimitsReader(input: {
  /** Retries by itself when the sign-in changes under it, so its address and quota match. */
  readonly probe: Effect.Effect<AntigravityUsageProbeResult>;
  readonly usageAccess: Effect.Effect<boolean>;
  readonly accountEmail: Effect.Effect<string | undefined>;
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
}): () => Effect.Effect<ReadonlyArray<AccountLimitsRead>, ProviderDriverError> {
  let quiet: { readonly sinceMs: number; readonly email: string | undefined } | undefined;
  return Effect.fn("AntigravityAccountLimits.read")(function* (): Effect.fn.Return<
    ReadonlyArray<AccountLimitsRead>,
    ProviderDriverError
  > {
    if (!(yield* input.usageAccess)) {
      quiet = undefined;
      return [];
    }
    const signedInEmail = yield* input.accountEmail;
    const nowMs = yield* Clock.currentTimeMillis;
    // A clock that moved back before the quiet window began releases it, not extends it.
    const quietAgeMs = quiet === undefined ? -1 : nowMs - quiet.sinceMs;
    if (quiet?.email === signedInEmail && quietAgeMs >= 0 && quietAgeMs < UNSUPPORTED_QUIET_MS) {
      return [];
    }
    quiet = undefined;
    const { cliEmail, ...limits } = yield* input.probe;
    if (limits.unavailable?.reason === "unsupported") {
      quiet = { sinceMs: nowMs, email: signedInEmail };
      return [];
    }
    if (limits.unavailable !== undefined || limits.windows.length === 0) {
      return yield* new ProviderDriverError({
        driver: input.driver,
        instanceId: input.instanceId,
        detail: limits.unavailable?.message ?? "Failed to read Antigravity account limits.",
      });
    }
    // Often known only after the probe: the CLI logs an address the token file can lack.
    const email = boundedAccountLimitsLabel(cliEmail ?? "");
    const account =
      email === null
        ? null
        : {
            key: accountLimitsSubscriptionKey({ namespace: "antigravity", identifier: email }),
            label: email,
          };
    return [
      {
        payload: limits,
        // A key past the contract's bound would fail the whole summary; the instance row is safe.
        ...(account === null || account.key.length > ACCOUNT_LIMITS_IDENTIFIER_MAX_LENGTH
          ? {}
          : { account }),
      },
    ];
  });
}

/** The model group in a window label such as "Claude and GPT weekly"; Gemini's own omit it. */
function windowFamily(label: string): string {
  return label.replace(/\s*\b(?:session|weekly)$/iu, "") || "Gemini";
}

/** Probe windows with the dock's short lengths ("Gemini · 5h"), so every vendor's bars read alike. */
export function normalizeAntigravityAccountLimits(value: unknown): NormalizedAccountLimits | null {
  const limits = Option.getOrNull(decodeUsageLimits(value));
  if (limits === null || limits.windows.length === 0) return null;
  const windows = limits.windows.map((window): AccountLimitsWindow => {
    const minutes = window.windowDurationMins ?? null;
    return {
      id: window.id,
      label:
        minutes === null
          ? window.label
          : `${windowFamily(window.label)} · ${windowIdAndLabel(minutes).label}`,
      usedPercent: window.usedPercent,
      resetsAt: window.resetsAt ?? null,
      windowMinutes: minutes,
    };
  });
  return { plan: null, windows };
}
