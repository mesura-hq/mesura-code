import { DEFAULT_THEMES, preloadHighlighter } from "@pierre/diffs";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProjectReadFileError, type ProjectReadFileResult } from "@t3tools/contracts/project";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as monaco from "monaco-editor";
import { StrictMode, type ReactNode, useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import appCss from "~/index.css?inline";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { focusTarget } from "~/lib/focusTargets";
import { enterPanel } from "~/lib/panelSurfaceFocus";
import { isMacPlatform } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";

const state = vi.hoisted(() => ({
  file: null as ProjectReadFileResult | null,
  readError: null as ProjectReadFileError | null,
  fileRefresh: vi.fn(),
  optimistic: null as ProjectReadFileResult | null,
  optimisticListeners: new Set<() => void>(),
  changedOnDisk: false,
  writeFile: vi.fn(),
  assetUrl: { _tag: "Loading" } as import("~/assets/assetUrls").AssetUrlState,
  assetUpdates: new EventTarget(),
  waitingForRefresh: false,
  assetUrlForRevision: null as
    | ((revision: string | null | undefined) => import("~/assets/assetUrls").AssetUrlState)
    | null,
  assetResources: [] as Array<import("@t3tools/contracts/assets").AssetResource>,
  mintUrl: vi.fn<() => Promise<string | null>>(),
  browserAssetMints: 0,
  openedBrowserUrls: [] as string[],
  diffWorkersReady: true,
  entries: [] as Array<import("@t3tools/contracts/project").ProjectEntry>,
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    runAtomCommand: ((...args: Parameters<typeof actual.runAtomCommand>) =>
      args[1].label === "environment-data:projects:write-file"
        ? state.writeFile(args[2])
        : actual.runAtomCommand(...args)) as typeof actual.runAtomCommand,
  };
});
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("~/hooks/useSettings"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useClientSettings: ((select) =>
      actual.useClientSettings((settings) => {
        const plainEditing = { ...settings, modalEditing: false };
        return select ? select(plainEditing) : plainEditing;
      })) as typeof actual.useClientSettings,
  };
});
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => noConfig) as never },
  };
});
vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" }) as never,
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("~/hooks/useTheme"), async (original) => ({
  ...(await original()),
  useTheme: () => ({ resolvedTheme: "dark" }) as never,
  useRenderedAppearance: () => "dark",
}));
vi.mock(import("~/hooks/useWorkspaceMutationRefresh"), () => ({
  useWorkspaceMutationRefresh: vi.fn(),
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: () => state.mintUrl,
  useAssetUrlState: (
    _environmentId: unknown,
    resource: import("@t3tools/contracts/assets").AssetResource | null,
    revision?: string | null,
  ) => {
    // A completed mint wakes the actual asset hook independently of the parent panel.
    useSyncExternalStore(
      (notify) => {
        state.assetUpdates.addEventListener("change", notify);
        return () => state.assetUpdates.removeEventListener("change", notify);
      },
      () => state.waitingForRefresh,
    );
    if (resource) state.assetResources.push(resource);
    return state.assetUrlForRevision ? state.assetUrlForRevision(revision) : state.assetUrl;
  },
}));
vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  usePreviewAvailable: () => true,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://environment.test",
}));
vi.mock(import("~/state/assets"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  // Like the real query family, a minted URL stays cached until the atom is refreshed.
  const createUrl = Atom.family((_key: string) =>
    Atom.make(
      Effect.sync(() => ({
        relativeUrl: `/api/assets/mint-${++state.browserAssetMints}/page.html`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      })),
    ).pipe(Atom.keepAlive),
  );
  return {
    ...actual,
    assetEnvironment: {
      ...actual.assetEnvironment,
      createUrl: ((target: { input: { resource: { path: string } } }) =>
        createUrl(target.input.resource.path)) as never,
    },
  };
});
vi.mock(import("~/browser/openFileInPreview"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    openFileInPreview: (async (input: Parameters<typeof actual.openFileInPreview>[0]) => {
      const result = await input.createAssetUrl({
        environmentId: input.threadRef.environmentId,
        input: {
          resource: {
            _tag: "workspace-file",
            threadId: input.threadRef.threadId,
            path: input.filePath,
          },
        },
      });
      if (result._tag === "Success") state.openedBrowserUrls.push(result.value.relativeUrl);
      return AsyncResult.success(undefined);
    }) as never,
  };
});
// The Word engine compiles a large WebAssembly bundle; these tests only need the URL it loads.
vi.mock(import("./OfficeFilePreview"), () => ({
  OfficeFilePreview: ({ src }: { src: string }) => <div data-testid="office-preview">{src}</div>,
}));
vi.mock(import("./FileBreadcrumbs"), () => ({ FileBreadcrumbs: () => <></> }));
vi.mock(import("../DiffWorkerPoolProvider"), () => ({
  // Like the real provider, a pool that is still starting unmounts the viewer it wraps.
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => (
    <>{state.diffWorkersReady ? children : null}</>
  ),
}));
vi.mock(import("./projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectEntriesQuery: () => ({
    data: {
      entries: state.entries,
      truncated: false,
    },
    error: null,
    isPending: false,
    refresh: vi.fn(),
  }),
  useProjectFileQuery: () => {
    // Like the real query, an unsaved edit re-renders the panel and wins over the read.
    const optimistic = useSyncExternalStore(
      (listener) => {
        state.optimisticListeners.add(listener);
        return () => state.optimisticListeners.delete(listener);
      },
      () => state.optimistic,
    );
    return {
      data: optimistic ?? state.file,
      unsaved: optimistic !== null,
      error: null,
      isPending: false,
      readError: state.readError,
      isNotFile: false,
      isFile: true,
      changedOnDisk: state.changedOnDisk,
      isOverwriting: false,
      refresh: state.fileRefresh,
    };
  },
  getOptimisticProjectFileQueryData: () => state.optimistic,
  getUnsavedProjectFile: () =>
    state.optimistic && {
      saved: false,
      data: state.optimistic,
      replaces: [],
      changedOnDisk: false,
    },
  setProjectFileQueryData: (
    _environmentId: EnvironmentId,
    _cwd: string,
    relativePath: string,
    contents: string,
  ) => {
    state.optimistic = { relativePath, contents, truncated: false, byteLength: contents.length };
    for (const listener of state.optimisticListeners) listener();
  },
  confirmProjectFileQueryData: () => true,
}));

