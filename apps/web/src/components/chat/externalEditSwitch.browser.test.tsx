import { useImperativeHandle } from "react";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import type { RightPanelSurface } from "../../rightPanelStore";
import {
  ExternalEditingContext,
  useExternalEditSurface,
  useExternalFileEdit,
} from "../files/useExternalFileEdit";

it("holds the file surface until Neovim delivers its last key before Diff opens", async () => {
  const key = Promise.withResolvers<void>();
  const input = vi.fn(() => key.promise);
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
      <button onClick={() => edit.approve("/a.md")}>
        {edit.editing ? "Editing" : "Read only"}
      </button>
    );
  }

  function Panel({ requested }: { requested: RightPanelSurface }) {
    const { surface, setEditingExternal } = useExternalEditSurface(requested, true);
    if (surface?.kind === "diff") return <p>Changes</p>;
    return (
      <ExternalEditingContext value={setEditingExternal}>
        <TestEditor relativePath={surface?.kind === "file" ? surface.relativePath : null} />
      </ExternalEditingContext>
    );
  }
  const panel = (requested: RightPanelSurface) => <Panel requested={requested} />;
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
