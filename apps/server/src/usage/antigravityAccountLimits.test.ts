import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import {
  makeAntigravityAccountLimitsReader,
  normalizeAntigravityAccountLimits,
  withAntigravityCliSignIn,
} from "./antigravityAccountLimits.ts";

// The shape `agy usage --json` produces through `antigravityUsageLimits.ts`.
const signedInLimits: ServerProviderUsageLimits = {
  checkedAt: "2026-12-12T22:11:00.000Z",
  windows: [
    {
      id: "gemini-5h",
      kind: "session",
      label: "Session",
      usedPercent: 0,
      resetsAt: "2026-12-13T03:10:58.000Z",
      windowDurationMins: 300,
    },
    {
      id: "gemini-weekly",
      kind: "weekly",
      label: "Weekly",
      usedPercent: 99.85,
      resetsAt: "2026-12-13T03:32:22.000Z",
      windowDurationMins: 7 * 24 * 60,
    },
    {
      id: "3p-weekly",
      kind: "weekly",
      label: "Claude and GPT weekly",
      usedPercent: 0,
      windowDurationMins: 7 * 24 * 60,
    },
    { id: "gemini-quota", kind: "other", label: "Gemini Daily Quota", usedPercent: 3 },
  ],
};

function read(
  limits: ServerProviderUsageLimits,
  options: { readonly allowed?: boolean; readonly email?: string } = {},
) {
  return makeAntigravityAccountLimitsReader({
    probe: Effect.succeed({ ...limits, cliEmail: options.email }),
    usageAccess: Effect.succeed(options.allowed ?? true),
    accountEmail: Effect.succeed(options.email),
    driver: ProviderDriverKind.make("antigravity"),
    instanceId: ProviderInstanceId.make("antigravity"),
  })();
}

it.effect("keys a signed-in reading by its Google address so machines fold into one row", () =>
  Effect.gen(function* () {
    const reads = yield* read(signedInLimits, { email: "dev@example.com" });
    assert.deepEqual(
      reads.map((entry) => entry.account),
      [{ key: "antigravity:dev@example.com", label: "dev@example.com" }],
    );
    // With no address the service falls back to the instance's own row.
    const unnamed = yield* read(signedInLimits);
    assert.equal(unnamed[0]?.account, undefined);
  }),
);

it.effect("keys the first reading by an address only the probe could learn", () =>
  Effect.gen(function* () {
    // The token file has no address until the CLI's own log names it.
    const reads = yield* makeAntigravityAccountLimitsReader({
      probe: Effect.succeed({ ...signedInLimits, cliEmail: "dev@example.com" }),
      usageAccess: Effect.succeed(true),
      accountEmail: Effect.undefined,
      driver: ProviderDriverKind.make("antigravity"),
      instanceId: ProviderInstanceId.make("antigravity"),
    })();
    assert.equal(reads[0]?.account?.key, "antigravity:dev@example.com");
    assert.deepEqual(reads[0]?.payload, signedInLimits);
  }),
);

it.effect("falls back to the instance row when the address would overflow the key", () =>
  Effect.gen(function* () {
    const reads = yield* read(signedInLimits, { email: `${"a".repeat(240)}@example.com` });
    assert.equal(reads.length, 1);
    assert.equal(reads[0]?.account, undefined);
  }),
);

it.effect("reports no subscription until the user grants usage access", () =>
  Effect.gen(function* () {
    const probed = { ran: false };
    const reads = yield* makeAntigravityAccountLimitsReader({
      probe: Effect.sync(() => {
        probed.ran = true;
        return signedInLimits;
      }),
      usageAccess: Effect.succeed(false),
      accountEmail: Effect.succeed("dev@example.com"),
      driver: ProviderDriverKind.make("antigravity"),
      instanceId: ProviderInstanceId.make("antigravity"),
    })();
    assert.deepEqual(reads, []);
    assert.isFalse(probed.ran);
  }),
);

