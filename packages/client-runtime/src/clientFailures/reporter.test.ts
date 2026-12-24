// Entry point: makeClientFailureReporter, driven through report and flush.
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ClientFailureReport } from "@t3tools/contracts/clientFailures";
import { expect, it, vi } from "vite-plus/test";

const owner = EnvironmentId.make("fence-resource-owner");
const primary = EnvironmentId.make("fence-primary");
const start = 1_800_000_000_000;

function reportInput(resource: string, environmentId = owner) {
  return {
    kind: "asset-url" as const,
    reasonCode: "AssetWorkspaceAssetNotFoundError",
    message: "Workspace asset was not found.",
    surface: "chat-image",
    environmentId,
    resource,
  };
}

async function setup() {
  const { makeClientFailureReporter } = await import("./reporter.ts");
  let now = start;
  const send =
    vi.fn<
      (
        destination: EnvironmentId,
        reports: ReadonlyArray<ClientFailureReport>,
        signal: AbortSignal,
      ) => Promise<void>
    >();
  const reporter = makeClientFailureReporter({
    send,
    primaryEnvironmentId: () => primary,
    now: () => now,
    // The tests drive flush directly.
    schedule: () => () => {},
  });
  return {
    reporter,
    send,
    advance: (milliseconds: number) => {
      now += milliseconds;
    },
  };
}

it("client failure reporter falls back with the owner ID and retries the newest 200 buffered reports", async () => {
  const { reporter, send, advance } = await setup();
  send.mockRejectedValue(new Error("destination unavailable"));
  reporter.report(reportInput("first.png"));
  await reporter.flush();
  expect(send.mock.calls).toEqual([
    [
      owner,
      [expect.objectContaining({ environmentId: owner, resource: "first.png" })],
      expect.any(AbortSignal),
    ],
    [
      primary,
      [expect.objectContaining({ environmentId: owner, resource: "first.png" })],
      expect.any(AbortSignal),
    ],
  ]);

  advance(5_000);
  send.mockResolvedValueOnce(undefined);
  send.mockClear();
  await reporter.flush();
  expect(send.mock.calls).toEqual([
    [
      owner,
      [expect.objectContaining({ environmentId: owner, resource: "first.png" })],
      expect.any(AbortSignal),
    ],
  ]);

  const resources = Array.from({ length: 201 }, (_, index) => `buffered-${index}.png`);
  for (const resource of resources) reporter.report(reportInput(resource));
  advance(5_000);
  await reporter.flush();

  send.mockResolvedValue(undefined);
  send.mockClear();
  for (let batch = 0; batch < 4; batch++) {
    advance(5_000);
    await reporter.flush();
  }
  expect(send.mock.calls.map(([destination, reports]) => [destination, reports.length])).toEqual(
    Array.from({ length: 4 }, () => [owner, 50]),
  );
  expect(
    send.mock.calls.flatMap(([, reports]) => reports.map((report) => report.resource)).sort(),
  ).toEqual(resources.slice(1).sort());
});

it("client failure reporter contains send errors and permits one batch per destination per five seconds", async () => {
  const { reporter, send, advance } = await setup();
  const other = EnvironmentId.make("fence-other-owner");
  send
    .mockImplementationOnce(() => {
      throw new Error("owner send threw");
    })
    .mockRejectedValueOnce(new Error("primary send rejected"))
    .mockResolvedValue(undefined);
  expect(() => reporter.report(reportInput("original.png"))).not.toThrow();
  await expect(reporter.flush()).resolves.toBeUndefined();
  expect(send.mock.calls.map(([destination]) => destination)).toEqual([owner, primary]);

  reporter.report(reportInput("other.png", other));
  advance(4_999);
  await reporter.flush();
  expect(send.mock.calls.map(([destination]) => destination)).toEqual([owner, primary, other]);

  advance(1);
  await reporter.flush();
  expect(send.mock.calls.map(([destination]) => destination)).toEqual([
    owner,
    primary,
    other,
    owner,
  ]);
  expect(send.mock.calls.flatMap(([, reports]) => reports.map(({ resource }) => resource))).toEqual(
    ["original.png", "original.png", "other.png", "original.png"],
  );
});

type SendCall = {
  readonly destination: EnvironmentId;
  readonly resources: ReadonlyArray<string | undefined>;
  readonly at: number;
  readonly signal: AbortSignal;
};

