import type { ReactNode } from "react";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import type { AuthEnvironmentScope, AuthSessionState } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ClientSettings } from "@t3tools/contracts/settings";

/**
 * Fixture for the `AppRoot.*.fence` tests, loaded from inside their `vi.mock` factories through
 * `vi.hoisted(() => () => import(...))`, since a top-level `const` is not initialised when they run.
 * It must have no runtime imports of the app: one would reach a module whose mock is still being
 * built. Mounting helpers live in `appRootFenceApp.tsx`.
 */

export const FENCE_ENVIRONMENT_ID = "app-root-fence-environment";
export const FENCE_PROJECT_ID = "app-root-fence-project";

export const appRootFence = {
  threads: new Map<string, EnvironmentThreadShell>(),
  threadStates: new Map<string, EnvironmentThreadState>(),
  sessions: new Map<string, AuthSessionState>([[FENCE_ENVIRONMENT_ID, makeFenceSession()]]),
  /** Environments whose session is being replaced: the previous one is still shown, waiting. */
  sessionsWaiting: new Set<string>(),
  /** A settled session lookup to show in place of `sessions`, such as a rejection or a network failure. */
  sessionResults: new Map<string, AsyncResult.AsyncResult<AuthSessionState, unknown>>(),
  queryAtoms: new WeakSet<object>(),
  openThreadId: "",
  vimMode: false,
  /** Client settings a fence sets on top of the defaults and `vimMode`; it resets them itself. */
  clientSettings: {} as Partial<ClientSettings>,
  empty: [] as never[],
  threadListeners: new Set<() => void>(),
  /**
   * A fresh thread detail subscription starts empty and gets its state a moment later, as the real
   * stream does. Off, a thread's detail is there at once, even with nothing mounting it.
   */
  threadDetailsLoadLate: false,
  /** The ranges the key surfaces last painted, by highlight name. */
  highlights: new Map<string, ReadonlyArray<Range>>(),
  project: {
    id: FENCE_PROJECT_ID,
    environmentId: FENCE_ENVIRONMENT_ID,
    title: "App root fence",
    workspaceRoot: "/tmp/app-root-fence",
    scripts: [],
    createdAt: "2026-10-08T12:00:00.000Z",
    defaultModelSelection: { instanceId: "codex", model: "gpt-5.4" },
  },
  environments: [
    {
      environmentId: FENCE_ENVIRONMENT_ID,
      label: "Fence environment",
      connection: { phase: "connected" },
      entry: {
        target: {
          _tag: "PrimaryConnectionTarget",
          label: "Fence environment",
          connectionId: `saved:${FENCE_ENVIRONMENT_ID}`,
        },
      },
      displayUrl: null,
      relayManaged: false,
      serverConfig: {
        settings: {},
        environment: {
          capabilities: { threadSettlement: true, threadPinning: true },
          platform: { machine: "laptop" },
        },
        providers: [
          {
            instanceId: "codex",
            driver: "codex",
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated" },
            checkedAt: "2026-10-08T12:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ],
      },
    },
  ],
};

/** The testid of the virtual list's scroller. */
export const FENCE_SCROLLER_TESTID = "app-root-fence-scroller";

/** Indexed rectangles for visibility and editor geometry reads in happy-dom. */
export function makeFenceClientRects(rectangles: ReadonlyArray<DOMRect>): DOMRectList {
  const rects = [...rectangles];
  return Object.assign(rects, {
    item: (index: number) => rects[index] ?? null,
  }) as unknown as DOMRectList;
}

/** happy-dom has no FontFaceSet. Keep font-loading listeners real without loading fonts. */
export function installFenceFontEvents() {
  if (document.fonts !== undefined) return () => {};
  const descriptor = Object.getOwnPropertyDescriptor(document, "fonts");
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: Object.assign(new EventTarget(), { ready: Promise.resolve() }),
  });
  return () => {
    if (descriptor) Object.defineProperty(document, "fonts", descriptor);
    else Reflect.deleteProperty(document, "fonts");
  };
}

type ImportOriginal<Module> = () => Promise<Module>;