import { useComposerDraftStore } from "~/composerDraftStore";
import { shouldTypeToFocusComposer } from "~/components/chat/composerFocusRedirect";
import FilePreviewPanel from "./FilePreviewPanel";
import { flushFileSaveSession } from "./fileSaveSessions";
import { useFileTreeStore } from "./mesuraTree/fileTreeStore";
import { treeShapePersister, treeShapeStorageKey } from "./mesuraTree/treeShapeStorage";

import { ChunkedMarkdown } from "./ChunkedMarkdown";
import { splitMarkdown } from "@t3tools/shared/markdownChunks";

const environmentId = EnvironmentId.make("markdown-preview-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
function setup() {
  const keys = [
    "t3code.fileExplorerOpen",
    "t3code.renderMarkdown",
    treeShapeStorageKey(environmentId, "/workspace"),
  ];
  const previous = keys.map((key) => localStorage.getItem(key));
  const { explorerOpen, pendingFocus } = useFileTreeStore.getState();
  useFileTreeStore.setState({ explorerOpen: false, pendingFocus: false });
  localStorage.setItem(keys[1]!, "true");
  localStorage.removeItem(keys[2]!);
  state.file = null;
  state.readError = null;
  state.fileRefresh.mockReset();
  state.optimistic = null;
  state.changedOnDisk = false;
  state.assetUrl = { _tag: "Loading" };
  state.assetUrlForRevision = null;
  state.waitingForRefresh = false;
  state.assetResources = [];
  state.openedBrowserUrls = [];
  state.diffWorkersReady = true;
  state.entries = [
    { path: "src", kind: "directory" },
    { path: "server.ts", kind: "file" },
  ];
  let mints = 0;
  state.mintUrl.mockReset().mockImplementation(async () => `/assets/report.docx?mint=${++mints}`);
  state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  return {
    [Symbol.dispose]() {
      treeShapePersister.flush();
      useFileTreeStore.setState({ explorerOpen, pendingFocus });
      for (const [index, key] of keys.entries()) {
        const value = previous[index];
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    },
  };
}

function markdownPreview(
  truncated: boolean,
  contents = "- [ ] Keep the rest of this file\n",
  relativePath = "tasks.md",
) {
  state.file = {
    relativePath,
    contents,
    byteLength: truncated ? 1_200_000 : contents.length,
    truncated,
  };
  return filePreview(relativePath);
}

function filePreview(
  relativePath: string,
  workspaceMutationId: string | null = null,
  reveal: { line: number; requestId: number } | null = null,
  thread = threadRef,
  onOpenFile = vi.fn<(relativePath: string) => void>(),
) {
  return (
    <FilePreviewPanel
      environmentId={environmentId}
      cwd="/workspace"
      projectName="Project"
      relativePath={relativePath}
      threadRef={thread}
      composerDraftTarget={thread}
      revealLine={reveal?.line ?? null}
      revealRequestId={reveal?.requestId ?? 0}
      onOpenFile={onOpenFile}
      onNavigateFolder={vi.fn()}
      folderTrail={undefined}
      onPendingChange={vi.fn()}
      selectedFilePending={false}
      workspaceMutationId={workspaceMutationId}
    />
  );
}

function documentPreview(workspaceMutationId: string, fileRevision: string) {
  state.file = null;
  state.assetUrl = {
    _tag: "Success",
    url: "/assets/report.docx",
    expiresAt: Number.MAX_SAFE_INTEGER,
    fileRevision,
  };
  return filePreview("report.docx", workspaceMutationId);
}

function deepActiveElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

it("keeps an external Markdown file read-only until confirmed and forgets consent on navigation", async () => {
  using _settings = setup();
  const panel = (relativePath: string) => {
    state.file = {
      relativePath,
      contents: "draft",
      byteLength: 5,
      truncated: false,
      externalRevision: "version",
    };
    return (
      <>
        <ConfirmDialogHost />
        {filePreview(relativePath)}
      </>
    );
  };
  await using screen = await render(panel("/archive/a.md"));
  const editor = () =>
    monaco.editor.getEditors().find((item) => screen.container.contains(item.getDomNode()));
  const click = (name: string) => userEvent.click(page.getByRole("button", { name, exact: true }));
  expect(editor()).toBeUndefined();
  await click("Edit this file");
  await expect.element(page.getByRole("button", { name: "Cancel", exact: true })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(editor()).toBeUndefined();
  await click("Edit this file");
  await expect.element(page.getByRole("button", { name: "Cancel", exact: true })).toHaveFocus();
  await userEvent.keyboard("{Tab}{Enter}");
  await vi.waitFor(() => expect(editor()?.getModel()?.getValue()).toBe("draft"));
  await screen.rerender(panel("/archive/b.md"));
  expect(editor()).toBeUndefined();
  await screen.rerender(panel("/archive/a.md"));
  expect(editor()).toBeUndefined();
  expect(state.writeFile).not.toHaveBeenCalled();
});

describe("source file focus", () => {
  it("hands panel focus to the file's editor, which owns mod+f", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const panel = () => (
      <div
        {...workspaceAreaProps("panel", 1, "Workspace panel")}
        data-preview-panel-mode="file"
        style={{ width: 900, height: 400 }}
      >
        <div data-right-panel-tabbar>
          <div data-active-tab="true">
            <button type="button">server.ts</button>
          </div>
        </div>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>
    );
    await using screen = await render(panel());
    const editor = () =>
      monaco.editor.getEditors().find((editor) => screen.container.contains(editor.getDomNode()));
    const editorHasFocus = () => expect(editor()?.hasTextFocus()).toBe(true);
    expect(enterPanel()).toBe(true);
    await expect
      .element(screen.getByRole("button", { name: "server.ts", exact: true }))
      .toHaveFocus();
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await screen.rerender(panel());
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("x");
    await vi.waitFor(() => expect(editor()?.getModel()?.getValue()).toBe("xconst server = 1;\n"));

    (deepActiveElement() as HTMLElement).blur();
    expect(enterPanel()).toBe(true);
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    const search = screen.getByRole("textbox", { name: "Find", exact: true });
    await expect.element(search).toHaveFocus();
    await userEvent.keyboard("server");
    await expect.element(search).toHaveValue("server");
    expect(editor()?.getModel()?.getValue()).toBe("xconst server = 1;\n");
    await act(() =>
      flushFileSaveSession({ environmentId, cwd: "/workspace", relativePath: "server.ts" }),
    );
  });

  it("opens and reveals a file in a project folder named ~, not one in the home folder", async () => {
    using _settings = setup();
    useFileTreeStore.getState().setExplorerOpen(true);
    using _style = withAppCss();
    state.entries = [
      { path: "~", kind: "directory" },
      { path: "~/example.txt", kind: "file" },
      { path: "server.ts", kind: "file" },
    ];
    const onOpenFile = vi.fn<(relativePath: string) => void>();
    const panel = (relativePath: string, requestId: number) => {
      state.file = { relativePath, contents: "text\n", byteLength: 5, truncated: false };
      return (
        <div style={{ width: 900, height: 600, display: "flex" }}>
          {filePreview(relativePath, null, { line: 1, requestId }, threadRef, onOpenFile)}
        </div>
      );
    };
    await using screen = await render(panel("server.ts", 1));
    const row = screen.getByRole("treeitem", { name: "example.txt" });
    await expect.element(row).toHaveAttribute("aria-selected", "false");

    // Another entry point opened the file, so the tree has to find its row.
    await screen.rerender(panel("./~/example.txt", 2));
    await expect.element(row).toHaveAttribute("aria-selected", "true");

    await userEvent.click(row);
    await userEvent.keyboard("{Enter}");
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("./~/example.txt");
  });

  it("selects file rows with a click and opens files with Enter while folders keep tree focus", async () => {
    using _settings = setup();
    useFileTreeStore.getState().setExplorerOpen(true);
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    const onOpenFile = vi.fn<(relativePath: string) => void>();
    await using screen = await render(
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")} style={{ width: 900 }}>
        <div data-right-panel-surface-content>
          {filePreview("server.ts", null, null, threadRef, onOpenFile)}
        </div>
      </div>,
    );
    // The explorer measures its parent row; a wrapper without a box would cap it at the minimum.
    await expect
      .element(screen.getByRole("separator", { name: "Resize file explorer" }))
      .toHaveAttribute("aria-valuemax", "560");
    const folderRow = screen.getByRole("treeitem", { name: "src" });
    const fileRow = screen.getByRole("treeitem", { name: "server.ts" });
    const tree = screen.getByRole("tree", { name: "File tree", exact: true });

    await userEvent.click(folderRow);
    await expect.element(tree).toHaveFocus();
    const expanded = folderRow.element().getAttribute("aria-expanded");
    await userEvent.keyboard("{Enter}");
    await expect.element(folderRow).toHaveAttribute("aria-expanded", String(expanded !== "true"));
    await expect.element(tree).toHaveFocus();
    expect(onOpenFile).not.toHaveBeenCalled();

    await userEvent.click(fileRow);
    await expect.element(fileRow).toHaveAttribute("aria-selected", "true");
    await expect.element(tree).toHaveFocus();
    expect(onOpenFile).not.toHaveBeenCalled();

    await userEvent.keyboard("{Enter}");
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("server.ts");
  });

  // Mesura: Monaco owns editable files and needs no hidden focus proxy, so the upstream trap
  // cannot occur; what remains is that a read-only file never reaches the editor.
  it("shows a read-only workspace file in the read-only viewer, not the editor", async () => {
    using _settings = setup();
    using _style = withAppCss();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
      readOnly: true,
    };
    await using screen = await render(
      <div style={{ width: 900, height: 400, display: "flex", flexDirection: "column" }}>
        {filePreview("server.ts")}
      </div>,
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector(".file-preview-virtualizer")).not.toBeNull(),
    );
    expect(
      monaco.editor.getEditors().some((editor) => screen.container.contains(editor.getDomNode())),
    ).toBe(false);
  });
});

