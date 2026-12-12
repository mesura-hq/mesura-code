import {
  CommandId,
  type ModelSelection,
  GENERAL_THREAD_PREFIX,
  OpenGeneralThreadError,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ThreadLaunchService, type ThreadLaunchInput } from "./ThreadLaunchService.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";

export class GeneralThread extends Context.Service<
  GeneralThread,
  {
    readonly open: (
      suggestedModel: ModelSelection | null,
    ) => Effect.Effect<{ readonly threadId: ThreadId }, OpenGeneralThreadError>;
  }
>()("t3/orchestration-v2/GeneralThread") {}

export const make = Effect.fn("GeneralThread.make")(function* (
  folders: Pick<ManagedProjectFolders["Service"], "ensureScratchProject">,
  threads: Pick<ThreadManagementService["Service"], "listProjectThreads">,
  launch: (input: ThreadLaunchInput) => Effect.Effect<unknown, { readonly message: string }>,
) {
  const settings = yield* ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  // Share the lock across connections so first opens on two devices agree.
  const lock = yield* Semaphore.make(1);
  const open = Effect.fn("GeneralThread.open")(
    function* (suggestedModel: ModelSelection | null) {
      const { projectId } = yield* folders.ensureScratchProject;
      const active = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
      const existing = active.find((thread) => thread.id.startsWith(GENERAL_THREAD_PREFIX));
      if (existing) return { threadId: existing.id };

      const defaults = resolveProjectSettings(yield* settings.getSettings, projectId).settings;
      const modelSelection = defaults.defaultModelSelection ?? suggestedModel;
      if (!modelSelection)
        return yield* new OpenGeneralThreadError({
          message: "Select a default model in Settings before opening General.",
        });
      const threadId = ThreadId.make(
        GENERAL_THREAD_PREFIX + (yield* random.uuidV4().pipe(Effect.orDie)),
      );
      yield* launch({
        commandId: CommandId.make(`open:${threadId}`),
        threadId,
        projectId,
        title: "General",
        titleRenamed: true,
        modelSelection,
        interactionMode: "default",
        runtimeMode: defaults.defaultRuntimeMode,
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "server",
      });
      return { threadId };
    },
    lock.withPermits(1),
    Effect.mapError((cause) => new OpenGeneralThreadError({ message: cause.message })),
  );
  return GeneralThread.of({ open });
});

export const layer = Layer.effect(
  GeneralThread,
  Effect.gen(function* () {
    const folders = yield* ManagedProjectFolders;
    const threads = yield* ThreadManagementService;
    const launches = yield* ThreadLaunchService;
    return yield* make(folders, threads, launches.launch);
  }),
);
