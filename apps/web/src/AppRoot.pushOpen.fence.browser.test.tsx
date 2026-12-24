// Phone push phase 2, criterion 5: a `{ type: "mesura-push-open", url }` message on the page's real
// `navigator.serviceWorker` (what the worker's `notificationclick` posts) navigates to the thread
// route. Only AppRoot chrome that needs the desktop shell or a live server is replaced.
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { act, render as renderBrowser } from "../test/render";
import type { AppRouter } from "./router";
import { useRightPanelStore } from "./rightPanelStore";
import { makeThreadFixture } from "./test-fixtures";
import type { Thread } from "./types";

vi.mock("./browser/ElectronBrowserHost", () => ({ ElectronBrowserHost: () => null }));
vi.mock("./browser/BrowserProfileReporter", () => ({ BrowserProfileReporter: () => null }));
vi.mock("./components/QuitHoldOverlay", () => ({ QuitHoldOverlay: () => null }));
const openSearch = vi.hoisted(() => vi.fn());
vi.mock("./components/searches/agentSearchNotification", async (original) => ({
  ...(await original<typeof import("./components/searches/agentSearchNotification")>()),
  openAgentSearch: openSearch,
}));

/** The threads this client loaded; `load` is the environment answering after a cold start. */
const threads = vi.hoisted(() => {
  const loaded = new Map<string, Thread>();
  const waiting = new Map<string, () => void>();
  return {
    loaded,
    waiting,
    load(thread: Thread) {
      loaded.set(thread.id, thread);
      waiting.get(thread.id)?.();
    },
  };
});
vi.mock("./state/entities", async (original) => ({
  ...(await original<typeof import("./state/entities")>()),
  readThreadShell: (ref: { threadId: string }) => threads.loaded.get(ref.threadId) ?? null,
  waitForThreadShell: (ref: { threadId: string }) =>
    new Promise<boolean>((resolve) => threads.waiting.set(ref.threadId, () => resolve(true))),
}));

const { AppRoot } = await import("./AppRoot");

function createPushOpenRouter(initialPath: string) {
  const root = createRootRoute({ component: () => <Outlet /> });
  const home = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <p>Home</p>,
  });
  const thread = createRoute({
    getParentRoute: () => root,
    path: "/$environmentId/$threadId",
    component: () => <p>Thread route</p>,
  });
  return createRouter({
    routeTree: root.addChildren([home, thread]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    disableGlobalCatchBoundary: true,
  });
}

const environmentId = EnvironmentId.make("push-env");
const parentRef = scopeThreadRef(environmentId, ThreadId.make("push-parent"));
const sideChat = makeThreadFixture({
  environmentId,
  id: ThreadId.make("push-thread"),
  lineage: {
    parentThreadId: parentRef.threadId,
    rootThreadId: parentRef.threadId,
    relationshipToParent: "fork",
    sideChat: true,
  },
});
const openPanelThreads = () =>
  useRightPanelStore
    .getState()
    .byThreadKey["push-env:push-parent"]?.surfaces.flatMap((surface) =>
      surface.kind === "thread" ? [surface.id] : [],
    ) ?? [];

async function mountApp(initialPath = "/") {
  openSearch.mockClear();
  threads.loaded.clear();
  threads.waiting.clear();
  useRightPanelStore.setState({ byThreadKey: {} });
  await using stack = new AsyncDisposableStack();
  const router = createPushOpenRouter(initialPath);
  await router.load();
  const screen = stack.use(
    // AppRoot owns this fixture's memory router.
    await renderBrowser(<AppRoot router={router as unknown as AppRouter} />, { router: false }),
  );
  await expect
    .element(screen.getByText(initialPath === "/" ? "Home" : "Thread route", { exact: true }))
    .toBeInTheDocument();
  const lifetime = stack.move();
  return { router, screen, [Symbol.asyncDispose]: () => lifetime.disposeAsync() };
}

async function postFromWorker(data: unknown) {
  expect(navigator.serviceWorker, "this page needs a ServiceWorkerContainer").toBeDefined();
  await act(async () => {
    navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data }));
  });
}

