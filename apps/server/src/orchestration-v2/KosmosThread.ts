import { CommandId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  KOSMOS_THREAD_PREFIX,
  KOSMOS_AGENT_TITLE,
  OpenKosmosThreadError,
} from "@t3tools/contracts/kosmosThread";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { defaultModelForProvider } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ProjectStoreV2 } from "./ProjectStore.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ThreadLaunchService, type ThreadLaunchInput } from "./ThreadLaunchService.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";

function selectKosmosModel(
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings,
  projectId: ProjectId,
  preferred: ModelSelection | null,
  suggested: ModelSelection | null,
): ModelSelection | null {
  const enabled = (instanceId: ModelSelection["instanceId"]) =>
    resolveProjectProviderInstanceEnabled(settings, projectId, instanceId);
  const available = providers.filter(
    (provider) =>
      enabled(provider.instanceId) &&
      provider.enabled &&
      provider.installed &&
      provider.auth.status !== "unauthenticated" &&
      (provider.status === "ready" || provider.status === "warning") &&
      isProviderAvailable(provider),
  );
  for (const provider of available) {
    if (provider.driver !== "codex" || provider.status !== "ready") continue;
    const sol = provider.models.find((model) => model.slug.endsWith("-sol"));
    if (sol) return { instanceId: provider.instanceId, model: sol.slug };
  }
  for (const selection of [preferred, suggested]) {
    if (selection && available.some((provider) => provider.instanceId === selection.instanceId)) {
      return selection;
    }
  }
  for (const provider of available.toSorted(
    (a, b) => Number(b.status === "ready") - Number(a.status === "ready"),
  )) {
    const model = defaultModelForProvider(provider);
    if (model) return { instanceId: provider.instanceId, model };
  }
  // The registry may still be loading on the first open. Keep project restrictions in force.
  return (
    [preferred, suggested].find(
      (selection) =>
        selection &&
        enabled(selection.instanceId) &&
        !providers.some((provider) => provider.instanceId === selection.instanceId),
    ) ?? null
  );
}

export class KosmosThread extends Context.Service<
  KosmosThread,
  {
    readonly open: (
      suggestedModel: ModelSelection | null,
    ) => Effect.Effect<{ readonly threadId: ThreadId }, OpenKosmosThreadError>;
  }
>()("t3/orchestration-v2/KosmosThread") {}

export const make = Effect.fn("KosmosThread.make")(function* (
  folders: Pick<ManagedProjectFolders["Service"], "ensureScratchProject">,
  threads: Pick<ThreadManagementService["Service"], "listProjectThreads">,
  launch: (input: ThreadLaunchInput) => Effect.Effect<unknown, { readonly message: string }>,
  projects: Effect.Effect<
    ReadonlyArray<Pick<OrchestrationProjectShell, "id" | "title" | "archivedAt">>,
    { readonly message: string }
  >,
  providers: Effect.Effect<ReadonlyArray<ServerProvider>>,
) {
  const settings = yield* ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  // Share the lock across connections so first opens on two devices agree.
  const lock = yield* Semaphore.make(1);
  const open = Effect.fn("KosmosThread.open")(
    function* (suggestedModel: ModelSelection | null) {
      // The shortcut must follow a conversation moved to a different project.
      const active = yield* threads.listProjectThreads({ includeSubagents: false });
      const existing = active.find((thread) => thread.id.startsWith(KOSMOS_THREAD_PREFIX));
      if (existing) return { threadId: existing.id };

      const candidates = (yield* projects).filter(
        (project) => !project.archivedAt && project.title.toLowerCase() === "kosmos",
      );
      const target = candidates.length === 1 ? candidates[0] : undefined;
      const projectId = target?.id ?? (yield* folders.ensureScratchProject).projectId;
      const current = yield* settings.getSettings;
      const defaults = resolveProjectSettings(current, projectId).settings;
      const modelSelection = selectKosmosModel(
        yield* providers,
        current,
        projectId,
        defaults.defaultModelSelection,
        suggestedModel,
      );
      if (!modelSelection)
        return yield* new OpenKosmosThreadError({
          message: `Select a default model in Settings before opening ${KOSMOS_AGENT_TITLE}.`,
        });
      const threadId = ThreadId.make(
        KOSMOS_THREAD_PREFIX + (yield* random.uuidV4().pipe(Effect.orDie)),
      );
      yield* launch({
        commandId: CommandId.make(`open:${threadId}`),
        threadId,
        projectId,
        title: KOSMOS_AGENT_TITLE,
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
    Effect.mapError((cause) => new OpenKosmosThreadError({ message: cause.message })),
  );
  return KosmosThread.of({ open });
});

export const layer = Layer.effect(
  KosmosThread,
  Effect.gen(function* () {
    const folders = yield* ManagedProjectFolders;
    const threads = yield* ThreadManagementService;
    const launches = yield* ThreadLaunchService;
    const projects = yield* ProjectStoreV2;
    const providers = yield* ProviderRegistry;
    return yield* make(
      folders,
      threads,
      launches.launch,
      projects.listShells(),
      providers.getProviders,
    );
  }),
);
