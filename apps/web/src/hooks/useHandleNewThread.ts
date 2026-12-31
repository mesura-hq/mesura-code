import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { type AnyRouter, useRouter } from "@tanstack/react-router";
import {
  composerDraftHasUserContent,
  markPromotedDraftThreadByRef,
  type DraftId,
  type DraftThreadEnvMode,
  type DraftThreadState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { hasPendingKeys } from "../components/chat/pendingKeys";
import { newDraftId, newThreadId } from "../lib/utils";
import { orderItemsByPreferredIds } from "../components/Sidebar.logic";
import {
  deriveLogicalProjectKeyFromSettings,
  getProjectOrderKey,
  resolveGroupDefaultProject,
  selectProjectGroupingSettings,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  readProject,
  readProjects,
  readThreadShell,
  readThreadShells,
  useProjects,
  useQuietThreadShell,
} from "../state/entities";
import {
  applyImplicitDraftModelDefaults,
  draftModelSelectionApplies,
  resolveNewDraftStartFromOrigin,
  resolveNewThreadModelSelectionOverride,
  threadHasStarted,
} from "../lib/chatThreadActions";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { readRepositoryDefaults } from "../lib/t3ProjectFileDefaults";
import { environmentServerConfigsAtom, serverEnvironment } from "../state/server";
import { readUnloadedThreadCount } from "../state/olderSettledShelf";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { getClientSettings, useClientSettings } from "./useSettings";
import { getLocalStorageItem, useLocalStorage } from "./useLocalStorage";
import * as Schema from "effect/Schema";
import { useAtomValue } from "@effect/atom-react";
import { defaultProjectFallbackReadyAtom } from "../state/projects";
import { useThreadRouteTarget } from "./useThreadRouteTarget";
import { resolveNewDraftDefaultModelSelection } from "../lib/newDraftDefaultModelSelection";

export const LAST_USED_PROJECT_STORAGE_KEY = "t3code:last-used-project:v1";
export const lastUsedProjectKeySchema = Schema.NullOr(Schema.String);

export function readLastUsedProjectKey(): string | null {
  try {
    return getLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY, lastUsedProjectKeySchema);
  } catch {
    return null;
  }
}

interface NewThreadWorkspaceOptions {
  branch?: string | null;
  worktreePath?: string | null;
  envMode?: DraftThreadEnvMode;
  startFromOrigin?: boolean;
  workspaceExplicit?: boolean;
}

// The workspace options the caller passed explicitly, shaped for the draft
// store: absent keys stay absent so they never overwrite existing draft
// state. Every reuse path applies exactly this set.
function pickExplicitWorkspaceOptions(options: NewThreadWorkspaceOptions | undefined) {
  return {
    ...(options?.branch !== undefined ? { branch: options.branch } : {}),
    ...(options?.worktreePath !== undefined ? { worktreePath: options.worktreePath } : {}),
    ...(options?.envMode !== undefined ? { envMode: options.envMode } : {}),
    ...(options?.startFromOrigin !== undefined ? { startFromOrigin: options.startFromOrigin } : {}),
    ...(options?.envMode !== undefined || options?.startFromOrigin !== undefined
      ? { workspaceExplicit: true }
      : {}),
  };
}

export function useNewThreadHandler() {
  return createNewThreadHandler(useRouter());
}

export type NewThreadHandler = ReturnType<typeof createNewThreadHandler>;