describe("source file scroll", () => {
  it("returns a file tab to where it was scrolled after another file was shown", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const sourceFile = (relativePath: string, lines: number) => {
      const contents = Array.from({ length: lines }, (_, i) => `const line${i} = ${i};`).join("\n");
      // Mesura: an editable file opens in Monaco, so a read-only file drives the code view here.
      state.file = {
        relativePath,
        contents,
        byteLength: contents.length,
        truncated: false,
        readOnly: true,
      };
      // The app mounts under StrictMode, whose remount must not wipe the saved offset.
      return (
        <StrictMode>
          <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
            {filePreview(relativePath)}
          </div>
        </StrictMode>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(sourceFile("a.ts", 2000));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
    scroller()!.scrollTop = 4200;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));

    await screen.rerender(sourceFile("b.ts", 1500));
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(0));
    await screen.rerender(sourceFile("a.ts", 2000));

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
  });

  it("returns a file to where it was scrolled in each thread after the panel remounts", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const contents = Array.from({ length: 2000 }, (_, i) => `const line${i} = ${i};`).join("\n");
    // Mesura: an editable file opens in Monaco, so a read-only file drives the code view here.
    state.file = {
      relativePath: "a.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
      readOnly: true,
    };
    const otherThread = { environmentId, threadId: ThreadId.make("other-thread") };
    const panel = (thread: typeof threadRef) => (
      <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
        {filePreview("a.ts", null, null, thread)}
      </div>
    );
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
    const scrollTo = async (top: number) => {
      await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
      scroller()!.scrollTop = top;
      await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(top));
    };

    for (const [thread, top] of [
      [threadRef, 4200],
      [otherThread, 1000],
    ] as const) {
      await using _screen = await render(panel(thread));
      await scrollTo(top);
    }
    for (const [thread, top] of [
      [threadRef, 4200],
      [otherThread, 1000],
    ] as const) {
      await using _screen = await render(panel(thread));
      await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(top));
    }
  });

  it.each([
    // Mesura: an editable file opens in Monaco, so the workspace case is a read-only file.
    ["a read-only workspace file", "a.ts"],
    ["a read-only host file", "/outside/a.ts"],
  ])(
    "keeps each thread's offset in %s when the panel stays mounted across threads",
    async (_, path) => {
      using _settings = setup();
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      using _style = { [Symbol.dispose]: () => style.remove() };
      await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
      const contents = Array.from({ length: 2000 }, (_, i) => `const line${i} = ${i};`).join("\n");
      state.file = {
        relativePath: path,
        contents,
        byteLength: contents.length,
        truncated: false,
        readOnly: true,
      };
      const first = { environmentId, threadId: ThreadId.make(`mounted-first:${path}`) };
      const second = { environmentId, threadId: ThreadId.make(`mounted-second:${path}`) };
      const panel = (thread: typeof threadRef) => (
        <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
          {filePreview(path, null, null, thread)}
        </div>
      );
      const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
      const scrollTo = async (top: number) => {
        await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
        scroller()!.scrollTop = top;
        await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(top));
      };

      await using screen = await render(panel(first));
      await scrollTo(4200);
      await screen.rerender(panel(second));
      await scrollTo(1000);
      await screen.rerender(panel(first));
      await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
      await screen.rerender(panel(second));
      await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(1000));
    },
  );

  it("centers a linked line in a scrolled read-only file, and again when the viewer is rebuilt", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["text"] });
    // Wrapped lines of differing lengths, so the viewer estimates heights until it measures them.
    const contents = Array.from(
      { length: 140 },
      (_, i) =>
        `Line ${i + 1}. ${"Notes that wrap across the preview. ".repeat(2 + ((i * 7) % 9))}`,
    ).join("\n");
    // A file outside the workspace is read-only, which CodeView renders.
    const hostFile = (reveal: { line: number; requestId: number } | null) => {
      const relativePath = "/outside/notes.txt";
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      return (
        <div style={{ height: 400, width: 500, display: "flex", flexDirection: "column" }}>
          {filePreview(relativePath, null, reveal)}
        </div>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
    const row = (line: number) =>
      document.querySelector("diffs-container")?.shadowRoot?.querySelector(`[data-line="${line}"]`);
    const middle = (element: Element | null | undefined) => {
      const rect = element?.getBoundingClientRect();
      return rect ? (rect.top + rect.bottom) / 2 : Number.NaN;
    };
    const lineIsCentered = () =>
      expect(Math.abs(middle(row(82)) - middle(scroller()))).toBeLessThan(2);

    await using screen = await render(hostFile(null));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(3000));
    scroller()!.scrollTop = 2500;
    // The viewer has moved its window of mounted rows to the new offset.
    await vi.waitFor(() => expect(row(1)).toBeNull());

    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(lineIsCentered);

    // Starting the worker pool unmounts the viewer and mounts a new one.
    state.diffWorkersReady = false;
    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(() => expect(scroller()).toBeNull());
    state.diffWorkersReady = true;
    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(lineIsCentered);
  });

  it("reveals a large file's requested line once the line arrives past the preview", async () => {
    using _settings = setup();
    using _style = withAppCss();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["text"] });
    const lines = (count: number) =>
      Array.from({ length: count }, (_, i) => `large ${i + 1}`).join("\n");
    const download = Promise.withResolvers<Response>();
    const requested = Promise.withResolvers<void>();
    state.file = {
      relativePath: "large.log",
      contents: lines(100),
      byteLength: 2_000_000,
      truncated: true,
    };
    state.assetUrl = {
      _tag: "Success",
      url: "/assets/large.log",
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (new URL(String(input), location.href).pathname !== "/assets/large.log") {
        return realFetch(input, init);
      }
      requested.resolve();
      return download.promise;
    });
    const root = () => document.querySelector("diffs-container")?.shadowRoot;
    const expectRevealed = (line: number) => {
      const target = root()?.querySelector(`[data-line="${line}"]`);
      expect(target?.hasAttribute("data-file-link-reveal")).toBe(true);
      const box = target!.getBoundingClientRect();
      const viewport = document
        .querySelector<HTMLElement>(".file-preview-virtualizer")!
        .getBoundingClientRect();
      expect(box.top).toBeGreaterThanOrEqual(viewport.top);
      expect(box.bottom).toBeLessThanOrEqual(viewport.bottom);
    };

    await using screen = await render(
      sized(filePreview("large.log", null, { line: 100, requestId: 1 })),
    );
    await requested.promise;
    await vi.waitFor(() => expectRevealed(100));

    await screen.rerender(sized(filePreview("large.log", null, { line: 450, requestId: 2 })));
    await vi.waitFor(() => expect(root()?.querySelector("[data-file-link-reveal]")).toBeNull());

    download.resolve(new Response(`${lines(500)}\n`));
    await vi.waitFor(() => expectRevealed(450));
  });

  // Mesura: upstream's drag-selection and wrapped-line find tests drive the Pierre editor, which
  // Monaco replaces for editable files here (`tests/unit/monaco-file-surface-wired.test.ts`).
});

