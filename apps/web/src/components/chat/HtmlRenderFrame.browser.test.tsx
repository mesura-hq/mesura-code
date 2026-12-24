import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, type Screen } from "../../../test/render";
import { registerPaneEntry } from "~/lib/paneFocus";

const assetUrl = vi.hoisted(() => ({ current: "about:blank" }));

vi.mock(import("~/assets/longLivedAssetUrls"), () => ({
  useLongLivedAssetUrl: () => ({
    _tag: "Success",
    url: assetUrl.current,
    expiresAt: Date.now() + 60 * 60_000,
  }),
}));
vi.mock(import("~/assets/assetUrls"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAssetUrlRefresh: () => async () => "about:blank",
}));

import { HtmlRenderFrame } from "./HtmlRenderFrame";

function setup() {
  assetUrl.current = "about:blank";
}

const sizeChanged = (height: number) => ({
  jsonrpc: "2.0",
  method: "ui/notifications/size-changed",
  params: { height },
});

describe("HtmlRenderFrame", () => {
  it("accepts exit only from the focused document and returns through the chat pane entry", async () => {
    setup();
    await using screen = await render(
      <div data-chat-column>
        <button>Chat entry</button>
        <HtmlRenderFrame
          environmentId={EnvironmentId.make("environment")}
          htmlRender={{ attachmentId: "attachment", title: "Report", height: 200 }}
          threadRef={undefined}
        />
      </div>,
    );
    const chatEntry = screen
      .getByRole("button", { name: "Chat entry" })
      .element() as HTMLButtonElement;
    const enter = vi.fn(() => {
      chatEntry.focus();
      return true;
    });
    using _entry = { [Symbol.dispose]: registerPaneEntry("chat", enter) };
    using _activation = vi.spyOn(navigator, "userActivation", "get").mockReturnValue({
      isActive: false,
      hasBeenActive: false,
    });
    const frame = screen.container.querySelector("iframe")!;
    const exit = (source: Window | null) =>
      window.dispatchEvent(
        new MessageEvent("message", {
          source,
          data: { jsonrpc: "2.0", method: "t3/notifications/exit" },
        }),
      );

    chatEntry.focus();
    exit(frame.contentWindow);
    expect(enter).not.toHaveBeenCalled();
    frame.focus();
    exit(window);
    expect(document.activeElement).toBe(frame);
    expect(enter).not.toHaveBeenCalled();
    exit(frame.contentWindow);
    expect(enter).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(chatEntry);
    expect(frame.hasAttribute("data-mesura-chat-object-entry")).toBe(true);
  });

  it("closes the full-screen dialog when its focused document exits", async () => {
    setup();
    await using screen = await render(
      <HtmlRenderFrame
        environmentId={EnvironmentId.make("environment")}
        htmlRender={{ attachmentId: "attachment", title: "Report", height: 200 }}
        threadRef={undefined}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Open full screen" }));
    await expect.element(screen.getByRole("dialog")).toBeVisible();
    const dialog = screen.getByRole("dialog").element();
    const frame = dialog.querySelector("iframe")!;
    frame.focus();
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        data: { jsonrpc: "2.0", method: "t3/notifications/exit" },
      }),
    );
    await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Open full screen" })).toHaveFocus();
  });

  it("reports leaving full screen when it unmounts while expanded", async () => {
    setup();
    const onFullscreenChange = vi.fn();
    await using screen = await render(
      <HtmlRenderFrame
        environmentId={EnvironmentId.make("environment")}
        htmlRender={{ attachmentId: "attachment", title: "Report", height: 200 }}
        threadRef={undefined}
        onFullscreenChange={onFullscreenChange}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Open full screen" }));
    await expect.element(screen.getByRole("dialog")).toBeVisible();
    expect(onFullscreenChange).toHaveBeenLastCalledWith(true);

    await screen.unmount();
    expect(onFullscreenChange).toHaveBeenLastCalledWith(false);
  });

  it("reopens at the page height it last measured", async () => {
    setup();
    using page = (() => {
      const html = `<script>parent.postMessage(${JSON.stringify(sizeChanged(1500))}, "*");</script>`;
      const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
      return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
    })();
    const frame = () => (
      <HtmlRenderFrame
        environmentId={EnvironmentId.make("environment")}
        htmlRender={{ attachmentId: "measured", title: "Mockup", height: 200 }}
        threadRef={undefined}
      />
    );
    const frameHeight = (screen: Screen) =>
      screen.getByTitle("Mockup").element().parentElement?.style.height;

    assetUrl.current = page.url;
    {
      await using first = await render(frame());
      await vi.waitFor(() => expect(frameHeight(first)).toBe("1500px"));
    }

    // A page that never reports its height, so only the remembered measurement can size the frame.
    assetUrl.current = "about:blank";
    await using second = await render(frame());
    expect(frameHeight(second)).toBe("1500px");
  });
});
