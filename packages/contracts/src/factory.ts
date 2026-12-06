import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/**
 * Thread activities the Software Factory writes. Each is small and replaced in
 * place by id; document bodies never travel in them, only digests a client
 * reads back through `factoryReadSnapshot`.
 */
export const FACTORY_PLAN_ACTIVITY_KIND = "factory.plan";
export const FACTORY_RUN_ACTIVITY_KIND = "factory.run";
export const FACTORY_REPORT_ACTIVITY_KIND = "factory.report";
export const FACTORY_ACTIVITY_KINDS: ReadonlyArray<string> = [
  FACTORY_PLAN_ACTIVITY_KIND,
  FACTORY_RUN_ACTIVITY_KIND,
  FACTORY_REPORT_ACTIVITY_KIND,
];

/**
 * How many of a thread's newest Factory activities the server keeps past its
 * 500-activity window. A build buries its plan under about a thousand tool
 * calls, and each activity is replaced in place by id, so a few ids per plan
 * file and run cover a thread; the bound keeps a pathological thread finite.
 */
export const FACTORY_ACTIVITY_RETENTION_LIMIT = 16;

/** The sha256 of a stored document, as 64 lowercase hex characters. */
export const FACTORY_SNAPSHOT_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
export const FactorySnapshotDigest = Schema.String.check(
  Schema.isPattern(FACTORY_SNAPSHOT_DIGEST_PATTERN),
);
export type FactorySnapshotDigest = typeof FactorySnapshotDigest.Type;

export const isFactorySnapshotDigest = (value: string): value is FactorySnapshotDigest =>
  FACTORY_SNAPSHOT_DIGEST_PATTERN.test(value);

export const FactoryPlanActivityPhase = Schema.Struct({
  title: TrimmedNonEmptyString,
  acceptanceCount: NonNegativeInt,
});
export type FactoryPlanActivityPhase = typeof FactoryPlanActivityPhase.Type;

/** Payload of a `factory.plan` activity: enough to render a card, never the body. */
export const FactoryPlanActivityPayload = Schema.Struct({
  digest: FactorySnapshotDigest,
  intentDigest: FactorySnapshotDigest,
  planPath: TrimmedNonEmptyString,
  intentPath: TrimmedNonEmptyString,
  title: Schema.String,
  phases: Schema.Array(FactoryPlanActivityPhase),
  /** Every level-two heading of the plan, in document order. */
  headings: Schema.Array(Schema.String),
  presentedAt: IsoDateTime,
});
export type FactoryPlanActivityPayload = typeof FactoryPlanActivityPayload.Type;

export const FactoryReadSnapshotInput = Schema.Struct({
  /**
   * Any string on the wire: the server checks the digest's shape and answers a
   * malformed one with `FactoryReadSnapshotError` (`invalid-digest`). A
   * pattern here would fail in decoding instead, outside the declared error.
   */
  digest: Schema.String,
});
export type FactoryReadSnapshotInput = typeof FactoryReadSnapshotInput.Type;

/** A digest names fixed bytes, so a client may cache this answer forever. */
export const FactoryReadSnapshotResult = Schema.Struct({
  digest: FactorySnapshotDigest,
  markdown: Schema.String,
});
export type FactoryReadSnapshotResult = typeof FactoryReadSnapshotResult.Type;

const FACTORY_READ_SNAPSHOT_ERROR_MESSAGES = {
  "invalid-digest": "A snapshot digest is 64 lowercase hex characters.",
  "not-found": "No snapshot is stored under that digest.",
  "read-failed": "The snapshot could not be read.",
} as const;

export class FactoryReadSnapshotError extends Schema.TaggedError<FactoryReadSnapshotError>()(
  "FactoryReadSnapshotError",
  {
    reason: Schema.Literals(["invalid-digest", "not-found", "read-failed"]),
    digest: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return FACTORY_READ_SNAPSHOT_ERROR_MESSAGES[this.reason];
  }
}

// `events.jsonl` holds one record-version-1 event per line. The single definition of that record is
// `skills/core/sf-team/bin/run-events.mjs` in the agent-env repository; these schemas decode it.

export const FACTORY_RUN_RECORD_VERSION = 1;

export const factoryRunActivityId = (threadId: string, runId: string) =>
  `factory-run:${threadId}:${runId}`;
