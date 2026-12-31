import { BoardVersionId, type BoardVersionScene } from "@t3tools/contracts/board";
import { expect, it, vi } from "vite-plus/test";

import type { BoardClient } from "./boardClient";
import { createVersionCache } from "./useBoard";

it("fetches a version again only for marks its copy does not have", async () => {
  const scene: BoardVersionScene = { elements: [], marks: [] };
  const version = vi.fn(async () => scene);
  const read = createVersionCache({ version } as unknown as BoardClient);
  const j1 = BoardVersionId.make("j1");
  await read(j1);
  await read(j1);
  expect(version).toHaveBeenCalledTimes(1);
  await read(j1, 3);
  await read(j1, 3);
  await read(j1);
  expect(version).toHaveBeenCalledTimes(2);
  version.mockRejectedValueOnce(new Error("offline"));
  await expect(read(j1, 4)).rejects.toThrow();
  await expect(read(j1, 4)).resolves.toBe(scene);
});