type ModuleWithOverrides<Module, Overrides> = Omit<Module, keyof Overrides> & Overrides;
type RuntimeSessionModule = typeof import("@t3tools/client-runtime/state/session");
type FenceRuntimeSessionModule = ModuleWithOverrides<
  RuntimeSessionModule,
  {
    createEnvironmentSessionAtoms: (
      ...args: Parameters<RuntimeSessionModule["createEnvironmentSessionAtoms"]>
    ) => ModuleWithOverrides<
      ReturnType<RuntimeSessionModule["createEnvironmentSessionAtoms"]>,
      {
        sessionStateAtom: (
          environmentId: EnvironmentId,
        ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
      }
    >;
  }
>;
type FenceEnvironments = ReadonlyArray<{
  readonly environmentId: string;
  readonly label: string;
  readonly connection: { readonly phase: string };
  readonly serverConfig: { settings?: object; readonly providers: ReadonlyArray<unknown> };
}>;
type FenceProviders = Map<string, ReadonlyArray<unknown>>;
type FenceEnvironmentsModule = ModuleWithOverrides<
  typeof import("../state/environments"),
  {
    useEnvironments: () => { environments: FenceEnvironments; isReady: boolean };
    useEnvironmentProviders: () => FenceProviders;
    useEnvironmentProvidersIgnoringCheckedAt: () => FenceProviders;
    usePrimaryEnvironment: () => null;
  }
>;
type FenceQueriesModule = ModuleWithOverrides<
  typeof import("../state/queries"),
  {
    useThreadSearch: () => { matches: never[]; query: string; isPending: boolean };
    useProjectPathSearch: () => {
      entries: never[];
      isPending: boolean;
      error: null;
      truncated: boolean;
    };
  }
>;

/** Explicit grants for chat and file reads. A fence can supply fewer permissions. */
export function makeFenceSession(
  permissions: ReadonlyArray<AuthEnvironmentScope> = [
    "orchestration:read",
    "orchestration:operate",
    "filesystem:read",
  ],
): AuthSessionState {
  return {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "app-root-fence",
    },
    permissions,
  };
}

/** Replace the HTTP session source while retaining the real scope checks and hooks. */
export async function mockRuntimeSession(
  importOriginal: ImportOriginal<typeof import("@t3tools/client-runtime/state/session")>,
): Promise<FenceRuntimeSessionModule> {
  const actual = await importOriginal();
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const sessionStateAtom = Atom.family((environmentId: EnvironmentId) => {
    const atom = Atom.make((get) => {
      const read = () => {
        const result = appRootFence.sessionResults.get(environmentId);
        if (result) return result;
        const session = appRootFence.sessions.get(environmentId);
        if (!session) return AsyncResult.initial<AuthSessionState>();
        return AsyncResult.success(session, {
          waiting: appRootFence.sessionsWaiting.has(environmentId),
        });
      };
      const listener = () => get.setSelf(read());
      appRootFence.threadListeners.add(listener);
      get.addFinalizer(() => appRootFence.threadListeners.delete(listener));
      return read();
    }).pipe(Atom.setIdleTTL(0));
    appRootFence.queryAtoms.add(atom);
    return atom;
  });
  return {
    ...actual,
    createEnvironmentSessionAtoms: (
      ...args: Parameters<typeof actual.createEnvironmentSessionAtoms>
    ) => ({ ...actual.createEnvironmentSessionAtoms(...args), sessionStateAtom }),
  };
}

const success = () => Promise.resolve({ _tag: "Success" as const, value: { providers: [] } });

type ThreadRef = { readonly environmentId: string; readonly threadId: string } | null;

/** Where the entity and thread mocks read threads from; `listeners` run when a test changes one. */
export interface FixtureThreadSource {
  readonly shellFor: (ref: ThreadRef) => EnvironmentThreadShell | null;
  /** The thread's detail, or undefined for an empty one. */
  readonly stateFor: (ref: ScopedThreadRef) => EnvironmentThreadState | undefined;
  readonly listeners: Set<() => void>;
}

const fenceShellFor = (ref: ThreadRef) => {
  const thread = ref ? appRootFence.threads.get(ref.threadId) : undefined;
  return thread?.environmentId === ref?.environmentId ? (thread ?? null) : null;
};

const fenceThreadSource: FixtureThreadSource = {
  shellFor: fenceShellFor,
  stateFor: (ref) =>
    fenceShellFor(ref) === null ? undefined : appRootFence.threadStates.get(ref.threadId),
  listeners: appRootFence.threadListeners,
};

