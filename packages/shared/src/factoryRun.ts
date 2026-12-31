/**
 * Folds `events.jsonl` into `FactoryRunState`, shared by the server's run tracker and the clients.
 * The record's single definition is `skills/core/sf-team/bin/run-events.mjs` in the agent-env
 * repository; `factoryRun.test.ts` folds a copy of that skill's fixture to catch drift.
 */
import {
  FACTORY_RUN_RECORD_VERSION,
  FactoryRunEventSchemas,
  type FactoryRunEvent,
  type FactoryRunEventType,
  type FactoryRunPhase,
  type FactoryRunShellSummary,
  type FactoryRunState,
  type FactoryRunStatus,
  type FactoryRunSummary,
} from "@t3tools/contracts/factory";
import * as Exit from "effect/Exit";

import { deriveFactoryRunTrace, encodeFactoryTraceStrip } from "./factoryRunTrace.ts";
import * as Schema from "effect/Schema";

/** The fold keeps this many warnings; `warningCount` counts every one. */
export const FACTORY_RUN_WARNING_LIMIT = 20;

const decoders = Object.fromEntries(
  Object.entries(FactoryRunEventSchemas).map(([type, schema]) => [
    type,
    Schema.decodeUnknownExit(schema as Schema.Codec<FactoryRunEvent, unknown>),
  ]),
) as Record<
  FactoryRunEventType,
  (input: unknown) => Exit.Exit<FactoryRunEvent, Schema.SchemaError>
>;

export type FactoryRunLineDecoding =
  | { readonly event: FactoryRunEvent }
  | { readonly problem: string };

