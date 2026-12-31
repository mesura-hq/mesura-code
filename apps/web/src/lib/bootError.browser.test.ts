import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { stubGlobal } from "../../test/render";
import { showBootError } from "./bootError";

it.each(["desktop", "web"])(
  "offers local recovery steps and no T3 Code link on %s",
  async (surface) => {
    const bridge = {
      getClientPlatform: () => "linux",
      cliCommand: {
        getState: async () => ({
          supported: true,
          installedPath: null,
          onPath: false,
          launcherPath: "/opt/mesura/t3",
        }),
      },
      onUpdateState: () => () => {},
      getUpdateState: async () => ({ status: "disabled" }),
    } as unknown as DesktopBridge;
    using _bridge = stubGlobal("desktopBridge", surface === "desktop" ? bridge : undefined);
    using _console = vi.spyOn(console, "error").mockImplementation(() => {});
    const shell = document.createElement("div");
    shell.id = "boot-shell";
    document.body.append(shell);
    using _shell = { [Symbol.dispose]: () => shell.remove() };

    showBootError(new Error("The renderer stopped."));
    shell.querySelector("details")!.open = true;

    await expect.element(page.getByRole("button", { name: "Reload" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Copy error details" })).toBeVisible();
    await expect
      .element(page.getByText(surface === "desktop" ? "/opt/mesura/t3 triage" : /the logs are in/))
      .toBeVisible();
    await expect
      .poll(() => page.getByRole("button", { name: "Copy command" }).elements().length)
      .toBe(surface === "desktop" ? 1 : 0);
    expect(shell.querySelectorAll("a")).toHaveLength(0);
    expect(shell.textContent).not.toMatch(/T3 Code|t3\.codes|pingdotgg|npx t3/);
  },
);