export const factoryReportActivityId = (threadId: string, runId: string) =>
  `factory-report:${threadId}:${runId}`;
/**
 * One plan card per plan file in a thread: the id derives from a digest of the
 * plan's path, not its bytes, so presenting the same file again updates it.
 */
export const factoryPlanCardId = (threadId: string, planPathDigest: string) =>
  `factory-plan:${threadId}:${planPathDigest.slice(0, 16)}`;

export const FactoryRunRole = Schema.Literals(["implementer", "verifier", "reviewer"]);
export type FactoryRunRole = typeof FactoryRunRole.Type;
export const FactoryRunHarness = Schema.Literals(["claude", "codex", "opencode"]);
export const FactoryRunVerdict = Schema.Literals([
  "WORKS",
  "BROKEN",
  "COULD_NOT_EXERCISE",
  "NOT_NEEDED",
]);
export type FactoryRunVerdict = typeof FactoryRunVerdict.Type;
export const FactoryRunDisposition = Schema.Literals(["repaired", "rejected", "deferred"]);

const PhaseNumber = PositiveInt;
const TokenCounts = Schema.Record(Schema.String, Schema.Number);

const FactoryRunRoute = Schema.Struct({
  harness: FactoryRunHarness,
  model: Schema.String,
  effort: Schema.String,
  budgetUsd: Schema.optional(Schema.Number),
});

const FactoryRunPhaseCommit = Schema.Union([
  Schema.Struct({ hash: Schema.String, subject: Schema.String }),
  Schema.Struct({ blocked: Schema.String }),
]);

const FactoryRunCriterionResult = Schema.Struct({
  n: PhaseNumber,
  name: Schema.String,
  result: Schema.Literals(["PASS", "FAIL", "NOT_EXERCISED"]),
  authoredTestsOnly: Schema.optional(Schema.Boolean),
  /** The criterion's outcome is something on screen, so a capture is expected for it. */
  visual: Schema.optional(Schema.Boolean),
});

export const FactoryRunEvidenceKind = Schema.Literals(["image", "video"]);
export type FactoryRunEvidenceKind = typeof FactoryRunEvidenceKind.Type;

/** One capture that proves an acceptance criterion: a screenshot or a recording. */
const FactoryRunEvidenceFields = {
  criterion: PhaseNumber,
  kind: FactoryRunEvidenceKind,
  /** Relative to the run directory, or absolute. */
  path: Schema.String,
  caption: Schema.String,
  /** Live: a real server and browser. Test: an authored test rendered it. */
  source: Schema.Literals(["live", "test"]),
  viewport: Schema.optional(Schema.Literals(["desktop", "phone"])),
};

const eventOf = <Type extends string, Fields extends Schema.Struct.Fields>(
  type: Type,
  fields: Fields,
) =>
  Schema.Struct({ v: Schema.Literal(1), at: IsoDateTime, type: Schema.Literal(type), ...fields });

