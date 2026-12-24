/**
 * Mesura: writes a short text for read aloud to speak in place of an agent response. It covers the
 * response, the HTML pages its run published and the images it shows, in the response's language.
 */
import {
  SpokenOverviewError,
  type SpokenOverviewInput,
  type SpokenOverviewResult,
} from "@t3tools/contracts";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { AgentImageSnapshots } from "../agentImageSnapshots/AgentImageSnapshots.ts";
import { resolveAttachmentPathById } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { makeReadVoiceOpenAiKey } from "../voice/voiceOpenAiKey.ts";
import { makeOpenAiSpokenOverview } from "./openAiSpokenOverview.ts";
import {
  buildSpokenOverviewInput,
  htmlToVisibleText,
  type SpokenOverviewPage,
} from "./spokenOverviewPrompt.ts";

const MAX_IMAGES = 4;
const MAX_PAGES = 3;
const MAX_PAGE_TEXT = 6_000;
const MAX_RESPONSE_TEXT = 24_000;
/** Timeline rows around the response searched for pages the same run published. */
const ROWS_BEFORE = 120;
const ROWS_AFTER = 20;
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

  /** The pages `html_render` published in the response's run, oldest first. */
  const readPages = Effect.fn("SpokenOverview.readPages")(
    function* (input: SpokenOverviewInput, runId: string) {
      const located = yield* threads.getTimelinePage(input.threadId, {
        itemId: input.itemId,
        limit: 1,
      });
      const position = located.items[0]?.position;
      if (position === undefined) return [];
      // Without the activity view a page holds messages only, never tool items.
      const [before, after] = yield* Effect.all([
        threads.getTimelinePage(input.threadId, {
          beforePosition: position,
          view: "activity",
          limit: ROWS_BEFORE,
        }),
        threads.getTimelinePage(input.threadId, {
          afterPosition: position,
          view: "activity",
          limit: ROWS_AFTER,
        }),
      ]);
      const pages: Array<SpokenOverviewPage> = [];
      for (const { item: row } of [...before.items, ...after.items]) {
        if (pages.length === MAX_PAGES) break;
        if (row.runId !== runId || row.type !== "dynamic_tool" || row.status !== "completed") {
          continue;
        }
        // Timeline pages may trim tool output; the item read returns it whole.
        const { item } = yield* threads.getTurnItem({ threadId: input.threadId, itemId: row.id });
        const render = item?.type === "dynamic_tool" ? htmlRenderFromToolItem(item) : undefined;
        const filePath =
          render &&
          resolveAttachmentPathById({ attachmentsDir, attachmentId: render.attachmentId });
        if (!render || !filePath) continue;
        const html = yield* fileSystem
          .readFileString(filePath)
          .pipe(Effect.orElseSucceed(() => ""));
        const visibleText = htmlToVisibleText(html, MAX_PAGE_TEXT);
        if (visibleText) pages.push({ title: render.title, visibleText });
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
        item.runId === null ? Effect.succeed([]) : readPages(input, item.runId),
        agentImages.readShown(input.threadId, responseText, MAX_IMAGES),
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
