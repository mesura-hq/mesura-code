import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import * as primaryAuth from "~/environments/primary/auth";
import { useSearchQueryHistoryStore } from "~/searchQueryHistoryStore";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("~/components/ThreadRouteView", () => ({ ThreadRouteView: () => null }));

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const first = threadWithHistory("search-first", 1);
const second = threadWithHistory("search-second", 1);
const storageKey = "t3code:thread-search-history:v1";

// Mounts the whole app on the second thread with `history` as the saved recent searches.
// Each test mounts its own app: one long flow overran the per-test timeout on slow CI runners.
async function openSearchApp(
  history: ReadonlyArray<string> = [],
  extraThreads: readonly FakeThread[] = [],
) {
  await using stack = new AsyncDisposableStack();
  const searchHistory = useSearchQueryHistoryStore.getState();
  searchHistory.clear();
  for (const query of history) searchHistory.remember(query);
  stack.use(installFakeEnvironment([first, second, ...extraThreads]));
  stack.use(
    vi
      .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
      .mockResolvedValue({ status: "authenticated" }),
  );
  await page.viewport(1400, 900);
  const screen = stack.use(await openApp(`/${ENVIRONMENT_ID}/${second.id}`));
  await vi.waitFor(() => {
    expect(screen.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  return {
    app: stack.move(),
    router: screen.router,
    search: screen.getByRole("combobox", { name: "Search threads" }),
    results: screen.getByRole("listbox", { name: "Thread search results" }),
    openRecent: screen.getByRole("button", { name: "Recent searches" }),
    recent: screen.getByRole("listbox", { name: "Recent searches" }),
    clearHistory: screen.getByRole("button", { name: "Clear search history" }),
    clearSearch: screen.getByRole("button", { name: "Clear thread search" }),
  };
}

it("keeps subthreads reachable when idle Kosmos Agent has a shortcut", async () => {
  const kosmos = threadWithHistory("mesura-kosmos-parent", 0);
  const idleKosmos = threadWithHistory("mesura-kosmos-idle", 0);
  // The retired General assistant's thread is an ordinary row now.
  const general = threadWithHistory("mesura-general-idle", 0);
  const child = threadWithHistory("nested-discussion", 1);
  const { app, router } = await openSearchApp(
    [],
    [kosmos, idleKosmos, general, { ...child, sideChatOf: kosmos.id, subthread: true }],
  );
  await using _app = app;
  await expect.element(page.getByText(first.title, { exact: true })).toBeVisible();
  await expect.element(page.getByText(general.title, { exact: true })).toBeVisible();
  await expect.element(page.getByText(idleKosmos.title, { exact: true })).toHaveLength(0);
  await page.getByRole("button", { name: "Subthreads", exact: true }).click();
  await page.getByRole("button", { name: new RegExp(child.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${child.id}`);
  });
});

// Mesura: opening a result clears the search, unlike upstream, so the
// open thread shows among the others; Recent searches brings the query back.
it.each(["Enter", "pointer"] as const)(
  "clears the search and lists every thread after %s opens a result",
  async (method) => {
    const unrelated = threadWithHistory("other-task", 1);
    const { app, router, search, results, openRecent, recent } = await openSearchApp(
      [],
      [unrelated],
    );
    await using _app = app;
    await userEvent.fill(search, "search-");
    await expect.element(results.getByRole("option")).toHaveLength(2);
    const target = results.getByRole("option", { name: new RegExp(first.title) });
    if (method === "Enter") {
      // Highlight the first thread whichever row it ranks on.
      const rank = results.getByRole("option").elements().indexOf(target.element());
      await userEvent.keyboard("{ArrowDown}".repeat(rank));
      await expect.element(target).toHaveAttribute("aria-selected", "true");
      await userEvent.keyboard("{Enter}");
    } else {
      await target.click();
    }

    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
    });
    await expect.element(search).toHaveValue("");
    await expect.element(results).not.toBeInTheDocument();
    const openRow = page.getByRole("button", { name: new RegExp(first.title) });
    await expect.element(openRow).toHaveAttribute("aria-current", "page");
    for (const other of [second, unrelated]) {
      await expect
        .element(page.getByRole("button", { name: new RegExp(other.title) }))
        .toBeVisible();
    }
    await openRecent.click();
    await expect
      .element(recent.getByRole("option", { name: "search-", exact: true }))
      .toBeVisible();
  },
);

// Mesura: the empty field leads into the thread list, so a button opens the recent searches.
it("reopens and clears recent searches", async () => {
  const { app, search, results, openRecent, recent, clearSearch, clearHistory } =
    await openSearchApp(["search-"]);
  await using _app = app;
  await search.click();
  await expect.element(recent).not.toBeInTheDocument();
  await openRecent.click();
  await expect.element(search).toHaveFocus();
  const saved = recent.getByRole("option", { name: "search-", exact: true });
  await expect.element(saved).toBeVisible();
  await userEvent.fill(search, "no matching thread");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(recent).not.toBeInTheDocument();
  await openRecent.click();
  await expect.element(recent.getByRole("option", { name: "no matching thread" })).toBeVisible();
  await saved.click();
  await expect.element(search).toHaveValue("search-");
  await expect.element(search).toHaveFocus();
  await expect.element(results.getByRole("option")).toHaveLength(2);
  await clearSearch.click();
  await openRecent.click();
  await expect.element(saved).toHaveLength(1);
  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(search).toHaveValue("search-");
  await userEvent.keyboard("{Escape}");
  await openRecent.click();
  await expect.element(recent).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(recent).not.toBeInTheDocument();
  await expect.element(search).toHaveFocus();
  await openRecent.click();
  await clearHistory.click();
  await expect.element(search).toHaveFocus();
  await expect.element(search).toHaveValue("");
  await expect.element(recent).not.toBeInTheDocument();
});

it("shares recent searches across tabs and keeps them for the session when storage is full", async () => {
  const { app, router, search, results, openRecent, recent, clearHistory } = await openSearchApp();
  await using _app = app;
  localStorage.setItem(
    storageKey,
    JSON.stringify({ state: { queries: ["other tab"] }, version: 0 }),
  );
  await userEvent.fill(search, "current tab");
  await userEvent.keyboard("{Escape}");
  await openRecent.click();
  await expect.element(recent.getByRole("option", { name: "other tab" })).toBeVisible();
  localStorage.removeItem(storageKey);
  window.dispatchEvent(new StorageEvent("storage", { key: storageKey, storageArea: localStorage }));
  await expect.element(recent).not.toBeInTheDocument();

  const setItem = Storage.prototype.setItem;
  using _quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key === storageKey) throw new DOMException("Storage is full", "QuotaExceededError");
    setItem.call(this, key, value);
  });
  await userEvent.fill(search, "search-");
  await results.getByRole("option", { name: new RegExp(first.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  });
  await userEvent.fill(search, "session only");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await openRecent.click();
  await expect.element(recent.getByRole("option", { name: "search-" })).toBeVisible();
  await expect.element(recent.getByRole("option", { name: "session only" })).toBeVisible();
  await clearHistory.click();
  await expect.element(recent).not.toBeInTheDocument();
});

it("widens the header icon buttons' touch targets without covering each other", async () => {
  const touch = async (enabled: boolean) => {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
  };
  await touch(true);
  await using _touch = { [Symbol.asyncDispose]: () => touch(false) };
  const { app } = await openSearchApp();
  await using _app = app;
  const projectsLocator = page.getByRole("combobox", { name: "Projects" });
  await expect.element(projectsLocator).toBeVisible();
  const projects = projectsLocator.element();
  const newThread = page.getByRole("button", { name: "New thread" }).element();
  const hit = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("button");
  const box = newThread.getBoundingClientRect();
  expect(hit(box.left + box.width / 2, box.bottom + 8)).toBe(newThread);
  const edge = projects.getBoundingClientRect();
  expect(hit(edge.right - 2, edge.top + edge.height / 2)).toBe(projects);
});