/** The production scheduling path: `setTimeout` under fake timers, no manual `flush`. */
async function scheduledSetup(
  sendImplementation: (call: SendCall) => Promise<void>,
  primaryEnvironmentId: EnvironmentId | null = primary,
) {
  const { makeClientFailureReporter } = await import("./reporter.ts");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: start });
  const calls: SendCall[] = [];
  const send = vi.fn(
    (
      destination: EnvironmentId,
      reports: ReadonlyArray<ClientFailureReport>,
      signal: AbortSignal,
    ) => {
      const call = {
        destination,
        resources: reports.map((report) => report.resource),
        // oxlint-disable-next-line effecttsgo/global-date -- the faked Date of vi.useFakeTimers.
        at: Date.now() - start,
        signal,
      };
      calls.push(call);
      return sendImplementation(call);
    },
  );
  const reporter = makeClientFailureReporter({
    send,
    primaryEnvironmentId: () => primaryEnvironmentId,
    // oxlint-disable-next-line effecttsgo/global-date -- the faked Date of vi.useFakeTimers.
    now: vi.fn(() => Date.now()),
    schedule: (delayMs, run) => {
      // oxlint-disable-next-line effecttsgo/global-timers -- the web scheduler's own timer, faked here.
      const timer = setTimeout(run, delayMs);
      return () => clearTimeout(timer);
    },
  });
  return {
    reporter,
    calls,
    advance: (milliseconds: number) => vi.advanceTimersByTimeAsync(milliseconds),
    [Symbol.dispose]: () => void vi.useRealTimers(),
  };
}

it("client failure reporter times a primary fallback from when the owner refused, keeping the primary's five-second interval", async () => {
  const ownerRefusal = Promise.withResolvers<void>();
  using harness = await scheduledSetup(({ destination, resources }) =>
    destination === owner && resources.includes("slow-owner.png")
      ? ownerRefusal.promise
      : Promise.resolve(),
  );
  harness.reporter.report(reportInput("slow-owner.png"));
  harness.reporter.report(reportInput("primary-own.png", primary));
  await harness.advance(7_000);
  // The owner answers six seconds after the batch went out.
  ownerRefusal.reject(new Error("late refusal"));
  await harness.advance(0);
  harness.reporter.report(reportInput("primary-later.png", primary));
  await harness.advance(20_000);

  const primaryCalls = harness.calls.filter(({ destination }) => destination === primary);
  expect(primaryCalls.map(({ resources, at }) => [resources, at])).toEqual([
    [["primary-own.png"], 1_000],
    [["slow-owner.png"], 7_000],
    [["primary-later.png"], 12_000],
  ]);
});

it("client failure reporter sends to other environments while one send stalls, then cancels it at the deadline and falls back", async () => {
  const other = EnvironmentId.make("scheduled-other-owner");
  using harness = await scheduledSetup(({ destination }) =>
    destination === owner ? new Promise<void>(() => {}) : Promise.resolve(),
  );
  harness.reporter.report(reportInput("stalled.png"));
  harness.reporter.report(reportInput("healthy.png", other));
  await harness.advance(1_000);
  expect(harness.calls.map(({ destination, at }) => [destination, at])).toEqual([
    [owner, 1_000],
    [other, 1_000],
  ]);
  const stalled = harness.calls[0]!;
  expect(stalled.signal.aborted).toBe(false);

  await harness.advance(15_000);
  expect(stalled.signal.aborted).toBe(true);
  expect(
    harness.calls.slice(2).map(({ destination, resources, at }) => [destination, resources, at]),
  ).toEqual([[primary, ["stalled.png"], 16_000]]);
});

it("client failure reporter backs off a refused batch up to five minutes and retries early when the destination reconnects", async () => {
  using harness = await scheduledSetup(() => Promise.reject(new Error("refused")));
  harness.reporter.report(reportInput("refused.png"));
  await harness.advance(10 * 60_000);

  const ownerAttempts = harness.calls
    .filter(({ destination }) => destination === owner)
    .map(({ at }) => at);
  // 5 s after the first refusal, then doubling, then capped at 5 min.
  expect(ownerAttempts).toEqual([1_000, 6_000, 16_000, 36_000, 76_000, 156_000, 316_000]);
  const primaryAttempts = harness.calls.filter(({ destination }) => destination === primary);
  expect(primaryAttempts.length).toBeLessThanOrEqual(ownerAttempts.length);

  const before = harness.calls.length;
  harness.reporter.retryDestination(owner);
  await harness.advance(0);
  expect(
    harness.calls.slice(before).map(({ destination, resources }) => [destination, resources]),
  ).toEqual([[owner, ["refused.png"]]]);
});
