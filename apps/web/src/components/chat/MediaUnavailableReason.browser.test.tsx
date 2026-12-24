// Entry point: AppRoot on /$environmentId/$threadId with a media embed in an agent message.
import {
  CLIENT_FAILURE_REPEAT_WINDOW_MS,
  CLIENT_FAILURE_SEND_INTERVAL_MS,
} from "@t3tools/client-runtime/clientFailures/reporter";
import { environmentConnectionAtom } from "@t3tools/client-runtime/state/runtime";
import type { AssetCreateUrlInput } from "@t3tools/contracts/assets";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import {
  ENVIRONMENT_ID,
  answerRpc,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import {
  captureReports,
  expectDecodedImage,
  imageAlt,
  imageUnavailable,
  lookupTimeout,
  mediaMints,
  missingFile,
  missingImage,
  requestStaticAssets,
  setup,
  signAsset,
  validImage,
} from "../../../test/mediaReasonFixture";
import { act, fakeTimers, render } from "../../../test/render";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

it("reports a delayed mint while away and retries the stale URL when its thread reopens", async () => {
  const otherThread = threadWithHistory("media-away", 1);
  using app = await setup("media-delayed", 1400, 900, {
    otherThread,
    initialMarkdown: `![${imageAlt}](media-delayed.png)`,
  });
  using capture = captureReports();
  const reply = Promise.withResolvers<void>();
  const path = "/workspace/render/media-delayed.png";
  const reports = () => capture.reports.filter((report) => report.resource === path);
  const mint = vi.fn((input: AssetCreateUrlInput) =>
    Effect.promise(() => reply.promise).pipe(Effect.andThen(missingFile(input))),
  );
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, (input: AssetCreateUrlInput) =>
    input.resource._tag === "media-file" && input.resource.path === path
      ? mint(input)
      : signAsset(validImage),
  );
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText("media-delayed: question 0")).toBeVisible();
  await vi.waitFor(() => expect(mint).toHaveBeenCalledTimes(1));
  await act(() => app.router.navigate({ to: `/${ENVIRONMENT_ID}/${otherThread.id}` }));
  await expect.element(screen.getByText("Answer 0 for media-away.")).toBeVisible();

  using _clock = fakeTimers();
  await act(async () => reply.resolve());
  await act(() => vi.advanceTimersByTimeAsync(CLIENT_FAILURE_SEND_INTERVAL_MS));
  expect(reports()).toEqual([
    expect.objectContaining({
      kind: "asset-url",
      reasonCode: "AssetWorkspaceAssetNotFoundError",
      surface: "asset:media-file",
      environmentId: ENVIRONMENT_ID,
      threadId: app.thread.id,
      count: 1,
    }),
  ]);

  await act(() =>
    appAtomRegistry.refresh(environmentConnectionAtom(connectionAtomRuntime, ENVIRONMENT_ID)),
  );
  await act(() => vi.advanceTimersByTimeAsync(CLIENT_FAILURE_SEND_INTERVAL_MS));
  // The idle query records the connection change. Only an active reader can re-mint.
  expect(mint).toHaveBeenCalledTimes(1);
  expect(reports()).toHaveLength(1);

  await act(() => app.router.navigate({ to: `/${ENVIRONMENT_ID}/${app.thread.id}` }));
  await vi.waitFor(() => expect(mint).toHaveBeenCalledTimes(2));
  await act(() => vi.advanceTimersByTimeAsync(CLIENT_FAILURE_SEND_INTERVAL_MS));
  await expect.element(imageUnavailable(screen)).toBeVisible();
  await act(() => vi.advanceTimersByTime(CLIENT_FAILURE_REPEAT_WINDOW_MS));
  expect(reports().map((report) => report.count)).toEqual([1, 1]);
});

it.each([
  ["file-access", /file access|host files/i],
  ["session", /session not confirmed/i],
  ["asset-url", /file not found on the host/i],
  ["media-load", /download failed.*HTTP 404/i],
] as const)("media reason fence shows a short image reason for %s", async (failure, reason) => {
  using app = await setup(`media-reason-${failure}`);
  using _capture = captureReports();
  const mint = vi.fn((input: AssetCreateUrlInput) =>
    failure === "asset-url" ? missingFile(input) : signAsset(missingImage),
  );
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, mint);
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText(`Answer 0 for media-reason-${failure}.`)).toBeVisible();
  if (failure === "file-access" || failure === "session") {
    await app.failSession(failure);
  }
  await using _assets = failure === "media-load" ? await requestStaticAssets() : null;
  await app.show();
  await expect.element(imageUnavailable(screen)).toBeVisible();
  if (failure === "file-access") {
    // The existing pairing tooltip is longer than a short reason.
    await expect
      .element(screen.getByText(reason).filter({ hasNotText: /pair again/i }), lookupTimeout)
      .toBeVisible();
  } else {
    await expect.element(screen.getByText(reason), lookupTimeout).toBeVisible();
  }
});

