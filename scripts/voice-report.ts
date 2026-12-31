#!/usr/bin/env node
import * as NodeSqlite from "node:sqlite";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { VoiceDiagnosticSetup, VoiceDiagnostics } from "@t3tools/contracts/voiceConversation";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

interface Fragment {
  speaker: "user" | "assistant";
  startMs: number | null;
  endMs: number | null;
  text?: string;
}

interface Call {
  callId: string;
  threadId: string;
  startedAt: string;
  endReason: string | null;
  durationMs: number | null;
  finalSequence: number | null;
  setup: string | null;
  snapshot: string | null;
  finalized: number | null;
  cleanupMs: number | null;
  cleanupAttempts: number | null;
  cleanupConfirmed: number | null;
}

const median = (values: number[]) => {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2;
};

// Transcript offsets share the provider's clock. They measure speech gaps, never speaker playback.
function speechMetrics(fragments: Fragment[]) {
  const timed = fragments
    .filter(
      (f): f is Fragment & { startMs: number; endMs: number } =>
        f.startMs !== null && f.endMs !== null && f.endMs >= f.startMs,
    )
    .sort((a, b) => a.startMs - b.startMs);
  const gaps: number[] = [];
  let last: Fragment["speaker"] | undefined;
  const ends = { user: -1, assistant: -1 };
  let silenceMs = 0;
  let userOverlaps = 0;
  for (const fragment of timed) {
    const gap = fragment.startMs - Math.max(ends.user, ends.assistant);
    if (last) silenceMs += Math.max(0, gap);
    if (last === "user" && fragment.speaker === "assistant")
      gaps.push(Math.max(0, fragment.startMs - ends.user));
    if (
      fragment.speaker === "user" &&
      fragment.startMs > ends.user &&
      fragment.startMs < ends.assistant
    )
      userOverlaps++;
    ends[fragment.speaker] = Math.max(ends[fragment.speaker], fragment.endMs);
    last = fragment.speaker;
  }
  return {
    timedFragments: timed.length,
    medianReplyGapMs: median(gaps),
    replySamples: gaps.length,
    silenceBetweenSpeechMs: timed.length ? silenceMs : null,
    userOverlaps: timed.length ? userOverlaps : null,
    endsWithUserSpeech: ends.user === ends.assistant ? null : ends.user > ends.assistant,
  };
}

function requestMetrics({ events, dropped }: VoiceDiagnostics) {
  const pending = new Map<number, number>();
  const waits: number[] = [];
  const counts: Record<string, number> = {};
  for (const event of events) {
    counts[event.kind] = (counts[event.kind] ?? 0) + 1;
    if (!event.request) continue;
    if (event.kind === "delegated") pending.set(event.request, event.atMs);
    if (
      ["completed", "failed", "interrupted", "discarded", "unmatched", "blocked"].includes(
        event.kind,
      )
    ) {
      const start = pending.get(event.request);
      if (start !== undefined && event.kind === "completed" && event.atMs >= start)
        waits.push(event.atMs - start);
      pending.delete(event.request);
    }
  }
  return {
    connectionMs: events.find((event) => event.kind === "connected")?.atMs ?? null,
    medianDelegationToCompletionMs: median(waits),
    completionSamples: waits.length,
    unresolvedAtLastObservation: pending.size,
    eventCounts: counts,
    dropped,
  };
}

const decodeSnapshot = Schema.decodeUnknownSync(Schema.fromJsonString(VoiceDiagnostics));
const decodeSetup = Schema.decodeUnknownSync(Schema.fromJsonString(VoiceDiagnosticSetup));