describe("rendered Markdown task saves", () => {
  it("renders the whole file of a truncated read, read-only", async () => {
    using _settings = setup();
    state.assetUrl = {
      _tag: "Success",
      url: "/assets/tasks.md",
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        new URL(String(input), location.href).pathname === "/assets/tasks.md"
          ? Promise.resolve(
              new Response("- [ ] Keep the rest of this file\n\nPast the first megabyte\n"),
            )
          : realFetch(input, init),
      );
    await using screen = await render(markdownPreview(true));
    await expect.element(screen.getByText("Past the first megabyte")).toBeVisible();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.disabled).toBe(true);
    await act(async () => checkbox.click());
    expect(state.optimistic).toBeNull();
    expect(state.writeFile).not.toHaveBeenCalled();
  });

  it("still toggles and saves tasks from a complete read", async () => {
    using _settings = setup();
    await using screen = await render(markdownPreview(false));
    // The virtualized list mounts its pieces after measuring the viewport.
    await expect.element(screen.getByRole("checkbox")).toBeInTheDocument();
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.disabled).toBe(false);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(state.writeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "tasks.md",
        contents: "- [x] Keep the rest of this file\n",
        ifRevisions: [],
      },
    });
  });
});

describe("workspace document previews", () => {
  it("keeps an unchanged document loaded when another workspace change lands", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    await screen.rerender(documentPreview("mutation-2", "revision-1"));

    expect(state.mintUrl, "an unchanged document re-minted its URL").toHaveBeenCalledOnce();
    expect(screen.container.contains(loaded), "an unchanged document was remounted").toBe(true);
  });

  it("loads the new bytes when the document itself changes", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    await screen.rerender(documentPreview("mutation-2", "revision-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });
});

describe("open file in preview browser", () => {
  it("mints a fresh asset URL on every click so the browser cannot reuse cached bytes", async () => {
    using _settings = setup();
    state.file = {
      relativePath: "page.html",
      contents: "<h1>page</h1>",
      byteLength: 13,
      truncated: false,
    };
    await using screen = await render(filePreview("page.html"));
    const button = screen.getByRole("button", { name: "Open file in preview browser" });

    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(1));
    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(2));

    expect(state.openedBrowserUrls[1], "the second click reused the first signed URL").not.toBe(
      state.openedBrowserUrls[0],
    );
  });
});

