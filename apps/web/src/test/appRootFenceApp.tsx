import "../index.css";
import "../mesura.css";

import { render as renderBrowser, type Screen } from "../../test/render";
import { focusTestWindow } from "./windowFocus";
import { installCommandPaletteCommands } from "../shortcuts/commandPaletteCommands";

import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from "@tanstack/react-router";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "@t3tools/client-runtime/state/threads";
import { makeThreadRequestsResolvedAnnouncer } from "@t3tools/client-runtime/state/thread-requests";

import type { AppRouter } from "../router";
import { AppRoot } from "../AppRoot";
import { AppRouteModal } from "../components/AppRouteModal";
import { AppSidebarLayout } from "../components/AppSidebarLayout";
import { CommandPalette } from "../components/CommandPalette";
import { CustomSnoozeDialogHost } from "../components/LazyRootDialogs";
import { Route as ChatLayoutRoute } from "../routes/_chat";
import {
  appRootFence,
  FENCE_ENVIRONMENT_ID,
  FENCE_PROJECT_ID,
  installFenceFontEvents,
} from "./appRootFenceMocks";
import { makeFenceThreadProjection, makeFenceThreadShell } from "./fenceThreadShell";

/**
 * Mounting the real app over `appRootFenceMocks.tsx`. Import it statically
 * from a fence that wires up those mocks: it loads the app, which must find
 * every mock in place.
 */

export const fenceEnvironmentId = EnvironmentId.make(FENCE_ENVIRONMENT_ID);
const now = "2026-10-08T12:00:00.000Z";