export function readVoiceReport(
  database: NodeSqlite.DatabaseSync,
  options: {
    limit: number;
    call?: string;
    thread?: string;
    transcript?: boolean;
  },
) {
  const hasDiagnostics = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mesura_voice_diagnostics'")
    .get();
  const calls = database
    .prepare(`
    SELECT c.call_id AS callId, c.thread_id AS threadId, c.started_at AS startedAt,
      c.end_reason AS endReason, c.final_sequence AS finalSequence,
      ROUND((julianday(c.ended_at) - julianday(c.started_at)) * 86400000) AS durationMs,
      ${
        hasDiagnostics
          ? `d.setup_json AS setup, d.snapshot_json AS snapshot, d.finalized,
           d.cleanup_ms AS cleanupMs, d.cleanup_attempts AS cleanupAttempts,
           d.cleanup_confirmed AS cleanupConfirmed`
          : `NULL AS setup, NULL AS snapshot, NULL AS finalized,
           NULL AS cleanupMs, NULL AS cleanupAttempts, NULL AS cleanupConfirmed`
      }
    FROM projection_voice_calls c
    JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id AND t.deleted_at IS NULL
    ${hasDiagnostics ? "LEFT JOIN mesura_voice_diagnostics d ON d.call_id = c.call_id" : ""}
    WHERE (? IS NULL OR c.call_id = ?) AND (? IS NULL OR c.thread_id = ?)
    ORDER BY c.started_at DESC, c.call_id DESC LIMIT ?
  `)
    .all(
      options.call ?? null,
      options.call ?? null,
      options.thread ?? null,
      options.thread ?? null,
      options.limit,
    ) as unknown as Call[];
  const readFragments = database.prepare(`
    SELECT speaker, start_offset_ms AS startMs, end_offset_ms AS endMs ${options.transcript ? ", text" : ""}
    FROM projection_voice_fragments WHERE call_id = ? ORDER BY sequence
  `);
  return calls.map(({ setup, snapshot, finalized, cleanupConfirmed, ...call }) => {
    const config = setup ? decodeSetup(setup) : null;
    const diagnostics = snapshot ? decodeSnapshot(snapshot) : null;
    const fragments = readFragments.all(call.callId) as unknown as Fragment[];
    // Active rate only. https://developers.openai.com/api/docs/models/gpt-live-1.1
    const estimatedVoiceUsd =
      config?.model === "gpt-live-1.1" && call.durationMs !== null
        ? Number(((call.durationMs * 0.05) / 60000).toFixed(5))
        : null;
    return {
      ...call,
      cleanupConfirmed: cleanupConfirmed === null ? null : cleanupConfirmed === 1,
      config,
      estimatedVoiceUsd,
      fragments: fragments.length,
      missingFragments: call.finalSequence === null ? null : call.finalSequence - fragments.length,
      speech: speechMetrics(fragments),
      client: diagnostics ? { ...requestMetrics(diagnostics), finalized: finalized === 1 } : null,
      ...(options.call ? { events: diagnostics?.events ?? null } : {}),
      ...(options.transcript ? { transcript: fragments } : {}),
    };
  });
}

class VoiceReportError extends Schema.TaggedError<VoiceReportError>()("VoiceReportError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "Could not read the voice history database.";
  }
}

const command = Command.make(
  "voice-report",
  {
    database: Flag.String("database").pipe(
      Flag.withDescription("Path to statev2.sqlite (read only)."),
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
      Flag.withDefault(10),
    ),
    call: Flag.String("call").pipe(
      Flag.withDescription("Include the client timeline for one call ID."),
      Flag.optional,
    ),
    thread: Flag.String("thread").pipe(Flag.optional),
    transcript: Flag.Boolean("transcript").pipe(
      Flag.withDescription("Include private spoken text."),
      Flag.withDefault(false),
    ),
  },
  ({ database, limit, call, thread, transcript }) =>
    Effect.try({
      try: () => {
        using connection = new NodeSqlite.DatabaseSync(database, { readOnly: true });
        connection.exec("BEGIN");
        return readVoiceReport(connection, {
          limit,
          transcript,
          ...(Option.isSome(call) ? { call: call.value } : {}),
          ...(Option.isSome(thread) ? { thread: thread.value } : {}),
        });
      },
      catch: (cause) => new VoiceReportError({ cause }),
    }).pipe(Effect.flatMap((report) => Console.log(JSON.stringify(report, null, 2)))),
);

if (import.meta.main) {
  Command.run(command, { version: "1.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