describe("workspace browser preview refresh", () => {
  it.each([
    {
      label: "reloads a rendered HTML preview on refresh when fileRevision advances",
      relativePath: "page.html",
      workspaceMutationId: null as string | null,
      withFileRevision: true,
    },
  ])("$label", async ({ relativePath, workspaceMutationId, withFileRevision }) => {
    using _settings = setup();
    using _native = vi.spyOn(navigator, "pdfViewerEnabled", "get").mockReturnValue(true);
    useFileTreeStore.getState().setExplorerOpen(true);
    const isPdf = relativePath.endsWith(".pdf");
    const mediaType = isPdf ? "application/pdf" : "text/html";
    const v1Url = `data:${mediaType},v1`;
    const v2Url = `data:${mediaType},v2`;
    if (!isPdf) {
      state.file = {
        relativePath,
        contents: "<h1>v1</h1>",
        byteLength: 11,
        truncated: false,
      };
    }
    const seenRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      seenRevisions.push(revision);
      const refreshed = revision !== workspaceMutationId;
      return {
        _tag: "Success",
        url: refreshed ? v2Url : v1Url,
        expiresAt: Number.MAX_SAFE_INTEGER,
        ...(withFileRevision ? { fileRevision: refreshed ? "rev-2" : "rev-1" } : {}),
      };
    };

    await using screen = await render(filePreview(relativePath, workspaceMutationId));
    const shownIframeSrc = () =>
      screen.container.querySelector('iframe:not([aria-hidden="true"])')?.getAttribute("src");
    await vi.waitFor(() => expect(shownIframeSrc()?.startsWith(v1Url)).toBe(true));

    await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }));

    await vi.waitFor(() => expect(shownIframeSrc()?.startsWith(v2Url)).toBe(true));
    expect(seenRevisions.at(-1)).not.toBe(workspaceMutationId);
    if (isPdf) expect(state.fileRefresh).not.toHaveBeenCalled();
    else expect(state.fileRefresh).toHaveBeenCalledOnce();
  });
});

describe("workspace large file preview refresh", () => {
  it.each([
    {
      label: "reloads a large file preview on refresh when fileRevision advances",
      workspaceMutationId: null as string | null,
      withFileRevision: true,
      assetPath: "/assets/large-refresh-rev.md",
    },
    {
      label: "reloads a large file preview on refresh without a server fileRevision",
      workspaceMutationId: "mutation-1" as string | null,
      withFileRevision: false,
      assetPath: "/assets/large-refresh-legacy.md",
    },
  ])("$label", async ({ workspaceMutationId, withFileRevision, assetPath }) => {
    using _settings = setup();
    useFileTreeStore.getState().setExplorerOpen(true);
    state.file = {
      relativePath: "large.md",
      contents: "Initial preview.\n",
      byteLength: 1_200_000,
      truncated: true,
    };
    state.assetUrlForRevision = (revision) => {
      const refreshed = (revision ?? null) !== workspaceMutationId;
      if (refreshed && state.waitingForRefresh) {
        return {
          _tag: "Success",
          url: `${assetPath}?v=1`,
          expiresAt: Number.MAX_SAFE_INTEGER,
          waiting: true,
          ...(withFileRevision ? { fileRevision: "rev-1" } : {}),
        };
      }
      return {
        _tag: "Success",
        url: refreshed ? `${assetPath}?v=2` : `${assetPath}?v=1`,
        expiresAt: Number.MAX_SAFE_INTEGER,
        ...(withFileRevision ? { fileRevision: refreshed ? "rev-2" : "rev-1" } : {}),
      };
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(String(input), location.href);
      if (url.pathname !== assetPath) return realFetch(input, init);
      const version = url.searchParams.get("v");
      if (version === "1") return Promise.resolve(new Response("Initial large body.\n"));
      if (version === "2") return Promise.resolve(new Response("Updated large body.\n"));
      return Promise.resolve(new Response("", { status: 404 }));
    });

    await using screen = await render(filePreview("large.md", workspaceMutationId));
    await expect.element(screen.getByText("Initial large body.")).toBeVisible();

    state.waitingForRefresh = true;
    await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }));
    await act(() => {
      state.waitingForRefresh = false;
      state.assetUpdates.dispatchEvent(new Event("change"));
    });
    await expect.element(screen.getByText("Updated large body.")).toBeVisible();
  });
});

describe("save file", () => {
  it("offers one Save file, whether the toolbar or the preview provides it", async () => {
    using _settings = setup();
    state.file = { relativePath: "notes.txt", contents: "notes", byteLength: 5, truncated: false };
    await using screen = await render(filePreview("notes.txt"));
    await expect.element(screen.getByRole("button", { name: "Save file" })).toBeVisible();

    await screen.rerender(documentPreview("mutation-1", "revision-1"));
    await expect.element(screen.getByTestId("office-preview")).toBeVisible();
    expect(screen.getByRole("button", { name: "Save file" }).elements()).toHaveLength(1);
  });
});