export async function mockEntities(
  importOriginal: ImportOriginal<typeof import("../state/entities")>,
  { shellFor: threadFor, listeners }: FixtureThreadSource = fenceThreadSource,
) {
  const { useSyncExternalStore } = await import("react");
  const subscribeThreads = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const useFixtureThread = (ref: ThreadRef) =>
    useSyncExternalStore(subscribeThreads, () => threadFor(ref));
  // Like the real selector: `select` runs once per shell, and an equal result renders nothing.
  const selections = new WeakMap<object, Map<EnvironmentThreadShell | null, unknown>>();
  const useSelectedThread = <A,>(
    ref: ThreadRef,
    select: (shell: EnvironmentThreadShell | null) => A,
  ): A => {
    const readSelection = () => {
      const thread = threadFor(ref);
      const values = selections.get(select) ?? new Map<EnvironmentThreadShell | null, unknown>();
      selections.set(select, values);
      if (!values.has(thread)) values.set(thread, select(thread));
      return values.get(thread) as A;
    };
    return useSyncExternalStore(subscribeThreads, readSelection);
  };
  type Workspace = Pick<EnvironmentThreadShell, "projectId" | "worktreePath">;
  const workspaces = new Map<string, Workspace>();
  const selectWorkspace = (thread: EnvironmentThreadShell | null): Workspace | null => {
    if (thread === null) return null;
    const { projectId, worktreePath } = thread;
    const key = JSON.stringify([projectId, worktreePath]);
    const workspace = workspaces.get(key) ?? { projectId, worktreePath };
    workspaces.set(key, workspace);
    return workspace;
  };
  return {
    ...(await importOriginal()),
    readThreadShell: threadFor,
    useThreadShell: useFixtureThread,
    useQuietThreadShell: useFixtureThread,
    useQuietThreadShellSelector: useSelectedThread,
    useThreadIssueLinks: (ref: ScopedThreadRef) =>
      useFixtureThread(ref)?.issues ?? appRootFence.empty,
    useThreadModelSelection: (ref: ScopedThreadRef | null) =>
      useFixtureThread(ref)?.modelSelection ?? null,
    useThreadWorkspace: (ref: ScopedThreadRef | null) => useSelectedThread(ref, selectWorkspace),
    useThreadRefs: () => appRootFence.empty,
    useVisibleThreadShells: () => appRootFence.empty,
    useQuietThreadShells: () => appRootFence.empty,
    useProjects: () => appRootFence.empty,
    useProject: () => appRootFence.project,
  };
}

/** Unmocked runtime reads wait without opening real environment connections. */
export async function mockConnectionRuntime() {
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  return { connectionAtomRuntime: Atom.runtime(Layer.effectDiscard(Effect.never)) };
}

/** File permissions read the same connected environment as the chat fixture. */
export async function mockPresentation(
  importOriginal: ImportOriginal<typeof import("../state/presentation")>,
  environments: ReadonlyArray<{
    readonly environmentId: string;
    readonly connection: { readonly phase: string };
  }> = appRootFence.environments,
) {
  return {
    ...(await importOriginal()),
    useEnvironmentPresentation: (environmentId: EnvironmentId | null) => ({
      isReady: true,
      presentation:
        environments.find((environment) => environment.environmentId === environmentId) ?? null,
    }),
  };
}