/** Every record-version-1 event type, keyed by `type`. */
export const FactoryRunEventSchemas = {
  // A skill run (sf-solo, sf-seal-prototype, prototype) dispatches no roles, so it may omit the
  // routes and the returns budget, and a run without a plan file omits the plan fields.
  "run.started": eventOf("run.started", {
    runId: Schema.String,
    request: Schema.String,
    planPath: Schema.optional(Schema.String),
    intentPath: Schema.optional(Schema.NullOr(Schema.String)),
    planDigest: Schema.optional(Schema.String),
    routes: Schema.optional(
      Schema.Struct({
        implementer: FactoryRunRoute,
        verifier: FactoryRunRoute,
        reviewer: FactoryRunRoute,
      }),
    ),
    returnsBudget: Schema.optional(NonNegativeInt),
    phases: Schema.Array(
      Schema.Struct({
        index: PhaseNumber,
        title: Schema.String,
        acceptance: Schema.Array(Schema.String),
      }),
    ),
  }),
  "frame.recorded": eventOf("frame.recorded", {
    repo: Schema.String,
    branch: Schema.String,
    base: Schema.String,
    testLayout: Schema.String,
    checks: Schema.Array(Schema.String),
    suiteAtFrame: Schema.String,
  }),
  "phase.started": eventOf("phase.started", { phase: PhaseNumber }),
  "node.entered": eventOf("node.entered", { phase: PhaseNumber, node: Schema.String }),
  "dispatch.started": eventOf("dispatch.started", {
    phase: PhaseNumber,
    role: FactoryRunRole,
    turn: PhaseNumber,
    harness: FactoryRunHarness,
    model: Schema.String,
    promptFile: Schema.String,
    outputFile: Schema.String,
    sessionId: Schema.optional(Schema.String),
  }),
  "dispatch.finished": eventOf("dispatch.finished", {
    phase: PhaseNumber,
    role: FactoryRunRole,
    turn: PhaseNumber,
    sessionId: Schema.String,
    stopReason: Schema.String,
    costUsd: Schema.optional(Schema.Number),
    tokens: Schema.optional(TokenCounts),
    reportFile: Schema.String,
  }),
  "checks.recorded": eventOf("checks.recorded", {
    phase: PhaseNumber,
    stage: Schema.Literals(["build", "harden"]),
    results: Schema.Array(
      Schema.Struct({
        command: Schema.String,
        exit: Schema.Int,
        /** The directory the command ran in, so a reader can run it again. */
        cwd: Schema.optional(Schema.String),
      }),
    ),
  }),
  "evidence.recorded": eventOf("evidence.recorded", {
    phase: PhaseNumber,
    ...FactoryRunEvidenceFields,
  }),
  "verdict.recorded": eventOf("verdict.recorded", {
    phase: PhaseNumber,
    pass: Schema.Literals([1, 2]),
    verdict: FactoryRunVerdict,
    deciding: Schema.String,
    criteria: Schema.Array(FactoryRunCriterionResult),
  }),
  "findings.recorded": eventOf("findings.recorded", {
    phase: PhaseNumber,
    findings: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        severity: Schema.Literals(["P0", "P1", "P2", "P3"]),
        title: Schema.String,
      }),
    ),
  }),
  "disposition.recorded": eventOf("disposition.recorded", {
    phase: PhaseNumber,
    id: Schema.String,
    disposition: FactoryRunDisposition,
    reason: Schema.String,
  }),
  "return.recorded": eventOf("return.recorded", {
    phase: PhaseNumber,
    kind: Schema.Literals(["repair", "rework"]),
    n: PhaseNumber,
    budget: PhaseNumber,
    node: Schema.String,
    change: Schema.String,
  }),
  "deviation.recorded": eventOf("deviation.recorded", {
    phase: PhaseNumber,
    path: Schema.String,
    kind: Schema.Literals(["widened", "carried", "skipped"]),
    reason: Schema.String,
  }),
  "stop.raised": eventOf("stop.raised", {
    phase: Schema.optional(PhaseNumber),
    node: Schema.optional(Schema.String),
    question: Schema.String,
    options: Schema.Array(Schema.String),
  }),
  "stop.answered": eventOf("stop.answered", { answer: Schema.String }),
  note: eventOf("note", { phase: Schema.optional(PhaseNumber), text: Schema.String }),
  "phase.closed": eventOf("phase.closed", {
    phase: PhaseNumber,
    close: Schema.Union([
      Schema.Literal("clean"),
      Schema.Struct({ degraded: Schema.Array(Schema.String) }),
    ]),
    commit: Schema.optional(FactoryRunPhaseCommit),
  }),
  "report.written": eventOf("report.written", { path: Schema.String }),
  "run.finished": eventOf("run.finished", { status: Schema.Literals(["done", "stopped"]) }),
} as const;

export type FactoryRunEventType = keyof typeof FactoryRunEventSchemas;

/**
 * One decoded record-version-1 event. Decoding is tolerant at the line level:
 * a line of another version or an unknown type is reported and skipped by the
 * fold, never an error that stops the tail.
 */
export const FactoryRunEvent = Schema.Union(Object.values(FactoryRunEventSchemas));
export type FactoryRunEvent = typeof FactoryRunEvent.Type;

/**
 * `done`, `degraded` and `stopped` are finished runs: `run.finished` was recorded, and `degraded`
 * closed at least one phase degraded. `unclosed` is a run whose every phase closed but whose
 * record has no `run.finished` yet: the coordinator still owes the report steps, and a run left
 * there is not finished, however complete its phases look.
 */
export const FactoryRunStatus = Schema.Literals([
  "running",
  "waiting",
  "unclosed",
  "done",
  "degraded",
  "stopped",
]);
export type FactoryRunStatus = typeof FactoryRunStatus.Type;