it.effect("drops a reading whose access the user withdrew while the probe ran", () =>
  Effect.gen(function* () {
    let allowed = true;
    const reads = yield* makeAntigravityAccountLimitsReader({
      probe: Effect.sync(() => {
        allowed = false;
        return signedInLimits;
      }),
      usageAccess: Effect.sync(() => allowed),
      accountEmail: Effect.succeed("dev@example.com"),
      driver: ProviderDriverKind.make("antigravity"),
      instanceId: ProviderInstanceId.make("antigravity"),
    })();
    assert.deepEqual(reads, []);
  }),
);

it.effect("reports no subscription when the probe cannot apply (no sign-in, old agy)", () =>
  Effect.gen(function* () {
    const reads = yield* read({
      checkedAt: "2026-12-12T22:11:00.000Z",
      windows: [],
      unavailable: { reason: "unsupported", message: "Update Antigravity to 1.5.22 or newer." },
    });
    assert.deepEqual(reads, []);
  }),
);

it.effect("fails a read when the probe could not reach the quota", () =>
  Effect.gen(function* () {
    const error = yield* read({
      checkedAt: "2026-12-12T22:11:00.000Z",
      windows: [],
      unavailable: { reason: "probeFailed", message: "Could not read Antigravity limits." },
    }).pipe(Effect.flip);
    assert.equal(error._tag, "ProviderDriverError");
    assert.equal(error.detail, "Could not read Antigravity limits.");
  }),
);

it.effect("probes a signed-out instance once per quiet window, sooner after a change", () =>
  Effect.gen(function* () {
    const state = { probes: 0, allowed: true, email: undefined as string | undefined };
    const readLimits = makeAntigravityAccountLimitsReader({
      probe: Effect.sync(() => {
        state.probes += 1;
        return state.email === undefined
          ? {
              checkedAt: "2026-12-12T22:11:00.000Z",
              windows: [],
              unavailable: { reason: "unsupported" as const, message: "Sign in with Google." },
            }
          : { ...signedInLimits, cliEmail: state.email };
      }),
      usageAccess: Effect.sync(() => state.allowed),
      accountEmail: Effect.sync(() => state.email),
      driver: ProviderDriverKind.make("antigravity"),
      instanceId: ProviderInstanceId.make("antigravity"),
    });

    assert.deepEqual(yield* readLimits(), []);
    yield* TestClock.adjust("1 minute");
    assert.deepEqual(yield* readLimits(), []);
    assert.equal(state.probes, 1);

    yield* TestClock.adjust("5 minutes");
    yield* readLimits();
    assert.equal(state.probes, 2);

    // A clock moved back before the quiet window began releases it.
    yield* TestClock.adjust("1 minute");
    yield* readLimits();
    assert.equal(state.probes, 2);
    yield* TestClock.setTime(0);
    yield* readLimits();
    assert.equal(state.probes, 3);

    // Revoking and granting access again reads at once.
    state.allowed = false;
    yield* readLimits();
    state.allowed = true;
    yield* readLimits();
    assert.equal(state.probes, 4);

    // So does a Google sign-in.
    state.email = "dev@example.com";
    const reads = yield* readLimits();
    assert.equal(state.probes, 5);
    assert.equal(reads[0]?.account?.key, "antigravity:dev@example.com");
  }),
);

it("names probe windows by model family and the dock's short lengths", () => {
  const normalized = normalizeAntigravityAccountLimits(signedInLimits);
  assert.deepEqual(
    normalized?.windows.map((window) => [
      window.id,
      window.label,
      window.usedPercent,
      window.resetsAt,
      window.windowMinutes,
    ]),
    [
      ["gemini-5h", "Gemini · 5h", 0, "2026-12-13T03:10:58.000Z", 300],
      ["gemini-weekly", "Gemini · 7d", 99.85, "2026-12-13T03:32:22.000Z", 7 * 24 * 60],
      ["3p-weekly", "Claude and GPT · 7d", 0, null, 7 * 24 * 60],
      // No window length: the probe's own label stays.
      ["gemini-quota", "Gemini Daily Quota", 3, null, null],
    ],
  );
  assert.equal(normalizeAntigravityAccountLimits({ windows: "nope" }), null);
});

const CLI_USAGE_OUTPUT = JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.25 }],
        },
      ],
    },
  },
});
const LOG_CLI_ADDRESS = `echo 'I1213 18:43:30.8 1 server_oauth.go:314] applyAuthResult: email=cli@example.com, authMethod=consumer' > "$2"`;

