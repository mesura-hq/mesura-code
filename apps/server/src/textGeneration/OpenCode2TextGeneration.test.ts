import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeURL from "node:url";
import {
  ChatAttachmentId,
  ChatImageAttachment,
  ProviderInstanceId,
  type ProviderReplayTranscript,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import { expect } from "vite-plus/test";
import { TestClock } from "effect/testing";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as OpenCode2AdapterV2Testkit from "../orchestration-v2/Adapters/OpenCode2AdapterV2.testkit.ts";
import { OpenCodeReplayController } from "../orchestration-v2/Adapters/OpenCodeAdapterV2.testkit.ts";
import * as OpenCode2Server from "@t3tools/provider-opencode/server/v2/OpenCode2Server";
import * as OpenCode2TextGeneration from "@t3tools/provider-opencode/server/v2/textGeneration";
import { OPENCODE2_TITLE_GENERATION } from "./OpenCode2TextGeneration.fixture.ts";

const layer = TestProviderHost.layer().pipe(Layer.provideMerge(NodeServices.layer));

function materializeTitleGenerationTranscript(
  transcript: ProviderReplayTranscript,
): ProviderReplayTranscript {
  if (
    transcript.provider !== "opencode" ||
    transcript.protocol !== OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL
  ) {
    return transcript;
  }
  return {
    ...transcript,
    entries: transcript.entries.map((entry) => {
      if (entry.type !== "expect_outbound") return entry;
      const frame = entry.frame;
      if (
        !Predicate.isObject(frame) ||
        frame.type !== "session.create" ||
        !Predicate.isObject(frame.input) ||
        frame.input.title !== "T3 Code generateThreadTitle"
      ) {
        return entry;
      }
      // The fork changes only the application's outbound display title.
      // Keep the recorded server history and every other protocol field exact.
      return {
        ...entry,
        frame: { ...frame, input: { ...frame.input, title: "Mesura Code generateThreadTitle" } },
      };
    }),
  };
}

const replayTitleGenerationServer = (
  transcript: ProviderReplayTranscript,
  options?: Parameters<typeof OpenCode2AdapterV2Testkit.replayServer>[1],
) =>
  OpenCode2AdapterV2Testkit.replayServer(materializeTitleGenerationTranscript(transcript), options);

const recordedTitleGenerationTranscript: ProviderReplayTranscript = {
  provider: "opencode",
  protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
  version: "2.0.18",
  scenario: "mesura_opencode2_title_metadata_guard",
  entries: OPENCODE2_TITLE_GENERATION,
};

it("Mesura OpenCode2 title replay materializes only the outbound display title without mutation", () => {
  const before = structuredClone(recordedTitleGenerationTranscript);
  const expected = structuredClone(before);
  const create = expected.entries[2];
  if (
    create?.type !== "expect_outbound" ||
    !Predicate.isObject(create.frame) ||
    !Predicate.isObject(create.frame.input)
  ) {
    throw new Error("The recorded session.create expectation is missing.");
  }
  create.frame.input.title = "Mesura Code generateThreadTitle";
  const materialized = materializeTitleGenerationTranscript(recordedTitleGenerationTranscript);
  assert.deepEqual(materialized, expected);
  assert.deepEqual(recordedTitleGenerationTranscript, before);
  for (const [index, entry] of recordedTitleGenerationTranscript.entries.entries()) {
    if (index !== 2) assert.strictEqual(materialized.entries[index], entry);
  }
  assert.deepEqual(materializeTitleGenerationTranscript(materialized), materialized);
  assert.deepEqual(recordedTitleGenerationTranscript, before);
});

it("Mesura OpenCode2 title replay leaves unrelated titles and protocols exact", () => {
  const transcript: ProviderReplayTranscript = {
    ...recordedTitleGenerationTranscript,
    entries: [
      {
        type: "expect_outbound",
        frame: { type: "session.create", input: { title: "T3 Code generateThreadTitle extra" } },
      },
      {
        type: "expect_outbound",
        frame: { type: "session.prompt", input: { title: "T3 Code generateThreadTitle" } },
      },
    ],
  };
  assert.deepEqual(materializeTitleGenerationTranscript(transcript), transcript);
  for (const foreign of [
    { ...recordedTitleGenerationTranscript, provider: "codex" },
    { ...recordedTitleGenerationTranscript, protocol: "opencode-sdk" },
  ]) {
    assert.strictEqual(materializeTitleGenerationTranscript(foreign), foreign);
  }
});

it("Mesura OpenCode2 title replay still rejects changed title model permissions and operation", async () => {
  const transcript = materializeTitleGenerationTranscript(recordedTitleGenerationTranscript);
  const create = transcript.entries[2];
  if (
    create?.type !== "expect_outbound" ||
    !Predicate.isObject(create.frame) ||
    !Predicate.isObject(create.frame.input)
  ) {
    throw new Error("The materialized session.create expectation is missing.");
  }
  const singleCreate = { ...transcript, entries: [create] };
  const controller = new OpenCodeReplayController(singleCreate);
  await controller.expectOutbound(create.frame);
  controller.assertComplete();
  for (const actual of [
    { ...create.frame, input: { ...create.frame.input, title: "T3 Code generateThreadTitle" } },
    {
      ...create.frame,
      input: { ...create.frame.input, model: { providerID: "opencode", id: "other" } },
    },
    { ...create.frame, input: { ...create.frame.input, permissions: [] } },
    { ...create.frame, type: "session.update" },
  ]) {
    const strictController = new OpenCodeReplayController(singleCreate);
    await expect(strictController.expectOutbound(actual)).rejects.toMatchObject({
      _tag: "OpenCodeReplayMismatchError",
      cursor: 0,
      expected: create.frame,
      actual,
    });
  }
});

it.layer(layer)("OpenCode2TextGeneration", (it) => {
  it.effect.each([false] as const)(
    "generates a title in a temporary session on the free tier and removes it (external: %s)",
    (external) =>
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const fileSystem = yield* FileSystem.FileSystem;
        const image = (id: string, name: string, mimeType: string) =>
          ChatImageAttachment.make({
            type: "image",
            id: ChatAttachmentId.make(id),
            name,
            mimeType,
            sizeBytes: 4,
          });
        const screenshot = image("oc2-title-screenshot", "screen.png", "image/png");
        const missing = image("oc2-title-missing", "missing.png", "image/png");
        const unsupported = image("oc2-title-diagram", "diagram.svg", "image/svg+xml");
        const screenshotPath = host.resolveAttachmentPath(screenshot)!;
        yield* fileSystem.writeFileString(screenshotPath, "data");
        yield* fileSystem.writeFileString(host.resolveAttachmentPath(unsupported)!, "<svg/>");
        const prompts: Array<unknown> = [];
        const server = yield* replayTitleGenerationServer(
          {
            provider: "opencode",
            protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
            version: "2.0.18",
            scenario: "opencode2_title_generation",
            entries: [...OPENCODE2_TITLE_GENERATION, { type: "runtime_exit", status: "success" }],
          },
          { external, onPrompt: (input) => prompts.push(input) },
        );
        const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
          Effect.provideService(OpenCode2Server.OpenCode2Server, server),
        );
        const title = yield* textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          attachments: [screenshot, missing, unsupported],
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        });
        assert.equal(title.title, "Fix OAuth Login Redirect Loop");
        if (external) {
          assert.notProperty(prompts[0], "files");
        } else {
          assert.deepInclude(prompts[0], {
            files: [{ uri: NodeURL.pathToFileURL(screenshotPath).href, name: "screen.png" }],
          });
        }
      }),
  );

  it.effect("fails at once when the event stream drops before the reply", () =>
    Effect.gen(function* () {
      const [subscribe, connected, create, created] = OPENCODE2_TITLE_GENERATION;
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const server = yield* replayTitleGenerationServer({
        provider: "opencode",
        protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: "opencode2_title_generation_stream_lost",
        entries: [
          subscribe!,
          connected!,
          create!,
          created!,
          {
            type: "expect_outbound",
            frame: { type: "session.prompt", input: { sessionID: sessionId, text: "<any>" } },
          },
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.response",
              operation: "session.prompt",
              data: {
                data: {
                  id: "msg_1",
                  sessionID: sessionId,
                  time: { created: 1 },
                  type: "user",
                  payload: { text: "t" },
                  delivery: "steer",
                },
              },
            },
          },
          // The server goes away before the reply; the temporary session is still removed.
          { type: "runtime_exit", status: "success" },
          {
            type: "expect_outbound",
            frame: { type: "session.remove", input: { sessionID: sessionId } },
          },
          {
            type: "emit_inbound",
            frame: { type: "sdk.response", operation: "session.remove", data: null },
          },
        ],
      });
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const failure = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        })
        .pipe(Effect.flip, Effect.timeout("10 seconds"));
      assert.equal(failure._tag, "TextGenerationError");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a provider's own error message out of the caller-visible detail", () =>
    Effect.gen(function* () {
      const [subscribe, connected, create, created] = OPENCODE2_TITLE_GENERATION;
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const refusal = {
        type: "provider.auth",
        message:
          "Error from provider (Console): OpenCode's free tier can only be used from within OpenCode",
        status: 403,
      };
      const server = yield* replayTitleGenerationServer({
        provider: "opencode",
        protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: "opencode2_title_generation_refused",
        entries: [
          subscribe!,
          connected!,
          create!,
          created!,
          {
            type: "expect_outbound",
            frame: { type: "session.prompt", input: { sessionID: sessionId, text: "<any>" } },
          },
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.response",
              operation: "session.prompt",
              data: {
                data: {
                  id: "msg_1",
                  sessionID: sessionId,
                  time: { created: 1 },
                  type: "user",
                  payload: { text: "t" },
                  delivery: "steer",
                },
              },
            },
          },
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.event",
              event: {
                id: "evt_0eb7f9ae0001VCNDHVLnqTfoPG",
                created: 1790657403616,
                type: "session.execution.failed",
                data: { sessionID: sessionId, error: refusal },
                durable: { aggregateID: sessionId, seq: 7, version: 1 },
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { type: "session.remove", input: { sessionID: sessionId } },
          },
          {
            type: "emit_inbound",
            frame: { type: "sdk.response", operation: "session.remove", data: null },
          },
          { type: "runtime_exit", status: "success" },
        ],
      });
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const failure = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        })
        .pipe(Effect.flip);
      assert.equal(
        failure.detail,
        "The model provider rejected the credentials. Check the provider's sign-in or API key in OpenCode.",
      );
      assert.deepEqual(failure.cause, refusal);
    }),
  );

  it.effect("ends at once on an execution end this build cannot decode", () =>
    Effect.gen(function* () {
      const [subscribe, connected, create, created] = OPENCODE2_TITLE_GENERATION;
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const server = yield* replayTitleGenerationServer({
        provider: "opencode",
        protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: "opencode2_title_generation_unreadable_end",
        entries: [
          subscribe!,
          connected!,
          create!,
          created!,
          {
            type: "expect_outbound",
            frame: { type: "session.prompt", input: { sessionID: sessionId, text: "<any>" } },
          },
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.response",
              operation: "session.prompt",
              data: {
                data: {
                  id: "msg_1",
                  sessionID: sessionId,
                  time: { created: 1 },
                  type: "user",
                  payload: { text: "t" },
                  delivery: "steer",
                },
              },
            },
          },
          // A reason added after 2.0.18: the full schema rejects the frame.
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.event",
              event: {
                id: "evt_0eb7f9ae0001VCNDHVLnqTfoPG",
                created: 1790657403616,
                type: "session.execution.interrupted",
                data: { sessionID: sessionId, reason: "budget" },
                durable: { aggregateID: sessionId, seq: 7, version: 1 },
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { type: "session.remove", input: { sessionID: sessionId } },
          },
          {
            type: "emit_inbound",
            frame: { type: "sdk.response", operation: "session.remove", data: null },
          },
          { type: "runtime_exit", status: "success" },
        ],
      });
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const failure = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        })
        .pipe(Effect.flip, Effect.timeout("10 seconds"));
      assert.equal(failure._tag, "TextGenerationError");
    }).pipe(Effect.scoped),
  );

  it.effect("times out when the prompt request and its interrupt never answer", () =>
    Effect.gen(function* () {
      const [subscribe, connected, create, created] = OPENCODE2_TITLE_GENERATION;
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const prompted = yield* Deferred.make<void>();
      const server = yield* replayTitleGenerationServer(
        {
          provider: "opencode",
          protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
          version: "2.0.18",
          scenario: "opencode2_title_generation_stalled",
          entries: [
            subscribe!,
            connected!,
            create!,
            created!,
            {
              type: "expect_outbound",
              frame: { type: "session.prompt", input: { sessionID: sessionId, text: "<any>" } },
            },
            {
              type: "emit_inbound",
              frame: { type: "sdk.response", operation: "session.prompt", data: "<hang>" },
            },
            {
              type: "expect_outbound",
              frame: { type: "session.interrupt", input: { sessionID: sessionId } },
            },
            {
              type: "emit_inbound",
              frame: { type: "sdk.response", operation: "session.interrupt", data: "<hang>" },
            },
            {
              type: "expect_outbound",
              frame: { type: "session.remove", input: { sessionID: sessionId } },
            },
            {
              type: "emit_inbound",
              frame: { type: "sdk.response", operation: "session.remove", data: null },
            },
            { type: "runtime_exit", status: "success" },
          ],
        },
        { onPrompt: () => Deferred.doneUnsafe(prompted, Effect.void) },
      );
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const generation = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(prompted);
      yield* TestClock.adjust("3 minutes");
      yield* TestClock.adjust("5 seconds");
      const failure = yield* Fiber.join(generation);
      assert.equal(failure.detail, "OpenCode did not finish generating in time.");
    }),
  );

  it.effect("names the reason when OpenCode's free usage limit fails the generation", () =>
    Effect.gen(function* () {
      const started = OPENCODE2_TITLE_GENERATION.findIndex(
        (entry) => "label" in entry && entry.label === "session.execution.started",
      );
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const server = yield* replayTitleGenerationServer({
        provider: "opencode",
        protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: "opencode2_title_generation_free_limit",
        entries: [
          ...OPENCODE2_TITLE_GENERATION.slice(0, started + 1),
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.event",
              event: {
                id: "evt_0f137a9ce001qLIAQz6psEXDM4",
                created: 1790753352142,
                type: "session.execution.failed",
                data: {
                  sessionID: sessionId,
                  error: {
                    type: "provider.free-limit",
                    message:
                      "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
                    status: 429,
                  },
                },
                durable: { aggregateID: sessionId, seq: 3, version: 1 },
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { type: "session.remove", input: { sessionID: sessionId } },
          },
          {
            type: "emit_inbound",
            frame: { type: "sdk.response", operation: "session.remove", data: null },
          },
          { type: "runtime_exit", status: "success" },
        ],
      });
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const failure = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        })
        .pipe(Effect.flip);
      assert.notEqual(failure.detail, "OpenCode could not generate the text.");
      assert.match(failure.detail, /usage limit/i);
    }),
  );
});
