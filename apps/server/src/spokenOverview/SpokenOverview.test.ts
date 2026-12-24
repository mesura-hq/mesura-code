/** Drives the `SpokenOverview` service against an `HttpClient.make` stand-in for OpenAI. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";

import { AgentImageSnapshots } from "../agentImageSnapshots/AgentImageSnapshots.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { VOICE_OPENAI_KEY_SECRET_NAME } from "../voice/voiceOpenAiKey.ts";
import * as SpokenOverview from "./SpokenOverview.ts";

const threadId = ThreadId.make("thread");
const runId = RunId.make("run");
const replyId = TurnItemId.make("reply");
const renderId = TurnItemId.make("render");
const attachmentId = "thread-00000000-0000-4000-8000-000000000001-html";

const foreignAttachmentId = attachmentId.replace("thread-", "other-");

const reply = {
  id: replyId,
  messageId: MessageId.make("message"),
  type: "assistant_message",
  runId,
  status: "completed",
  streaming: false,
  text: "Listo. ![captura](/tmp/captura.png)",
};
const render = {
  id: renderId,
  type: "dynamic_tool",
  runId,
  status: "completed",
  toolName: "mcp__t3-code__html_render",
  output: { htmlRender: { attachmentId, title: "Costos", height: 400 } },
};
/** Tool output that names a page stored for another thread. */
const foreignRender = {
  ...render,
  id: TurnItemId.make("foreign"),
  output: { htmlRender: { attachmentId: foreignAttachmentId, title: "Ajena", height: 400 } },
};

const written = (value: unknown) => ({
  status: 200,
  body: {
    output: [
      { type: "reasoning" },
      { type: "message", content: [{ type: "output_text", text: JSON.stringify(value) }] },
    ],
  },
});
const OVERVIEW = { language: "es", text: "Terminé el informe de costos." };

const harness = (options: {
  readonly replies: ReadonlyArray<{ readonly status: number; readonly body: unknown }>;
  readonly voiceKey?: string;
  readonly dictationKey?: string;
  readonly item?: object;
}) => {
  const requests: Array<{ authorization: string | undefined; body: string }> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const next = options.replies[Math.min(requests.length, options.replies.length - 1)]!;
      requests.push({
        authorization: request.headers.authorization,
        body: request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
      });
      return HttpClientResponse.fromWeb(request, Response.json(next.body, { status: next.status }));
    }),
  );
  const items = new Map<string, unknown>([
    [replyId, options.item ?? reply],
    [renderId, render],
  ]);
  const layer = SpokenOverview.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, http),
        Layer.effectDiscard(
          Effect.gen(function* () {
            const secrets = yield* ServerSecretStore.ServerSecretStore;
            if (options.voiceKey !== undefined) {
              yield* secrets.set(
                VOICE_OPENAI_KEY_SECRET_NAME,
                new TextEncoder().encode(options.voiceKey),
              );
            }
          }),
        ).pipe(Layer.provideMerge(ServerSecretStore.layer), Layer.orDie),
        ServerSettings.layerTest({
          dictation: { openAiApiKey: options.dictationKey ?? "" },
        }).pipe(Layer.orDie),
        Layer.succeed(AgentImageSnapshots, {
          lookup: () => Effect.succeed(null),
          read: () => Effect.succeed(null),
          readShown: () =>
            Effect.succeed([{ bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png" }]),
        }),
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getTurnItem: ({ itemId }) =>
            Effect.succeed({ item: (items.get(itemId) ?? null) as OrchestrationV2TurnItem | null }),
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.succeed({
              turnItems: filter?.turnItemRunId === runId ? [render, foreignRender] : [],
            } as never),
        } as Partial<ThreadManagementService.ThreadManagementServiceShape> as ThreadManagementService.ThreadManagementServiceShape),
      ),
    ),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "spoken-overview-" }).pipe(Layer.orDie),
    ),
    Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );
  return { layer, requests };
};

/** The service's own failures only; the layer's setup dies. */
const write = SpokenOverview.SpokenOverview.pipe(
  Effect.flatMap((overviews) => overviews.write({ threadId, itemId: replyId })),
);

it.effect("summarizes the reply, its run's page and its images once, with the voice key", () => {
  const { layer, requests } = harness({
    replies: [written(OVERVIEW)],
    voiceKey: "sk-voice",
    dictationKey: "sk-dictation",
  });
  return Effect.gen(function* () {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
    yield* fileSystem.writeFileString(
      `${attachmentsDir}/${attachmentId}.html`,
      "<body><h1>Total 1650 USD</h1></body>",
    );
    yield* fileSystem.writeFileString(
      `${attachmentsDir}/${foreignAttachmentId}.html`,
      "<body>Secreto ajeno</body>",
    );
    expect(yield* write).toEqual(OVERVIEW);
    expect(yield* write).toEqual(OVERVIEW);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.authorization).toBe("Bearer sk-voice");
    const [message] = JSON.parse(requests[0]!.body).input;
    expect(message.content[0].text).toContain("Listo.");
    expect(message.content[0].text).toContain('<html_page title="Costos">\nTotal 1650 USD.');
    expect(message.content[0].text).not.toMatch(/ajen[ao]/i);
    expect(message.content[1]).toMatchObject({
      type: "input_image",
      image_url: "data:image/png;base64,AQID",
    });
  }).pipe(Effect.provide(layer));
});

it.effect(
  "uses the dictation key when no voice key is saved, and asks for one without either",
  () =>
    Effect.gen(function* () {
      const withDictation = harness({ replies: [written(OVERVIEW)], dictationKey: "sk-dictation" });
      yield* write.pipe(Effect.provide(withDictation.layer));
      expect(withDictation.requests[0]!.authorization).toBe("Bearer sk-dictation");

      const withoutKey = harness({ replies: [written(OVERVIEW)] });
      const error = yield* write.pipe(Effect.provide(withoutKey.layer), Effect.flip);
      expect(error.reason).toBe("missing-key");
      expect(withoutKey.requests).toHaveLength(0);
    }),
);

it.effect("names why OpenAI refused, and tries again on the next request", () => {
  const { layer, requests } = harness({
    replies: [
      { status: 401, body: { error: {} } },
      { status: 429, body: { error: {} } },
      written({ language: "Spanish", text: "sin código de idioma" }),
      written(OVERVIEW),
    ],
    voiceKey: "sk-voice",
  });
  return Effect.gen(function* () {
    const overviews = yield* SpokenOverview.SpokenOverview;
    const attempt = overviews.write({ threadId, itemId: replyId });
    expect((yield* Effect.flip(attempt)).reason).toBe("rejected-key");
    expect((yield* Effect.flip(attempt)).reason).toBe("rate-limit");
    expect((yield* Effect.flip(attempt)).reason).toBe("unavailable");
    expect(yield* attempt).toEqual(OVERVIEW);
    expect(requests).toHaveLength(4);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  ["a reply still being written", { ...reply, streaming: true }],
  ["another kind of item", render],
])("refuses %s without calling OpenAI", ([, item]) => {
  const { layer, requests } = harness({
    replies: [written(OVERVIEW)],
    voiceKey: "sk-voice",
    item: item as object,
  });
  return Effect.gen(function* () {
    expect((yield* Effect.flip(write)).reason).toBe("not-found");
    expect(requests).toHaveLength(0);
  }).pipe(Effect.provide(layer));
});