export async function mockEnvironments(
  importOriginal: ImportOriginal<typeof import("../state/environments")>,
  // Read on every render: a test may replace the list.
  environments: () => FenceEnvironments = () => appRootFence.environments,
): Promise<FenceEnvironmentsModule> {
  const { EnvironmentId } = await import("@t3tools/contracts/baseSchemas");
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts/settings");
  for (const environment of environments()) {
    environment.serverConfig.settings = {
      ...DEFAULT_SERVER_SETTINGS,
      ...environment.serverConfig.settings,
    };
  }
  const environmentOf = (environmentId: string | null) =>
    environments().find((entry) => entry.environmentId === environmentId);
  const isConnected = (environmentId: EnvironmentId | null) =>
    environmentOf(environmentId)?.connection.phase === "connected";
  const providersByEnvironment = () =>
    new Map(
      environments().map((environment) => [
        environment.environmentId,
        environment.serverConfig.providers,
      ]),
    );
  return {
    ...(await importOriginal()),
    useEnvironments: () => ({ environments: environments(), isReady: true }),
    useConnectedEnvironmentIds: () =>
      environments()
        .filter((entry) => entry.connection.phase === "connected")
        .map((entry) => EnvironmentId.make(entry.environmentId)),
    useEnvironmentCatalogReady: () => true,
    useEnvironmentConnected: isConnected,
    useEnvironmentConnectedWithConfig: isConnected,
    useEnvironmentLabel: (environmentId: EnvironmentId | null) =>
      environmentOf(environmentId)?.label ?? null,
    useEnvironmentSaved: (environmentId: EnvironmentId | null) =>
      environmentOf(environmentId) !== undefined,
    useEnvironmentProviders: providersByEnvironment,
    useEnvironmentProvidersIgnoringCheckedAt: providersByEnvironment,
    usePrimaryEnvironment: () => null,
  };
}

/** Await this factory so the shell bootstrap read uses the real shell atom identities. */
export async function mockQuery(importOriginal: ImportOriginal<typeof import("../state/query")>) {
  const actual = await importOriginal();
  const { environmentShell } = await import("../state/shell");
  const { EnvironmentId, ProjectId } = await import("@t3tools/contracts/baseSchemas");
  const { ProviderInstanceId } = await import("@t3tools/contracts/providerInstance");
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const { useAtomValue } = await import("@effect/atom-react");
  const emptySession = Atom.make(AsyncResult.initial<AuthSessionState>());
  const Option = await import("effect/Option");
  const shellAtoms = new Map<object, string>(
    appRootFence.environments.map(({ environmentId }) => [
      environmentShell.stateAtom(EnvironmentId.make(environmentId)),
      environmentId,
    ]),
  );
  return {
    ...actual,
    useEnvironmentQuery: (atom?: object | null) => {
      // Session atoms remain real subscriptions so the filesystem-access hook reads its grant.
      const isSession = atom != null && appRootFence.queryAtoms.has(atom);
      const session = useAtomValue(isSession ? (atom as typeof emptySession) : emptySession);
      if (isSession)
        return {
          data: Option.getOrNull(AsyncResult.value(session)),
          dataUpdatedAt: 0,
          error: null,
          failure: null,
          isPending: session.waiting,
          isSuccess: AsyncResult.isSuccess(session),
          refresh: () => undefined,
        };
      const environmentId = atom == null ? undefined : shellAtoms.get(atom);
      const project = appRootFence.project;
      const snapshot = {
        schemaVersion: 1,
        snapshotSequence: 0,
        threads: [...appRootFence.threads.values()]
          .filter((shell) => shell.environmentId === environmentId)
          .map((shell) => shell.source),
        archivedThreads: [],
        projects:
          project.environmentId === environmentId
            ? [
                {
                  ...project,
                  id: ProjectId.make(project.id),
                  defaultModelSelection: {
                    ...project.defaultModelSelection,
                    instanceId: ProviderInstanceId.make(project.defaultModelSelection.instanceId),
                  },
                  updatedAt: project.createdAt,
                },
              ]
            : [],
      } satisfies import("@t3tools/contracts/orchestrationV2").OrchestrationV2ShellSnapshot;
      return {
        // The v2 chat layout waits for the environment shell before mounting ThreadRouteView.
        data:
          environmentId === undefined
            ? null
            : { snapshot: Option.some(snapshot), status: "live", error: Option.none() },
        dataUpdatedAt: 0,
        error: null,
        failure: null,
        isPending: false,
        isSuccess: environmentId !== undefined,
        refresh: () => undefined,
      };
    },
  };
}

export async function mockQueries(
  importOriginal: ImportOriginal<typeof import("../state/queries")>,
): Promise<FenceQueriesModule> {
  return {
    ...(await importOriginal()),
    useThreadSearch: () => ({ matches: [], query: "", isPending: false }),
    useProjectPathSearch: () => ({ entries: [], isPending: false, error: null, truncated: false }),
  };
}

