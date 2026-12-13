import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

import { onLeavingPath } from "./historyVisit";

function visit(params: { environmentId: string; threadId: string }, basepath?: string) {
  const root = createRootRoute();
  const routeTree = root.addChildren([
    createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
    createRoute({ getParentRoute: () => root, path: "/settings" }),
    createRoute({ getParentRoute: () => root, path: "/kosmos" }),
  ]);
  const prefix = basepath ?? "";
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [`${prefix}/kosmos?dictate=1`] }),
    ...(basepath === undefined ? {} : { basepath }),
  });
  const thread = router.buildLocation({ to: "/$environmentId/$threadId", params });
  return {
    router,
    path: thread.pathname,
    // What a navigation commits to the history: the encoded address under the base path.
    threadHref: thread.href,
    settingsHref: router.buildLocation({ to: "/settings" }).href,
    launchHref: `${prefix}/kosmos?dictate=true`,
  };
}

describe.each([
  { name: "plain ids", params: { environmentId: "environment", threadId: "mesura-kosmos-1" } },
  { name: "ids that need encoding", params: { environmentId: "env/1", threadId: "hilo ñ 1" } },
  {
    name: "a base path",
    params: { environmentId: "environment", threadId: "mesura-kosmos-1" },
    basepath: "/app",
  },
])("a visit watched with $name", ({ params, basepath }) => {
  it("reports the first move off the path, and nothing after it", () => {
    const { router, path, threadHref, settingsHref } = visit(params, basepath);
    router.history.replace(threadHref);
    const onLeave = vi.fn();
    onLeavingPath(router, path, onLeave);

    router.history.replace(`${threadHref}?panel=diff`);
    expect(onLeave).not.toHaveBeenCalled();

    router.history.push(settingsHref);
    router.history.push(threadHref);
    router.history.push(settingsHref);
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it("waits for the path when the watch starts before the navigation to it", () => {
    const { router, path, threadHref, settingsHref, launchHref } = visit(params, basepath);
    const onLeave = vi.fn();
    onLeavingPath(router, path, onLeave);

    router.history.replace(launchHref);
    expect(onLeave).not.toHaveBeenCalled();

    // A visit that leaves and returns before the caller looks again still counts as left.
    router.history.replace(threadHref);
    router.history.push(settingsHref);
    router.history.push(threadHref);
    expect(onLeave).toHaveBeenCalledTimes(1);
  });
});

it("stays silent once the watch is released", () => {
  const { router, path, threadHref, settingsHref } = visit({
    environmentId: "environment",
    threadId: "mesura-kosmos-1",
  });
  router.history.replace(threadHref);
  const onLeave = vi.fn();
  onLeavingPath(router, path, onLeave)();

  router.history.push(settingsHref);
  expect(onLeave).not.toHaveBeenCalled();
});