export function createNewThreadHandler(router: AnyRouter) {
  const getCurrentRouteTarget = () => {
    const currentRouteParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    return resolveThreadRouteTarget(currentRouteParams);
  };

  return async (
    projectRef: ScopedProjectRef,
    options?: {
      branch?: string | null;
      worktreePath?: string | null;
      envMode?: DraftThreadEnvMode;
      startFromOrigin?: boolean;
      replace?: boolean;
      /** Composer text for the draft, set before it shows. A draft with user text keeps it. */
      prompt?: string;
      /**
       * Opens the project's draft for this thread group, which joins the group when sent. It is
       * never the project's ordinary draft, and an ordinary call never opens or changes it.
       */
      group?: ThreadGroup;
    },
    // Which draft the thread ended up in, so a caller that has something to put in it — a
    // prepared checkout, a task to write — addresses that one rather than looking the project
    // up again and finding whichever draft it happens to hold.
  ): Promise<{ draftId: DraftId; threadId: ThreadId } | null> => {
    const projects = readProjects();
    const projectGroupingSettings = selectProjectGroupingSettings(getClientSettings());
    // Read at call time; status pushes replace the config map and would recreate every sidebar handler.
    const environmentServerConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
    const targetServerSettings =
      environmentServerConfigs.get(projectRef.environmentId)?.settings ?? DEFAULT_SERVER_SETTINGS;
    const {
      getComposerDraft,
      getDraftSessionByLogicalProjectKey,
      getDraftSession,
      getDraftThread,
      setDraftThreadContext,
      setLogicalProjectDraftThreadId,
      setPrompt,
    } = useComposerDraftStore.getState();
    const hasContent = (id: DraftId) =>
      hasPendingKeys(id) || composerDraftHasUserContent(getComposerDraft(id));
    // Never over text the user wrote: a draft can gain some while this awaits.
    const seedPrompt = (draftId: DraftId) => {
      if (options?.prompt === undefined) return;
      if (hasContent(draftId)) return;
      setPrompt(draftId, options.prompt);
    };
    const requestingRouteHref = router.state.location.href;
    const routeChangedSinceRequest = () => router.state.location.href !== requestingRouteHref;
    const currentRouteTarget = getCurrentRouteTarget();
    // A new thread carries the user's working mode from the thread being
    // viewed. The target project's configured model still wins; interaction
    // mode carries independently. Permissions, branch, worktree, and env mode
    // come from configured defaults unless the caller passes them explicitly.
    const carrySourceShell =
      currentRouteTarget?.kind === "server" ? readThreadShell(currentRouteTarget.threadRef) : null;
    const carrySourceDraft =
      currentRouteTarget?.kind === "draft" ? getDraftSession(currentRouteTarget.draftId) : null;
    // Composer overrides win over the persisted thread state — they are
    // what the user currently sees in the composer controls.
    const carrySourceComposer = currentRouteTarget
      ? getComposerDraft(
          currentRouteTarget.kind === "server"
            ? currentRouteTarget.threadRef
            : currentRouteTarget.draftId,
        )
      : null;
    const composerActiveProvider = draftModelSelectionApplies(
      carrySourceComposer,
      threadHasStarted(carrySourceShell),
    )
      ? (carrySourceComposer?.activeProvider ?? null)
      : null;
    const composerModelSelection = composerActiveProvider
      ? (carrySourceComposer?.modelSelectionByProvider[composerActiveProvider] ?? null)
      : null;
    const carryModelSelection = composerModelSelection ?? carrySourceShell?.modelSelection ?? null;
    const carryInteractionMode =
      carrySourceComposer?.interactionMode ??
      carrySourceShell?.interactionMode ??
      carrySourceDraft?.interactionMode ??
      null;
    const project = projects.find(
      (candidate) =>
        candidate.id === projectRef.projectId &&
        candidate.environmentId === projectRef.environmentId,
    );
    // The resolver applies project overrides and, until the server has
    // folded them, the aggregate's own legacy fields. The null project file
    // fills file-backed keys with built-in defaults, so the env mode is
    // concrete before the repository defaults below replace this.
    let projectSettings = resolveProjectSettings(
      targetServerSettings,
      project?.id ?? null,
      project,
      null,
    );
    const defaultRuntimeMode = projectSettings.settings.defaultRuntimeMode;
    const resolveModelSelectionOverride = (destinationDraftId: DraftId) =>
      resolveNewThreadModelSelectionOverride({
        // Mesura: read at call time, because the repository defaults below replace projectSettings.
        projectDefaultSelection: resolveNewDraftDefaultModelSelection({
          configuredSelection: projectSettings.settings.defaultModelSelection ?? null,
          providerDefaultAllowed:
            !carryModelSelection && useComposerDraftStore.getState().stickyActiveProvider === null,
          providers: environmentServerConfigs.get(projectRef.environmentId)?.providers ?? [],
          settings: targetServerSettings,
          projectId: projectRef.projectId,
        }),
        carrySelection: projectSettings.modelDefaultWarning ? null : carryModelSelection,
        carrySourceDraftId:
          currentRouteTarget?.kind === "draft" ? currentRouteTarget.draftId : null,
        destinationDraftId,
      });
    // Upstream's rule: a new project's first thread starts in the project folder. Read at call
    // time, because the repository defaults below replace projectSettings.
    const resolveDefaultEnvMode = (): DraftThreadEnvMode =>
      resolveNewThreadEnvMode({
        projectSettings,
        workspaceRoot: project?.workspaceRoot ?? null,
        newProjectsRoot: environmentServerConfigs.get(projectRef.environmentId)?.newProjectsRoot,
        projectHasThreads:
          readThreadShells().some(
            (thread) =>
              thread.environmentId === projectRef.environmentId &&
              thread.projectId === projectRef.projectId,
          ) ||
          readUnloadedThreadCount(
            [{ environmentId: projectRef.environmentId, id: projectRef.projectId }],
            [],
          ) > 0,
      });
    const startFromOriginFor = (envMode: DraftThreadEnvMode) =>
      resolveNewDraftStartFromOrigin({
        envMode,
        newWorktreesStartFromOrigin: projectSettings.settings.newWorktreesStartFromOrigin,
      });
    const logicalProjectKey = project
      ? deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings)
      : scopedProjectKey(projectRef);
    const hasBranchOption = options?.branch !== undefined;
    const hasWorktreePathOption = options?.worktreePath !== undefined;
    const hasEnvModeOption = options?.envMode !== undefined;
    const hasStartFromOriginOption = options?.startFromOrigin !== undefined;
    const group = options?.group;
    const storedDraftThread = getDraftSessionByLogicalProjectKey(logicalProjectKey, group?.id);
    const storedDraftSessionSnapshot = storedDraftThread
      ? getDraftSession(storedDraftThread.draftId)
      : null;
    const storedDraftThreadRef = storedDraftThread
      ? scopeThreadRef(storedDraftThread.environmentId, storedDraftThread.threadId)
      : null;
    const reusableStoredDraftThread =
      storedDraftThread !== null &&
      storedDraftThread.promotedTo == null &&
      storedDraftThreadRef !== null &&
      readThreadShell(storedDraftThreadRef) === null
        ? storedDraftThread
        : null;
    if (storedDraftThreadRef && reusableStoredDraftThread === null) {
      markPromotedDraftThreadByRef(storedDraftThreadRef);
    }
    // New-thread surfaces reuse only a draft with no typed text or attachments. An invested
    // draft stays where it is (the store's remap keeps it, reachable from the sidebar) and this
    // request mints a fresh one.
    const emptyStoredDraftThread =
      reusableStoredDraftThread && !hasContent(reusableStoredDraftThread.draftId)
        ? reusableStoredDraftThread
        : null;
    const latestActiveDraftThread: DraftThreadState | null = currentRouteTarget
      ? currentRouteTarget.kind === "server"
        ? getDraftThread(currentRouteTarget.threadRef)
        : getDraftSession(currentRouteTarget.draftId)
      : null;
    // The open draft already owns its selections. Reusing it needs no repository RPC.
    if (
      latestActiveDraftThread &&
      currentRouteTarget?.kind === "draft" &&
      latestActiveDraftThread.logicalProjectKey === logicalProjectKey &&
      latestActiveDraftThread.group?.id === group?.id &&
      latestActiveDraftThread.environmentId === projectRef.environmentId &&
      latestActiveDraftThread.projectId === projectRef.projectId &&
      latestActiveDraftThread.promotedTo == null &&
      !hasContent(currentRouteTarget.draftId)
    ) {
      if (
        hasBranchOption ||
        hasWorktreePathOption ||
        hasEnvModeOption ||
        hasStartFromOriginOption
      ) {
        setDraftThreadContext(currentRouteTarget.draftId, pickExplicitWorkspaceOptions(options));
      }
      seedPrompt(currentRouteTarget.draftId);
      return { draftId: currentRouteTarget.draftId, threadId: latestActiveDraftThread.threadId };
    }
    const nextDraftId = emptyStoredDraftThread?.draftId ?? newDraftId();
    if (project) {
      const repositoryDefaults = await readRepositoryDefaults(
        project.environmentId,
        (options?.worktreePath !== undefined
          ? options.worktreePath
          : currentRouteTarget?.kind === "draft" &&
              currentRouteTarget.draftId === emptyStoredDraftThread?.draftId
            ? emptyStoredDraftThread.worktreePath
            : null) ?? project.workspaceRoot,
        nextDraftId,
        true,
      );
      // The captured project can disappear while repository defaults are read.
      // Neither a new draft nor a reusable draft may reopen that removed project.
      if (routeChangedSinceRequest() || readProject(projectRef) === null) return null;
      projectSettings = resolveProjectSettings(targetServerSettings, project.id, project, {
        repositoryDefaults,
        providers:
          appAtomRegistry.get(serverEnvironment.providersValueAtom(projectRef.environmentId)) ?? [],
      });
      if (projectSettings.modelDefaultWarning) console.warn(projectSettings.modelDefaultWarning);
    }
    if (
      emptyStoredDraftThread &&
      (getDraftSessionByLogicalProjectKey(logicalProjectKey, group?.id)?.draftId !==
        storedDraftThread?.draftId ||
        (storedDraftSessionSnapshot !== null &&
          getDraftSession(emptyStoredDraftThread.draftId) !== storedDraftSessionSnapshot) ||
        (storedDraftThreadRef !== null && readThreadShell(storedDraftThreadRef) !== null) ||
        hasContent(emptyStoredDraftThread.draftId))
    )
      return null;
    if (emptyStoredDraftThread) {
      return (async () => {
        const isDraftAlreadyOpen =
          currentRouteTarget?.kind === "draft" &&
          currentRouteTarget.draftId === emptyStoredDraftThread.draftId &&
          emptyStoredDraftThread.environmentId === projectRef.environmentId &&
          emptyStoredDraftThread.projectId === projectRef.projectId;
        const hasExplicitWorkspaceOption =
          hasBranchOption || hasWorktreePathOption || hasEnvModeOption || hasStartFromOriginOption;
        // Explicit workspace choices survive reopening. Implicit and unmarked
        // legacy drafts reset here, preserving the pre-marker reopening behavior.
        // The open-draft fast path above preserves all current workspace intent.
        let workspaceContext: NewThreadWorkspaceOptions | null = null;
        if (hasExplicitWorkspaceOption) {
          workspaceContext = pickExplicitWorkspaceOptions(options);
        } else if (!isDraftAlreadyOpen && emptyStoredDraftThread.workspaceExplicit !== true) {
          const defaultEnvMode = resolveDefaultEnvMode();
          if (routeChangedSinceRequest()) {
            return null;
          }
          // Opening another route during the file read makes this request stale.
          const routeTargetNow = getCurrentRouteTarget();
          if (
            routeTargetNow?.kind === "draft" &&
            routeTargetNow.draftId === emptyStoredDraftThread.draftId &&
            (currentRouteTarget?.kind !== "draft" ||
              currentRouteTarget.draftId !== emptyStoredDraftThread.draftId)
          ) {
            return null;
          }
          workspaceContext = {
            branch: null,
            worktreePath: null,
            envMode: defaultEnvMode,
            startFromOrigin: startFromOriginFor(defaultEnvMode),
            workspaceExplicit: false,
          };
        }
        if (workspaceContext) {
          setDraftThreadContext(emptyStoredDraftThread.draftId, {
            ...workspaceContext,
            ...(!isDraftAlreadyOpen ? { runtimeMode: defaultRuntimeMode } : {}),
            ...(carryInteractionMode ? { interactionMode: carryInteractionMode } : {}),
          });
        }
        applyImplicitDraftModelDefaults(
          useComposerDraftStore.getState(),
          emptyStoredDraftThread.draftId,
          resolveModelSelectionOverride(emptyStoredDraftThread.draftId),
          {
            seedSticky:
              !projectSettings.modelDefaultWarning ||
              projectSettings.settings.defaultModelSelection !== null,
            clearWhenAbsent: !!projectSettings.modelDefaultWarning,
          },
        );
        // Remapping physical projects clears workspace context; preserve the branch and worktree.
        setLogicalProjectDraftThreadId(
          logicalProjectKey,
          projectRef,
          emptyStoredDraftThread.draftId,
          {
            threadId: emptyStoredDraftThread.threadId,
            ...workspaceContext,
            ...(!isDraftAlreadyOpen ? { runtimeMode: defaultRuntimeMode } : {}),
            ...(carryInteractionMode ? { interactionMode: carryInteractionMode } : {}),
            // Also takes the group's current name.
            ...(group ? { group } : {}),
          },
        );
        const opened = {
          draftId: emptyStoredDraftThread.draftId,
          threadId: emptyStoredDraftThread.threadId,
        };
        seedPrompt(emptyStoredDraftThread.draftId);
        // Re-read the route: the snapshot from before the await is stale
        // once a concurrent invocation's navigation lands, and navigating
        // again would push a duplicate history entry.
        const routeTargetAfterWrites = getCurrentRouteTarget();
        if (
          routeTargetAfterWrites?.kind === "draft" &&
          routeTargetAfterWrites.draftId === emptyStoredDraftThread.draftId
        ) {
          return opened;
        }
        await router.navigate({
          to: "/draft/$draftId",
          params: { draftId: emptyStoredDraftThread.draftId },
          replace: options?.replace ?? false,
        });
        return opened;
      })();
    }

    const draftId = nextDraftId;
    const threadId = newThreadId();
    const createdAt = new Date().toISOString();
    return (async () => {
      const initialEnvMode = options?.envMode ?? resolveDefaultEnvMode();
      if (routeChangedSinceRequest()) {
        return null;
      }
      // Reuse drafts registered while awaiting so their pending navigation cannot lose them.
      const racedDraft = getDraftSessionByLogicalProjectKey(logicalProjectKey, group?.id);
      if (
        racedDraft &&
        // Only a draft REGISTERED during the await counts as a raced
        // winner. An invested draft this invocation deliberately declined
        // to reuse is still mapped at this point — reusing it here would
        // silently undo mint-fresh semantics.
        racedDraft.draftId !== storedDraftThread?.draftId &&
        readThreadShell(scopeThreadRef(racedDraft.environmentId, racedDraft.threadId)) === null
      ) {
        // The reuse paths' remap, applying only explicit workspace options: the winner's
        // navigation is landing, and this invocation's defaults would clobber its explicit
        // picks and could pair its worktreePath with a contradictory envMode.
        setLogicalProjectDraftThreadId(logicalProjectKey, projectRef, racedDraft.draftId, {
          threadId: racedDraft.threadId,
          createdAt: racedDraft.createdAt,
          runtimeMode: racedDraft.runtimeMode,
          interactionMode: racedDraft.interactionMode,
          ...pickExplicitWorkspaceOptions(options),
          ...(group ? { group } : {}),
        });
        seedPrompt(racedDraft.draftId);
        await router.navigate({
          to: "/draft/$draftId",
          params: { draftId: racedDraft.draftId },
          replace: options?.replace ?? false,
        });
        return { draftId: racedDraft.draftId, threadId: racedDraft.threadId };
      }
      setLogicalProjectDraftThreadId(logicalProjectKey, projectRef, draftId, {
        threadId,
        createdAt,
        branch: options?.branch ?? null,
        worktreePath: options?.worktreePath ?? null,
        envMode: initialEnvMode,
        startFromOrigin: options?.startFromOrigin ?? startFromOriginFor(initialEnvMode),
        ...(options?.envMode !== undefined || options?.startFromOrigin !== undefined
          ? { workspaceExplicit: true }
          : {}),
        runtimeMode: defaultRuntimeMode,
        ...(carryInteractionMode ? { interactionMode: carryInteractionMode } : {}),
        ...(group ? { group } : {}),
      });
      applyImplicitDraftModelDefaults(
        useComposerDraftStore.getState(),
        draftId,
        resolveModelSelectionOverride(draftId),
        {
          seedSticky:
            !projectSettings.modelDefaultWarning ||
            projectSettings.settings.defaultModelSelection !== null,
          clearWhenAbsent: !!projectSettings.modelDefaultWarning,
        },
      );
      seedPrompt(draftId);
      await router.navigate({
        to: "/draft/$draftId",
        params: { draftId },
        replace: options?.replace ?? false,
      });
      return { draftId, threadId };
    })();
  };
}