/** Decodes one `events.jsonl` line. Never throws: a line that is not an event names why. */
export function decodeFactoryRunEventLine(line: string): FactoryRunLineDecoding {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (error) {
    return { problem: `not JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { problem: "not a JSON object" };
  }
  const { v, at, type } = value as { v?: unknown; at?: unknown; type?: unknown };
  if (v !== FACTORY_RUN_RECORD_VERSION) {
    return {
      problem: `record version ${JSON.stringify(v)} is not ${FACTORY_RUN_RECORD_VERSION}`,
    };
  }
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) {
    return { problem: `'at' ${JSON.stringify(at)} is not an ISO time` };
  }
  if (typeof type !== "string" || !Object.hasOwn(decoders, type)) {
    return { problem: `unknown event type ${JSON.stringify(type)}` };
  }
  const decoded = decoders[type as FactoryRunEventType](value);
  return Exit.isSuccess(decoded)
    ? { event: decoded.value }
    : { problem: `${type}: ${String(decoded.cause)}` };
}

function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

/** A run nothing has been read from; its id is the run directory's name until `run.started`. */
export function emptyFactoryRunState(runDir: string): FactoryRunState {
  return {
    runId: basename(runDir),
    runDir,
    request: null,
    planPath: null,
    intentPath: null,
    planDigest: null,
    routes: null,
    returnsBudget: 0,
    status: "running",
    startedAt: null,
    lastEventAt: null,
    finishedAt: null,
    frame: null,
    currentPhase: null,
    currentNode: null,
    phases: [],
    returns: [],
    stops: [],
    notes: [],
    report: null,
    cost: { usd: 0, tokens: {} },
    clock: { elapsedMs: 0, waitingMs: 0, machineMs: 0 },
    lineCount: 0,
    warningCount: 0,
    warnings: [],
  };
}

function emptyPhase(index: number, title: string, acceptance: ReadonlyArray<string>) {
  return {
    index,
    title,
    acceptance,
    status: "pending",
    node: null,
    nodes: [],
    startedAt: null,
    closedAt: null,
    dispatches: [],
    checks: [],
    evidence: [],
    verdicts: [],
    findings: [],
    deviations: [],
    degraded: [],
    commit: null,
  } satisfies FactoryRunPhase;
}

/** Replaces one phase, creating it when the plan's list did not name it. */
function updatePhase(
  state: FactoryRunState,
  index: number,
  update: (phase: FactoryRunPhase) => FactoryRunPhase,
): FactoryRunState {
  const existing = state.phases.findIndex((phase) => phase.index === index);
  if (existing === -1) {
    const phases = [...state.phases, update(emptyPhase(index, `Phase ${index}`, []))];
    return { ...state, phases: phases.sort((left, right) => left.index - right.index) };
  }
  const phases = [...state.phases];
  phases[existing] = update(phases[existing]!);
  return { ...state, phases };
}

function deriveStatus(
  state: FactoryRunState,
  finished: "done" | "stopped" | null,
): FactoryRunStatus {
  if (finished === "stopped") return "stopped";
  if (finished === "done") {
    return state.phases.some((phase) => phase.status === "degraded") ? "degraded" : "done";
  }
  if (state.stops.some((stop) => stop.answeredAt === null)) return "waiting";
  return allPhasesClosed(state) ? "unclosed" : "running";
}

/**
 * Every phase the run planned or recorded closed, clean or degraded. A parked or skipped phase
 * closes degraded, so it counts as closed. A run with no phases has nothing closed.
 */
function allPhasesClosed(state: FactoryRunState): boolean {
  return (
    state.phases.length > 0 &&
    state.phases.every((phase) => phase.status === "clean" || phase.status === "degraded")
  );
}

function deriveClock(state: FactoryRunState): FactoryRunState["clock"] {
  if (state.startedAt === null || state.lastEventAt === null) {
    return { elapsedMs: 0, waitingMs: 0, machineMs: 0 };
  }
  const end = Date.parse(state.lastEventAt);
  const elapsedMs = Math.max(0, end - Date.parse(state.startedAt));
  const waitingMs = state.stops.reduce(
    (total, stop) =>
      total +
      Math.max(
        0,
        (stop.answeredAt === null ? end : Date.parse(stop.answeredAt)) - Date.parse(stop.raisedAt),
      ),
    0,
  );
  const waiting = Math.min(waitingMs, elapsedMs);
  return { elapsedMs, waitingMs: waiting, machineMs: elapsedMs - waiting };
}

function addTokens(
  total: Readonly<Record<string, number>>,
  tokens: Readonly<Record<string, number>> | undefined,
): Record<string, number> {
  const next = { ...total };
  for (const [key, count] of Object.entries(tokens ?? {})) next[key] = (next[key] ?? 0) + count;
  return next;
}

type FactoryRunDispatch = FactoryRunPhase["dispatches"][number];

function finishMatched(
  before: FactoryRunState,
  after: FactoryRunState,
  event: Extract<FactoryRunEvent, { type: "dispatch.finished" }>,
): boolean {
  const earlier = before.phases.find((candidate) => candidate.index === event.phase);
  const later = after.phases.find((candidate) => candidate.index === event.phase);
  return later !== undefined && earlier !== undefined && earlier.dispatches !== later.dispatches;
}

/**
 * The running total the session last reported for one metric, in any phase.
 * A finished turn that omitted the metric keeps the baseline before it.
 */
function previousSessionReading<A>(
  state: FactoryRunState,
  sessionId: string,
  reading: (dispatch: FactoryRunDispatch) => A | null,
): A | null {
  let latest: { at: string; value: A } | null = null;
  for (const phase of state.phases) {
    for (const dispatch of phase.dispatches) {
      if (dispatch.sessionId !== sessionId || dispatch.finishedAt === null) continue;
      const value = reading(dispatch);
      if (value === null) continue;
      if (latest === null || dispatch.finishedAt >= latest.at) {
        latest = { at: dispatch.finishedAt, value };
      }
    }
  }
  return latest?.value ?? null;
}

/**
 * A turn's own spend from the running total its session reported: the step
 * from the session's previous turn. A total lower than the previous one is a
 * fresh session total and stands as reported.
 */
function turnCost(reported: number | undefined, previous: number | null) {
  if (reported === undefined) return null;
  if (previous === null || reported < previous) return reported;
  return reported - previous;
}

function turnTokens(
  reported: Readonly<Record<string, number>> | undefined,
  previous: Readonly<Record<string, number>> | null,
): Record<string, number> | null {
  if (reported === undefined) return null;
  if (previous === null) return { ...reported };
  const restarted = Object.entries(reported).some(([key, count]) => count < (previous[key] ?? 0));
  if (restarted) return { ...reported };
  return Object.fromEntries(
    Object.entries(reported).map(([key, count]) => [key, count - (previous[key] ?? 0)]),
  );
}

/**
 * Records `node` as the re-entry point of the phase's returns still waiting
 * for one. The return's own `repair` or `rework` node is where the
 * implementer answers it, not where the spine resumes, so it is skipped.
 */
function markReenteredNode(
  returns: FactoryRunState["returns"],
  phase: number,
  node: string,
): FactoryRunState["returns"] {
  if (!returns.some((entry) => isAwaitingReentry(entry, phase, node))) return returns;
  return returns.map((entry) =>
    isAwaitingReentry(entry, phase, node) ? { ...entry, reentered: node } : entry,
  );
}

function isAwaitingReentry(
  entry: FactoryRunState["returns"][number],
  phase: number,
  node: string,
): boolean {
  return entry.phase === phase && entry.reentered === undefined && entry.kind !== node;
}

function applyEvent(state: FactoryRunState, event: FactoryRunEvent): FactoryRunState {
  switch (event.type) {
    case "run.started":
      return {
        ...state,
        runId: event.runId,
        request: event.request,
        planPath: event.planPath ?? null,
        intentPath: event.intentPath ?? null,
        planDigest: event.planDigest ?? null,
        routes: event.routes ?? null,
        returnsBudget: event.returnsBudget ?? 0,
        startedAt: event.at,
        phases: event.phases.map((phase) => emptyPhase(phase.index, phase.title, phase.acceptance)),
      };
    case "frame.recorded": {
      const { v: _v, at: _at, type: _type, ...frame } = event;
      return { ...state, frame };
    }
    case "phase.started":
      return {
        ...updatePhase(state, event.phase, (phase) => ({
          ...phase,
          status: "running",
          startedAt: event.at,
        })),
        currentPhase: event.phase,
        currentNode: null,
      };
    case "node.entered":
      return {
        ...updatePhase(state, event.phase, (phase) => ({
          ...phase,
          node: event.node,
          nodes: [...phase.nodes, { node: event.node, at: event.at }],
        })),
        returns: markReenteredNode(state.returns, event.phase, event.node),
        currentPhase: event.phase,
        currentNode: event.node,
      };
    case "dispatch.started":
      return updatePhase(state, event.phase, (phase) => ({
        ...phase,
        dispatches: [
          ...phase.dispatches,
          {
            role: event.role,
            turn: event.turn,
            harness: event.harness,
            model: event.model,
            promptFile: event.promptFile,
            outputFile: event.outputFile,
            sessionId: event.sessionId ?? null,
            startedAt: event.at,
            finishedAt: null,
            stopReason: null,
            costUsd: null,
            tokens: null,
            reportedCostUsd: null,
            reportedTokens: null,
            reportFile: null,
          },
        ],
      }));
    case "dispatch.finished": {
      const costUsd = turnCost(
        event.costUsd,
        previousSessionReading(state, event.sessionId, (dispatch) => dispatch.reportedCostUsd),
      );
      const tokens = turnTokens(
        event.tokens,
        previousSessionReading(state, event.sessionId, (dispatch) => dispatch.reportedTokens),
      );
      const next = updatePhase(state, event.phase, (phase) => {
        const index = phase.dispatches.findLastIndex(
          (dispatch) =>
            dispatch.role === event.role &&
            dispatch.turn === event.turn &&
            dispatch.finishedAt === null,
        );
        if (index === -1) return phase;
        const dispatches = [...phase.dispatches];
        dispatches[index] = {
          ...dispatches[index]!,
          sessionId: event.sessionId,
          finishedAt: event.at,
          stopReason: event.stopReason,
          costUsd,
          tokens,
          reportedCostUsd: event.costUsd ?? null,
          reportedTokens: event.tokens ?? null,
          reportFile: event.reportFile,
        };
        return { ...phase, dispatches };
      });
      // A finish that matched no running dispatch changes nothing and adds no spend.
      if (!finishMatched(state, next, event)) return next;
      return {
        ...next,
        cost: {
          usd: next.cost.usd + (costUsd ?? 0),
          tokens: addTokens(next.cost.tokens, tokens ?? undefined),
        },
      };
    }
    case "evidence.recorded": {
      const { v: _v, at, type: _type, phase: phaseIndex, ...evidence } = event;
      return updatePhase(state, phaseIndex, (phase) => ({
        ...phase,
        evidence: [...phase.evidence, { ...evidence, at }],
      }));
    }
    case "checks.recorded":
      return updatePhase(state, event.phase, (phase) => ({
        ...phase,
        checks: [...phase.checks, { stage: event.stage, at: event.at, results: event.results }],
      }));
    case "verdict.recorded":
      return updatePhase(state, event.phase, (phase) => ({
        ...phase,
        verdicts: [
          ...phase.verdicts,
          {
            pass: event.pass,
            verdict: event.verdict,
            deciding: event.deciding,
            at: event.at,
            criteria: event.criteria,
          },
        ],
      }));
    case "findings.recorded":
      return updatePhase(state, event.phase, (phase) => ({
        ...phase,
        findings: [
          ...phase.findings,
          ...event.findings.map((finding) => ({
            ...finding,
            disposition: null,
            reason: null,
            at: event.at,
          })),
        ],
      }));
    case "disposition.recorded":
      return updatePhase(state, event.phase, (phase) => ({
        ...phase,
        findings: phase.findings.map((finding) =>
          finding.id === event.id
            ? { ...finding, disposition: event.disposition, reason: event.reason }
            : finding,
        ),
      }));
    case "return.recorded":
      return {
        ...state,
        returns: [
          ...state.returns,
          {
            phase: event.phase,
            kind: event.kind,
            n: event.n,
            budget: event.budget,
            node: event.node,
            change: event.change,
            at: event.at,
          },
        ],
      };
    case "deviation.recorded":
      return updatePhase(state, event.phase, (phase) => ({
        ...phase,
        deviations: [
          ...phase.deviations,
          { path: event.path, kind: event.kind, reason: event.reason, at: event.at },
        ],
      }));
    case "stop.raised":
      return {
        ...state,
        stops: [
          ...state.stops,
          {
            phase: event.phase ?? null,
            node: event.node ?? null,
            question: event.question,
            options: event.options,
            raisedAt: event.at,
            answeredAt: null,
            answer: null,
          },
        ],
      };
    case "stop.answered": {
      const index = state.stops.findLastIndex((stop) => stop.answeredAt === null);
      if (index === -1) return state;
      const stops = [...state.stops];
      stops[index] = { ...stops[index]!, answeredAt: event.at, answer: event.answer };
      return { ...state, stops };
    }
    case "note":
      return {
        ...state,
        notes: [...state.notes, { phase: event.phase ?? null, text: event.text, at: event.at }],
      };
    case "phase.closed":
      return updatePhase(state, event.phase, (phase) => ({
        ...phase,
        status: event.close === "clean" ? "clean" : "degraded",
        degraded: event.close === "clean" ? [] : event.close.degraded,
        closedAt: event.at,
        commit: event.commit ?? null,
      }));
    case "report.written":
      return { ...state, report: { path: event.path, at: event.at } };
    case "run.finished":
      return { ...state, finishedAt: event.at };
  }
}

/** Folds one decoded event, then re-derives the status and the clock. */
export function foldFactoryRunEvents(
  state: FactoryRunState,
  event: FactoryRunEvent,
): FactoryRunState {
  const applied = applyEvent(state, event);
  const lastEventAt =
    applied.lastEventAt === null || event.at > applied.lastEventAt ? event.at : applied.lastEventAt;
  const next = { ...applied, lastEventAt };
  const finished = event.type === "run.finished" ? event.status : finishedStatus(state);
  return { ...next, status: deriveStatus(next, finished), clock: deriveClock(next) };
}

function finishedStatus(state: FactoryRunState): "done" | "stopped" | null {
  if (state.finishedAt === null) return null;
  return state.status === "stopped" ? "stopped" : "done";
}

/**
 * Folds one `events.jsonl` line. A line that is not a record-version-1 event
 * is skipped and counted in the warnings; it never stops the fold.
 */
export function foldFactoryRunLine(state: FactoryRunState, line: string): FactoryRunState {
  const lineCount = state.lineCount + 1;
  const decoded = decodeFactoryRunEventLine(line);
  if ("event" in decoded) return foldFactoryRunEvents({ ...state, lineCount }, decoded.event);
  return {
    ...state,
    lineCount,
    warningCount: state.warningCount + 1,
    warnings:
      state.warnings.length < FACTORY_RUN_WARNING_LIMIT
        ? [...state.warnings, { line: lineCount, problem: decoded.problem }]
        : state.warnings,
  };
}

function currentPhaseOf(state: FactoryRunState) {
  return state.currentPhase === null
    ? undefined
    : state.phases.find((phase) => phase.index === state.currentPhase);
}

/**
 * The most bytes the encoded summary may take. A `factory.run` activity adds the
 * thread id to it and stays under 4 KiB; every client replays these activities.
 */
export const FACTORY_RUN_SUMMARY_MAX_BYTES = 4096 - 256;
const SUMMARY_TITLE_MAX_CHARS = 160;
const SUMMARY_NODE_MAX_CHARS = 64;
const SUMMARY_TEXT_MAX_CHARS = 280;

function shorten(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

const encodedBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/**
 * The compact summary a `factory.run` activity carries, bounded by
 * `FACTORY_RUN_SUMMARY_MAX_BYTES`: the phase title and the node are shortened,
 * then the oldest phases' verdicts are dropped. The full state keeps them whole.
 */
export function summarizeFactoryRun(state: FactoryRunState): FactoryRunSummary {
  const summary = unboundedSummary(state);
  const bounded: FactoryRunSummary = {
    ...summary,
    phase:
      summary.phase === null
        ? null
        : { ...summary.phase, title: shorten(summary.phase.title, SUMMARY_TITLE_MAX_CHARS) },
    node: summary.node === null ? null : shorten(summary.node, SUMMARY_NODE_MAX_CHARS),
    request: summary.request == null ? null : shorten(summary.request, SUMMARY_TEXT_MAX_CHARS),
    question: summary.question == null ? null : shorten(summary.question, SUMMARY_TEXT_MAX_CHARS),
  };
  let verdicts = bounded.verdicts;
  while (
    verdicts.length > 0 &&
    encodedBytes({ ...bounded, verdicts }) > FACTORY_RUN_SUMMARY_MAX_BYTES
  ) {
    const oldestPhase = verdicts[0]!.phase;
    verdicts = verdicts.filter((verdict) => verdict.phase !== oldestPhase);
  }
  // A run of hundreds of phases: its marks go before the bound does.
  if (encodedBytes({ ...bounded, verdicts }) > FACTORY_RUN_SUMMARY_MAX_BYTES) {
    const { phaseStatuses: _dropped, ...withoutMarks } = bounded;
    return { ...withoutMarks, verdicts };
  }
  return { ...bounded, verdicts };
}

function unboundedSummary(state: FactoryRunState): FactoryRunSummary {
  const phase = currentPhaseOf(state);
  return {
    runId: state.runId,
    runDir: state.runDir,
    status: state.status,
    startedAt: state.startedAt,
    lastEventAt: state.lastEventAt,
    phaseCount: state.phases.length,
    phase: phase === undefined ? null : { index: phase.index, title: phase.title },
    node: state.currentNode,
    returns: { used: state.returns.length, budget: state.returnsBudget },
    // The newest verdict of each pass, per phase.
    verdicts: state.phases.flatMap((candidate) =>
      ([1, 2] as const).flatMap((pass) => {
        const verdict = candidate.verdicts.findLast((recorded) => recorded.pass === pass);
        return verdict === undefined
          ? []
          : [{ phase: candidate.index, pass, verdict: verdict.verdict }];
      }),
    ),
    cost: state.cost,
    request: state.request,
    phaseStatuses: state.phases.map((candidate) => candidate.status),
    question: state.stops.findLast((stop) => stop.answeredAt === null)?.question ?? null,
    askedAt: factoryRunAskedAt(state),
    coverage: factoryRunCoverage(deriveFactoryRunVerification(state)),
    degradedPhases: state.phases.filter((candidate) => candidate.status === "degraded").length,
    ...summaryTrace(state),
  };
}

/** The card's trace: drawn to the last event, so the summary depends on the record alone. */
function summaryTrace(state: FactoryRunState): Pick<FactoryRunSummary, "trace"> {
  const trace = deriveFactoryRunTrace(state, 0);
  if (trace === null) return {};
  const whole = (ms: number) => Math.max(0, Math.round(ms));
  return {
    trace: {
      strip: encodeFactoryTraceStrip(trace),
      wallMs: whole(trace.totals.wallMs),
      agentMs: whole(trace.totals.agentMs),
      waitingMs: whole(trace.totals.waitingMs),
    },
  };
}

export type FactoryCriterionResult = "PASS" | "FAIL" | "NOT_EXERCISED";

/** A capture that proves a criterion, its path resolved against the run directory. */
export interface FactoryCriterionEvidence {
  readonly kind: "image" | "video";
  readonly path: string;
  readonly caption: string;
  readonly source: "live" | "test";
  readonly viewport: "desktop" | "phone" | null;
}

/** One acceptance criterion of a phase with the result its latest verdict gave it. */
export interface FactoryCriterionOutcome {
  readonly n: number;
  readonly name: string;
  /** Null while no verdict named the criterion. */
  readonly result: FactoryCriterionResult | null;
  readonly authoredTestsOnly: boolean;
  /** Any verdict marked its outcome as something on screen, so a capture is expected. */
  readonly visual: boolean;
  /** Every capture recorded for it, in record order. */
  readonly evidence: ReadonlyArray<FactoryCriterionEvidence>;
}

/** `path` when absolute, else joined to the run directory. */
export function resolveFactoryRunPath(runDir: string, path: string): string {
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) return path;
  return `${runDir.replace(/\/+$/, "")}/${path.replace(/^\.\//, "")}`;
}

export interface FactoryPhaseVerification {
  readonly phase: number;
  readonly title: string;
  readonly degraded: boolean;
  readonly criteria: ReadonlyArray<FactoryCriterionOutcome>;
}

/**
 * The last verify ② verdict naming a criterion wins, else the last verify ① verdict. A re-run
 * verify replaces the verdict a repair answered; a verify ② with no criteria (NOT_NEEDED) leaves
 * verify ①'s results standing. Every plan criterion is listed, named by a verdict or not.
 */
export function deriveFactoryRunVerification(
  state: FactoryRunState,
): ReadonlyArray<FactoryPhaseVerification> {
  return state.phases.map((phase) => {
    const lastOfPass = (pass: 1 | 2) =>
      phase.verdicts.findLast((verdict) => verdict.pass === pass)?.criteria ?? [];
    const second = lastOfPass(2);
    const first = lastOfPass(1);
    const numbers = new Set<number>(phase.acceptance.map((_, index) => index + 1));
    for (const criterion of [...first, ...second]) numbers.add(criterion.n);
    const criteria = [...numbers]
      .sort((left, right) => left - right)
      .map((n) => {
        const recorded =
          second.find((criterion) => criterion.n === n) ??
          first.find((criterion) => criterion.n === n);
        return {
          n,
          name: phase.acceptance[n - 1] ?? recorded?.name ?? `Criterion ${n}`,
          result: recorded?.result ?? null,
          authoredTestsOnly: recorded?.authoredTestsOnly === true,
          visual: phase.verdicts.some((verdict) =>
            verdict.criteria.some((criterion) => criterion.n === n && criterion.visual === true),
          ),
          evidence: phase.evidence
            .filter((entry) => entry.criterion === n)
            .map((entry) => ({
              kind: entry.kind,
              path: resolveFactoryRunPath(state.runDir, entry.path),
              caption: entry.caption,
              source: entry.source,
              viewport: entry.viewport ?? null,
            })),
        };
      });
    return {
      phase: phase.index,
      title: phase.title,
      degraded: phase.status === "degraded",
      criteria,
    };
  });
}

/** Criteria whose result is PASS, over every criterion listed. */
export function factoryRunCoverage(verification: ReadonlyArray<FactoryPhaseVerification>): {
  passed: number;
  total: number;
} {
  let passed = 0;
  let total = 0;
  for (const phase of verification) {
    for (const criterion of phase.criteria) {
      total += 1;
      if (criterion.result === "PASS") passed += 1;
    }
  }
  return { passed, total };
}

/**
 * When the run began asking the developer: the open stop's `raisedAt` while it waits, its finish
 * when stopped. Not `lastEventAt`: a later note would reopen a question the developer answered.
 */
export function factoryRunAskedAt(state: FactoryRunState): string | null {
  if (state.status === "waiting") {
    return state.stops.findLast((stop) => stop.answeredAt === null)?.raisedAt ?? null;
  }
  return state.status === "stopped" ? (state.finishedAt ?? state.lastEventAt) : null;
}

/** The label a thread row shows: status, `phase i/n`, node. */
export function toFactoryRunShellSummary(state: FactoryRunState): FactoryRunShellSummary {
  return {
    status: state.status,
    phaseIndex: state.currentPhase ?? 0,
    phaseCount: state.phases.length,
    node: state.currentNode,
    askedAt: factoryRunAskedAt(state),
  };
}
