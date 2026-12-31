/**
 * The AppRoot harness the media reason tests share: a fake environment, a session fixture that can
 * fail, hang or withhold file access, and helpers to show media in an agent message.
 */
import { createMemoryHistory } from "@tanstack/react-router";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import {
  AssetWorkspaceAssetNotFoundError,
  type AssetCreateUrlInput,
} from "@t3tools/contracts/assets";
import { AuthFilesystemReadScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import type { ClientFailuresReportInput } from "@t3tools/contracts/clientFailures";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import { expect, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { __resetClientFailureReporterForTests } from "~/observability/clientFailures";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentSession } from "~/state/session";

import {
  ENVIRONMENT_ID,
  type FakeThread,
  answerRpc,
  assistantItem,
  emitThreadEvent,
  installFakeEnvironment,
  threadWithHistory,
} from "./fakeEnvironment";
import { act, stubGlobal, type Screen } from "./render";

export const imageAlt = "Diagram from the agent";
export const gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
export const validImage = `data:image/gif;base64,${gif}`;
export const missingImage = "/media-reason-fence-missing.png";
export const lookupTimeout = { timeout: 2_000 };
export const sessionAtom = environmentSession.sessionStateAtom(ENVIRONMENT_ID);

export async function setup(
  name: string,
  width = 1400,
  height = 900,
  options: {
    readonly sessionHangs?: boolean;
    readonly otherThread?: FakeThread;
    readonly initialMarkdown?: string;
  } = {},
) {
  using resources = new DisposableStack();
  const history = threadWithHistory(name, 1);
  const answer = (markdown: string) =>
    assistantItem(history.id, history.runs[0]!.id, history.items[1]!.id, 1, markdown);
  const thread =
    options.initialMarkdown === undefined
      ? history
      : { ...history, items: [history.items[0]!, answer(options.initialMarkdown)] };
  resources.use(
    installFakeEnvironment(options.otherThread ? [thread, options.otherThread] : [thread]),
  );
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  resources.defer(() => style.remove());

  let sessionFailure: "file-access" | "session" | "hang" | null = null;
  let sessionRequests = 0;
  const probes: string[] = [];
  const hungSessions: Array<(response: Response) => void> = [];
  resources.defer(() => {
    for (const answer of hungSessions) answer(new Response("Fixture ended", { status: 502 }));
  });
  const fixtureFetch = globalThis.fetch;
  resources.use(
    stubGlobal("fetch", (async (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.href,
      );
      if (init?.method === "HEAD") probes.push(url.pathname);
      if (url.pathname !== "/api/auth/session") return fixtureFetch(input, init);
      sessionRequests += 1;
      if (sessionFailure === "hang") {
        return new Promise<Response>((resolve) => hungSessions.push(resolve));
      }
      if (sessionFailure === "session") {
        return new Response("Session fixture unavailable", { status: 502 });
      }
      // The environment can request its session before router.load() returns. Answer the
      // initial auth gate, then hold the environment lookup until the test permits a retry.
      if (options.sessionHangs && sessionRequests === 1) sessionFailure = "hang";
      const response = await fixtureFetch(input, init);
      const permissions = AuthStandardClientScopes.filter(
        (scope) => sessionFailure !== "file-access" || scope !== AuthFilesystemReadScope,
      );
      return Response.json({ ...(await response.json()), permissions });
    }) satisfies typeof globalThis.fetch),
  );

  __resetClientFailureReporterForTests();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(width, height);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  if (!options.sessionHangs && appAtomRegistry.get(sessionAtom)._tag !== "Initial") {
    await executeAtomQuery(appAtomRegistry, sessionAtom, { refresh: true, reportFailure: false });
  }
  const cleanup = resources.move();
  const showMarkdown = (markdown: string) =>
    act(() =>
      emitThreadEvent(thread.id, {
        type: "turn-item.updated",
        payload: answer(markdown),
      }),
    );

  return {
    router,
    thread,
    sessionRequests: () => sessionRequests,
    probes: (path: string) => probes.filter((probe) => probe === path).length,
    answerSession: () => {
      sessionFailure = null;
    },
    failSession: async (failure: "file-access" | "session") => {
      sessionFailure = failure;
      const result = await act(() =>
        executeAtomQuery(appAtomRegistry, sessionAtom, { refresh: true, reportFailure: false }),
      );
      expect(result._tag).toBe(failure === "session" ? "Failure" : "Success");
    },
    show: (extension = "png", alt = imageAlt) => showMarkdown(`![${alt}](${name}.${extension})`),
    showMarkdown,
    [Symbol.dispose]: () => cleanup.dispose(),
  };
}

export function missingFile(input: AssetCreateUrlInput) {
  return Effect.fail(new AssetWorkspaceAssetNotFoundError({ resource: input.resource }));
}

/** URL mints for chat media, without the project icon the sidebar asks for. */
export function mediaMints(mint: {
  readonly mock: { readonly calls: ReadonlyArray<ReadonlyArray<unknown>> };
}) {
  return mint.mock.calls.filter(
    ([input]) => (input as AssetCreateUrlInput).resource._tag !== "project-favicon",
  ).length;
}

export function signAsset(relativeUrl: string) {
  return Effect.succeed({ relativeUrl, expiresAt: 4_102_444_800_000 });
}

export function captureReports() {
  const reports: ClientFailuresReportInput["reports"][number][] = [];
  const capture = answerRpc(WS_METHODS.clientFailuresReport, (input: ClientFailuresReportInput) => {
    reports.push(...input.reports);
    return Effect.void;
  });
  return { reports, [Symbol.dispose]: () => capture[Symbol.dispose]() };
}

export async function requestStaticAssets() {
  const protocol = cdp();
  await protocol.send("Network.enable");
  // Vite serves index.html for unknown paths when the request accepts HTML.
  await protocol.send("Network.setExtraHTTPHeaders", { headers: { Accept: "image/*" } });
  return {
    async [Symbol.asyncDispose]() {
      await protocol.send("Network.setExtraHTTPHeaders", { headers: {} });
      await protocol.send("Network.disable");
    },
  };
}

export function imageUnavailable(screen: Screen) {
  return screen.getByText("Image unavailable", { exact: false });
}

export async function expectDecodedImage(screen: Screen) {
  const image = screen.getByAltText(imageAlt);
  await expect.element(image).toBeVisible();
  await vi.waitFor(() => {
    expect(image.element()).toBeInstanceOf(HTMLImageElement);
    expect((image.element() as HTMLImageElement).naturalWidth).toBeGreaterThan(0);
  });
}