describe("workspace image previews", () => {
  it("keeps an unchanged image loaded across commands and reloads it on refresh", async () => {
    using _settings = setup();
    useFileTreeStore.getState().setExplorerOpen(true);
    state.assetUrl = {
      _tag: "Success",
      url: "/favicon-16x16.png",
      expiresAt: Number.MAX_SAFE_INTEGER,
      fileRevision: "revision-1",
    };
    const image = () => screen.container.querySelector("img[src^='/favicon-16x16.png']");
    await using screen = await render(filePreview("diagram.png", "mutation-1"));
    await vi.waitFor(() => expect(image()).not.toBeNull(), { timeout: 5_000 });
    const loaded = image();

    await screen.rerender(filePreview("diagram.png", "mutation-2"));
    expect(image(), "an unchanged image was remounted").toBe(loaded);

    await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }));
    await vi.waitFor(() => expect(image()).not.toBe(loaded));
  });

  it("omits the word-wrap toggle on SVG image previews", async () => {
    using _settings = setup();
    const contents = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>';
    state.file = {
      relativePath: "icon.svg",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    state.assetUrl = {
      _tag: "Success",
      url: `data:image/svg+xml,${encodeURIComponent(contents)}`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    await using screen = await render(filePreview("icon.svg"));
    await expect.element(screen.getByRole("img", { name: "icon.svg" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /word wrap/i }))
      .not.toBeInTheDocument();
  });
});

describe("workspace image preview refresh", () => {
  it("reloads an open image when workspace files refresh", async () => {
    using _settings = setup();
    useFileTreeStore.getState().setExplorerOpen(true);
    state.file = null;
    const seenRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      seenRevisions.push(revision);
      return {
        _tag: "Success",
        url: "/assets/diagram.png",
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
    };
    await using screen = await render(filePreview("diagram.png"));
    await vi.waitFor(() => expect(seenRevisions).not.toHaveLength(0));
    const loaded = seenRevisions.at(-1);

    await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }));

    await vi.waitFor(() => {
      expect(seenRevisions.at(-1)).toEqual(expect.any(String));
      expect(seenRevisions.at(-1)).not.toBe(loaded);
    });
  });
});

describe("rendered Markdown select all", () => {
  it("copies the whole chunked file with its own line endings", async () => {
    using _settings = setup();
    const contents = `first\r\r# ${"x\r\r# ".repeat(2_000)}end`;
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "cr.md")}
      </div>,
    );
    const firstChunk = await vi.waitFor(() => {
      const first = document.querySelector("h1");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(firstChunk);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
    );
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.clipboardData?.getData("text/plain");
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toBe(contents);
  });

  it("copies only a word selected inside the preview", async () => {
    using _settings = setup();
    await using screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, "---\ntitle: Internal draft\n---\n\nHello\n", "draft.md")}
      </div>,
    );
    await userEvent.dblClick(screen.getByText("Hello"));
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied?.trim()).toBe("Hello");
  });

  it("copies every section when the native Select All command runs", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const contents = Array.from(
      { length: 500 },
      (_, index) => `## Section ${index}\n\nParagraph ${index}.\n`,
    ).join("\n");
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "long.md")}
      </div>,
    );
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(heading);
    // The context menu's and Edit menu's Select All run this command, not a key event.
    document.execCommand("selectAll");
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      // Unhandled, the browser copies the selection as the page renders it.
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toContain("Section 0");
    expect(copied).toContain("Section 250");
    expect(copied).toContain("Section 499");
  });

  it("keeps a selection's start while it is dragged across offscreen sections", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const contents = Array.from(
      { length: 2000 },
      (_, index) => `## Section ${index}\n\nParagraph ${index}.\n`,
    ).join("\n");
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "dragged.md")}
      </div>,
    );
    const paragraphText = (index: number) =>
      [...document.querySelectorAll("p")].find(
        (paragraph) => paragraph.textContent === `Paragraph ${index}.`,
      )?.firstChild ?? null;
    const start = await vi.waitFor(() => {
      const text = paragraphText(1);
      expect(text).not.toBeNull();
      return text!;
    });
    await userEvent.click(start.parentElement!);
    const selection = document.getSelection()!;
    const selectionChange = () =>
      new Promise((resolve) =>
        document.addEventListener("selectionchange", resolve, { once: true }),
      );
    let changed = selectionChange();
    selection.setBaseAndExtent(start, 5, start, 6);
    await changed;
    const scroller = document.querySelector<HTMLElement>("[data-file-content-focus]")!;
    // A drag that scrolls the list moves the selection's end onto each newly shown row.
    let focus: Node = start;
    let end = paragraphText(1000);
    while (!end) {
      scroller.scrollTop += 3000;
      await vi.waitFor(() => {
        const bottom = scroller.getBoundingClientRect().bottom;
        const shown = [...document.querySelectorAll("p")].findLast(
          (paragraph) =>
            paragraph.textContent?.startsWith("Paragraph") &&
            paragraph.getBoundingClientRect().top < bottom,
        )?.firstChild;
        expect(shown && shown !== focus).toBe(true);
        focus = shown!;
      });
      changed = selectionChange();
      selection.extend(focus, 4);
      await changed;
      end = paragraphText(1000);
    }
    selection.extend(end, 4);
    let copied: string | undefined;
    const read = (event: ClipboardEvent) => {
      copied = event.defaultPrevented
        ? event.clipboardData?.getData("text/plain")
        : document.getSelection()?.toString();
    };
    window.addEventListener("copy", read);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("copy", read) };
    document.execCommand("copy");
    expect(copied).toMatch(/^raph 1\./);
    expect(copied).toContain("Section 600");
    expect(copied).toMatch(/Section 1000\n+Para$/);
  });
});

