import { createMemoryHistory } from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";

import { onLeavingCurrentPath } from "./historyVisit";

it("reports the first move off the current path, and nothing after it", () => {
  const history = createMemoryHistory({ initialEntries: ["/environment/thread"] });
  const onLeave = vi.fn();
  onLeavingCurrentPath(history, onLeave);

  history.replace("/environment/thread?panel=diff");
  expect(onLeave).not.toHaveBeenCalled();

  history.push("/settings");
  history.push("/environment/thread");
  history.push("/settings");
  expect(onLeave).toHaveBeenCalledTimes(1);
});

it("stays silent once the watch is released", () => {
  const history = createMemoryHistory({ initialEntries: ["/environment/thread"] });
  const onLeave = vi.fn();
  onLeavingCurrentPath(history, onLeave)();

  history.push("/settings");
  expect(onLeave).not.toHaveBeenCalled();
});
