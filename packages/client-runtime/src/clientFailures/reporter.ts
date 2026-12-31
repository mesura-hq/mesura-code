/**
 * Mesura: batches client failures to the environment that owns the resource, counting repeats
 * within the window into one report. A batch the owner refuses goes to the primary with the owner
 * kept, else waits, retrying less often while it keeps being refused. Never reports its own
 * sends and never throws.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { CLIENT_FAILURE_LIMITS, type ClientFailureReport } from "@t3tools/contracts/clientFailures";
import * as DateTime from "effect/DateTime";

export type ClientFailureReportInput = Omit<
  ClientFailureReport,
  "firstSeenAt" | "lastSeenAt" | "count"
>;

export const CLIENT_FAILURE_REPEAT_WINDOW_MS = 10 * 60_000;
export const CLIENT_FAILURE_SEND_INTERVAL_MS = 5_000;
export const CLIENT_FAILURE_BUFFER_LIMIT = 200;
/** A send still unsettled after this counts as failed and is cancelled. */
export const CLIENT_FAILURE_SEND_TIMEOUT_MS = 15_000;
/** The longest a destination that keeps refusing waits between attempts. */
export const CLIENT_FAILURE_RETRY_MAX_MS = 5 * 60_000;
/** Lets a burst of failures, such as every image in a thread, land in one batch. */
const CLIENT_FAILURE_FIRST_FLUSH_DELAY_MS = 1_000;