describe("rendered Markdown keyboard scrolling", () => {
  const longMarkdown = Array.from(
    { length: 200 },
    (_, index) => `## Section ${index + 1}\n\nParagraph ${index + 1}.\n`,
  ).join("\n");
  const scroller = () => {
    const list = document.querySelector<HTMLElement>(".scrollbar-gutter-both");
    expect(list).not.toBeNull();
    return list!;
  };

  it("scrolls with PageDown after clicking the rendered text", async () => {
    using _settings = setup();
    using _style = withAppCss();
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, longMarkdown, "long.md")}
      </div>,
    );
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    expect(scroller().scrollHeight).toBeGreaterThan(scroller().clientHeight);
    await userEvent.click(heading);
    await userEvent.keyboard("{PageDown}");
    await vi.waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
  });

  it("pages with Space and Shift+Space instead of typing into the composer", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const typed: string[] = [];
    const redirect = (event: KeyboardEvent) => {
      if (!shouldTypeToFocusComposer(event)) return;
      event.preventDefault();
      typed.push(event.key);
    };
    await using _screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, longMarkdown, "long.md")}
      </div>,
    );
    window.addEventListener("keydown", redirect, true);
    using _redirect = {
      [Symbol.dispose]: () => window.removeEventListener("keydown", redirect, true),
    };
    const heading = await vi.waitFor(() => {
      const first = document.querySelector("h2");
      expect(first).not.toBeNull();
      return first!;
    });
    await userEvent.click(heading);
    // Space pages with a smooth scroll; a key pressed mid-animation stops short of the edge.
    const scrollEnd = () =>
      new Promise((resolve) => scroller().addEventListener("scrollend", resolve, { once: true }));
    const settled = scrollEnd();
    await userEvent.keyboard(" ");
    await settled;
    expect(typed).toEqual([]);
    const paged = scroller().scrollTop;
    expect(paged).toBeGreaterThan(0);
    await userEvent.keyboard("{Shift>} {/Shift}");
    // The smooth scroll back can end a few pixels short of the top under load.
    await vi.waitFor(() => expect(scroller().scrollTop).toBeLessThan(paged));
    expect(typed).toEqual([]);
  });

  it.each([
    ["focus moves into the panel", enterPanel],
    ["the file tree hands focus to the preview", () => focusTarget("editor")],
  ])("scrolls with PageDown once %s", async (_case, moveFocus) => {
    using _settings = setup();
    using _style = withAppCss();
    await using _screen = await render(
      <div
        {...workspaceAreaProps("panel", 1, "Workspace panel")}
        data-preview-panel-mode="file"
        style={{ height: 600, display: "flex", flexDirection: "column" }}
      >
        <div data-right-panel-surface-content style={{ display: "contents" }}>
          {markdownPreview(false, longMarkdown, "long.md")}
        </div>
      </div>,
    );
    await vi.waitFor(() => {
      expect(document.querySelector("h2")).not.toBeNull();
      expect(scroller().scrollHeight).toBeGreaterThan(scroller().clientHeight);
    });
    expect(moveFocus()).toBe(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(scroller()));
    await userEvent.keyboard("{PageDown}");
    await vi.waitFor(() => expect(scroller().scrollTop).toBeGreaterThan(0));
  });
});

describe("rendered Markdown fragment links", () => {
  it("scrolls to a heading in a piece the list has not mounted yet", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    const sections = Array.from(
      { length: 40 },
      (_, index) => `## Part ${index}\n\n${"Words. ".repeat(80)}`,
    );
    const contents = `[Jump](#bottom-section)\n\n## Setup\n\n${sections.join("\n\n")}\n\n## Bottom Section\n\n<a id="setup">Explicit</a> [Back](#setup-1)\n`;
    await using screen = await render(
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        {markdownPreview(false, contents, "fragment-links.md")}
      </div>,
    );
    const link = screen.getByRole("link", { name: "Jump" });
    await expect.element(link).toBeVisible();
    expect(document.getElementById("user-content-bottom-section")).toBeNull();
    await userEvent.click(link);
    await expect.element(screen.getByRole("heading", { name: "Bottom Section" })).toBeInViewport();
    // The later explicit id="setup" takes the slug, so the earlier heading is setup-1.
    await userEvent.click(screen.getByRole("link", { name: "Back" }));
    await expect.element(screen.getByRole("heading", { name: "Setup" })).toBeInViewport();
  });
});
describe("rendered Markdown relative images", () => {
  it.each([
    ["2026-11-23T14:05/README.md", "/workspace/2026-11-23T14:05/diagram.png"],
    ["/README.md", "/diagram.png"],
  ])("resolves relative images in %s against its folder", async (relativePath, expectedPath) => {
    using _settings = setup();
    await using _screen = await render(
      markdownPreview(false, "![diagram](diagram.png)\n", relativePath),
    );
    await vi.waitFor(() => expect(state.assetResources).not.toHaveLength(0));
    expect(state.assetResources).toContainEqual(
      expect.objectContaining({ _tag: "media-file", path: expectedPath }),
    );
  });
});

describe("rendered Markdown image refresh", () => {
  it("re-mints embedded workspace images when workspace files refresh", async () => {
    using _settings = setup();
    useFileTreeStore.getState().setExplorerOpen(true);
    const seenRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      seenRevisions.push(revision);
      return {
        _tag: "Success",
        url: `data:image/png;base64,${typeof revision === "string" ? "djI=" : "djE="}`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
    };
    await using screen = await render(markdownPreview(false, "![diagram](diagram.png)\n"));
    await vi.waitFor(() => expect(seenRevisions).not.toHaveLength(0));
    const loaded = seenRevisions.at(-1);

    await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }));

    await vi.waitFor(() => {
      expect(seenRevisions.at(-1)).toEqual(expect.any(String));
      expect(seenRevisions.at(-1)).not.toBe(loaded);
    });
  });
});

describe("large rendered Markdown image refresh", () => {
  it("re-mints embedded workspace images when workspace files refresh", async () => {
    using _settings = setup();
    useFileTreeStore.getState().setExplorerOpen(true);
    const imageRevisions: Array<string | null | undefined> = [];
    state.assetUrlForRevision = (revision) => {
      if (!JSON.stringify(state.assetResources.at(-1)).includes("diagram.png")) {
        return {
          _tag: "Success",
          url: "/assets/large-image.md",
          expiresAt: Number.MAX_SAFE_INTEGER,
        };
      }
      imageRevisions.push(revision);
      return {
        _tag: "Success",
        url: `data:image/png;base64,${typeof revision === "string" ? "djI=" : "djE="}`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      };
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        new URL(String(input), location.href).pathname === "/assets/large-image.md"
          ? Promise.resolve(new Response("![diagram](diagram.png)\n\nPast the first megabyte\n"))
          : realFetch(input, init),
      );
    await using screen = await render(markdownPreview(true, "![diagram](diagram.png)\n", "big.md"));
    await expect.element(screen.getByText("Past the first megabyte")).toBeVisible();
    await vi.waitFor(() => expect(imageRevisions).not.toHaveLength(0));
    const loaded = imageRevisions.at(-1);

    await userEvent.click(screen.getByRole("button", { name: "Refresh", exact: true }));
    await expect.element(screen.getByText("Past the first megabyte")).toBeVisible();

    await vi.waitFor(() => {
      expect(imageRevisions.at(-1)).toEqual(expect.any(String));
      expect(imageRevisions.at(-1)).not.toBe(loaded);
    });
  });
});