/** A machine whose only sign-in is the `agy` CLI's, with `script` as its `agy`. */
const cliOnlyMachine = Effect.fn("cliOnlyMachine")(function* (script: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-agy-cli-" });
  const home = path.join(root, "home");
  const instanceDirectory = path.join(root, "profile", "antigravity-acp");
  const cliToken = path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  yield* fs.makeDirectory(path.dirname(cliToken), { recursive: true });
  yield* fs.makeDirectory(instanceDirectory, { recursive: true });
  yield* fs.writeFileString(
    cliToken,
    JSON.stringify({ token: "cli-secret", id_token_email: "file@example.com" }),
  );
  const executablePath = path.join(root, "agy");
  yield* fs.writeFileString(executablePath, `#!/bin/sh\n${script}\n`);
  yield* fs.chmod(executablePath, 0o755);
  const state = { cliRuns: 0, usageAccess: true };
  const reader = (options: {
    readonly platform?: NodeJS.Platform;
    readonly authMethod?: "oauth-personal" | "oauth-business" | "gemini-api-key";
    readonly customExecutable?: boolean;
    readonly version?: string;
    readonly whileResolving?: Effect.Effect<void>;
  }) =>
    withAntigravityCliSignIn({
      probe: Effect.succeed({ ...signedInLimits, cliEmail: "instance@example.com" }),
      accountEmail: Effect.succeed("instance@example.com"),
      profileDirectory: path.join(root, "profile"),
      authMethod: options.authMethod ?? "oauth-personal",
      environment: { PATH: "/usr/bin:/bin", HOME: home },
      usageAccess: Effect.sync(() => state.usageAccess),
      customExecutable: options.customExecutable ?? false,
      executable: Effect.suspend(() => {
        state.cliRuns += 1;
        return Effect.as(options.whileResolving ?? Effect.void, {
          executablePath,
          version: options.version ?? "1.5.30",
        });
      }),
    }).pipe(
      Effect.map((usage) =>
        makeAntigravityAccountLimitsReader({
          ...usage,
          usageAccess: Effect.sync(() => state.usageAccess),
          driver: ProviderDriverKind.make("antigravity"),
          instanceId: ProviderInstanceId.make("antigravity"),
        }),
      ),
      Effect.provideService(HostProcess.Platform, options.platform ?? "linux"),
    );
  return { state, reader, root, cliToken, instanceDirectory };
});