export async function mockThreads(
  importOriginal: ImportOriginal<typeof import("../state/threads")>,
  { stateFor: sourceStateFor, listeners }: FixtureThreadSource = fenceThreadSource,
): Promise<typeof import("../state/threads")> {
  const { createEnvironmentThreadDetailAtoms, EMPTY_ENVIRONMENT_THREAD_STATE } =
    await import("@t3tools/client-runtime/state/threads");
  const { threadKey, parseThreadKey } = await import("@t3tools/client-runtime/state/entities");
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const { useAtomValue } = await import("@effect/atom-react");
  const stateFor = (key: string) =>
    sourceStateFor(parseThreadKey(key)) ?? EMPTY_ENVIRONMENT_THREAD_STATE;
  const stateAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      let disposed = false;
      const listener = () => {
        if (!disposed) get.setSelf(AsyncResult.success(stateFor(key)));
      };
      listeners.add(listener);
      get.addFinalizer(() => {
        disposed = true;
        listeners.delete(listener);
      });
      if (!appRootFence.threadDetailsLoadLate) return AsyncResult.success(stateFor(key));
      queueMicrotask(listener);
      return AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE);
    }).pipe(Atom.setIdleTTL(0)),
  );
  const emptyAtom = Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE));
  const scopedStateAtom = (environmentId: EnvironmentId, threadId: ThreadId) =>
    stateAtom(threadKey({ environmentId, threadId }));
  return {
    ...(await importOriginal()),
    // Keep the real entity hooks and all v2 detail derivations. Only their source is a fixture.
    environmentThreadDetails: createEnvironmentThreadDetailAtoms(scopedStateAtom),
    useEnvironmentThread: (environmentId: EnvironmentId | null, threadId: ThreadId | null) => {
      const result = useAtomValue(
        environmentId !== null && threadId !== null
          ? scopedStateAtom(environmentId, threadId)
          : emptyAtom,
      );
      return AsyncResult.isSuccess(result) ? result.value : EMPTY_ENVIRONMENT_THREAD_STATE;
    },
  };
}

export function mockAtomCommand() {
  return { useAtomCommand: () => success };
}

export function mockAtomQueryRunner() {
  return { useAtomQueryRunner: () => success };
}

/** The chords the app ships, as a keybindings file with no user rules resolves them. */
export async function mockServer(importOriginal: ImportOriginal<typeof import("../state/server")>) {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_RESOLVED_KEYBINDINGS } = await import("@t3tools/shared/keybindings");
  return {
    ...(await importOriginal()),
    primaryServerKeybindingsAtom: Atom.make(() => DEFAULT_RESOLVED_KEYBINDINGS),
  };
}

