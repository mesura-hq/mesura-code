import { useLayoutEffect } from "react";
import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { useExternalFileEdit } from "./useExternalFileEdit";

it.each(["stop", "navigate"])(
  "keeps the outgoing editor until delayed input settles on %s",
  async (action) => {
    const reply = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    let saved = "";
    function Panel({ path }: { path: string }) {
      const edit = useExternalFileEdit("project", path);
      const { control } = edit;
      useLayoutEffect(() => {
        control.current = {
          focus: () => {},
          hasTextFocus: () => false,
          restsInNormalMode: () => false,
          settle: async () => {
            started.resolve();
            saved = await reply.promise;
          },
        };
        return () => {
          control.current = null;
        };
      }, [control]);
      return (
        <button onClick={edit.editing ? edit.stop : () => edit.approve(path)}>
          {edit.editing ? "Editing" : "Reading"} {edit.path}
        </button>
      );
    }
    await using screen = await render(<Panel path="/a.md" />);
    const button = screen.getByRole("button");
    await button.click();
    if (action === "stop") await button.click();
    else await screen.rerender(<Panel path="/b.md" />);
    await started.promise;
    await expect.element(button).toHaveTextContent("Editing /a.md");
    reply.resolve("last key");
    await expect
      .element(button)
      .toHaveTextContent(action === "stop" ? "Reading /a.md" : "Reading /b.md");
    expect(saved).toBe("last key");
  },
);
