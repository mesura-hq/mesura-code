/**
 * Mesura: writes a short text for read aloud to speak in place of an agent response. It covers the
 * response, the HTML pages its run published and the images it shows, in the response's language.
 */
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  SpokenOverviewError,
  type SpokenOverviewInput,
  type SpokenOverviewResult,
} from "@t3tools/contracts/spokenOverview";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { AgentImageSnapshots } from "../agentImageSnapshots/AgentImageSnapshots.ts";
import { resolveAttachmentPathById, threadHtmlRenderAttachmentIds } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeReadVoiceOpenAiKey } from "../voice/voiceOpenAiKey.ts";
import { makeOpenAiSpokenOverview } from "./openAiSpokenOverview.ts";
import {
  buildSpokenOverviewInput,
  htmlToInlineScripts,
  htmlToVisibleText,
  type SpokenOverviewPage,
} from "./spokenOverviewPrompt.ts";

const MAX_IMAGES = 4;
const MAX_PAGES = 3;
const MAX_PAGE_TEXT = 6_000;
const MAX_PAGE_SCRIPTS = 6_000;
const MAX_RESPONSE_TEXT = 24_000;
const CACHE_CAPACITY = 200;
const CACHE_TTL = Duration.hours(12);

export class SpokenOverview extends Context.Service<
  SpokenOverview,
  {
    /** The same response is written once, then answered from memory. */
    readonly write: (
      input: SpokenOverviewInput,
    ) => Effect.Effect<SpokenOverviewResult, SpokenOverviewError>;
  }
>()("t3/spokenOverview/SpokenOverview") {}

export const make = Effect.gen(function* () {
  const { attachmentsDir } = yield* ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const settings = yield* ServerSettingsService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const agentImages = yield* AgentImageSnapshots;
  const readVoiceKey = yield* makeReadVoiceOpenAiKey;
  const writeWithOpenAi = yield* makeOpenAiSpokenOverview;

  const readApiKey = Effect.gen(function* () {
    const voiceKey = (yield* readVoiceKey).trim();
    return voiceKey || (yield* settings.getSettings).dictation.openAiApiKey.trim();
  }).pipe(
    Effect.mapError((cause) => new SpokenOverviewError({ reason: "missing-key", cause })),
    Effect.filterOrFail(
      (key) => key.length > 0,
      () => new SpokenOverviewError({ reason: "missing-key" }),
    ),
  );

  /** The last pages `html_render` published in the response's run, oldest first. */
  const readPages = Effect.fn("SpokenOverview.readPages")(
    function* (threadId: ThreadId, runId: RunId) {
      const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunId: runId,
        turnItemTypes: ["dynamic_tool"],
        turnItemStatuses: ["completed"],
      });
      const renders = turnItems.flatMap((item) => {
        if (item.type !== "dynamic_tool") return [];
        const render = htmlRenderFromToolItem(item);
        // The id comes from tool output, so it must name an attachment of this thread.
        return render && threadHtmlRenderAttachmentIds(threadId, [item]).length > 0 ? [render] : [];
      });
      const pages: Array<SpokenOverviewPage> = [];
      for (const { attachmentId, title } of renders.slice(-MAX_PAGES)) {
        const filePath = resolveAttachmentPathById({ attachmentsDir, attachmentId });
        if (!filePath) continue;
        const html = yield* fileSystem
          .readFileString(filePath)
          .pipe(Effect.orElseSucceed(() => ""));
        pages.push({
          title,
          visibleText: htmlToVisibleText(html, MAX_PAGE_TEXT),
          scripts: htmlToInlineScripts(html, MAX_PAGE_SCRIPTS),
        });
      }
      return pages;
    },
    // The response alone still makes a useful overview.
    Effect.catch((cause) =>
      Effect.logWarning("A spoken overview skipped its run's HTML pages", { cause }).pipe(
        Effect.as<Array<SpokenOverviewPage>>([]),
      ),
    ),
  );

  const generate = Effect.fn("SpokenOverview.generate")(function* (input: SpokenOverviewInput) {
    const { item } = yield* threads
      .getTurnItem(input)
      .pipe(Effect.mapError((cause) => new SpokenOverviewError({ reason: "not-found", cause })));
    if (item?.type !== "assistant_message" || item.streaming || !item.text.trim()) {
      return yield* new SpokenOverviewError({ reason: "not-found" });
    }
    const apiKey = yield* readApiKey;
    const responseText = item.text.trim().slice(0, MAX_RESPONSE_TEXT);
    const [pages, images] = yield* Effect.all(
      [
        item.runId === null ? Effect.succeed([]) : readPages(input.threadId, item.runId),
        agentImages.readShown(
          {
            threadId: input.threadId,
            messageId: item.messageId,
            runId: item.runId,
            text: responseText,
          },
          MAX_IMAGES,
        ),
      ],
      { concurrency: "unbounded" },
    );
    return yield* writeWithOpenAi({
      apiKey,
      text: buildSpokenOverviewInput({ responseText, pages, imageCount: images.length }),
      images,
    });
  });

  // A finished response never changes, so its ids are enough to find its overview again.
  const overviews = yield* Cache.makeWith(generate, {
    capacity: CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? CACHE_TTL : Duration.zero),
  });

  return SpokenOverview.of({
    write: Effect.fn("SpokenOverview.write")(({ threadId, itemId }: SpokenOverviewInput) =>
      Cache.get(overviews, { threadId, itemId }),
    ),
  });
});

export const layer = Layer.effect(SpokenOverview, make);
