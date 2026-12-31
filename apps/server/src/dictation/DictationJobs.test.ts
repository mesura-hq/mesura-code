import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
/**
 * Drives `DictationJobs.layer` as `server.ts` composes it: `stream` is what
 * `subscribeDictationJobs` sends unchanged, so these events are what a client receives.
 * Settings and the attachment directory are real. OpenAI is an `HttpClient` whose requests
 * wait until the test answers, so every transition is observed in order without a sleep.
 */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type DictationJob,
  type DictationJobEvent,
  DictationJobId,
  type DictationStartInput,
} from "@t3tools/contracts/dictation";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as DictationJobsModule from "./DictationJobs.ts";
import { LiveDictation, type LiveOutcome } from "./LiveDictation.ts";
import { DictationSilenceFilter, type SilenceFilterOutcome } from "./DictationSilenceFilter.ts";

const LANGUAGE_LINE = "The speaker primarily speaks English and Spanish.";
const AUDIO = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 9, 8, 7, 6, 5]);
const ATTACHMENT_ID = "pending-0b6f6c1e-4a1b-4c55-9d3e-7f2a1c9e8b10-webm";
const API_KEY = "sk-dictation-jobs-test";

interface OpenAiCall {
  readonly model: string | null;
  readonly temperature: string | null;
  readonly prompt: string | null;
  readonly hasLanguage: boolean;
  readonly authorization: string | undefined;
  readonly audio: Uint8Array | null;
  readonly fileName: string | null;
  /** Completes the request with this status and body. */
  readonly answer: (status: number, body: string) => Effect.Effect<void>;
}

/** An OpenAI stand-in that hands each request to the test and waits for its answer. */
const makeFakeOpenAi = Effect.gen(function* () {
  const calls = yield* Queue.unbounded<OpenAiCall>();
  let count = 0;
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      count += 1;
      const form = request.body._tag === "FormData" ? request.body.formData : null;
      const file = form?.get("file");
      const audio =
        file && typeof file !== "string"
          ? new Uint8Array(yield* Effect.promise(() => file.arrayBuffer()))
          : null;
      const reply = yield* Deferred.make<{ status: number; body: string }>();
      const field = (name: string) => {
        const value = form?.get(name);
        return typeof value === "string" ? value : null;
      };
      yield* Queue.offer(calls, {
        model: field("model"),
        temperature: field("temperature"),
        prompt: field("prompt"),
        hasLanguage: form?.has("language") ?? false,
        authorization: request.headers.authorization,
        audio,
        fileName: file && typeof file !== "string" ? file.name : null,
        answer: (status, body) => Deferred.succeed(reply, { status, body }).pipe(Effect.asVoid),
      });
      const { status, body } = yield* Deferred.await(reply);
      // Answered the way OpenAI answers the requested format; `body` is the transcript.
      const json = field("response_format") === "json";
      return HttpClientResponse.fromWeb(
        request,
        new Response(status === 200 && json ? JSON.stringify({ text: body }) : body, {
          status,
          headers: { "content-type": json ? "application/json" : "text/plain" },
        }),
      );
    }),
  );
  return { calls, http, requestCount: () => count };
});

interface HarnessOptions {
  /** Written through `updateSettings`; omitted means no key is configured. */
  readonly dictation?: { readonly openAiApiKey: string; readonly vocabularyHints: string[] };
  /**
   * Holds every settings read the service makes until the test releases it,
   * so a test can act while an attempt is still loading its settings.
   */
  readonly gateSettingsReads?: boolean;
  /** What the silence filter answers; omitted means it is unavailable. */
  readonly silenceFilter?: SilenceFilterOutcome;
  /** What the live transcription holds for a job that names one. */
  readonly live?: LiveOutcome;
}