export function resolveDefaultProjectRef(
  projects: ReadonlyArray<EnvironmentProject>,
  projectOrder: readonly string[],
  lastUsedProjectKey: string | null,
  fallbackReady = true,
  groupingSettings?: ProjectGroupingSettings,
): ScopedProjectRef | null {
  const lastUsed = projects.find(
    (project) =>
      project.archivedAt == null &&
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) === lastUsedProjectKey,
  );
  if (lastUsed) return scopeProjectRef(lastUsed.environmentId, lastUsed.id);
  if (!fallbackReady) return null;
  const liveProjects = projects.filter((project) => project.archivedAt == null);
  const [firstProject] = orderItemsByPreferredIds({
    items: liveProjects,
    preferredIds: projectOrder,
    getId: getProjectOrderKey,
    getPreferenceIds: (project) => [
      getProjectOrderKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
    ],
  });
  if (!firstProject) return null;
  const defaultProject = groupingSettings
    ? resolveGroupDefaultProject(firstProject, liveProjects, groupingSettings)
    : firstProject;
  return scopeProjectRef(defaultProject.environmentId, defaultProject.id);
}

export function useHandleNewThread() {
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const [lastUsedProjectKey] = useLocalStorage(
    LAST_USED_PROJECT_STORAGE_KEY,
    null,
    lastUsedProjectKeySchema,
  );
  const defaultProjectFallbackReady = useAtomValue(
    defaultProjectFallbackReadyAtom(lastUsedProjectKey),
  );
  const routeTarget = useThreadRouteTarget();
  const routeThreadRef = routeTarget?.kind === "server" ? routeTarget.threadRef : null;
  const routeDraftId = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const activeThread = useQuietThreadShell(routeThreadRef);
  const getDraftThread = useComposerDraftStore((store) => store.getDraftThread);
  const activeDraftThread = useComposerDraftStore(() =>
    routeTarget
      ? routeTarget.kind === "server"
        ? getDraftThread(routeTarget.threadRef)
        : useComposerDraftStore.getState().getDraftSession(routeTarget.draftId)
      : null,
  );
  const projects = useProjects();
  const handleNewThread = useNewThreadHandler();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const defaultProjectRef = resolveDefaultProjectRef(
    projects,
    projectOrder,
    lastUsedProjectKey,
    defaultProjectFallbackReady,
    groupingSettings,
  );

  return {
    activeDraftThread,
    activeThread,
    defaultProjectRef,
    defaultProjectFallbackReady,
    handleNewThread,
    routeDraftId,
    routeThreadRef,
  };
}
