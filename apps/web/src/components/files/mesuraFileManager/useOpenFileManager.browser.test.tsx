import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import { runRegisteredCommand } from "~/commands/commandRegistry";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { type ThreadPopout, useThreadPopoutStore } from "~/threadPopoutStore";

import { useFileManagerStore } from "./fileManagerStore";
import { PopoutFileManagerShortcut } from "./PopoutFileManagerShortcut";
import { useOpenFileManager } from "./useOpenFileManager";

const environmentId = EnvironmentId.make("env");
const threadRef = { environmentId, threadId: ThreadId.make("popped-out") };

/** A second window, listed as the pop-out of `threadRef`. */
function openPopout() {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const view = frame.contentWindow!;
  const popout: ThreadPopout = {
    key: "env:popped-out",
    name: "popout",
    threadRef,
    window: view,
    chat: view.document.body,
    popups: view.document.body,
    ChatView: (() => null) as never,
    stopMirroringStyles: () => {},
  };
  useThreadPopoutStore.setState({ popouts: [popout] });
  return {
    view,
    [Symbol.dispose]() {
      useThreadPopoutStore.setState({ popouts: [] });
      frame.remove();
    },
  };
}

function MillerButton() {
  return <button onClick={useOpenFileManager()}>Open file manager</button>;
}

/** Where the main window is when the file manager opens. */
async function setup(ui: ReactNode) {
  useFileManagerStore.getState().setOpen(false);
  const screen = await render(ui, { router: "/env/other-thread" });
  const openedAt: string[] = [];
  const stop = useFileManagerStore.subscribe((state) => {
    if (state.open) openedAt.push(screen.router!.state.location.pathname);
  });
  return {
    screen,
    openedAt,
    async [Symbol.asyncDispose]() {
      stop();
      useFileManagerStore.getState().setOpen(false);
      await screen[Symbol.asyncDispose]();
    },
  };
}

describe("opening the file manager", () => {
  it("opens it where the main window is", async () => {
    await using app = await setup(<MillerButton />);
    await userEvent.click(app.screen.getByRole("button", { name: "Open file manager" }));
    expect(app.openedAt).toEqual(["/env/other-thread"]);
  });

  it("returns a pop-out's thread to the main window before it opens there", async () => {
    using popout = openPopout();
    await using app = await setup(
      <OwnerWindowContext value={popout.view}>
        <MillerButton />
      </OwnerWindowContext>,
    );
    await userEvent.click(app.screen.getByRole("button", { name: "Open file manager" }));
    await vi.waitFor(() => expect(app.openedAt).toEqual(["/env/popped-out"]));
    expect(useThreadPopoutStore.getState().popouts).toEqual([]);
  });

  it("hears the shortcut in the pop-out window, for the pop-out's thread", async () => {
    using popout = openPopout();
    await using app = await setup(
      <OwnerWindowContext value={popout.view}>
        <PopoutFileManagerShortcut />
      </OwnerWindowContext>,
    );
    popout.view.document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "E",
        code: "KeyE",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await vi.waitFor(() => expect(app.openedAt).toEqual(["/env/popped-out"]));
  });

  it("answers the panel launcher's row only in the pop-out's window", async () => {
    using popout = openPopout();
    await using app = await setup(
      <OwnerWindowContext value={popout.view}>
        <PopoutFileManagerShortcut />
      </OwnerWindowContext>,
    );
    expect(runRegisteredCommand("fileTree.miller")).toBe(false);
    expect(runRegisteredCommand("fileTree.miller", popout.view)).toBe(true);
    await vi.waitFor(() => expect(app.openedAt).toEqual(["/env/popped-out"]));
  });
});
