import { createMemoryHistory } from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";

import { onLeavingPath } from "./historyVisit";

const THREAD = "/environment/thread";

it("reports the first move off the path, and nothing after it", () => {
  const history = createMemoryHistory({ initialEntries: [THREAD] });
  const onLeave = vi.fn();
  onLeavingPath(history, THREAD, onLeave);

  history.replace(`${THREAD}?panel=diff`);
  expect(onLeave).not.toHaveBeenCalled();

  history.push("/settings");
  history.push(THREAD);
  history.push("/settings");
  expect(onLeave).toHaveBeenCalledTimes(1);
});

it("waits for the path when the watch starts before the navigation to it", () => {
  const history = createMemoryHistory({ initialEntries: ["/kosmos?dictate=1"] });
  const onLeave = vi.fn();
  onLeavingPath(history, THREAD, onLeave);

  history.replace("/kosmos?dictate=true");
  expect(onLeave).not.toHaveBeenCalled();

  // A visit that leaves and returns before the caller looks again still counts as left.
  history.replace(THREAD);
  history.push("/settings");
  history.push(THREAD);
  expect(onLeave).toHaveBeenCalledTimes(1);
});

it("stays silent once the watch is released", () => {
  const history = createMemoryHistory({ initialEntries: [THREAD] });
  const onLeave = vi.fn();
  onLeavingPath(history, THREAD, onLeave)();

  history.push("/settings");
  expect(onLeave).not.toHaveBeenCalled();
});