function withAppCss() {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

function sized(children: ReactNode) {
  return (
    <div style={{ width: 500, height: 400, display: "flex", flexDirection: "column" }}>
      {children}
    </div>
  );
}

describe("rendered Markdown scroll position", () => {
  const sections = Array.from(
    { length: 200 },
    (_, index) => `## Section ${index}\n\nParagraph ${index}.\n`,
  ).join("\n");
  const scroller = () =>
    document.querySelector<HTMLElement>(".scrollbar-gutter-both") ?? expect.unreachable();
  /** The first heading in view and its offset from the top of the viewport. */
  const readingPosition = () => {
    const top = scroller().getBoundingClientRect().top;
    for (const heading of scroller().querySelectorAll("h2")) {
      const offset = Math.round(heading.getBoundingClientRect().top - top);
      if (offset > -100) return { heading: heading.textContent, offset };
    }
    return null;
  };
  const scrollDown = async () => {
    scroller().scrollTop = 3000;
    scroller().dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(readingPosition()?.heading).not.toBe("Section 0"));
    return readingPosition();
  };
  const expectReadingPosition = (saved: ReturnType<typeof readingPosition>) =>
    vi.waitFor(() => {
      const position = readingPosition();
      expect(position?.heading).toBe(saved?.heading);
      expect(Math.abs((position?.offset ?? 0) - (saved?.offset ?? 0))).toBeLessThanOrEqual(2);
    });

  it("restores each file's reading position after the preview remounts", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const preview = (relativePath: string) => sized(markdownPreview(false, sections, relativePath));

    let saved: ReturnType<typeof readingPosition>;
    {
      await using screen = await render(preview("reading-position.md"));
      await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
      saved = await scrollDown();
    }
    {
      await using screen = await render(preview("other.md"));
      await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
      expect(scroller().scrollTop, "another file opens at the top").toBe(0);
    }
    await using _screen = await render(preview("reading-position.md"));
    await expectReadingPosition(saved);
  });

  it("waits for the saved chunk when a reopened file is still streaming in", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const { chunks, definitions } = splitMarkdown(sections, 200);
    const preview = (loaded: number, loading: boolean) =>
      sized(
        <ChunkedMarkdown
          chunks={chunks.slice(0, loaded)}
          definitions={definitions}
          loading={loading}
          cwd="/workspace"
          relativePath="streaming.md"
          threadRef={threadRef}
          workspaceMutationId={null}
        />,
      );
    let saved: ReturnType<typeof readingPosition>;
    {
      await using screen = await render(preview(chunks.length, false));
      await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
      saved = await scrollDown();
    }
    await using screen = await render(preview(3, true));
    expect(document.querySelector(".scrollbar-gutter-both"), "no list before the chunk").toBeNull();
    await screen.rerender(preview(chunks.length, false));
    await expectReadingPosition(saved);
  });
});

// Mesura: Monaco owns editable files and has its own inline comments, so the panel's part of
// upstream's quoting is the read-only viewer's.
describe("source file highlight quoting", () => {
  it("quotes lines highlighted in a read-only file into the composer", async () => {
    using _settings = setup();
    using _style = withAppCss();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const quoteThread = { environmentId, threadId: ThreadId.make("quote-highlight-thread") };
    const contents = "const alpha = 1;\nconst beta = 2;\nconst gamma = 3;\n";
    state.file = {
      relativePath: "src/sample.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
      readOnly: true,
    };
    await using screen = await render(
      <div style={{ height: 500, width: 800, display: "flex", flexDirection: "column" }}>
        {filePreview("src/sample.ts", null, null, quoteThread)}
      </div>,
    );
    const line = (number: number) =>
      screen.container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>(`[data-line="${number}"]`);
    await vi.waitFor(() => expect(line(2)?.textContent).toContain("beta"));

    const pointer = { bubbles: true, button: 0, isPrimary: true };
    screen.container
      .querySelector(".file-preview-virtualizer")!
      .dispatchEvent(new PointerEvent("pointerdown", pointer));
    document.getSelection()!.setBaseAndExtent(line(1)!, 0, line(2)!, line(2)!.childNodes.length);
    document.dispatchEvent(new Event("selectionchange"));
    window.dispatchEvent(new PointerEvent("pointerup", pointer));
    window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));

    await userEvent.click(page.getByRole("button", { name: "Quote selection in composer" }));
    await vi.waitFor(() =>
      expect(
        useComposerDraftStore.getState().getComposerDraft(quoteThread)?.reviewComments,
      ).toMatchObject([
        {
          filePath: "src/sample.ts",
          rangeLabel: "L1 to L2",
          text: "",
          diff: "const alpha = 1;\nconst beta = 2;",
        },
      ]),
    );
  });
});

describe("a file that changed on disk under unsaved edits", () => {
  it("asks which text to keep and drops the edits on request", async () => {
    using _settings = setup();
    const contents = "const mine = 1;\n";
    state.file = {
      relativePath: "server.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    state.changedOnDisk = true;
    await using screen = await render(filePreview("server.ts"));
    await expect.element(screen.getByRole("button", { name: "Save", exact: true })).toBeEnabled();

    await userEvent.click(
      screen.getByRole("button", { name: "Load the file and drop my changes" }),
    );
    expect(state.fileRefresh).toHaveBeenCalled();
    expect(state.writeFile).not.toHaveBeenCalled();
  });
});