export const isFactoryRunFinished = (status: FactoryRunStatus) =>
  status === "done" || status === "degraded" || status === "stopped";

export const FactoryRunCost = Schema.Struct({
  usd: Schema.Number,
  /** The per-key sum of Codex `usage` objects, under Codex's own key names. */
  tokens: TokenCounts,
});
export type FactoryRunCost = typeof FactoryRunCost.Type;

export const FactoryRunClock = Schema.Struct({
  elapsedMs: NonNegativeInt,
  /** The sum of `stop.raised` to `stop.answered` intervals. */
  waitingMs: NonNegativeInt,
  machineMs: NonNegativeInt,
});
export type FactoryRunClock = typeof FactoryRunClock.Type;

export const FactoryRunDispatch = Schema.Struct({
  role: FactoryRunRole,
  turn: PhaseNumber,
  harness: FactoryRunHarness,
  model: Schema.String,
  promptFile: Schema.String,
  outputFile: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  startedAt: IsoDateTime,
  finishedAt: Schema.NullOr(IsoDateTime),
  stopReason: Schema.NullOr(Schema.String),
  /**
   * The turn's own spend. A resumed session reports its running total
   * (`claude -p --resume` and `codex exec resume` both do), so the fold
   * subtracts the session's previous turn; these are never the raw figures.
   */
  costUsd: Schema.NullOr(Schema.Number),
  tokens: Schema.NullOr(TokenCounts),
  /** The figures as the harness reported them, a running total for a resumed session. */
  reportedCostUsd: Schema.NullOr(Schema.Number),
  reportedTokens: Schema.NullOr(TokenCounts),
  reportFile: Schema.NullOr(Schema.String),
});
export type FactoryRunDispatch = typeof FactoryRunDispatch.Type;

export const FactoryRunPhaseStatus = Schema.Literals(["pending", "running", "clean", "degraded"]);
export type FactoryRunPhaseStatus = typeof FactoryRunPhaseStatus.Type;

export const FactoryRunPhase = Schema.Struct({
  index: PhaseNumber,
  title: Schema.String,
  acceptance: Schema.Array(Schema.String),
  status: FactoryRunPhaseStatus,
  node: Schema.NullOr(Schema.String),
  /** Every `node.entered` of the phase, in order: the report's step record reads it. */
  nodes: Schema.Array(Schema.Struct({ node: Schema.String, at: IsoDateTime })),
  startedAt: Schema.NullOr(IsoDateTime),
  closedAt: Schema.NullOr(IsoDateTime),
  dispatches: Schema.Array(FactoryRunDispatch),
  checks: Schema.Array(
    Schema.Struct({
      stage: Schema.Literals(["build", "harden"]),
      at: IsoDateTime,
      results: Schema.Array(
        Schema.Struct({
          command: Schema.String,
          exit: Schema.Int,
          cwd: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
  evidence: Schema.Array(Schema.Struct({ ...FactoryRunEvidenceFields, at: IsoDateTime })),
  verdicts: Schema.Array(
    Schema.Struct({
      pass: Schema.Literals([1, 2]),
      verdict: FactoryRunVerdict,
      deciding: Schema.String,
      at: IsoDateTime,
      criteria: Schema.Array(FactoryRunCriterionResult),
    }),
  ),
  findings: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      severity: Schema.Literals(["P0", "P1", "P2", "P3"]),
      title: Schema.String,
      disposition: Schema.NullOr(FactoryRunDisposition),
      reason: Schema.NullOr(Schema.String),
      /** When the review recorded it. */
      at: IsoDateTime,
    }),
  ),
  deviations: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      kind: Schema.Literals(["widened", "carried", "skipped"]),
      reason: Schema.String,
      at: IsoDateTime,
    }),
  ),
  degraded: Schema.Array(Schema.String),
  commit: Schema.NullOr(FactoryRunPhaseCommit),
});
export type FactoryRunPhase = typeof FactoryRunPhase.Type;