/** `DictationJobs.layer` over real settings and attachment storage, with OpenAI faked. */
const startDictationJobs = (options: HarnessOptions = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "dictation-jobs-" });
    const openAi = yield* makeFakeOpenAi;

    const settingsLayer = ServerSettingsModule.layer.pipe(
      Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(Layer.fresh(ServerConfig.layerTest(process.cwd(), baseDir))),
    );
    const filteredPaths: string[] = [];
    const silenceFilterLayer = Layer.succeed(
      DictationSilenceFilter,
      DictationSilenceFilter.of({
        filter: (audioPath) =>
          Effect.sync(() => {
            filteredPaths.push(audioPath);
            return options.silenceFilter ?? { kind: "unavailable" };
          }),
      }),
    );
    const abandoned = yield* Queue.unbounded<{ text: string; durationMs: number }>();
    const liveLayer = Layer.succeed(
      LiveDictation,
      LiveDictation.of({
        open: () => Effect.die("not used by jobs"),
        cancel: () => Effect.die("not used by jobs"),
        stopAll: () => Effect.die("not used by jobs"),
        take: () => Effect.succeed(options.live ?? { kind: "incomplete", text: "" }),
        abandoned,
      }),
    );
    const settingsReads = yield* Queue.unbounded<void>();
    const settingsReleases = yield* Queue.unbounded<void>();
    const gatedSettingsLayer = Layer.effect(
      ServerSettingsModule.ServerSettingsService,
      Effect.gen(function* () {
        const real = yield* ServerSettingsModule.ServerSettingsService;
        return ServerSettingsModule.ServerSettingsService.of({
          ...real,
          getSettings: Queue.offer(settingsReads, undefined).pipe(
            Effect.andThen(Queue.take(settingsReleases)),
            Effect.andThen(real.getSettings),
          ),
        });
      }),
    );
    const context = yield* Layer.build(
      DictationJobsModule.layer.pipe(
        options.gateSettingsReads ? Layer.provide(gatedSettingsLayer) : (layer) => layer,
        Layer.provideMerge(settingsLayer),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, openAi.http)),
        Layer.provide(silenceFilterLayer),
        Layer.provide(liveLayer),
      ),
    );

    const config = Context.get(context, ServerConfig.ServerConfig);
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fs.writeFile(path.join(config.attachmentsDir, `${ATTACHMENT_ID}.webm`), AUDIO);

    if (options.dictation) {
      const settings = Context.get(context, ServerSettingsModule.ServerSettingsService);
      yield* settings.updateSettings({ dictation: options.dictation });
    }

    return {
      jobs: Context.get(context, DictationJobsModule.DictationJobs),
      openAi,
      /** Files a recording whose client never came back. */
      abandon: (text: string, durationMs: number) => Queue.offer(abandoned, { text, durationMs }),
      /** The recordings handed to the silence filter, in order. */
      filteredPaths,
      /** Waits until the service asks for its settings (gated harness only). */
      settingsRead: Queue.take(settingsReads),
      /** Lets one held settings read through (gated harness only). */
      releaseSettingsRead: Queue.offer(settingsReleases, undefined),
    };
  });

