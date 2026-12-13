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
  ServerProviderUsageLimits,
  type AccountLimitsWindow,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import type { AccountLimitsRead } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type NormalizedAccountLimits, windowIdAndLabel } from "./accountLimitsNormalize.ts";

const decodeUsageLimits = Schema.decodeUnknownOption(ServerProviderUsageLimits);

/** How long a probe that found nothing to read (no sign-in, old agy) is not repeated. */
const UNSUPPORTED_QUIET_MS = 5 * 60_000;

/**
 * One instance's dock reader, keyed by Google address so an account folds across machines.
 * No access, no sign-in or an old `agy` report no subscription. Such a probe is not repeated
 * for a quiet window, unless the access or the signed-in address changes.
 */
export function makeAntigravityAccountLimitsReader(input: {
  readonly probe: Effect.Effect<ServerProviderUsageLimits>;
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
    const emailBefore = yield* input.accountEmail;
    const nowMs = yield* Clock.currentTimeMillis;
    // A clock that moved back before the quiet window began releases it, not extends it.
    const quietAgeMs = quiet === undefined ? -1 : nowMs - quiet.sinceMs;
    if (quiet?.email === emailBefore && quietAgeMs >= 0 && quietAgeMs < UNSUPPORTED_QUIET_MS) {
      return [];
    }
    quiet = undefined;
    const limits = yield* input.probe;
    if (limits.unavailable?.reason === "unsupported") {
      quiet = { sinceMs: nowMs, email: emailBefore };
      return [];
    }
    // The probe copies the token when it starts; a sign-in that changed since would key one
    // account's quota under another's address.
    if ((yield* input.accountEmail) !== emailBefore) {
      return yield* new ProviderDriverError({
        driver: input.driver,
        instanceId: input.instanceId,
        detail: "The Antigravity account changed during the limits read.",
      });
    }
    if (limits.unavailable !== undefined || limits.windows.length === 0) {
      return yield* new ProviderDriverError({
        driver: input.driver,
        instanceId: input.instanceId,
        detail: limits.unavailable?.message ?? "Failed to read Antigravity account limits.",
      });
    }
    const email = boundedAccountLimitsLabel(emailBefore ?? "");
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

const decodeTokenEmail = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id_token_email: Schema.optional(Schema.String) })),
);

/**
 * The instance's address, else the `agy` CLI's own sign-in, which the probe reads when the
 * instance has no token of its own. Without it that machine's row names no account and the same
 * account shows twice.
 */
export const antigravityAccountEmailWithCliFallback = Effect.fn(
  "AntigravityAccountLimits.accountEmail",
)(function* (input: {
  readonly accountEmail: Effect.Effect<string | undefined>;
  readonly fileSystem: FileSystem.FileSystem;
  readonly profileTokenPath: string;
  readonly home: string | undefined;
  readonly platform: NodeJS.Platform;
  /** A custom executable may run `agy` under another HOME than the one read here. */
  readonly customExecutable: boolean;
}) {
  const email = yield* input.accountEmail;
  // Only stock `agy` on Linux pins the CLI to this file: macOS may read the Keychain and Windows
  // another home, so elsewhere the file could name an account other than the one the probe read.
  if (email !== undefined || !input.home || input.platform !== "linux" || input.customExecutable)
    return email;
  if (yield* input.fileSystem.exists(input.profileTokenPath).pipe(Effect.orElseSucceed(() => true)))
    return undefined;
  const text = yield* input.fileSystem
    .readFileString(`${input.home}/.gemini/antigravity-cli/antigravity-oauth-token`)
    .pipe(Effect.orElseSucceed(() => ""));
  return Option.getOrUndefined(decodeTokenEmail(text))?.id_token_email?.trim() || undefined;
});

/** "Gemini" from "Gemini Models · Weekly": the group before the separator, without "Models". */
function windowFamily(label: string): string | null {
  const separator = label.indexOf(" · ");
  if (separator === -1) return null;
  return label.slice(0, separator).replace(/\s+models$/iu, "") || null;
}

/** Probe windows with the dock's short lengths ("Gemini · 5h"), so every vendor's bars read alike. */
export function normalizeAntigravityAccountLimits(value: unknown): NormalizedAccountLimits | null {
  const limits = Option.getOrNull(decodeUsageLimits(value));
  if (limits === null || limits.windows.length === 0) return null;
  const windows = limits.windows.map((window): AccountLimitsWindow => {
    const minutes = window.windowDurationMins ?? null;
    const family = windowFamily(window.label);
    return {
      id: window.id,
      label:
        family === null || minutes === null
          ? window.label
          : `${family} · ${windowIdAndLabel(minutes).label}`,
      usedPercent: window.usedPercent,
      resetsAt: window.resetsAt ?? null,
      windowMinutes: minutes,
    };
  });
  return { plan: null, windows };
}