export const FactoryRunReturn = Schema.Struct({
  phase: PhaseNumber,
  kind: Schema.Literals(["repair", "rework"]),
  n: PhaseNumber,
  budget: PhaseNumber,
  node: Schema.String,
  change: Schema.String,
  at: IsoDateTime,
  /**
   * The spine node the phase re-entered after the return: the first
   * `node.entered` of that phase after it, other than the return's own
   * `repair` or `rework` node. Absent while the implementer still holds it.
   */
  reentered: Schema.optional(Schema.String),
});
export type FactoryRunReturn = typeof FactoryRunReturn.Type;

export const FactoryRunStop = Schema.Struct({
  phase: Schema.NullOr(PhaseNumber),
  node: Schema.NullOr(Schema.String),
  question: Schema.String,
  options: Schema.Array(Schema.String),
  raisedAt: IsoDateTime,
  answeredAt: Schema.NullOr(IsoDateTime),
  answer: Schema.NullOr(Schema.String),
});
export type FactoryRunStop = typeof FactoryRunStop.Type;

/** A line the fold skipped: 1-based line number and why. */
export const FactoryRunWarning = Schema.Struct({ line: PositiveInt, problem: Schema.String });
export type FactoryRunWarning = typeof FactoryRunWarning.Type;

/** The full fold of a run's events. It travels only to an open Factory pane, never in an activity. */
export const FactoryRunState = Schema.Struct({
  runId: Schema.String,
  runDir: Schema.String,
  request: Schema.NullOr(Schema.String),
  planPath: Schema.NullOr(Schema.String),
  intentPath: Schema.NullOr(Schema.String),
  planDigest: Schema.NullOr(Schema.String),
  routes: Schema.NullOr(
    Schema.Struct({
      implementer: FactoryRunRoute,
      verifier: FactoryRunRoute,
      reviewer: FactoryRunRoute,
    }),
  ),
  returnsBudget: NonNegativeInt,
  status: FactoryRunStatus,
  startedAt: Schema.NullOr(IsoDateTime),
  lastEventAt: Schema.NullOr(IsoDateTime),
  finishedAt: Schema.NullOr(IsoDateTime),
  frame: Schema.NullOr(
    Schema.Struct({
      repo: Schema.String,
      branch: Schema.String,
      base: Schema.String,
      testLayout: Schema.String,
      checks: Schema.Array(Schema.String),
      suiteAtFrame: Schema.String,
    }),
  ),
  currentPhase: Schema.NullOr(PhaseNumber),
  currentNode: Schema.NullOr(Schema.String),
  phases: Schema.Array(FactoryRunPhase),
  returns: Schema.Array(FactoryRunReturn),
  stops: Schema.Array(FactoryRunStop),
  notes: Schema.Array(
    Schema.Struct({ phase: Schema.NullOr(PhaseNumber), text: Schema.String, at: IsoDateTime }),
  ),
  report: Schema.NullOr(Schema.Struct({ path: Schema.String, at: IsoDateTime })),
  cost: FactoryRunCost,
  clock: FactoryRunClock,
  /** Lines read, decodable or not; a warning's `line` counts from 1 in this sequence. */
  lineCount: NonNegativeInt,
  warningCount: NonNegativeInt,
  /** The first warnings only; `warningCount` keeps counting past them. */
  warnings: Schema.Array(FactoryRunWarning),
});
export type FactoryRunState = typeof FactoryRunState.Type;