/** Subscribes the way the `subscribeDictationJobs` handler does and queues every event. */
const subscribeInto = (jobs: DictationJobsModule.DictationJobs["Service"]) =>
  Effect.gen(function* () {
    const received = yield* Queue.unbounded<DictationJobEvent, string>();
    // A subscription never ends while the server runs; if it does, the next
    // take fails instead of waiting forever.
    yield* jobs.stream.pipe(
      Stream.runForEach((event) => Queue.offer(received, event)),
      Effect.exit,
      Effect.flatMap((exit) =>
        Queue.fail(received, `the dictation job stream ended (${exit._tag})`),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    return received;
  });

const takeSnapshot = (received: Queue.Queue<DictationJobEvent, string>) =>
  Effect.map(Queue.take(received), (event) => {
    assert.strictEqual(event.type, "snapshot", "the first event is the job list");
    return (event as Extract<DictationJobEvent, { type: "snapshot" }>).jobs;
  });

const takeUpsert = (received: Queue.Queue<DictationJobEvent, string>) =>
  Effect.map(Queue.take(received), (event): DictationJob => {
    assert.strictEqual(event.type, "upsert");
    return (event as Extract<DictationJobEvent, { type: "upsert" }>).job;
  });

const takeUpsertUntil = (
  received: Queue.Queue<DictationJobEvent, string>,
  done: (job: DictationJob) => boolean,
): Effect.Effect<DictationJob, string> =>
  takeUpsert(received).pipe(Effect.filterOrElse(done, () => takeUpsertUntil(received, done)));

const startInput = (
  jobId: string,
  overrides: Partial<DictationStartInput> = {},
): DictationStartInput => ({
  jobId: DictationJobId.make(jobId),
  attachmentId: ATTACHMENT_ID,
  durationMs: 30_000,
  mode: "submit",
  target: {
    kind: "thread",
    environmentId: EnvironmentId.make("environment-dictation"),
    threadId: ThreadId.make("thread-dictation"),
  },
  ...overrides,
});

const withKey = {
  dictation: { openAiApiKey: API_KEY, vocabularyHints: ["Mesura", "Hyprland"] },
} as const satisfies HarnessOptions;

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "DictationJobs phase 1 fence",
  (it) => {
    it.effect(
      "dictation phase 1 AC1: starting a job sends the uploaded audio to gpt-4o-transcribe at temperature 0 with the bilingual prompt and the settings' hints",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs({
            dictation: { openAiApiKey: API_KEY, vocabularyHints: ["Mesura", "Hyprland"] },
          });
          yield* harness.jobs.start(startInput("job-ac1"));
          const call = yield* Queue.take(harness.openAi.calls);

          assert.strictEqual(call.authorization, `Bearer ${API_KEY}`);
          assert.strictEqual(call.model, "gpt-4o-transcribe");
          assert.strictEqual(call.temperature, "0");
          assert.isFalse(call.hasLanguage, "no language field is sent");
          assert.deepStrictEqual(call.audio, AUDIO);
          assert.include(call.prompt ?? "", LANGUAGE_LINE);
          assert.include(call.prompt ?? "", "Use these exact spellings: Mesura, Hyprland");
          yield* call.answer(200, "done");
        }),
    );

    it.effect(
      "dictation phase 1 AC2: a job for a recording longer than 420 seconds is sent to gpt-transcribe",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs(withKey);
          yield* harness.jobs.start(startInput("job-ac2", { durationMs: 420_001 }));
          const call = yield* Queue.take(harness.openAi.calls);
          assert.strictEqual(call.model, "gpt-transcribe");
          yield* call.answer(200, "done");
        }),
    );

    it.effect("a job whose live text is complete finishes without transcribing the recording", () =>
      Effect.gen(function* () {
        const harness = yield* startDictationJobs({
          ...withKey,
          live: { kind: "complete", text: "todo lo dicho" },
        });
        const received = yield* subscribeInto(harness.jobs);
        yield* takeSnapshot(received);
        yield* harness.jobs.start(
          startInput("job-live", { live: { sessionId: "session", samples: 48_000 } }),
          "phone",
        );
        const job = yield* takeUpsertUntil(received, (next) => next.status !== "transcribing");
        assert.strictEqual(job.status, "completed");
        assert.strictEqual(job.text, "todo lo dicho");
        assert.strictEqual(harness.openAi.requestCount(), 0);
      }),
    );

    it.effect(
      "a job with a partial live text transcribes the recording and keeps the part if that fails",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs({
            ...withKey,
            live: { kind: "incomplete", text: "la primera parte" },
          });
          const received = yield* subscribeInto(harness.jobs);
          yield* takeSnapshot(received);
          yield* harness.jobs.start(
            startInput("job-partial", { live: { sessionId: "session", samples: 48_000 } }),
            "phone",
          );
          const call = yield* Queue.take(harness.openAi.calls);
          yield* call.answer(401, "");
          const failed = yield* takeUpsertUntil(received, (next) => next.status === "failed");
          assert.strictEqual(failed.text, "la primera parte");
          yield* harness.jobs.retry(DictationJobId.make("job-partial"));
          yield* (yield* Queue.take(harness.openAi.calls)).answer(200, "todo lo dicho");
          const done = yield* takeUpsertUntil(received, (next) => next.status === "completed");
          assert.strictEqual(done.text, "todo lo dicho");
        }),
    );

    it.effect("a recording whose client never came back leaves its text in the list", () =>
      Effect.gen(function* () {
        const harness = yield* startDictationJobs(withKey);
        const received = yield* subscribeInto(harness.jobs);
        yield* takeSnapshot(received);
        yield* harness.abandon("hasta acá", 61_000);
        const job = yield* takeUpsert(received);
        assert.strictEqual(job.status, "failed");
        assert.strictEqual(job.text, "hasta acá");
        assert.strictEqual(job.durationMs, 61_000);
      }),
    );

    it.effect(
      "dictation phase 1 AC4: a subscriber receives the job list first, then transcribing, completed with text, and failed",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs(withKey);
          const received = yield* subscribeInto(harness.jobs);
          assert.deepStrictEqual(yield* takeSnapshot(received), []);

          yield* harness.jobs.start(startInput("job-ac4-completed", { mode: "inject" }));
          const transcribing = yield* takeUpsert(received);
          assert.strictEqual(transcribing.id, "job-ac4-completed");
          assert.strictEqual(transcribing.status, "transcribing");
          assert.strictEqual(transcribing.mode, "inject");
          assert.strictEqual(transcribing.durationMs, 30_000);
          assert.deepStrictEqual(transcribing.target, startInput("job").target);

          yield* (yield* Queue.take(harness.openAi.calls)).answer(200, "Hola, mundo.");
          const completed = yield* takeUpsert(received);
          assert.strictEqual(completed.id, "job-ac4-completed");
          assert.strictEqual(completed.status, "completed");
          assert.strictEqual(completed.text, "Hola, mundo.");
          assert.isString(completed.completedAt);

          yield* harness.jobs.start(startInput("job-ac4-failed"));
          assert.strictEqual((yield* takeUpsert(received)).status, "transcribing");
          yield* (yield* Queue.take(harness.openAi.calls)).answer(401, "invalid key");
          const failed = yield* takeUpsert(received);
          assert.strictEqual(failed.id, "job-ac4-failed");
          assert.strictEqual(failed.status, "failed");
          assert.isAbove(failed.failure?.trim().length ?? 0, 0);
          assert.isUndefined(failed.text);

          // A later subscriber starts from the current list.
          const late = yield* subscribeInto(harness.jobs);
          const snapshot = yield* takeSnapshot(late);
          assert.deepStrictEqual(snapshot.map((job) => [job.id, job.status]).toSorted(), [
            ["job-ac4-completed", "completed"],
            ["job-ac4-failed", "failed"],
          ]);
          assert.strictEqual(
            snapshot.find((job) => job.id === "job-ac4-completed")?.text,
            "Hola, mundo.",
          );
        }),
    );

    it.effect(
      "dictation phase 1 AC3: a job whose answer is an empty body ends failed as No speech detected",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs(withKey);
          const received = yield* subscribeInto(harness.jobs);
          yield* takeSnapshot(received);
          yield* harness.jobs.start(startInput("job-ac3-empty"));
          yield* takeUpsert(received);
          yield* (yield* Queue.take(harness.openAi.calls)).answer(200, "");
          const failed = yield* takeUpsert(received);
          assert.strictEqual(failed.status, "failed");
          assert.strictEqual(failed.failure, "No speech detected");
          assert.strictEqual(harness.openAi.requestCount(), 1);
        }),
    );

    it.effect("a finished job spells the user's own words their way", () =>
      Effect.gen(function* () {
        const harness = yield* startDictationJobs(withKey);
        const received = yield* subscribeInto(harness.jobs);
        yield* takeSnapshot(received);
        yield* harness.jobs.start(startInput("job-own-words"));
        yield* takeUpsert(received);
        yield* (yield* Queue.take(harness.openAi.calls)).answer(200, "Abrí hyprland en mesura.");
        assert.strictEqual((yield* takeUpsert(received)).text, "Abrí Hyprland en Mesura.");
      }),
    );

    it.effect(
      "dictation phase 1 AC5: retrying a failed job resends the stored audio under the same job id",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs(withKey);
          const received = yield* subscribeInto(harness.jobs);
          yield* takeSnapshot(received);

          const jobId = DictationJobId.make("job-ac5");
          yield* harness.jobs.start(startInput(jobId));
          yield* takeUpsert(received);
          yield* (yield* Queue.take(harness.openAi.calls)).answer(429, "slow down");
          assert.strictEqual((yield* takeUpsert(received)).status, "failed");

          yield* harness.jobs.retry(jobId);
          const again = yield* takeUpsert(received);
          assert.strictEqual(again.id, jobId);
          assert.strictEqual(again.status, "transcribing");
          assert.isUndefined(again.failure);

          const second = yield* Queue.take(harness.openAi.calls);
          assert.deepStrictEqual(second.audio, AUDIO);
          yield* second.answer(200, "second attempt");
          const completed = yield* takeUpsert(received);
          assert.strictEqual(completed.id, jobId);
          assert.strictEqual(completed.status, "completed");
          assert.strictEqual(completed.text, "second attempt");
          assert.strictEqual(harness.openAi.requestCount(), 2);

          const snapshot = yield* takeSnapshot(yield* subscribeInto(harness.jobs));
          assert.deepStrictEqual(
            snapshot.map((job) => job.id),
            [jobId],
          );
        }),
    );

    it.effect(
      "dictation phase 1 AC7: a job started with no OpenAI key fails at once naming the missing key",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs();
          const received = yield* subscribeInto(harness.jobs);
          yield* takeSnapshot(received);

          yield* harness.jobs.start(startInput("job-ac7"));
          const job = yield* takeUpsert(received);
          assert.strictEqual(job.id, "job-ac7");
          assert.strictEqual(job.status, "failed");
          assert.match(job.failure ?? "", /OpenAI API key/i);
          assert.strictEqual(harness.openAi.requestCount(), 0);
        }),
    );
    it.effect(
      "dictation phase 1 regression: a start interrupted while its settings load still transcribes to completion",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs({ ...withKey, gateSettingsReads: true });
          const received = yield* subscribeInto(harness.jobs);
          yield* takeSnapshot(received);

          const request = yield* Effect.forkChild(
            harness.jobs.start(startInput("job-interrupted")),
          );
          yield* harness.settingsRead;
          // The client disconnects: its RPC fiber is interrupted mid-launch.
          yield* Fiber.interrupt(request);
          yield* harness.releaseSettingsRead;

          assert.strictEqual((yield* takeUpsert(received)).status, "transcribing");
          yield* (yield* Queue.take(harness.openAi.calls)).answer(200, "still here");
          const completed = yield* takeUpsert(received);
          assert.strictEqual(completed.id, "job-interrupted");
          assert.strictEqual(completed.status, "completed");
          assert.strictEqual(completed.text, "still here");
        }),
    );

    it.effect(
      "dictation phase 1 regression: a retry interrupted while its settings load still transcribes to completion",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs({ ...withKey, gateSettingsReads: true });
          const received = yield* subscribeInto(harness.jobs);
          yield* takeSnapshot(received);
          const jobId = DictationJobId.make("job-retry-interrupted");

          yield* harness.releaseSettingsRead;
          yield* harness.jobs.start(startInput(jobId));
          yield* takeUpsert(received);
          yield* (yield* Queue.take(harness.openAi.calls)).answer(401, "invalid key");
          assert.strictEqual((yield* takeUpsert(received)).status, "failed");

          const request = yield* Effect.forkChild(harness.jobs.retry(jobId));
          yield* harness.settingsRead;
          yield* harness.settingsRead;
          yield* Fiber.interrupt(request);
          yield* harness.releaseSettingsRead;

          assert.strictEqual((yield* takeUpsert(received)).status, "transcribing");
          yield* (yield* Queue.take(harness.openAi.calls)).answer(200, "second try");
          const completed = yield* takeUpsert(received);
          assert.strictEqual(completed.status, "completed");
          assert.strictEqual(completed.text, "second try");
        }),
    );

    it.effect(
      "dictation phase 1 regression: cancelling a job while its settings load ends it and sends no audio",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs({ ...withKey, gateSettingsReads: true });
          const received = yield* subscribeInto(harness.jobs);
          yield* takeSnapshot(received);

          const request = yield* Effect.forkChild(
            harness.jobs.start(startInput("job-cancel-early")),
          );
          yield* harness.settingsRead;
          assert.isTrue(yield* harness.jobs.cancel(DictationJobId.make("job-cancel-early")));

          const cancelled = yield* takeUpsert(received);
          assert.strictEqual(cancelled.status, "failed");
          assert.strictEqual(cancelled.failure, "Cancelled.");
          yield* harness.releaseSettingsRead;
          assert.strictEqual((yield* Fiber.join(request)).status, "failed");
          assert.strictEqual(harness.openAi.requestCount(), 0);
          assert.isFalse(yield* harness.jobs.cancel(DictationJobId.make("job-cancel-early")));
        }),
    );

    it.effect(
      "dictation phase 1 regression: a mode set while settings load is the mode every later event carries",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs({ ...withKey, gateSettingsReads: true });
          const received = yield* subscribeInto(harness.jobs);
          yield* takeSnapshot(received);
          const jobId = DictationJobId.make("job-mode-early");

          yield* Effect.forkChild(harness.jobs.start(startInput(jobId, { mode: "submit" })));
          yield* harness.settingsRead;
          yield* harness.jobs.setMode(jobId, "clipboard");
          assert.strictEqual((yield* takeUpsert(received)).mode, "clipboard");
          yield* harness.releaseSettingsRead;

          const launched = yield* takeUpsert(received);
          assert.strictEqual(launched.status, "transcribing");
          assert.strictEqual(launched.mode, "clipboard");
          yield* (yield* Queue.take(harness.openAi.calls)).answer(200, "done");
          assert.strictEqual((yield* takeUpsert(received)).mode, "clipboard");
          const snapshot = yield* takeSnapshot(yield* subscribeInto(harness.jobs));
          assert.strictEqual(snapshot[0]?.mode, "clipboard");
        }),
    );

    it.effect(
      "dictation phase 1 regression: a start beyond the transcribing limit ends failed without reading audio, and can be retried",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs(withKey);
          for (let index = 0; index < DictationJobsModule.MAX_ACTIVE_JOBS; index += 1) {
            yield* harness.jobs.start(startInput(`job-capacity-${index}`));
          }
          const calls = [];
          for (let index = 0; index < DictationJobsModule.MAX_ACTIVE_JOBS; index += 1) {
            calls.push(yield* Queue.take(harness.openAi.calls));
          }

          const received = yield* subscribeInto(harness.jobs);
          yield* takeSnapshot(received);
          const overflowId = DictationJobId.make("job-capacity-overflow");
          const rejected = yield* harness.jobs.start(startInput(overflowId));
          assert.strictEqual(rejected.status, "failed");
          assert.strictEqual(rejected.failure, DictationJobsModule.CAPACITY_FAILURE);
          assert.strictEqual(harness.openAi.requestCount(), DictationJobsModule.MAX_ACTIVE_JOBS);

          yield* calls[0]!.answer(200, "first done");
          while ((yield* takeUpsert(received)).status !== "completed") {
            // The overflow job's failure arrives first.
          }
          const retried = yield* harness.jobs.retry(overflowId);
          assert.strictEqual(retried.status, "transcribing");
          yield* (yield* Queue.take(harness.openAi.calls)).answer(200, "overflow done");
          assert.strictEqual(
            harness.openAi.requestCount(),
            DictationJobsModule.MAX_ACTIVE_JOBS + 1,
          );
        }),
    );

    it.effect(
      "dictation phase 1 regression: an idle server forgets jobs after 24 hours and subscribers get the new list",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs(withKey);
          yield* harness.jobs.start(startInput("job-expires"));
          yield* (yield* Queue.take(harness.openAi.calls)).answer(200, "old news");
          const received = yield* subscribeInto(harness.jobs);
          const before = yield* takeSnapshot(received);
          assert.deepStrictEqual(
            before.map((job) => job.status),
            ["completed"],
          );

          yield* TestClock.adjust("25 hours");
          yield* TestClock.adjust("10 minutes");
          assert.deepStrictEqual(yield* takeSnapshot(received), []);
          assert.deepStrictEqual(yield* takeSnapshot(yield* subscribeInto(harness.jobs)), []);
        }),
    );

    it.effect(
      "dictation phase 1 regression: a subscriber that stops reading holds a bounded backlog and still ends on the latest state",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs();
          const jobId = DictationJobId.make("job-backlog");
          yield* harness.jobs.start(startInput(jobId));

          const received = yield* Queue.unbounded<DictationJobEvent>();
          const gate = yield* Deferred.make<void>();
          yield* harness.jobs.stream.pipe(
            Stream.runForEach((event) =>
              Queue.offer(received, event).pipe(
                Effect.andThen(event.type === "snapshot" ? Deferred.await(gate) : Effect.void),
              ),
            ),
            Effect.forkScoped({ startImmediately: true }),
          );
          assert.strictEqual((yield* Queue.take(received)).type, "snapshot");

          for (let index = 0; index < 5_000; index += 1) {
            yield* harness.jobs.setMode(jobId, index % 2 === 0 ? "inject" : "submit");
          }
          yield* harness.jobs.setMode(jobId, "clipboard");
          yield* Deferred.succeed(gate, undefined);

          let delivered = 0;
          for (;;) {
            const event = yield* Queue.take(received);
            delivered += 1;
            if (event.type === "upsert" && event.job.mode === "clipboard") break;
          }
          assert.isAtMost(delivered, 32);
        }),
    );

    it.effect(
      "dictation phase 1 regression: a subscribed list stays equal to a fresh snapshot when jobs past the cap are evicted",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs();
          const received = yield* subscribeInto(harness.jobs);
          const reduced = new Map<string, DictationJob>();
          const apply = (event: DictationJobEvent) => {
            if (event.type === "snapshot") {
              reduced.clear();
              for (const job of event.jobs) reduced.set(job.id, job);
            } else {
              reduced.set(event.job.id, event.job);
            }
          };
          apply(yield* Queue.take(received));

          const total = DictationJobsModule.MAX_KEPT_JOBS + 5;
          for (let index = 0; index < total; index += 1) {
            yield* harness.jobs.start(startInput(`job-evict-${index}`));
          }
          // A last change marks the end of what the subscriber must catch up on.
          const lastId = DictationJobId.make(`job-evict-${total - 1}`);
          yield* harness.jobs.setMode(lastId, "clipboard");
          for (;;) {
            const event = yield* Queue.take(received);
            apply(event);
            if (
              event.type === "upsert" &&
              event.job.id === lastId &&
              event.job.mode === "clipboard"
            ) {
              break;
            }
          }

          const fresh = yield* takeSnapshot(yield* subscribeInto(harness.jobs));
          assert.lengthOf(fresh, DictationJobsModule.MAX_KEPT_JOBS);
          assert.deepStrictEqual(
            [...reduced.keys()].toSorted(),
            fresh.map((job) => job.id).toSorted(),
          );
          assert.isFalse(reduced.has("job-evict-0"));
        }),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "DictationJobs snapshot ordering",
  (it) => {
    it.effect(
      "stamps every published state and snapshot with the run's epoch and a rising revision, and start returns the stamped job",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs(withKey);
          const received = yield* subscribeInto(harness.jobs);
          const first = yield* Queue.take(received);
          assert.strictEqual(first.type, "snapshot");
          const empty = first as Extract<DictationJobEvent, { type: "snapshot" }>;
          assert.isString(empty.epoch);

          const started = yield* harness.jobs.start(startInput("job-stamped"));
          const transcribing = yield* takeUpsert(received);
          assert.strictEqual(started.epoch, empty.epoch);
          assert.strictEqual(started.revision, transcribing.revision);
          assert.isAbove(transcribing.revision ?? -1, empty.revision ?? -1);

          const call = yield* Queue.take(harness.openAi.calls);
          yield* call.answer(200, "done");
          const completed = yield* takeUpsert(received);
          assert.isAbove(completed.revision ?? -1, transcribing.revision ?? -1);

          const late = yield* subscribeInto(harness.jobs);
          const snapshot = (yield* Queue.take(late)) as Extract<
            DictationJobEvent,
            { type: "snapshot" }
          >;
          assert.strictEqual(snapshot.epoch, empty.epoch);
          assert.isAtLeast(snapshot.revision ?? -1, completed.revision ?? -1);
          assert.strictEqual(snapshot.jobs[0]?.revision, completed.revision);
        }),
    );

    it.effect("a new server run has a new epoch, so clients know the old run's jobs are gone", () =>
      Effect.gen(function* () {
        const first = yield* startDictationJobs(withKey);
        const second = yield* startDictationJobs(withKey);
        const one = (yield* Queue.take(yield* subscribeInto(first.jobs))) as Extract<
          DictationJobEvent,
          { type: "snapshot" }
        >;
        const two = (yield* Queue.take(yield* subscribeInto(second.jobs))) as Extract<
          DictationJobEvent,
          { type: "snapshot" }
        >;
        assert.notStrictEqual(one.epoch, two.epoch);
      }),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "DictationJobs silence filtering",
  (it) => {
    const SPEECH = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2]);

    it.effect(
      "sends only the filtered speech, named as Ogg, and picks the model by the speech's length",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs({
            ...withKey,
            silenceFilter: {
              kind: "filtered",
              audio: SPEECH,
              speechMs: 300_000,
              recordingMs: 600_000,
            },
          });
          yield* harness.jobs.start(startInput("job-filtered", { durationMs: 600_000 }));
          const call = yield* Queue.take(harness.openAi.calls);
          assert.deepStrictEqual(call.audio, SPEECH);
          assert.strictEqual(call.fileName, `${ATTACHMENT_ID}.ogg`);
          assert.strictEqual(call.model, "gpt-4o-transcribe");
          assert.include(call.prompt ?? "", LANGUAGE_LINE);
          yield* call.answer(200, "solo lo dicho");
        }),
    );

    it.effect("keeps the long-recording model when the speech itself is long", () =>
      Effect.gen(function* () {
        const harness = yield* startDictationJobs({
          ...withKey,
          silenceFilter: {
            kind: "filtered",
            audio: SPEECH,
            speechMs: 900_000,
            recordingMs: 1_200_000,
          },
        });
        yield* harness.jobs.start(startInput("job-filtered-long", { durationMs: 1_200_000 }));
        const call = yield* Queue.take(harness.openAi.calls);
        assert.strictEqual(call.model, "gpt-transcribe");
        yield* call.answer(200, "done");
      }),
    );

    it.effect("sends the whole recording when the filter is unavailable", () =>
      Effect.gen(function* () {
        const harness = yield* startDictationJobs(withKey);
        yield* harness.jobs.start(startInput("job-unfiltered", { durationMs: 420_001 }));
        const call = yield* Queue.take(harness.openAi.calls);
        assert.deepStrictEqual(call.audio, AUDIO);
        assert.strictEqual(call.model, "gpt-transcribe");
        assert.strictEqual(harness.filteredPaths.length, 1);
        yield* call.answer(200, "done");
      }),
    );

    it.effect("skips the filter when the client turned silence filtering off", () =>
      Effect.gen(function* () {
        const harness = yield* startDictationJobs({
          ...withKey,
          silenceFilter: { kind: "no-speech", recordingMs: 30_000 },
        });
        yield* harness.jobs.start(startInput("job-filter-off", { filterSilence: false }));
        const call = yield* Queue.take(harness.openAi.calls);
        assert.deepStrictEqual(call.audio, AUDIO);
        assert.deepStrictEqual(harness.filteredPaths, []);
        yield* call.answer(200, "done");
      }),
    );

    it.effect(
      "fails a silent recording without calling OpenAI, and a retry sends the whole recording",
      () =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs({
            ...withKey,
            silenceFilter: { kind: "no-speech", recordingMs: 30_000 },
          });
          const received = yield* subscribeInto(harness.jobs);
          yield* takeSnapshot(received);
          const jobId = DictationJobId.make("job-silent");
          yield* harness.jobs.start(startInput(jobId));
          // Upserts coalesce per job, so the transcribing state may never reach a subscriber.
          const failed = yield* takeUpsertUntil(received, (job) => job.status !== "transcribing");
          assert.strictEqual(failed.status, "failed");
          assert.strictEqual(failed.failure, DictationJobsModule.NO_SPEECH_FAILURE);
          assert.strictEqual(harness.openAi.requestCount(), 0);

          yield* harness.jobs.retry(jobId);
          const call = yield* Queue.take(harness.openAi.calls);
          assert.deepStrictEqual(call.audio, AUDIO);
          assert.strictEqual(harness.filteredPaths.length, 1);
          yield* call.answer(200, "algo bajito");
          const completed = yield* takeUpsertUntil(received, (job) => job.status === "completed");
          assert.strictEqual(completed.text, "algo bajito");
        }),
    );

    it.effect.each([
      { origin: "an empty transcript", status: 200, body: "" },
      {
        origin: "a refused recording",
        status: 400,
        body: '{"error":{"message":"Invalid file format.","param":"file","code":null}}',
      },
      {
        origin: "Whisper's invalid-format error",
        status: 400,
        body: '{"error":{"message":"Invalid file format. Supported formats: [\'ogg\', \'webm\']","type":"invalid_request_error","param":null,"code":null}}',
      },
    ])(
      "retries with the whole recording after OpenAI meets the filtered audio with $origin",
      ({ status, body }) =>
        Effect.gen(function* () {
          const harness = yield* startDictationJobs({
            ...withKey,
            silenceFilter: {
              kind: "filtered",
              audio: SPEECH,
              speechMs: 20_000,
              recordingMs: 30_000,
            },
          });
          const received = yield* subscribeInto(harness.jobs);
          yield* takeSnapshot(received);
          const jobId = DictationJobId.make(`job-rejected-${status}`);
          yield* harness.jobs.start(startInput(jobId));
          const first = yield* Queue.take(harness.openAi.calls);
          assert.deepStrictEqual(first.audio, SPEECH);
          yield* first.answer(status, body);
          const failed = yield* takeUpsertUntil(received, (job) => job.status === "failed");
          assert.include(failed.failure ?? "", "Retry sends the whole recording.");

          yield* harness.jobs.retry(jobId);
          const second = yield* Queue.take(harness.openAi.calls);
          assert.deepStrictEqual(second.audio, AUDIO);
          assert.strictEqual(harness.filteredPaths.length, 1);
          yield* second.answer(200, "dicho");
        }),
    );

    it.effect("keeps filtering on Retry after a failure that is not about the audio", () =>
      Effect.gen(function* () {
        const harness = yield* startDictationJobs({
          ...withKey,
          silenceFilter: { kind: "filtered", audio: SPEECH, speechMs: 20_000, recordingMs: 30_000 },
        });
        const received = yield* subscribeInto(harness.jobs);
        yield* takeSnapshot(received);
        const jobId = DictationJobId.make("job-rate-limited");
        yield* harness.jobs.start(startInput(jobId));
        yield* (yield* Queue.take(harness.openAi.calls)).answer(429, "slow down");
        yield* takeUpsertUntil(received, (job) => job.status === "failed");
        yield* harness.jobs.retry(jobId);
        const second = yield* Queue.take(harness.openAi.calls);
        assert.deepStrictEqual(second.audio, SPEECH);
        yield* second.answer(200, "dicho");
      }),
    );
  },
);