it("media reason fence retries a broken image by requesting the URL and session again", async () => {
  using app = await setup("media-reason-image-retry");
  using _capture = captureReports();
  let url = missingImage;
  const mint = vi.fn(() => signAsset(url));
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, mint);
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText("Answer 0 for media-reason-image-retry.")).toBeVisible();
  await using _assets = await requestStaticAssets();
  await app.show();
  await expect.element(imageUnavailable(screen)).toBeVisible();
  const sessionRequests = app.sessionRequests();
  const mintRequests = mint.mock.calls.length;
  url = validImage;

  const retry = screen.getByRole("button", { name: "Retry", exact: true });
  await expect.element(retry, lookupTimeout).toBeVisible();
  await userEvent.click(retry);

  await expectDecodedImage(screen);
  expect(app.sessionRequests()).toBeGreaterThan(sessionRequests);
  expect(mint.mock.calls.length).toBeGreaterThan(mintRequests);
  await expect.element(imageUnavailable(screen)).not.toBeInTheDocument();
});

it("media reason fence reveals image failure details without overflowing the Pixel 7 message column", async () => {
  using app = await setup("media-reason-phone-detail", 412, 915);
  using _capture = captureReports();
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, missingFile);
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText("Answer 0 for media-reason-phone-detail.")).toBeVisible();
  await app.show();
  await expect.element(imageUnavailable(screen)).toBeVisible();

  const row = screen.container.querySelector('[data-message-role="assistant"]')!;
  const reasonCode = screen.getByText("AssetWorkspaceAssetNotFoundError", { exact: false });
  expect(reasonCode.query()).toBeNull();
  const reason = screen.getByText("File not found on the host", { exact: false });
  await expect.element(reason, lookupTimeout).toBeVisible();
  await userEvent.click(reason);
  await expect.element(reasonCode, lookupTimeout).toBeVisible();
  const message = row.querySelector("[data-thread-find-text]")!;
  expect(message.textContent).toContain("Render scenarios");
  expect(message.textContent).toMatch(/\d{1,2}:\d{2}/);
  const column = screen.container.querySelector("[data-timeline-root]")!;
  expect(column.scrollWidth).toBeLessThanOrEqual(column.clientWidth);
  expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
});

it("media reason fence reports the HTTP status of an issued image URL that fails to load", async () => {
  using app = await setup("media-reason-http-status");
  using capture = captureReports();
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () => signAsset(missingImage));
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText("Answer 0 for media-reason-http-status.")).toBeVisible();
  await using _assets = await requestStaticAssets();
  const fixtureResponse = await fetch(missingImage, { cache: "no-store" });
  expect(fixtureResponse.status).toBe(404);
  await app.show();
  await expect.element(imageUnavailable(screen)).toBeVisible();
  await vi.waitFor(
    () => {
      expect(capture.reports).toContainEqual(
        expect.objectContaining({
          kind: "media-load",
          environmentId: ENVIRONMENT_ID,
          threadId: app.thread.id,
          detail: expect.objectContaining({ httpStatus: 404 }),
        }),
      );
    },
    { timeout: 8_000 },
  );
});

it.each([
  ["mp4", "Video"],
  ["wav", "Audio"],
] as const)(
  "media reason fence shows the shared reason and retries unavailable %s",
  async (extension, label) => {
    using app = await setup(`media-reason-${extension}`);
    using _capture = captureReports();
    let missing = true;
    const mint = vi.fn((input: AssetCreateUrlInput) =>
      missing ? missingFile(input) : Effect.never,
    );
    using _asset = answerRpc(WS_METHODS.assetsCreateUrl, mint);
    await using screen = await render(<AppRoot router={app.router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    await expect.element(screen.getByText(`Answer 0 for media-reason-${extension}.`)).toBeVisible();
    await app.show(extension, `${label} from the agent`);
    await vi.waitFor(() => expect(mint).toHaveBeenCalled());
    await expect
      .element(screen.getByText("File not found on the host", { exact: false }), lookupTimeout)
      .toBeVisible();
    const sessionRequests = app.sessionRequests();
    const mintRequests = mint.mock.calls.length;
    missing = false;

    // The shared video player keeps its descriptive name; audio uses the chat reason's Retry.
    await userEvent.click(
      screen.getByRole("button", {
        name: label === "Video" ? "Retry video" : "Retry",
        exact: true,
      }),
    );

    await vi.waitFor(() => {
      expect(mint.mock.calls.length).toBeGreaterThan(mintRequests);
      expect(app.sessionRequests()).toBeGreaterThan(sessionRequests);
    });
  },
);

it("media reason guard keeps a decoded chat image visible without unavailable controls", async () => {
  using app = await setup("media-reason-healthy-image");
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () => signAsset(validImage));
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText("Answer 0 for media-reason-healthy-image.")).toBeVisible();
  await app.show();
  await expectDecodedImage(screen);
  await expect.element(imageUnavailable(screen)).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Retry", exact: true }))
    .not.toBeInTheDocument();
});

