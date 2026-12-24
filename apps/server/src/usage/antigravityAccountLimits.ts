/**
 * Mesura: Antigravity's quota, read by the usage dock through the same `agy usage` probe the
 * composer already shows. An instance with no sign-in of its own is read through the `agy` CLI's.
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
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type { AccountLimitsRead } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "../provider/antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "../provider/AntigravityInstallation.ts";
import {
  ANTIGRAVITY_USAGE_MIN_VERSION,
  antigravityUsageOutputToLimits,
} from "../provider/antigravityUsageLimits.ts";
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
    // The probe can take 30 seconds, and the user may withdraw the access meanwhile.
    if (!(yield* input.usageAccess)) return [];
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

const TOKEN_FILE = "antigravity-oauth-token";
const decodeTokenEmail = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id_token_email: Schema.optional(Schema.String) })),
);

/**
 * The instance's probe and address, or the `agy` CLI's own sign-in while the instance has no
 * token. The CLI reads its token in place: the dock never copies or moves it.
 */
export const withAntigravityCliSignIn = Effect.fn("AntigravityAccountLimits.withCliSignIn")(
  function* (input: {
    readonly probe: Effect.Effect<AntigravityUsageProbeResult>;
    readonly accountEmail: Effect.Effect<string | undefined>;
    readonly usageAccess: Effect.Effect<boolean>;
    readonly profileDirectory: string;
    readonly authMethod: AntigravitySettings["authMethod"];
    readonly environment: NodeJS.ProcessEnv;
    readonly customExecutable: boolean;
    readonly executable: Effect.Effect<
      { readonly executablePath: string; readonly version: string | null },
      AntigravityInstallationError,
      Scope.Scope
    >;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;
    const home = input.environment.HOME;
    // Only stock `agy` on Linux reads this home's token file: macOS may use the Keychain, Windows
    // another home, and a custom launcher another HOME. Business quotas ignore their shared pool.
    if (
      platform !== "linux" ||
      input.customExecutable ||
      !home ||
      input.authMethod !== "oauth-personal"
    ) {
      return { probe: input.probe, accountEmail: input.accountEmail };
    }
    const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.environment);
    const cliTokenPath = path.join(home, ".gemini", "antigravity-cli", TOKEN_FILE);
    // A token this process cannot check counts as present, so it never yields to another account.
    const instanceHasToken = Effect.forEach([TOKEN_FILE, `${TOKEN_FILE}-unified`], (file) =>
      fs
        .exists(path.join(input.profileDirectory, "antigravity-acp", file))
        .pipe(Effect.orElseSucceed(() => true)),
    ).pipe(Effect.map((present) => present.includes(true)));
    // The session marker makes `agy` use its unified account, which this file does not name.
    const cliFileEmail = Effect.gen(function* () {
      if (yield* fs.exists(`${cliTokenPath}-unified-session`)) return undefined;
      const token = decodeTokenEmail(yield* fs.readFileString(cliTokenPath));
      return Option.getOrUndefined(token)?.id_token_email?.trim() || undefined;
    }).pipe(Effect.orElseSucceed(() => undefined));

    const readCliSignIn = Effect.gen(function* () {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const executable = yield* input.executable;
      if (
        executable.version !== null &&
        compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
      ) {
        return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
      }
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-agy-cli-usage-" });
      const logFile = path.join(cwd, "usage.log");
      const env = antigravityUsageEnvironment(platform, input.environment, home, caBundlePath);
      const args = ["--log-file", logFile, "usage", "--json"];
      const resolved = yield* resolveSpawnCommand(executable.executablePath, args, { env });
      const emailBefore = yield* cliFileEmail;
      // Resolving the executable can start a download, long after the reader's own check.
      if (!(yield* input.usageAccess)) {
        return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
      }
      const child = yield* spawner.spawn(
        ChildProcess.make(resolved.command, resolved.args, {
          cwd,
          env,
          extendEnv: false,
          shell: resolved.shell,
          stdin: "ignore",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
          collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (Number(exitCode) !== 0) {
        const signedOutOrOld = /please sign in|unexpected argument "usage"/i.test(stderr.text);
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: signedOutOrOld ? "unsupported" : "probeFailed",
        });
      }
      const limits = antigravityUsageOutputToLimits(stdout.text, checkedAt);
      // Upstream's probe reads the same line. It names the account this invocation used, while the
      // token file proves it only if no sign-in replaced it during the read.
      const log = yield* fs.readFileString(logFile).pipe(Effect.orElseSucceed(() => ""));
      const logEmail = /applyAuthResult: email=([^,\s@]+@[^,\s@]+), authMethod=/u.exec(log)?.[1];
      const emailAfter = yield* cliFileEmail;
      return {
        ...limits,
        cliEmail: logEmail ?? (emailBefore === emailAfter ? emailAfter : undefined),
      };
    }).pipe(
      Effect.scoped,
      Effect.timeout("30 seconds"),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(now),
            reason: "probeFailed",
          }),
        ),
      ),
    );

    return {
      probe: Effect.flatMap(
        instanceHasToken,
        (present): Effect.Effect<AntigravityUsageProbeResult> =>
          present ? input.probe : readCliSignIn,
      ),
      accountEmail: Effect.flatMap(instanceHasToken, (present) =>
        present ? input.accountEmail : cliFileEmail,
      ),
    };
  },
);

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
