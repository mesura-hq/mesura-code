import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { retargetDraftWorkspace } from "./retargetDraftWorkspace";

const files = vi.hoisted(() => ({ contents: new Map<string, string>() }));

vi.mock("../state/entities", () => ({
  readProject: () => ({ id: "destination", workspaceRoot: "/destination" }),
  readThreadShells: () => [],
}));
vi.mock("../state/environments", () => ({
  readEnvironment: () => undefined,
  readEnvironmentProviders: () => undefined,
  useEnvironment: () => undefined,
}));
vi.mock("../state/olderSettledShelf", () => ({ readUnloadedThreadCount: () => 0 }));
vi.mock("../state/presentation", () => ({ environmentPresentations: {} }));
// Nothing read earlier: every file comes from the query below.
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: { get: () => ({ _tag: "Initial" }) } }));
vi.mock("../components/files/projectFilesQueryState", () => ({
  getProjectFileQueryAtom: (_environmentId: string, _cwd: string, name: string) => ({ name }),
  resolveProjectFileQueryData: (_id: string, _cwd: string, _name: string, data: unknown) => data,
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  executeAtomQuery: async (_registry: unknown, query: { name: string }) => {
    const contents = files.contents.get(query.name);
    return {
      _tag: "Success",
      value: contents === undefined ? null : { contents, truncated: false },
    };
  },
}));

const destination = scopeProjectRef(
  EnvironmentId.make("environment-local"),
  ProjectId.make("destination"),
);
const implicitDraft = { worktreePath: null };

beforeEach(() => {
  files.contents.clear();
});

describe("retargetDraftWorkspace", () => {
  it("takes the destination's .mesura.json checkout over its t3.json default", async () => {
    files.contents.set(".mesura.json", '{"version":1,"defaultThreadEnvMode":"worktree"}');
    files.contents.set("t3.json", '{"defaultThreadEnvMode":"local"}');

    const workspace = await retargetDraftWorkspace(
      implicitDraft,
      destination,
      AbortSignal.timeout(5_000),
    );

    expect(workspace.envMode).toBe("worktree");
  });

  it("keeps a workspace the user chose", async () => {
    files.contents.set(".mesura.json", '{"version":1,"defaultThreadEnvMode":"worktree"}');

    await expect(
      retargetDraftWorkspace(
        { ...implicitDraft, workspaceExplicit: true },
        destination,
        AbortSignal.timeout(5_000),
      ),
    ).resolves.toEqual({});
  });
});
