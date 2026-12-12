import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { type ComponentProps, useImperativeHandle } from "react";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { useExternalFileEdit } from "../files/useExternalFileEdit";
import { MesuraRightPanelSurfaceContent } from "./useMesuraRightPanelContent";

vi.mock("./RightPanelSurfaceContent", () => ({ RightPanelSurfaceContent: () => null }));
vi.mock("../DiffPanel", () => ({ default: () => <p>Changes</p> }));
vi.mock("../files/FilePreviewPanel", () => ({ default: TestEditor }));

const input = vi.fn<() => Promise<void>>();
function TestEditor({ relativePath }: { relativePath: string | null }) {
  const edit = useExternalFileEdit("project", relativePath);
  const { control } = edit;
  useImperativeHandle(
    control,
    () => ({
      focus: () => {},
      hasTextFocus: () => false,
      restsInNormalMode: () => false,
      settle: input,
    }),
    [],
  );
  return (
    <button onClick={() => edit.approve("/a.md")}>{edit.editing ? "Editing" : "Read only"}</button>
  );
}

it("holds the file surface until Neovim delivers its last key before Diff opens", async () => {
  const key = Promise.withResolvers<void>();
  input.mockReset().mockReturnValue(key.promise);
  type Props = ComponentProps<typeof MesuraRightPanelSurfaceContent>;
  const environmentId = EnvironmentId.make("external");
  // The other panel kinds are stubbed. Use the real file and thread inputs.
  const filePanel: Pick<Props, "environmentId" | "threadRef" | "files" | "visible"> = {
    environmentId,
    threadRef: { environmentId, threadId: ThreadId.make("thread") },
    files: {
      projectName: "project",
      workspaceRoot: "/project",
      pendingSurfaceIds: new Set<string>(),
      onOpenFile: vi.fn(),
      onPendingChange: vi.fn(),
    },
    visible: true,
  };
  const panel = (surface: Props["surface"]) => (
    <MesuraRightPanelSurfaceContent {...({ ...filePanel, surface } as Props)} />
  );
  await using screen = await render(
    panel({
      kind: "file",
      id: "file:/a.md",
      relativePath: "/a.md",
      revealLine: null,
      revealRequestId: 0,
    }),
  );
  await screen.getByRole("button", { name: "Read only" }).click();
  await screen.rerender(panel({ kind: "diff", id: "diff" }));
  expect(input).toHaveBeenCalledOnce();
  await expect.element(screen.getByRole("button")).toHaveTextContent("Editing");
  key.resolve();
  await expect.element(screen.getByText("Changes")).toBeVisible();
});
