import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  normalizeAntigravityAccountLimits,
  readAntigravityAccountLimits,
} from "./antigravityAccountLimits.ts";

// The shape `agy usage --json` produces through `antigravityUsageLimits.ts`.
const signedInLimits: ServerProviderUsageLimits = {
  checkedAt: "2026-12-12T22:11:00.000Z",
  windows: [
    {
      id: "gemini-5h",
      kind: "session",
      label: "Gemini Models · 5-hour",
      usedPercent: 0,
      resetsAt: "2026-12-13T03:10:58.000Z",
      windowDurationMins: 300,
    },
    {
      id: "gemini-weekly",
      kind: "weekly",
      label: "Gemini Models · Weekly",
      usedPercent: 99.85,
      resetsAt: "2026-12-13T03:32:22.000Z",
      windowDurationMins: 7 * 24 * 60,
    },
    {
      id: "3p-weekly",
      kind: "weekly",
      label: "Claude and GPT models · Weekly",
      usedPercent: 0,
      windowDurationMins: 7 * 24 * 60,
    },
    { id: "gemini-quota", kind: "other", label: "Gemini Models · Daily Quota", usedPercent: 3 },
  ],
};

function read(
  limits: ServerProviderUsageLimits,
  options: { readonly allowed?: boolean; readonly email?: string } = {},
) {
  return readAntigravityAccountLimits({
    probe: Effect.succeed(limits),
    usageAccess: Effect.succeed(options.allowed ?? true),
    accountEmail: Effect.succeed(options.email),
    driver: ProviderDriverKind.make("antigravity"),
    instanceId: ProviderInstanceId.make("antigravity"),
  });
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

it.effect("discards a reading when the Google account changes during the probe", () =>
  Effect.gen(function* () {
    const emails = ["first@example.com", "second@example.com"];
    const error = yield* readAntigravityAccountLimits({
      probe: Effect.succeed(signedInLimits),
      usageAccess: Effect.succeed(true),
      accountEmail: Effect.sync(() => emails.shift()),
      driver: ProviderDriverKind.make("antigravity"),
      instanceId: ProviderInstanceId.make("antigravity"),
    }).pipe(Effect.flip);
    assert.equal(error._tag, "ProviderDriverError");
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
    const reads = yield* readAntigravityAccountLimits({
      probe: Effect.sync(() => {
        probed.ran = true;
        return signedInLimits;
      }),
      usageAccess: Effect.succeed(false),
      accountEmail: Effect.succeed("dev@example.com"),
      driver: ProviderDriverKind.make("antigravity"),
      instanceId: ProviderInstanceId.make("antigravity"),
    });
    assert.deepEqual(reads, []);
    assert.isFalse(probed.ran);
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
      ["gemini-quota", "Gemini Models · Daily Quota", 3, null, null],
    ],
  );
  assert.equal(normalizeAntigravityAccountLimits({ windows: "nope" }), null);
});