export async function mockSettings(
  importOriginal: ImportOriginal<typeof import("../hooks/useSettings")>,
) {
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts/settings");
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
  const clientSettings = () => ({
    ...DEFAULT_CLIENT_SETTINGS,
    vimMode: appRootFence.vimMode,
    ...appRootFence.clientSettings,
  });
  return {
    ...(await importOriginal()),
    useEnvironmentSettings: () => ({ ...clientSettings(), ...DEFAULT_SERVER_SETTINGS }),
    useClientSettings: (select?: (value: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
      select ? select(clientSettings()) : clientSettings(),
    useClientSettingsHydrated: () => true,
    useLegacySidebarEnabled: () => false,
  };
}

export async function mockHandleNewThread() {
  const { scopeThreadRef } = await import("@t3tools/client-runtime/environment");
  const { EnvironmentId, ThreadId } = await import("@t3tools/contracts/baseSchemas");
  return {
    createNewThreadHandler: () => success,
    readLastUsedProjectKey: () => null,
    resolveDefaultProjectRef: () => null,
    useNewThreadHandler: () => success,
    useHandleNewThread: () => ({
      activeDraftThread: null,
      activeThread: appRootFence.threads.get(appRootFence.openThreadId) ?? null,
      defaultProjectRef: null,
      handleNewThread: success,
      routeDraftId: null,
      routeThreadRef: scopeThreadRef(
        EnvironmentId.make(FENCE_ENVIRONMENT_ID),
        ThreadId.make(appRootFence.openThreadId),
      ),
    }),
  };
}

export function mockThreadActions() {
  return {
    canTurnThreadIntoProject: () => false,
    useMarkThreadVisited: () => success,
    useThreadActions: () => ({
      settleThread: success,
      pinThread: success,
      confirmAndUnpinThread: success,
    }),
  };
}

/**
 * The sidebar's thread list, reduced to the open thread's row: the element
 * pane focus enters the sidebar through.
 */
export function mockSidebar() {
  return {
    default: () => (
      <ul>
        <li data-thread-item="" data-thread-key="app-root-fence-row">
          <div role="button" tabIndex={0} data-testid="sidebar-thread-row">
            App root fence
          </div>
        </li>
      </ul>
    ),
  };
}

/** A module whose one export, `name`, renders nothing. */
export function mockRendersNothing(name: string) {
  return { [name]: () => null };
}

/**
 * The file manager layer: its focusable root while the store says open. No
 * focus of its own on mount, so only the palette's close can hand it the
 * keyboard.
 */
export async function mockFileManagerLayer() {
  const { useFileManagerStore } =
    await import("../components/files/mesuraFileManager/fileManagerStore");
  const { FILE_MANAGER_ROOT_ATTRIBUTE } =
    await import("../components/files/mesuraFileManager/isFileManagerOpen");
  return {
    MesuraFileManagerLayer: () => {
      const open = useFileManagerStore((state) => state.open);
      return open ? (
        <div {...{ [FILE_MANAGER_ROOT_ATTRIBUTE]: "" }} tabIndex={-1} data-testid="file-manager" />
      ) : null;
    },
  };
}

/** happy-dom has no CSS Custom Highlight API: record what would be painted. */
export function mockHighlights() {
  return {
    paintHighlight: (name: string, ranges: readonly Range[]) => {
      appRootFence.highlights.set(
        name,
        ranges.map((range) => range.cloneRange()),
      );
    },
  };
}

/**
 * happy-dom has no layout. Routing and timeline projection stay real; only
 * the virtual list's measurement is replaced, by a scroller styled to scroll
 * as the real list's is. Its box is the fence's to stub.
 */
export function mockLegendList() {
  return {
    useSyncLayout: () => () => {},
    LegendList: <Item,>({
      data,
      renderItem,
      keyExtractor,
      ListHeaderComponent,
      ListFooterComponent,
    }: {
      data: ReadonlyArray<Item>;
      renderItem: (input: { item: Item }) => ReactNode;
      keyExtractor: (item: Item) => string;
      ListHeaderComponent?: ReactNode;
      ListFooterComponent?: ReactNode;
    }) => (
      <div data-testid={FENCE_SCROLLER_TESTID} style={{ overflowY: "auto" }}>
        {ListHeaderComponent}
        {data.map((item) => (
          <div key={keyExtractor(item)}>{renderItem({ item })}</div>
        ))}
        {ListFooterComponent}
      </div>
    ),
  };
}

/** What `createEnvironmentThreadShellAtoms` reads besides the catalog and the snapshot: one connected, live environment. */
export async function connectedShellInputs() {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  // One atom each, as the production families keep one per environment.
  const phaseAtom = Atom.make("connected" as const);
  const shellStateAtom = Atom.make({ status: "live" as const, removedAt: new Map() });
  const threadFamilyAtom = Atom.make(AsyncResult.initial<never>());
  const threadGroupsEnabledAtom = Atom.make(false);
  const hiddenThreadTagsAtom = Atom.make(null);
  return {
    connectionPhaseAtom: () => phaseAtom,
    shellStateAtom: () => shellStateAtom,
    threadFamilyAtom: () => threadFamilyAtom,
    threadGroupsEnabledAtom: () => threadGroupsEnabledAtom,
    hiddenThreadTagsAtom: () => hiddenThreadTagsAtom,
  };
}

/** The shell hooks of `state/entities`, over `shells` instead of the app's own atoms. */
export async function shellEntityHooks(
  shells: ReturnType<
    typeof import("@t3tools/client-runtime/state/threads").createEnvironmentThreadShellAtoms
  >,
) {
  const { Atom } = await import("effect/reactivity");
  const { useAtomValue } = await import("@effect/atom-react");
  const { appAtomRegistry } = await import("../rpc/atomRegistry");
  const { environmentServerConfigsAtom } = await import("../state/server");
  const emptyAtom = Atom.make(null);
  const configuredEnvironmentsAtom = Atom.map(
    environmentServerConfigsAtom,
    (configs) => new Set(configs.keys()),
  );
  const quietShellAtom = (ref: ScopedThreadRef | null) =>
    ref === null ? emptyAtom : shells.quietThreadShellAtom(ref);
  return {
    readVisibleThreadShells: () => appAtomRegistry.get(shells.visibleThreadShellsAtom),
    useDestinationThreadShells: () => useAtomValue(shells.visibleThreadShellsAtom),
    usePaletteThreadShells: () => useAtomValue(shells.visibleThreadShellsAtom),
    useQuietThreadShell: (ref: ScopedThreadRef | null) => useAtomValue(quietShellAtom(ref)),
    useQuietThreadShells: (live = false) =>
      useAtomValue(live ? shells.visibleThreadShellsAtom : shells.quietThreadShellsAtom),
    useQuietThreadShellSelector: <A,>(
      ref: ScopedThreadRef | null,
      select: (shell: EnvironmentThreadShell | null) => A,
    ) => useAtomValue(quietShellAtom(ref), select),
    useServerConfigEnvironmentIds: () => useAtomValue(configuredEnvironmentsAtom),
    useServerConfigs: () => useAtomValue(environmentServerConfigsAtom),
    useThreadIssueLinks: (ref: ScopedThreadRef) =>
      useAtomValue(quietShellAtom(ref))?.issues ?? appRootFence.empty,
    useThreadModelSelection: (ref: ScopedThreadRef | null) =>
      useAtomValue(quietShellAtom(ref))?.modelSelection ?? null,
    useThreadShell: (ref: ScopedThreadRef | null) =>
      useAtomValue(ref === null ? emptyAtom : shells.threadShellAtom(ref)),
    useThreadWorkspace: (ref: ScopedThreadRef | null) =>
      useAtomValue(ref === null ? emptyAtom : shells.threadWorkspaceAtom(ref)),
    useVisibleThreadShells: () => useAtomValue(shells.visibleThreadShellsAtom),
  };
}

/** A reactive sidebar over the AppRoot fence's shells, with real shell atoms and row subscriptions. */
export async function mockSidebarEntities(
  original: ImportOriginal<typeof import("../state/entities")>,
  sidebarLists: {
    readonly threads: ReadonlyArray<EnvironmentThreadShell>;
    readonly projects: ReadonlyArray<unknown>;
    readonly listeners: Set<() => void>;
  },
) {
  const { Atom } = await import("effect/reactivity");
  const { createEnvironmentThreadShellAtoms } =
    await import("@t3tools/client-runtime/state/threads");
  const { PrimaryConnectionTarget } = await import("@t3tools/client-runtime/connection");
  const { EnvironmentId } = await import("@t3tools/contracts/baseSchemas");
  const Option = await import("effect/Option");
  const environmentId = EnvironmentId.make(FENCE_ENVIRONMENT_ID);
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([
      [
        environmentId,
        {
          enabled: true,
          profile: Option.none(),
          target: new PrimaryConnectionTarget({
            environmentId,
            label: "Search fence",
            httpBaseUrl: "https://search-fence.invalid",
            wsBaseUrl: "wss://search-fence.invalid",
          }),
        },
      ],
    ]),
  });
  const snapshotAtom = Atom.family((id: typeof environmentId) =>
    Atom.make((get) => {
      const read =
        (): import("@t3tools/contracts/orchestrationV2").OrchestrationV2ShellSnapshot => ({
          schemaVersion: 1,
          snapshotSequence: 0,
          threads: sidebarLists.threads
            .filter((thread) => thread.environmentId === id)
            .map((thread) => thread.source),
          archivedThreads: [],
          projects: [],
        });
      const listener = () => get.setSelf(read());
      sidebarLists.listeners.add(listener);
      get.addFinalizer(() => sidebarLists.listeners.delete(listener));
      return read();
    }).pipe(Atom.setIdleTTL(0)),
  );
  const shells = createEnvironmentThreadShellAtoms({
    catalogValueAtom,
    snapshotAtom,
    ...(await connectedShellInputs()),
  });
  return {
    ...(await mockEntities(original)),
    ...(await shellEntityHooks(shells)),
    useProjects: () => sidebarLists.projects,
  };
}
