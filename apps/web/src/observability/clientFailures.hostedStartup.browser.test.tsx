// Entry point: the app router's root route `beforeLoad`, in the hosted static shell.
import { createMemoryHistory } from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";

import { GUEST_PAGE_PATH } from "~/guestPage";
import { getRouter } from "~/router";

const watcher = vi.hoisted(() => ({ start: vi.fn(() => () => {}) }));

vi.mock("./connectionFailureWatcher", async (original) => ({
  ...(await original<typeof import("./connectionFailureWatcher")>()),
  startConnectionFailureWatcher: watcher.start,
}));

vi.mock("../hostedPairing", async (original) => ({
  ...(await original<typeof import("../hostedPairing")>()),
  isHostedStaticApp: () => true,
}));

it("client failure reporting starts its watcher in the hosted shell and not on the guest page", async () => {
  await getRouter(createMemoryHistory({ initialEntries: [GUEST_PAGE_PATH] })).load();
  expect(watcher.start).not.toHaveBeenCalled();

  await getRouter(createMemoryHistory({ initialEntries: ["/settings"] })).load();
  expect(watcher.start).toHaveBeenCalledTimes(1);
});