export interface ClientFailureReporterOptions {
  /** Rejects when the batch was not stored; `signal` aborts when the reporter gives up on it. */
  readonly send: (
    destination: EnvironmentId,
    reports: ReadonlyArray<ClientFailureReport>,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly primaryEnvironmentId: () => EnvironmentId | null;
  readonly now: () => number;
  /** Runs `run` after `delayMs` and returns a function that cancels it. */
  readonly schedule: (delayMs: number, run: () => void) => () => void;
  /** Called once per new failure, not for the repeats counted into it. */
  readonly onNewFailure?: (input: ClientFailureReportInput) => void;
}

export interface ClientFailureReporter {
  readonly report: (input: ClientFailureReportInput) => void;
  /** Sends what is due. Resolves when the sends it started settle; never rejects. */
  readonly flush: () => Promise<void>;
  /** Ends a destination's retry wait, for example when it reconnects. The send interval holds. */
  readonly retryDestination: (destination: EnvironmentId) => void;
}

interface PendingReport {
  readonly key: string;
  readonly input: ClientFailureReportInput;
  readonly firstSeenAt: number;
  readonly sendableAt: number;
  lastSeenAt: number;
  count: number;
}

/** One failure key's repeat window, and the report its repeats are counted into. */
interface RepeatWindow {
  endsAt: number;
  pending: PendingReport | null;
}

const truncate = (value: string, max: number) => (value.length > max ? value.slice(0, max) : value);

/** Clips each field to the server's bounds: one field over them would refuse the whole batch. */
function withinLimits(input: ClientFailureReportInput): ClientFailureReportInput {
  const limits = CLIENT_FAILURE_LIMITS;
  const { detail, ...rest } = input;
  let detailFits = false;
  if (detail !== undefined) {
    try {
      detailFits = JSON.stringify(detail).length <= limits.detailJson;
    } catch {
      detailFits = false;
    }
  }
  return {
    ...rest,
    reasonCode: truncate(input.reasonCode, limits.reasonCode),
    message: truncate(input.message, limits.message),
    surface: truncate(input.surface, limits.surface),
    ...(input.resource === undefined
      ? {}
      : { resource: truncate(input.resource, limits.resource) }),
    ...(detail !== undefined && detailFits ? { detail } : {}),
  };
}

const failureKey = (input: ClientFailureReportInput) =>
  JSON.stringify([
    input.kind,
    input.reasonCode,
    input.environmentId,
    input.resource ?? null,
    input.surface,
  ]);

const toReport = (pending: PendingReport): ClientFailureReport => ({
  ...pending.input,
  firstSeenAt: DateTime.formatIso(DateTime.makeUnsafe(pending.firstSeenAt)),
  lastSeenAt: DateTime.formatIso(DateTime.makeUnsafe(pending.lastSeenAt)),
  count: pending.count,
});

/** One destination's send history: the interval, the request in flight, and the retry wait. */
interface DestinationState {
  lastAttemptAt: number | null;
  inFlight: boolean;
  consecutiveFailures: number;
  retryAt: number;
}

/** 5 s after the first refusal, doubling per refusal up to the cap. */
const retryDelayMs = (consecutiveFailures: number) =>
  Math.min(
    CLIENT_FAILURE_SEND_INTERVAL_MS * 2 ** Math.max(0, consecutiveFailures - 1),
    CLIENT_FAILURE_RETRY_MAX_MS,
  );

export function makeClientFailureReporter(
  options: ClientFailureReporterOptions,
): ClientFailureReporter {
  const queue: PendingReport[] = [];
  const windows = new Map<string, RepeatWindow>();
  const destinations = new Map<EnvironmentId, DestinationState>();
  let cancelScheduled: (() => void) | null = null;
  let scheduledAt: number | null = null;

  const destinationState = (destination: EnvironmentId): DestinationState => {
    let state = destinations.get(destination);
    if (state === undefined) {
      state = { lastAttemptAt: null, inFlight: false, consecutiveFailures: 0, retryAt: 0 };
      destinations.set(destination, state);
    }
    return state;
  };

  const isWaitingToRetry = (destination: EnvironmentId, at: number) =>
    destinationState(destination).retryAt > at;

  /** When the destination may take its next batch; infinite while a request is in flight. */
  const readyAt = (destination: EnvironmentId) => {
    const state = destinationState(destination);
    if (state.inFlight) return Number.POSITIVE_INFINITY;
    const intervalEndsAt =
      state.lastAttemptAt === null ? 0 : state.lastAttemptAt + CLIENT_FAILURE_SEND_INTERVAL_MS;
    return Math.max(intervalEndsAt, state.retryAt);
  };

  const primaryEnvironmentId = () => {
    try {
      return options.primaryEnvironmentId();
    } catch {
      return null;
    }
  };

  /** The primary, when it can stand in for an owner that refused; else `null`. */
  const fallbackFor = (owner: EnvironmentId, at: number) => {
    const primary = primaryEnvironmentId();
    if (primary === null || primary === owner || isWaitingToRetry(primary, at)) return null;
    return primary;
  };

  /**
   * The owner while it accepts reports; the primary while the owner waits to retry. `null` when
   * the destination for this owner is not free yet.
   */
  const destinationFor = (owner: EnvironmentId, at: number) => {
    if (!isWaitingToRetry(owner, at)) return readyAt(owner) <= at ? owner : null;
    const primary = fallbackFor(owner, at);
    return primary !== null && readyAt(primary) <= at ? primary : null;
  };

  /** When a report for this owner can next go out, to the owner or to its fallback. */
  const ownerDueAt = (owner: EnvironmentId, at: number) => {
    const ownerAt = readyAt(owner);
    if (!isWaitingToRetry(owner, at)) return ownerAt;
    const primary = fallbackFor(owner, at);
    return primary === null ? ownerAt : Math.min(ownerAt, readyAt(primary));
  };

  const forgetPending = (pending: PendingReport) => {
    const window = windows.get(pending.key);
    if (window?.pending === pending) window.pending = null;
  };

  const trimQueue = () => {
    while (queue.length > CLIENT_FAILURE_BUFFER_LIMIT) {
      const dropped = queue.shift();
      if (dropped !== undefined) forgetPending(dropped);
    }
  };

  const cancelTimer = () => {
    cancelScheduled?.();
    cancelScheduled = null;
    scheduledAt = null;
  };

  const scheduleNext = (minimumDelayMs: number) => {
    if (queue.length === 0) return;
    const at = options.now();
    let dueAt = Number.POSITIVE_INFINITY;
    for (const pending of queue) {
      const ownerAt = ownerDueAt(pending.input.environmentId, at);
      dueAt = Math.min(dueAt, Math.max(pending.sendableAt, ownerAt));
    }
    // A destination in flight reschedules when its request settles.
    if (dueAt === Number.POSITIVE_INFINITY) return;
    dueAt = Math.max(dueAt, at + minimumDelayMs);
    if (scheduledAt !== null && scheduledAt <= dueAt) return;
    cancelTimer();
    scheduledAt = dueAt;
    cancelScheduled = options.schedule(dueAt - at, () => {
      cancelScheduled = null;
      scheduledAt = null;
      void flush();
    });
  };

  /** Sends one batch, giving up after the deadline. Reads the clock when the slot is taken. */
  const attempt = async (
    destination: EnvironmentId,
    reports: ReadonlyArray<ClientFailureReport>,
  ) => {
    const state = destinationState(destination);
    state.inFlight = true;
    state.lastAttemptAt = options.now();
    const abort = new AbortController();
    let cancelDeadline = () => {};
    let delivered = false;
    try {
      const deadline = new Promise<false>((resolve) => {
        cancelDeadline = options.schedule(CLIENT_FAILURE_SEND_TIMEOUT_MS, () => {
          abort.abort();
          resolve(false);
        });
      });
      const sent = Promise.resolve()
        .then(() => options.send(destination, reports, abort.signal))
        .then(
          () => true,
          () => false,
        );
      delivered = await Promise.race([sent, deadline]);
    } catch {
      delivered = false;
    } finally {
      cancelDeadline();
      state.inFlight = false;
    }
    if (delivered) {
      state.consecutiveFailures = 0;
      state.retryAt = 0;
    } else {
      state.consecutiveFailures += 1;
      state.retryAt = options.now() + retryDelayMs(state.consecutiveFailures);
    }
    return delivered;
  };

  /** Takes a batch out of the queue; repeats from now on count into a new report. */
  const take = (batch: ReadonlyArray<PendingReport>, at: number) => {
    const taken = new Set(batch);
    const kept = queue.filter((pending) => !taken.has(pending));
    queue.splice(0, queue.length, ...kept);
    for (const pending of batch) {
      const window = windows.get(pending.key);
      if (window === undefined) continue;
      if (window.pending === pending) window.pending = null;
      if (window.endsAt <= at) window.endsAt = at + CLIENT_FAILURE_REPEAT_WINDOW_MS;
    }
  };

  /** Puts an undelivered batch back at the front, so it goes out before newer reports. */
  const restore = (batch: ReadonlyArray<PendingReport>) => {
    queue.unshift(...batch);
    for (const pending of batch) {
      const window = windows.get(pending.key);
      if (window !== undefined && window.pending === null) window.pending = pending;
    }
    trimQueue();
  };

  const deliver = async (
    owner: EnvironmentId,
    destination: EnvironmentId,
    batch: ReadonlyArray<PendingReport>,
  ) => {
    const reports = batch.map(toReport);
    let delivered = await attempt(destination, reports);
    if (!delivered && destination === owner) {
      const at = options.now();
      const primary = fallbackFor(owner, at);
      if (primary !== null && readyAt(primary) <= at) delivered = await attempt(primary, reports);
    }
    if (!delivered) restore(batch);
  };

  const runFlush = (): Promise<void> => {
    cancelTimer();
    const at = options.now();
    for (const [key, window] of windows) {
      if (window.pending === null && window.endsAt <= at) windows.delete(key);
    }
    const ready = new Map<EnvironmentId, PendingReport[]>();
    for (const pending of queue) {
      if (pending.sendableAt > at) continue;
      const environmentId = pending.input.environmentId;
      const list = ready.get(environmentId);
      if (list === undefined) ready.set(environmentId, [pending]);
      else list.push(pending);
    }
    // Each owner's batch runs on its own, so one stalled destination holds back no other.
    const deliveries: Promise<void>[] = [];
    for (const [owner, pendings] of ready) {
      const destination = destinationFor(owner, at);
      if (destination === null) continue;
      const batch = pendings.slice(0, CLIENT_FAILURE_LIMITS.reportsPerBatch);
      take(batch, at);
      deliveries.push(
        deliver(owner, destination, batch)
          .catch(() => {
            // Reporting this would report our own send.
          })
          .finally(() => scheduleNext(0)),
      );
    }
    scheduleNext(0);
    return Promise.all(deliveries).then(() => undefined);
  };

  const flush = (): Promise<void> => {
    try {
      return runFlush().catch(() => {
        // A failure here must not reach the caller, and reporting it would report our own send.
      });
    } catch {
      return Promise.resolve();
    }
  };

  const retryDestination = (destination: EnvironmentId) => {
    try {
      const state = destinationState(destination);
      state.retryAt = 0;
      state.consecutiveFailures = 0;
      scheduleNext(0);
    } catch {
      // Reporting must never break the code that saw the reconnect.
    }
  };

  const report = (input: ClientFailureReportInput) => {
    try {
      const at = options.now();
      const key = failureKey(input);
      const window = windows.get(key);
      if (window?.pending != null) {
        window.pending.count += 1;
        window.pending.lastSeenAt = at;
        return;
      }
      if (window !== undefined && at < window.endsAt) {
        window.pending = enqueue(key, input, at, window.endsAt);
      } else {
        const next: RepeatWindow = { endsAt: at + CLIENT_FAILURE_REPEAT_WINDOW_MS, pending: null };
        windows.set(key, next);
        next.pending = enqueue(key, input, at, at);
      }
      scheduleNext(CLIENT_FAILURE_FIRST_FLUSH_DELAY_MS);
      options.onNewFailure?.(input);
    } catch {
      // Reporting must never break the code that saw the failure.
    }
  };

  const enqueue = (
    key: string,
    input: ClientFailureReportInput,
    at: number,
    sendableAt: number,
  ): PendingReport => {
    const pending: PendingReport = {
      key,
      input: withinLimits(input),
      firstSeenAt: at,
      lastSeenAt: at,
      sendableAt,
      count: 1,
    };
    queue.push(pending);
    trimQueue();
    return pending;
  };

  return { report, flush, retryDestination };
}