/** What the sidebar and the Android thread list show: `phase 5/11 · Review`. */
export const FactoryRunShellSummary = Schema.Struct({
  status: FactoryRunStatus,
  phaseIndex: NonNegativeInt,
  phaseCount: NonNegativeInt,
  node: Schema.NullOr(Schema.String),
  /**
   * When a `waiting` or `stopped` run began asking the developer: the open stop's `raisedAt`, or
   * the stop of the run. Null in every other status. Optional: older shells still decode.
   */
  askedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type FactoryRunShellSummary = typeof FactoryRunShellSummary.Type;

/** A running run will wake its coordinator again, so its thread is not Done and not settled. */
export const factoryRunHoldsCompletion = (
  run: Pick<FactoryRunShellSummary, "status"> | null | undefined,
) => run?.status === "running";

/**
 * Every phase closed and no `run.finished`: nothing will wake the coordinator, so the thread is
 * not held at Working, but settling it would hide a run that was never finished.
 */
export const factoryRunIsUnclosed = (
  run: Pick<FactoryRunShellSummary, "status"> | null | undefined,
) => run?.status === "unclosed";

/** A run that waits on a question or was stopped asks the developer. */
export const factoryRunAsksDeveloper = (status: FactoryRunStatus) =>
  status === "waiting" || status === "stopped";

/**
 * Mesura: whether a run's question still waits on the developer. The developer's next message
 * after `askedAt` answers it, as it clears an agent's `needs_input` signal. A run without
 * `askedAt` cannot be dated, so its question stays open.
 */
export const factoryRunQuestionOpen = (
  run: Pick<FactoryRunShellSummary, "status" | "askedAt"> | null | undefined,
  userRepliedAtMs: number | null,
): boolean => {
  if (run == null || !factoryRunAsksDeveloper(run.status)) return false;
  if (run.askedAt == null || userRepliedAtMs === null) return true;
  return !(userRepliedAtMs > Date.parse(run.askedAt));
};

/** The compact state a run card draws; replaced in place, and under 4 KiB for an 11-phase run. */
export const FactoryRunSummary = Schema.Struct({
  runId: Schema.String,
  runDir: Schema.String,
  status: FactoryRunStatus,
  startedAt: Schema.NullOr(IsoDateTime),
  lastEventAt: Schema.NullOr(IsoDateTime),
  phaseCount: NonNegativeInt,
  phase: Schema.NullOr(Schema.Struct({ index: PhaseNumber, title: Schema.String })),
  node: Schema.NullOr(Schema.String),
  returns: Schema.Struct({ used: NonNegativeInt, budget: NonNegativeInt }),
  verdicts: Schema.Array(
    Schema.Struct({
      phase: PhaseNumber,
      pass: Schema.Literals([1, 2]),
      verdict: FactoryRunVerdict,
    }),
  ),
  cost: FactoryRunCost,
  // Optional: activities stored before these fields existed still decode.
  /** The run's request, shortened. */
  request: Schema.optional(Schema.NullOr(Schema.String)),
  /** One status per phase, in phase order: the card's phase marks. */
  phaseStatuses: Schema.optional(Schema.Array(FactoryRunPhaseStatus)),
  /** The open stop question, shortened; null once answered. */
  question: Schema.optional(Schema.NullOr(Schema.String)),
  /** `FactoryRunShellSummary.askedAt`, kept so a restart restores it. */
  askedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /**
   * Acceptance criteria whose latest verdict passed, over every criterion of
   * the run: the report card's coverage, without the full state.
   */
  coverage: Schema.optional(Schema.Struct({ passed: NonNegativeInt, total: NonNegativeInt })),
  /** Phases closed degraded: kept when the phase marks are trimmed from a long run. */
  degradedPhases: Schema.optional(NonNegativeInt),
  /** The run card's trace strip and time split, so the card needs no run stream. */
  trace: Schema.optional(
    Schema.Struct({
      /** One character per equal slice of the wall clock; see `FACTORY_TRACE_STRIP_CODES`. */
      strip: Schema.String,
      wallMs: NonNegativeInt,
      agentMs: NonNegativeInt,
      waitingMs: NonNegativeInt,
    }),
  ),
});
export type FactoryRunSummary = typeof FactoryRunSummary.Type;

export const FactoryRunActivityPayload = Schema.Struct({
  threadId: ThreadId,
  ...FactoryRunSummary.fields,
});
export type FactoryRunActivityPayload = typeof FactoryRunActivityPayload.Type;

/** Payload of a `factory.report` activity: the digest and the headings, never the body. */
export const FactoryReportActivityPayload = Schema.Struct({
  runId: Schema.String,
  digest: FactorySnapshotDigest,
  path: Schema.String,
  title: Schema.String,
  headings: Schema.Array(Schema.String),
  writtenAt: IsoDateTime,
});
export type FactoryReportActivityPayload = typeof FactoryReportActivityPayload.Type;

/**
 * One Software Factory card in a thread's timeline: a `factory_card` turn item, recorded with the
 * internal `factory_card.record` command and upserted by turn item id.
 */
export const FactoryThreadCard = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("plan"), payload: FactoryPlanActivityPayload }),
  Schema.Struct({ kind: Schema.Literal("run"), payload: FactoryRunActivityPayload }),
  Schema.Struct({ kind: Schema.Literal("report"), payload: FactoryReportActivityPayload }),
]);
export type FactoryThreadCard = typeof FactoryThreadCard.Type;

