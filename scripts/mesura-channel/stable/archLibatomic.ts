// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- Synchronous local host Arch Linux detection for prepare.ts outside Effect.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export class CliArchiveArchLibatomicGuardError extends Schema.TaggedError<CliArchiveArchLibatomicGuardError>()(
  "CliArchiveArchLibatomicGuardError",
  {
    reason: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Cannot use --use-system-libatomic (${this.reason}): ${this.detail}`;
  }
}

/** Returns true only when `/etc/os-release` identifies Arch Linux (`ID=arch`). */
export function isArchLinuxOsRelease(content: string): boolean {
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith("ID=")) continue;
    const value = line
      .slice("ID=".length)
      .trim()
      .replace(/^["']|["']$/gu, "");
    return value === "arch";
  }
  return false;
}

/** Detects whether the current host is a local Arch Linux x64 machine. */
export function isLocalArchLinuxHost(input?: {
  readonly platform?: string;
  readonly arch?: string;
  readonly osReleasePath?: string;
}): boolean {
  const platform = input?.platform ?? NodeOS.platform();
  const arch = input?.arch ?? NodeOS.arch();
  if (platform !== "linux" || arch !== "x64") return false;
  try {
    const content = NodeFS.readFileSync(input?.osReleasePath ?? "/etc/os-release", "utf8");
    return isArchLinuxOsRelease(content);
  } catch {
    return false;
  }
}

/** Parses `LC_ALL=C pacman -Qo <path>` output into package name and version. */
export function parsePacmanOwnerOutput(
  output: string,
): { readonly packageName: string; readonly version: string } | undefined {
  const match = /\bis owned by\s+(\S+)\s+(\S+)\s*$/mu.exec(output.trim());
  if (match === null) return undefined;
  const packageName = match[1];
  const version = match[2];
  if (packageName === undefined || version === undefined) return undefined;
  return { packageName, version };
}

/** Verifies local Arch Linux x64 system libatomic via `ldd` and `pacman -Qo` without bundling it. */
export const verifyLocalArchSystemLibatomic = Effect.fn("verifyLocalArchSystemLibatomic")(
  function* (input: {
    readonly platform: string;
    readonly targetKey: string;
    readonly hostKey: string;
    readonly executablePath: string;
    readonly osReleasePath?: string;
  }) {
    if (input.platform !== "linux") {
      return yield* new CliArchiveArchLibatomicGuardError({
        reason: "non-linux-target",
        detail: `Target platform is ${input.platform}; --use-system-libatomic is Linux-only.`,
      });
    }
    if (input.targetKey !== input.hostKey) {
      return yield* new CliArchiveArchLibatomicGuardError({
        reason: "cross-architecture-forbidden",
        detail: `Target ${input.targetKey} does not match host ${input.hostKey}; local-only system libatomic cannot be used for cross-builds.`,
      });
    }

    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const osReleasePath = input.osReleasePath ?? "/etc/os-release";
    const osRelease = yield* fs.readFileString(osReleasePath).pipe(
      Effect.mapError(
        (cause) =>
          new CliArchiveArchLibatomicGuardError({
            reason: "missing-os-release",
            detail: `Could not read ${osReleasePath} to verify Arch Linux host identity.`,
            cause,
          }),
      ),
    );
    if (!isArchLinuxOsRelease(osRelease)) {
      return yield* new CliArchiveArchLibatomicGuardError({
        reason: "non-arch-host",
        detail: `${osReleasePath} does not identify ID=arch; omit --use-system-libatomic to produce the portable archive.`,
      });
    }

    const ldd = yield* spawner.string(ChildProcess.make("ldd", [input.executablePath])).pipe(
      Effect.mapError(
        (cause) =>
          new CliArchiveArchLibatomicGuardError({
            reason: "ldd-failed",
            detail: `ldd failed for ${input.executablePath}: ${String(cause)}`,
            cause,
          }),
      ),
    );
    const source = /libatomic\.so\.1 => (\/\S+)/.exec(ldd)?.[1];
    if (source === undefined) {
      return yield* new CliArchiveArchLibatomicGuardError({
        reason: "libatomic-unresolved",
        detail: `ldd did not resolve libatomic.so.1 for ${input.executablePath}. Install the Arch libatomic package on this host.`,
      });
    }

    const realSource = yield* fs.realPath(source).pipe(
      Effect.mapError(
        (cause) =>
          new CliArchiveArchLibatomicGuardError({
            reason: "libatomic-realpath-failed",
            detail: `Could not resolve real path for ${source}.`,
            cause,
          }),
      ),
    );

    const pacmanOutput = yield* spawner
      .string(
        ChildProcess.make("pacman", ["-Qo", realSource], {
          env: { ...process.env, LC_ALL: "C" },
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new CliArchiveArchLibatomicGuardError({
              reason: "pacman-owner-failed",
              detail: `pacman -Qo ${realSource} failed: ${String(cause)}`,
              cause,
            }),
        ),
      );
    const owner = parsePacmanOwnerOutput(pacmanOutput);
    if (owner === undefined) {
      return yield* new CliArchiveArchLibatomicGuardError({
        reason: "pacman-owner-unrecognized",
        detail: `Could not confirm Arch package ownership for ${realSource}.`,
      });
    }

    yield* Effect.log(
      `[cli-archive] Verified local Arch Linux system libatomic (${source}, owned by ${owner.packageName} ${owner.version}); skipping bundling (local-only archive).`,
    );
    return {
      source,
      realSource,
      packageName: owner.packageName,
      version: owner.version,
    };
  },
);