// The fake agy is a POSIX shell script.
it.layer(NodeServices.layer)("Antigravity CLI-only sign-in", (it) => {
  const posixTest = it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32");

  posixTest("reads the CLI's token in place and names the account that invocation used", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const machine = yield* cliOnlyMachine(
        [
          `[ "$1 $3 $4" = "--log-file usage --json" ] || exit 9`,
          `[ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = 1 ] || exit 8`,
          `grep -q cli-secret "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" || exit 7`,
          // A copy in the instance's profile or in the read's own directory would show here.
          `[ -z "$(grep -rl cli-secret "$(dirname "$0")/profile" "$PWD")" ] || exit 6`,
          LOG_CLI_ADDRESS,
          `printf '%s' '${CLI_USAGE_OUTPUT}'`,
        ].join("\n"),
      );
      const before = yield* fs.readFileString(machine.cliToken);
      const reads = yield* (yield* machine.reader({}))();
      assert.deepEqual(
        reads.map((entry) => entry.account),
        [{ key: "antigravity:cli@example.com", label: "cli@example.com" }],
      );
      assert.deepEqual(
        normalizeAntigravityAccountLimits(reads[0]?.payload)?.windows.map((window) => [
          window.label,
          window.usedPercent,
        ]),
        [["Gemini · 7d", 75]],
      );
      assert.equal(yield* fs.readFileString(machine.cliToken), before);
      assert.deepEqual(yield* fs.readDirectory(machine.instanceDirectory), []);
    }).pipe(Effect.scoped),
  );

  posixTest("falls back to the token file's address only when it is the one the read used", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const answer = `printf '%s' '${CLI_USAGE_OUTPUT}'`;
      const silent = yield* cliOnlyMachine(answer);
      assert.equal((yield* (yield* silent.reader({}))())[0]?.account?.label, "file@example.com");

      // The marker selects the CLI's unified account, which the file does not name.
      yield* fs.writeFileString(`${silent.cliToken}-unified-session`, "");
      const unified = yield* (yield* silent.reader({}))();
      assert.equal(unified.length, 1);
      assert.equal(unified[0]?.account, undefined);

      const replaced = yield* cliOnlyMachine(
        `echo '{"id_token_email":"next@example.com"}' > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"; ${answer}`,
      );
      const changed = yield* (yield* replaced.reader({}))();
      assert.equal(changed.length, 1);
      assert.equal(changed[0]?.account, undefined);
    }).pipe(Effect.scoped),
  );

  posixTest("keeps the instance's own reading wherever the CLI's sign-in is not proven", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const machine = yield* cliOnlyMachine("exit 9");
      const label = Effect.fnUntraced(function* (options: Parameters<typeof machine.reader>[0]) {
        return (yield* (yield* machine.reader(options))())[0]?.account?.label;
      });
      // Elsewhere the CLI may read the Keychain or another home.
      assert.equal(yield* label({ platform: "darwin" }), "instance@example.com");
      assert.equal(yield* label({ platform: "win32" }), "instance@example.com");
      // A custom launcher may run agy under another HOME.
      assert.equal(yield* label({ customExecutable: true }), "instance@example.com");
      assert.equal(yield* label({ authMethod: "oauth-business" }), "instance@example.com");
      assert.equal(yield* label({ authMethod: "gemini-api-key" }), "instance@example.com");
      // A token of its own is what the instance's probe reads; the CLI's account is not it.
      for (const token of ["antigravity-oauth-token", "antigravity-oauth-token-unified"]) {
        const instanceToken = path.join(machine.instanceDirectory, token);
        yield* fs.writeFileString(instanceToken, "{}");
        assert.equal(yield* label({}), "instance@example.com");
        yield* fs.remove(instanceToken);
      }
      assert.equal(machine.state.cliRuns, 0);
    }).pipe(Effect.scoped),
  );

  posixTest("does not run the CLI until the user grants usage access", () =>
    Effect.gen(function* () {
      const machine = yield* cliOnlyMachine(`printf '%s' '${CLI_USAGE_OUTPUT}'`);
      const readLimits = yield* machine.reader({});
      machine.state.usageAccess = false;
      assert.deepEqual(yield* readLimits(), []);
      assert.equal(machine.state.cliRuns, 0);
      machine.state.usageAccess = true;
      assert.equal((yield* readLimits()).length, 1);
    }).pipe(Effect.scoped),
  );

  posixTest("does not run the CLI when the access is withdrawn while it resolves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const machine = yield* cliOnlyMachine(
        `touch "$(dirname "$0")/ran"; printf '%s' '${CLI_USAGE_OUTPUT}'`,
      );
      const ran = fs.exists(path.join(machine.root, "ran"));
      const withdraw = Effect.sync(() => {
        machine.state.usageAccess = false;
      });
      assert.deepEqual(yield* (yield* machine.reader({ whileResolving: withdraw }))(), []);
      assert.isFalse(yield* ran);
      machine.state.usageAccess = true;
      assert.equal((yield* (yield* machine.reader({}))()).length, 1);
      assert.isTrue(yield* ran);
    }).pipe(Effect.scoped),
  );

  posixTest("reports no subscription for a signed-out or old CLI and fails a broken read", () =>
    Effect.gen(function* () {
      const signedOut = yield* cliOnlyMachine("echo 'Error: Please sign in.' >&2; exit 1");
      assert.deepEqual(yield* (yield* signedOut.reader({}))(), []);
      assert.deepEqual(yield* (yield* signedOut.reader({ version: "1.5.21" }))(), []);
      const broken = yield* cliOnlyMachine("echo 'Error: network unreachable' >&2; exit 1");
      const error = yield* (yield* broken.reader({}))().pipe(Effect.flip);
      assert.equal(error._tag, "ProviderDriverError");
    }).pipe(Effect.scoped),
  );
});
