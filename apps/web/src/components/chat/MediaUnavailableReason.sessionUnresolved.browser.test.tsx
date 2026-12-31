// Entry point: AppRoot on /$environmentId/$threadId with a media embed in an agent message.
// Its own file: the session must still be unanswered on first load, which only a fresh page has.
import type { AssetCreateUrlInput } from "@t3tools/contracts/assets";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { sessionUnresolvedAtom } from "~/observability/clientFailures";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { ENVIRONMENT_ID, answerRpc, type FakeDriver } from "../../../test/fakeEnvironment";
import {
  captureReports,
  expectDecodedImage,
  imageUnavailable,
  mediaMints,
  setup,
  signAsset,
  validImage,
} from "../../../test/mediaReasonFixture";
import { act, render } from "../../../test/render";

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

it("media reason regression offers a session retry once the session lookup stays unresolved", async () => {
  using app = await setup("media-reason-unresolved", 1400, 900, { sessionHangs: true });
  using _capture = captureReports();
  const mint = vi.fn((_input: AssetCreateUrlInput) => signAsset(validImage));
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, mint);
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(screen.getByText("Answer 0 for media-reason-unresolved.")).toBeVisible();
  await app.show();
  await expect.element(screen.getByRole("status", { name: "Loading image" })).toBeVisible();
  expect(mediaMints(mint)).toBe(0);

  // The watcher sets this after its deadline; its own test times it.
  using _unresolved = {
    [Symbol.dispose]: () => appAtomRegistry.set(sessionUnresolvedAtom(ENVIRONMENT_ID), false),
  };
  await act(() => appAtomRegistry.set(sessionUnresolvedAtom(ENVIRONMENT_ID), true));
  await expect.element(imageUnavailable(screen)).toBeVisible();
  await expect.element(screen.getByText("Session not confirmed")).toBeVisible();
  expect(mediaMints(mint)).toBe(0);
  const sessionRequests = app.sessionRequests();
  app.answerSession();

  await userEvent.click(screen.getByRole("button", { name: "Retry", exact: true }));

  await expectDecodedImage(screen);
  expect(app.sessionRequests()).toBeGreaterThan(sessionRequests);
});