export function makeMessage(id: string, role: "user" | "assistant", text: string) {
  return {
    id: MessageId.make(id),
    role,
    text,
    turnId: null,
    streaming: false,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Registers a v2 shell and detail with local message turn items, and returns its id.
 * `options` places it in another project or overrides shell fields such as its run status.
 */
export function addFenceThread(
  id: string,
  title: string,
  messages: ReadonlyArray<ReturnType<typeof makeMessage>>,
  options: {
    readonly projectId?: string;
    readonly createdAt?: string;
    readonly overrides?: Partial<OrchestrationV2ThreadShell>;
  } = {},
): ThreadId {
  const threadId = ThreadId.make(id);
  const shell = makeFenceThreadShell({
    id: threadId,
    environmentId: fenceEnvironmentId,
    projectId: ProjectId.make(options.projectId ?? FENCE_PROJECT_ID),
    title,
    createdAt: options.createdAt ?? now,
    overrides: {
      itemCount: messages.length,
      visibleItemCount: messages.length,
      ...options.overrides,
    },
  });
  const conversationMessages = messages.map((message): OrchestrationV2ConversationMessage => ({
    id: message.id,
    threadId,
    runId: null,
    nodeId: null,
    role: message.role,
    text: message.text,
    attachments: [],
    streaming: message.streaming,
    createdBy: message.role === "user" ? "user" : "agent",
    creationSource: "web",
    createdAt: DateTime.makeUnsafe(message.createdAt),
    updatedAt: DateTime.makeUnsafe(message.updatedAt),
  }));
  const turnItems = conversationMessages.map((message, ordinal): OrchestrationV2TurnItem => {
    const base = {
      id: TurnItemId.make(`message:${message.id}`),
      threadId,
      runId: message.runId,
      nodeId: message.nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: null,
      startedAt: message.createdAt,
      completedAt: message.updatedAt,
      updatedAt: message.updatedAt,
      messageId: message.id,
      text: message.text,
      attachments: message.attachments,
    };
    return message.role === "user"
      ? {
          ...base,
          type: "user_message",
          createdBy: message.createdBy,
          creationSource: message.creationSource,
          inputIntent: "turn_start",
        }
      : { ...base, type: "assistant_message", streaming: message.streaming };
  });
  const projection = makeFenceThreadProjection(shell, {
    messages: conversationMessages,
    turnItems,
    visibleTurnItems: turnItems.map((item, position) => ({
      item,
      position,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: item.id,
    })),
  });
  publishFenceThreadProjection(projection);
  return threadId;
}

/**
 * Mirrors `routes/__root.tsx` and the real `_chat.tsx` layout. The leaf route renders nothing, as
 * the real thread route does, so navigation keeps one ChatView mounted across thread changes.
 */
export function createFenceRouter(firstThreadId: ThreadId) {
  const route = createRootRoute({
    component: () => (
      <>
        <CustomSnoozeDialogHost />
        <CommandPalette>
          <AppSidebarLayout>
            <Outlet />
          </AppSidebarLayout>
        </CommandPalette>
      </>
    ),
  });
  const chatLayout = createRoute({
    getParentRoute: () => route,
    id: "_chat",
    component: ChatLayoutRoute.options.component!,
  });
  const thread = createRoute({
    getParentRoute: () => chatLayout,
    path: "/$environmentId/$threadId",
    component: () => null,
  });
  // A Settings modal over the thread that opened it, as the real `_chat.settings` route is.
  const settings = createRoute({
    getParentRoute: () => chatLayout,
    path: "/settings",
    component: () => (
      <AppRouteModal label="Settings">
        <button data-testid="settings-control">Save</button>
      </AppRouteModal>
    ),
  });
  return createRouter({
    routeTree: route.addChildren([chatLayout.addChildren([thread, settings])]),
    history: createMemoryHistory({
      initialEntries: [`/${fenceEnvironmentId}/${firstThreadId}`],
    }),
  });
}

export type FenceRouter = ReturnType<typeof createFenceRouter>;

/**
 * Renders AppRoot on `threadId` into `container`, with Vim mode as given.
 * The caller settles the app afterwards, on its own clock.
 */
export async function renderFenceApp(
  container: HTMLElement,
  threadId: ThreadId,
  { vimMode }: { vimMode: boolean },
): Promise<{ root: Screen; router: FenceRouter }> {
  // The shared browser fixture lasts for this test environment, as document does.
  installFenceFontEvents();
  await focusTestWindow();
  appRootFence.vimMode = vimMode;
  appRootFence.openThreadId = threadId;
  const router = createFenceRouter(threadId);
  await router.load();
  // AppRoot owns this fixture's memory router.
  const root = await renderBrowser(<AppRoot router={router as unknown as AppRouter} />, {
    container,
    router: false,
  });
  // Upstream moved palette registration from React into appInit. The fixture owns its lifetime.
  const disposePaletteCommands = installCommandPaletteCommands(router);
  const disposeRoot = root[Symbol.asyncDispose].bind(root);
  root[Symbol.asyncDispose] = async () => {
    disposePaletteCommands();
    await disposeRoot();
  };
  return { root, router };
}

/** Publishes a detail projection and its corresponding shell through both fixture sources. */
export function publishFenceThreadProjection(
  projection: OrchestrationV2ThreadProjection,
  environmentId = fenceEnvironmentId,
) {
  const threadId = projection.thread.id;
  // Detail threads omit shell summary fields. The shared shell fixture supplies
  // those defaults and preserves the projection's supplied metadata and summaries.
  appRootFence.threads.set(
    threadId,
    makeFenceThreadShell({
      environmentId,
      id: threadId,
      projectId: projection.thread.projectId,
      overrides: projection.thread,
    }),
  );
  appRootFence.threadStates.set(threadId, {
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    status: "live",
    data: Option.some(projection),
  });
  for (const listener of appRootFence.threadListeners) listener();
  announceFenceThreadRequests(environmentId, threadId);
}

const fenceRequestAnnouncers = new Map<
  string,
  ReturnType<typeof makeThreadRequestsResolvedAnnouncer>
>();

/** A fresh detail stream, as after a reload: its first live projection announces again. */
export function restartFenceThreadAnnouncer(environmentId: EnvironmentId, threadId: ThreadId) {
  fenceRequestAnnouncers.delete(`${environmentId}:${threadId}`);
}

/**
 * Announces resolved requests as the real thread stream does: from a live projection or a
 * deletion only. Call it after changing a thread's fixture state by hand.
 */
export function announceFenceThreadRequests(environmentId: EnvironmentId, threadId: ThreadId) {
  const state = appRootFence.threadStates.get(threadId);
  if (state === undefined) return;
  const key = `${environmentId}:${threadId}`;
  let announce = fenceRequestAnnouncers.get(key);
  if (announce === undefined) {
    announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
    fenceRequestAnnouncers.set(key, announce);
  }
  if (state.status === "deleted") announce("deleted");
  else if (state.status === "live" && Option.isSome(state.data))
    announce(state.data.value.runtimeRequests);
}