/** Live progress of one role dispatch, read from its output file while a pane is open. */
export const FactoryRoleProgress = Schema.Struct({
  phase: PhaseNumber,
  role: FactoryRunRole,
  turn: PhaseNumber,
  status: Schema.Literals(["running", "finished"]),
  toolCalls: NonNegativeInt,
  lastTool: Schema.NullOr(Schema.String),
  lastActivityAt: Schema.NullOr(IsoDateTime),
});
export type FactoryRoleProgress = typeof FactoryRoleProgress.Type;

export const FactorySubscribeRunInput = Schema.Struct({
  threadId: ThreadId,
  runId: TrimmedNonEmptyString,
});
export type FactorySubscribeRunInput = typeof FactorySubscribeRunInput.Type;

export const FactoryRunQuotaProvider = Schema.Literals(["claude", "codex"]);
export type FactoryRunQuotaProvider = typeof FactoryRunQuotaProvider.Type;

/** How far one account window moved while the run ran, from the provider's own readings. */
export const FactoryRunUsageWindow = Schema.Struct({
  /** `five_hour`, `seven_day`, or `<minutes>m`. */
  window: Schema.String,
  firstPercent: Schema.Number,
  lastPercent: Schema.Number,
  /** The climb in percentage points, resets excluded. Includes every session on the account. */
  movedPercent: Schema.Number,
  samples: NonNegativeInt,
  resets: NonNegativeInt,
  firstAt: IsoDateTime,
  lastAt: IsoDateTime,
});
export type FactoryRunUsageWindow = typeof FactoryRunUsageWindow.Type;

export const FactoryRunUsageProvider = Schema.Struct({
  provider: FactoryRunQuotaProvider,
  windows: Schema.Array(FactoryRunUsageWindow),
  /** The run's role turns at list price; null when they reported nothing priceable. */
  runSpendUsd: Schema.NullOr(Schema.Number),
  /** Everything this machine spent on the provider over the run, at list price. */
  machineSpendUsd: Schema.NullOr(Schema.Number),
  /**
   * The run's share of one window: the window's movement between its first and
   * last reading, split by the run's part of this machine's spend between the
   * same two instants. An estimate that leans high: spend on other machines is
   * not seen here.
   */
  estimate: Schema.NullOr(
    Schema.Struct({
      window: Schema.String,
      percent: Schema.Number,
      runShareOfSpend: Schema.Number,
      /** The run's spend between the window's first and last reading. */
      runSpendUsd: Schema.Number,
      /** This machine's spend on the provider between the same two readings. */
      machineSpendUsd: Schema.Number,
    }),
  ),
});
export type FactoryRunUsageProvider = typeof FactoryRunUsageProvider.Type;

/** One role turn's spend at API list price, keyed by `factoryTraceTurnKey`. */
export const FactoryRunTurnSpend = Schema.Struct({
  key: Schema.String,
  provider: FactoryRunQuotaProvider,
  /** Null when the turn reported nothing the price table could price. */
  apiUsd: Schema.NullOr(Schema.Number),
});
export type FactoryRunTurnSpend = typeof FactoryRunTurnSpend.Type;

export const FactoryReadRunUsageInput = FactorySubscribeRunInput;
export type FactoryReadRunUsageInput = typeof FactoryReadRunUsageInput.Type;

export const FactoryRunUsage = Schema.Struct({
  runId: Schema.String,
  providers: Schema.Array(FactoryRunUsageProvider),
  /** Absent from servers that predate per-turn pricing. */
  turns: Schema.optional(Schema.Array(FactoryRunTurnSpend)),
  /** `factoryRunPricingRevision` of the snapshot `turns` priced; absent from older servers. */
  revision: Schema.optional(Schema.String),
  /** Why the spend split is missing when it is: the machine's usage could not be read. */
  machineSpend: Schema.Literals(["read", "unavailable"]),
  readAt: IsoDateTime,
});
export type FactoryRunUsage = typeof FactoryRunUsage.Type;

/** A whole snapshot: a subscriber that skips intermediate items loses nothing. */
export const FactoryRunStreamItem = Schema.Struct({
  state: FactoryRunState,
  /** The dispatches of the current phase, in dispatch order. */
  roles: Schema.Array(FactoryRoleProgress),
});
export type FactoryRunStreamItem = typeof FactoryRunStreamItem.Type;