it("media reason guard keeps a healthy workspace audio embed playable inline", async () => {
  using app = await setup("media-reason-healthy-audio");
  const wav = "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () => signAsset(wav));
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText("Answer 0 for media-reason-healthy-audio.")).toBeVisible();
  await app.show("wav", "Audio from the agent");
  await expect
    .element(
      screen.getByRole("button", { name: "Play media-reason-healthy-audio.wav", exact: true }),
    )
    .toBeEnabled();
  await expect
    .element(screen.getByRole("button", { name: "Retry", exact: true }))
    .not.toBeInTheDocument();
});

// A 16×16 black VP8 WebM, 0.1 s, made with ffmpeg's lavfi color source.
const playableVideo =
  "data:video/webm;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAH0EU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEyTbuMU6uEHFO7a1OsggHe7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjMuMS4xMDJXQYxMYXZmNjMuMS4xMDJEiYhAWQAAAAAAABZUrmvXrgEAAAAAAABO14EBc8WImoHbs6GOqPOcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QF9eEA4JCwgRC6gRCagQJVsIRVuYEBVe6BAOwBAAAAAAAAAgAAElTDZ/pzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYzLjEuMTAyc3PVY8CLY8WImoHbs6GOqPNnyKBFo4dFTkNPREVSRIeTTGF2YzYzLjEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDAuMTAwMDAwMDAwAB9DtnWo54EAo6OBAACAEAIAnQEqEAAQAABHCIWFiIWEiAICAAwNYAD+/6tQgBxTu2uRu4+zgQC3iveBAfGCAbHwgQM=";

it("media reason regression retries a blocked file-access gate through the session without minting a URL", async () => {
  using app = await setup("media-reason-gate-retry");
  using _capture = captureReports();
  const mint = vi.fn((_input: AssetCreateUrlInput) => signAsset(validImage));
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, mint);
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText("Answer 0 for media-reason-gate-retry.")).toBeVisible();
  await app.failSession("session");
  await app.show();
  await expect.element(screen.getByText("Session not confirmed")).toBeVisible();
  const mintRequests = mediaMints(mint);
  const sessionRequests = app.sessionRequests();

  await userEvent.click(screen.getByRole("button", { name: "Retry", exact: true }));

  await vi.waitFor(() => expect(app.sessionRequests()).toBeGreaterThan(sessionRequests));
  await expect.element(screen.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
  expect(mediaMints(mint)).toBe(mintRequests);

  app.answerSession();
  await userEvent.click(screen.getByRole("button", { name: "Retry", exact: true }));

  await expectDecodedImage(screen);
  expect(mediaMints(mint)).toBeGreaterThan(mintRequests);
});

it("media reason regression keeps the reason and Retry of a linked image from activating its link", async () => {
  using app = await setup("media-reason-linked");
  using _capture = captureReports();
  const mint = vi.fn(missingFile);
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, mint);
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText("Answer 0 for media-reason-linked.")).toBeVisible();
  using scroll = vi.spyOn(Element.prototype, "scrollIntoView");
  await app.showMarkdown(
    `## Linked target\n\n[![${imageAlt}](media-reason-linked.png)](#linked-target)`,
  );
  const heading = screen.getByRole("heading", { name: "Linked target" });
  await expect.element(heading).toBeVisible();
  const reason = screen.getByText("File not found on the host");
  await expect.element(reason, lookupTimeout).toBeVisible();
  const mintRequests = mint.mock.calls.length;
  const headingScrolls = () =>
    scroll.mock.contexts.filter((context) => context === heading.element()).length;

  await userEvent.click(reason);
  await expect
    .element(screen.getByText("AssetWorkspaceAssetNotFoundError", { exact: false }))
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Retry", exact: true }));

  await vi.waitFor(() => expect(mint.mock.calls.length).toBeGreaterThan(mintRequests));
  expect(headingScrolls()).toBe(0);
});