it("push open spec: a mesura-push-open message from the service worker navigates the app to the thread route", async () => {
  await using app = await mountApp();

  await postFromWorker({ type: "mesura-push-open", url: "/push-env/push-thread" });

  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/push-env/push-thread"));
  await expect.element(app.screen.getByText("Thread route", { exact: true })).toBeInTheDocument();
});

it("push open guard: a service worker message of another type leaves the route alone", async () => {
  await using app = await mountApp();

  await postFromWorker({ type: "something-else", url: "/push-env/push-thread" });
  await postFromWorker("not an object");

  expect(app.router.state.location.pathname).toBe("/");
});

// regression: phase 2 review P1-3 — a worker notification for an agent search opened the thread route.
it("push open regression: a mesura-push-open message for an agent search opens the search popup and stays on the route", async () => {
  await using app = await mountApp();

  await postFromWorker({
    type: "mesura-push-open",
    url: "/push-env/push-search?open=agent-search",
  });

  expect(openSearch).toHaveBeenCalledWith(
    scopeThreadRef(EnvironmentId.make("push-env"), ThreadId.make("push-search")),
  );
  expect(app.router.state.location.pathname).toBe("/");
});

it("push open regression: a window opened at an agent search target opens the search popup", async () => {
  await using _app = await mountApp("/push-env/push-search?open=agent-search");

  expect(openSearch).toHaveBeenCalledWith(
    scopeThreadRef(EnvironmentId.make("push-env"), ThreadId.make("push-search")),
  );
});

it("push open spec: a tapped side chat opens as a tab of its parent in the open window", async () => {
  await using app = await mountApp();
  threads.load(sideChat);

  await postFromWorker({ type: "mesura-push-open", url: "/push-env/push-thread" });

  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/push-env/push-parent"));
  expect(openPanelThreads()).toHaveLength(1);
});

it("push open spec: a side chat that loads after a cold start moves to its parent", async () => {
  await using app = await mountApp("/push-env/push-thread?open=notification");
  expect(app.router.state.location.pathname).toBe("/push-env/push-thread");

  await act(() => threads.load(sideChat));

  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/push-env/push-parent"));
  expect(openPanelThreads()).toHaveLength(1);
  // Back must not return to the side chat's own route.
  expect(app.router.history.length).toBe(1);
});

it("push open guard: a cold start leaves a thread the user opened meanwhile alone", async () => {
  await using app = await mountApp("/push-env/push-thread?open=notification");
  await act(() =>
    app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: "push-env", threadId: "elsewhere" },
    }),
  );

  await act(() => threads.load(sideChat));

  expect(app.router.state.location.pathname).toBe("/push-env/elsewhere");
  expect(openPanelThreads()).toEqual([]);
});

// regression: sync review round 2 P2-1 — a late load replaced the side chat the user reopened by hand.
it("push open regression: a side chat the user left and opened again stays there", async () => {
  await using app = await mountApp("/push-env/push-thread?open=notification");
  for (const threadId of ["elsewhere", "push-thread"]) {
    await act(() =>
      app.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: "push-env", threadId },
      }),
    );
  }

  await act(() => threads.load(sideChat));

  expect(app.router.state.location.pathname).toBe("/push-env/push-thread");
  expect(openPanelThreads()).toEqual([]);
});

// regression: sync review round 3 P2-1 — the pending move outlived the app that owned it.
it("push open regression: a late load does nothing once the app is gone", async () => {
  const app = await mountApp("/push-env/push-thread?open=notification");
  const { router } = app;
  await app[Symbol.asyncDispose]();

  await act(() => threads.load(sideChat));

  expect(router.state.location.pathname).toBe("/push-env/push-thread");
  expect(openPanelThreads()).toEqual([]);
});

it("push open guard: a side chat the user opened at its own address stays there", async () => {
  await using app = await mountApp("/push-env/push-thread");

  await act(() => threads.load(sideChat));

  expect(app.router.state.location.pathname).toBe("/push-env/push-thread");
  expect(openPanelThreads()).toEqual([]);
});
