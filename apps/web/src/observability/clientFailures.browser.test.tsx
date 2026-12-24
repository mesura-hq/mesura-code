// Entry point: AppRoot on the real chat route, with the fake environment at the HTTP and RPC boundaries.
import { createMemoryHistory } from "@tanstack/react-router";
import { withEnvironmentQueryOwner } from "@t3tools/client-runtime/clientFailures/queryOwners";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import {
  AssetAttachmentNotFoundError,
  type AssetCreateUrlInput,
  AssetWorkspaceAssetNotFoundError,
} from "@t3tools/contracts/assets";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ClientFailuresReportInput } from "@t3tools/contracts/clientFailures";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { mSource } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import stylesheet from "~/index.css?inline";
import { __resetClientFailureReporterForTests } from "~/observability/clientFailures";
import { hasDelegate } from "~/observability/clientTracer";
import { getRouter } from "~/router";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import { environmentSession } from "~/state/session";
import {
  ENVIRONMENT_ID,
  answerRpc,
  assistantItem,
  emitThreadEvent,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, fakeTimers, render, stubGlobal } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const imageName = "client-failure-fence.png";
const imagePath = `/workspace/render/${imageName}`;
const imageAlt = "Client failure fence image";

const attachmentId = "client-failure-attachment";

async function setup(threadName: string, showImage = false, attachImage = false) {
  const thread = threadWithHistory(threadName, 1);
  const [plainUserItem, assistant] = thread.items;
  const userItem =
    attachImage && plainUserItem?.type === "user_message"
      ? {
          ...plainUserItem,
          attachments: [
            {
              type: "image" as const,
              id: attachmentId,
              name: "client-failure-attachment.png",
              mimeType: "image/png",
              sizeBytes: 12,
            },
          ],
        }
      : plainUserItem;
  const imageItem = assistantItem(
    thread.id,
    thread.runs[0]!.id,
    assistant!.id,
    1,
    `![${imageAlt}](${imageName})`,
  );
  const environment = installFakeEnvironment([
    { ...thread, items: [userItem!, showImage ? imageItem : assistant!] },
  ]);
  const style = document.createElement("style");
  style.textContent = stylesheet;
  document.head.append(style);
  const fixtureFetch = globalThis.fetch;
  const fetch = stubGlobal("fetch", (async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    const response = await fixtureFetch(input, init);
    if (url.pathname !== "/api/auth/session") return response;
    return Response.json({ ...(await response.json()), permissions: AuthStandardClientScopes });
  }) satisfies typeof globalThis.fetch);
  const dispose = () => {
    fetch[Symbol.dispose]();
    style.remove();
    environment[Symbol.dispose]();
  };
  try {
    __resetClientFailureReporterForTests();
    // The registry outlives each test; a session an earlier test failed would fail this first render.
    const sessionAtom = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
    if (appAtomRegistry.get(sessionAtom)._tag === "Failure") {
      await executeAtomQuery(appAtomRegistry, sessionAtom, { refresh: true, reportFailure: false });
    }
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    await page.viewport(1400, 900);
    const router = getRouter(
      createMemoryHistory({
        initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`],
      }),
    );
    await router.load();
    return { thread, router, imageItem, [Symbol.dispose]: dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

function captureReports() {
  const reports: ClientFailuresReportInput["reports"][number][] = [];
  const subscription = answerRpc(
    WS_METHODS.clientFailuresReport,
    (input: ClientFailuresReportInput) => {
      reports.push(...input.reports);
      return Effect.void;
    },
  );
  return { reports, [Symbol.dispose]: () => subscription[Symbol.dispose]() };
}

function interceptSession(sessionResponse: Promise<Response>) {
  const fetch = globalThis.fetch;
  return vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    return url.pathname === "/api/auth/session"
      ? sessionResponse.then((response) => response.clone())
      : fetch(input, init);
  });
}

it("client failure capture sends the rejected asset URL server tag and requested path from chat", async () => {
  using app = await setup("client-failure-asset-url", true);
  using capture = captureReports();
  const reply = Promise.withResolvers<void>();
  const mint = vi.fn((input: AssetCreateUrlInput) =>
    Effect.promise(() => reply.promise).pipe(
      Effect.andThen(
        Effect.fail(new AssetWorkspaceAssetNotFoundError({ resource: input.resource })),
      ),
    ),
  );
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, mint);
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect
    .element(screen.getByText("client-failure-asset-url: question 0"))
    .toBeInTheDocument();
  await vi.waitFor(() =>
    expect(mint).toHaveBeenCalledWith({
      resource: { _tag: "media-file", threadId: app.thread.id, path: imagePath, hostOnly: true },
    }),
  );
  using _clock = fakeTimers();
  await act(async () => reply.resolve());
  await expect.element(screen.getByText("Image unavailable", { exact: false })).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(5_000));

  expect(capture.reports).toContainEqual(
    expect.objectContaining({
      environmentId: ENVIRONMENT_ID,
      threadId: app.thread.id,
      kind: "asset-url",
      reasonCode: "AssetWorkspaceAssetNotFoundError",
      resource: imagePath,
    }),
  );
});

it.each([
  { title: "reports a session-blocked chat image without minting a URL", kind: "file-access" },
  { title: "reports a failed environment query with the session atom label", kind: "query" },
] as const)("client failure capture $title", async ({ title, kind }) => {
  using app = await setup(`client-failure-${kind}`);
  using capture = captureReports();
  const mint = vi.fn((_input: AssetCreateUrlInput) => Effect.never);
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, mint);
  const sessionAtom = environmentSession.sessionStateAtom(ENVIRONMENT_ID);
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect
    .element(screen.getByText(`Answer 0 for client-failure-${kind}.`))
    .toBeInTheDocument();
  using _clock = fakeTimers();
  using _fetch = interceptSession(
    Promise.resolve(new Response("Session fixture unavailable", { status: 502 })),
  );
  await act(async () => {
    const result = await executeAtomQuery(appAtomRegistry, sessionAtom, {
      refresh: true,
      reportFailure: false,
    });
    expect(result._tag).toBe("Failure");
    await emitThreadEvent(app.thread.id, { type: "turn-item.updated", payload: app.imageItem });
  });
  await expect.element(screen.getByText("Image unavailable", { exact: false })).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(5_000));

  const session = appAtomRegistry.get(sessionAtom);
  expect(session._tag).toBe("Failure");
  expect(
    mint.mock.calls.filter(([{ resource }]) => resource._tag === "media-file"),
    title,
  ).toEqual([]);
  const sessionMessage =
    session._tag === "Failure" ? formatEnvironmentQueryError(session.cause, mSource) : null;
  expect(capture.reports).toContainEqual(
    expect.objectContaining(
      kind === "query"
        ? { kind, surface: `environment-session-state:${ENVIRONMENT_ID}` }
        : {
            environmentId: ENVIRONMENT_ID,
            threadId: app.thread.id,
            kind,
            resource: imagePath,
            message: sessionMessage,
            // The session refused while the socket stayed up, which the phase tells apart.
            detail: { connectionPhase: "connected" },
          },
    ),
  );
});

it("client failure guard keeps client tracing configured on authenticated chat startup", async () => {
  using app = await setup("client-failure-tracing-guard");
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect
    .element(screen.getByText("client-failure-tracing-guard: question 0"))
    .toBeInTheDocument();
  await vi.waitFor(() => expect(hasDelegate()).toBe(true));
});

it("client failure capture reports a chat attachment preview whose URL mint failed", async () => {
  using app = await setup("client-failure-attachment", false, true);
  using capture = captureReports();
  const reply = Promise.withResolvers<void>();
  const mint = vi.fn((input: AssetCreateUrlInput) =>
    input.resource._tag === "attachment"
      ? Effect.promise(() => reply.promise).pipe(
          Effect.andThen(
            Effect.fail(new AssetAttachmentNotFoundError({ resource: input.resource })),
          ),
        )
      : Effect.never,
  );
  using _asset = answerRpc(WS_METHODS.assetsCreateUrl, mint);
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect
    .element(screen.getByText("client-failure-attachment: question 0"))
    .toBeInTheDocument();
  await vi.waitFor(() =>
    expect(mint).toHaveBeenCalledWith({ resource: { _tag: "attachment", attachmentId } }),
  );
  using _clock = fakeTimers();
  await act(async () => reply.resolve());
  await act(() => vi.advanceTimersByTimeAsync(5_000));

  expect(capture.reports).toContainEqual(
    expect.objectContaining({
      environmentId: ENVIRONMENT_ID,
      kind: "asset-url",
      reasonCode: "AssetAttachmentNotFoundError",
      surface: "asset:attachment",
      resource: JSON.stringify({ _tag: "attachment", attachmentId }),
    }),
  );
});

function QueryProbe({ atom }: { atom: Atom.Atom<AsyncResult.AsyncResult<string, Error>> }) {
  const query = useEnvironmentQuery(atom);
  return <p>{query.error ?? "query probe settled"}</p>;
}

it("client failure capture sends a failed query to the environment its atom reads from, once per settled failure", async () => {
  using app = await setup("client-failure-query-owner");
  using capture = captureReports();
  await using screen = await render(<AppRoot router={app.router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect
    .element(screen.getByText("client-failure-query-owner: question 0"))
    .toBeInTheDocument();
  // The label names the primary first, as a linked query's input can; the atom reads elsewhere.
  const owner = EnvironmentId.make("client-failure-query-elsewhere");
  const label = `client-failure-probe:${JSON.stringify([ENVIRONMENT_ID, { owner }])}`;
  const atom = Atom.make<AsyncResult.AsyncResult<string, Error>>(AsyncResult.initial()).pipe(
    Atom.withLabel(label),
    withEnvironmentQueryOwner(owner),
  );
  const failed = () =>
    AsyncResult.failure<string, Error>(Cause.fail(new Error("The probe query failed.")));
  using _clock = fakeTimers();
  await using probe = await render(
    <AppAtomRegistryProvider>
      <QueryProbe atom={atom} />
    </AppAtomRegistryProvider>,
    // The probe reads no route.
    { router: false },
  );
  const first = failed();
  await act(() => appAtomRegistry.set(atom, first));
  await expect.element(probe.getByText("The probe query failed.")).toBeInTheDocument();
  // A refresh keeps the failure while it waits, then fails again with the same text.
  await act(() => appAtomRegistry.set(atom, AsyncResult.waiting(first)));
  await act(() => appAtomRegistry.set(atom, failed()));
  // The owner is not connected here: its send fails, and the primary takes the report.
  await act(() => vi.advanceTimersByTimeAsync(20_000));

  const probeReports = capture.reports.filter((report) => report.surface === label);
  expect(probeReports).toEqual([
    expect.objectContaining({ kind: "query", environmentId: owner, count: 2 }),
  ]);
});

it("client failure capture reports a media load whose status probe stalls once the probe deadline passes", async () => {
  const { MEDIA_LOAD_PROBE_TIMEOUT_MS, reportMediaLoadFailure } = await import("./clientFailures");
  const probes: AbortSignal[] = [];
  using _fetch = stubGlobal("fetch", (_input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init!.signal!;
    probes.push(signal);
    return new Promise<Response>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason)),
    );
  });
  using _clock = fakeTimers();
  const observedAt = "2026-03-01T08:15:00.000Z";
  let settled: { readonly code: string; readonly detail?: unknown } | null = null;
  void reportMediaLoadFailure({
    environmentId: ENVIRONMENT_ID,
    resource: {
      _tag: "workspace-file",
      threadId: ThreadId.make("stalled-probe"),
      path: "stalled.png",
    },
    surface: "chat-image",
    url: "/stalled-probe.png",
    observedAt,
  }).then((cause) => {
    settled = cause;
  });

  await vi.advanceTimersByTimeAsync(MEDIA_LOAD_PROBE_TIMEOUT_MS - 1);
  expect(settled).toBeNull();
  await vi.advanceTimersByTimeAsync(1);

  await vi.waitFor(() =>
    expect(settled).toEqual({
      code: "media-load-failed",
      message: "The file failed to load.",
      detail: { observedAt },
    }),
  );
  expect(probes.every((signal) => signal.aborted)).toBe(true);
});