it("media reason regression grows a small authored image frame to fit the reason and detail at Pixel 7 width", async () => {
  using app = await setup("media-reason-small-frame", 412, 915);
  using _capture = captureReports();
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, missingFile);
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText("Answer 0 for media-reason-small-frame.")).toBeVisible();
  await app.showMarkdown(
    `<img src="media-reason-small-frame.png" alt="${imageAlt}" width="64" height="36" />`,
  );
  const reason = screen.getByText("File not found on the host");
  await expect.element(reason, lookupTimeout).toBeVisible();
  await userEvent.click(reason);
  const detail = screen.getByText("AssetWorkspaceAssetNotFoundError", { exact: false });
  await expect.element(detail).toBeVisible();

  const frame = screen.getByRole("alert").filter({ hasText: "Image unavailable" }).element();
  const frameBox = frame.getBoundingClientRect();
  for (const control of [
    reason.element(),
    detail.element(),
    screen.getByRole("button", { name: "Retry", exact: true }).element(),
  ]) {
    const box = control.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(frameBox.left - 1);
    expect(box.right).toBeLessThanOrEqual(frameBox.right + 1);
    expect(box.top).toBeGreaterThanOrEqual(frameBox.top - 1);
    expect(box.bottom).toBeLessThanOrEqual(frameBox.bottom + 1);
  }
  const column = screen.container.querySelector("[data-timeline-root]")!;
  expect(column.scrollWidth).toBeLessThanOrEqual(column.clientWidth);
});

it.each([
  ["mp4", "Video", "Retry video"],
  ["wav", "Audio", "Retry"],
] as const)(
  "media reason regression recovers %s that failed to load after its URL was issued",
  async (extension, label, retryName) => {
    using app = await setup(`media-reason-recover-${extension}`);
    using capture = captureReports();
    const brokenUrl = `/media-reason-fence-missing.${extension}`;
    const playable =
      extension === "mp4"
        ? playableVideo
        : "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
    let url = brokenUrl;
    using _asset = answerRpc(WS_METHODS.assetsCreateUrl, () => signAsset(url));
    await using screen = await render(<AppRoot router={app.router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    await expect
      .element(screen.getByText(`Answer 0 for media-reason-recover-${extension}.`))
      .toBeVisible();
    await using _assets = await requestStaticAssets();
    await app.show(extension, `${label} from the agent`);
    await expect
      .element(screen.getByText(/download failed.*HTTP 404/i), { timeout: 8_000 })
      .toBeVisible();
    expect(app.probes(brokenUrl)).toBe(1);
    await vi.waitFor(
      () =>
        expect(capture.reports).toContainEqual(
          expect.objectContaining({
            kind: "media-load",
            reasonCode: "http-404",
            detail: expect.objectContaining({ httpStatus: 404, observedAt: expect.any(String) }),
          }),
        ),
      { timeout: 8_000 },
    );
    url = playable;

    await userEvent.click(screen.getByRole("button", { name: retryName, exact: true }));

    if (extension === "mp4") {
      await vi.waitFor(() => {
        const video = screen.container.querySelector("video");
        expect(video?.getAttribute("src")).toBe(playable);
        expect(video!.readyState).toBeGreaterThanOrEqual(HTMLMediaElement.HAVE_METADATA);
      });
    } else {
      await expect
        .element(
          screen.getByRole("button", {
            name: `Play media-reason-recover-${extension}.${extension}`,
            exact: true,
          }),
        )
        .toBeEnabled();
    }
    await expect.element(screen.getByText(/download failed/i)).not.toBeInTheDocument();
  },
);

it("media reason regression dates the failure detail by the failure on screen, not by when the view mounted", async () => {
  const { MediaUnavailableReason } = await import("./MediaUnavailableReason");
  const { formatShortTimestamp } = await import("~/timestampFormat");
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
  using _clock = fakeTimers({ now: new Date("2026-03-01T08:15:00.000Z") });
  const time = (iso: string) => formatShortTimestamp(iso, DEFAULT_CLIENT_SETTINGS.timestampFormat);
  const notFound = {
    code: "AssetWorkspaceAssetNotFoundError",
    message: "Media file was not found.",
  };
  await using screen = await render(
    <MediaUnavailableReason cause={notFound} environmentId={null} />,
  );
  await userEvent.click(screen.getByRole("button", { name: "File not found on the host" }));
  await expect
    .element(screen.getByText(time("2026-03-01T08:15:00.000Z"), { exact: false }))
    .toBeVisible();

  vi.setSystemTime(new Date("2026-03-01T11:40:00.000Z"));
  await screen.rerender(
    <MediaUnavailableReason
      cause={{ code: "http-404", message: "Not found", detail: { httpStatus: 404 } }}
      environmentId={null}
    />,
  );
  await expect
    .element(screen.getByText(time("2026-03-01T11:40:00.000Z"), { exact: false }))
    .toBeVisible();

  // A probed failure keeps the time its element failed, whenever the probe answers.
  await screen.rerender(
    <MediaUnavailableReason
      cause={{
        code: "http-500",
        message: "Server error",
        detail: { httpStatus: 500, observedAt: "2026-03-01T09:05:00.000Z" },
      }}
      environmentId={null}
    />,
  );
  await expect
    .element(screen.getByText(time("2026-03-01T09:05:00.000Z"), { exact: false }))
    .toBeVisible();
});
