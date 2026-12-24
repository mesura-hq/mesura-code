import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../state/entities", () => ({ readProjects: () => [] }));

import { projectIssuesSearch } from "./projectIssuesSearch";

const laptop = EnvironmentId.make("laptop");
const server = EnvironmentId.make("server");
const project = (environmentId: EnvironmentId, id: string) => ({
  environmentId,
  id: ProjectId.make(id),
});

describe("projectIssuesSearch", () => {
  it("lists only the thread's project, keeping the saved filters", () => {
    const saved = {
      who: "assigned",
      status: "closed",
      hideProjects: [[laptop, ProjectId.make("web")]],
      q: "crash",
    } as const;
    const search = projectIssuesSearch(
      saved,
      [project(laptop, "web"), project(laptop, "api"), project(server, "web")],
      scopeProjectRef(laptop, ProjectId.make("web")),
    );
    expect(search).toEqual({
      who: "assigned",
      status: "closed",
      q: "crash",
      hideProjects: [
        [laptop, ProjectId.make("api")],
        [server, ProjectId.make("web")],
      ],
    });
  });

  it("hides nothing when the thread's project is the only one", () => {
    expect(
      projectIssuesSearch(
        { who: "all", status: "open" },
        [project(laptop, "web")],
        scopeProjectRef(laptop, ProjectId.make("web")),
      ).hideProjects,
    ).toBeUndefined();
  });
});
