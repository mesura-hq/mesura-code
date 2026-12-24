import { flushBrowserTasks } from "../test/browserTasks";
import { act, render as renderBrowser, type Screen } from "../../test/render";
/**
 * The plan card's route rows and Approve button, through AppRoot with the real ChatView,
 * MessagesTimeline and FactoryPlanCard over fixture thread, provider list and plan body;
 * `threadEnvironment.startTurn` is a spy, so the sent turn is read from its input. Popup
 * placement and the narrow layout are left to a real browser.
 */
import { type ReactNode } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  FACTORY_DEFAULT_TEST_ROUTES,
  FACTORY_OTHER_PLAN_DIGEST,
  FACTORY_PLAN_DIGEST,
  FACTORY_REVISED_PLAN_DIGEST,
  makeFactoryCardTurnItem,
  makeFactoryPlanPayload,
  makeFactoryRouteProviders,
  readFactoryApprovalMessage,
  writeFactoryApprovalMessage,
} from "@t3tools/client-runtime/factory/testing";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { makeFenceThreadShell } from "../test/fenceThreadShell";
import { appRootFence, installFenceFontEvents, makeFenceSession } from "../test/appRootFenceMocks";
import { makeFactoryMessageItem } from "./factoryTestFixtures";
import type { AppRouter } from "../router";

const fixture = vi.hoisted(() => ({
  thread: null as EnvironmentThreadShell | null,
  turnItems: [] as OrchestrationV2TurnItem[],
  commands: new Map<unknown, unknown>(),
  noopCommand: vi.fn(async () => ({ _tag: "Success", value: { providers: [] } })),
  startTurn: vi.fn(async (_input: unknown) => ({ _tag: "Success", value: undefined })),
  empty: [],
  threadListeners: new Set<() => void>(),
  factorySnapshots: {} as Record<string, string>,
  factorySnapshotAtoms: new Map<string, unknown>(),
  factoryRunUsage: null as unknown,
  factoryRunUsageAtoms: new Map<string, unknown>(),
  environments: [
    {
      environmentId: "factory-approval-environment",
      label: "Factory approval environment",
      connection: { phase: "connected" },
      entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget" } },
      serverConfig: {
        environment: {
          capabilities: {
            questionAttachments: true,
            attachmentUploads: true,
            fileAttachments: { maxUploadBytes: 1048576 },
          },
        },
        providers: [] as unknown[],
      },
    },
  ],
}));

vi.mock("@t3tools/client-runtime/state/session", async (importOriginal) =>
  (await import("../test/appRootFenceMocks")).mockRuntimeSession(importOriginal),
);
vi.mock("../connection/runtime", async () =>
  (await import("../test/appRootFenceMocks")).mockConnectionRuntime(),
);
vi.mock("../state/presentation", async (importOriginal) =>
  (await import("../test/appRootFenceMocks")).mockPresentation(
    importOriginal,
    fixture.environments,
  ),
);
vi.mock("../state/entities", async (importOriginal) => {
  const { factoryThreadFixtureReads } = await import("./factoryTestFixtures");
  const threadReads = factoryThreadFixtureReads(fixture);
  return {
    ...(await importOriginal<typeof import("../state/entities")>()),
    ...threadReads,
    useQuietThreadShell: threadReads.useThreadShell,
    useThreadRefs: () => fixture.empty,
    useProjects: () => fixture.empty,
    useProject: () => ({
      id: "factory-approval-project",
      environmentId: "factory-approval-environment",
      title: "Factory approval",
      workspaceRoot: "/tmp/factory-approval",
      scripts: [],
      createdAt: "2026-09-28T10:00:00.000Z",
      defaultModelSelection: { instanceId: "claudeAgent", model: "claude-fable-5-1" },
    }),
  };
});
vi.mock("../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/environments")>()),
  useEnvironments: () => ({ environments: fixture.environments, isReady: true }),
  useEnvironment: (environmentId: EnvironmentId | null) =>
    fixture.environments.find((environment) => environment.environmentId === environmentId) ?? null,
  useEnvironmentProviders: () =>
    new Map(
      fixture.environments.map((environment) => [
        environment.environmentId,
        environment.serverConfig.providers,
      ]),
    ),
  usePrimaryEnvironment: () => null,
}));
vi.mock("../state/query", async (original) =>
  (await import("../test/appRootFenceMocks")).mockQuery(original),
);
vi.mock("../state/threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/threads")>();
  const { EMPTY_ENVIRONMENT_THREAD_STATE } = await import("@t3tools/client-runtime/state/threads");
  return { ...actual, useEnvironmentThread: () => EMPTY_ENVIRONMENT_THREAD_STATE };
});
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => fixture.commands.get(command) ?? fixture.noopCommand,
}));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => fixture.noopCommand,
}));
// The plan body a `factory_card` turn item names by digest, as the server's
// factoryReadSnapshot RPC would answer it; an unknown digest stays loading.
vi.mock("../state/factory", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    factoryEnvironment: {
      // What a run used of the plans: one answer per run, or loading while none is set.
      factoryRunUsage: ({ input }: { input: { threadId: string; runId: string } }) => {
        const key = `${input.threadId}:${input.runId}:${fixture.factoryRunUsage === null ? "loading" : "ready"}`;
        let atom = fixture.factoryRunUsageAtoms.get(key);
        if (atom === undefined) {
          atom = Atom.make(
            fixture.factoryRunUsage === null
              ? AsyncResult.initial(true)
              : AsyncResult.success(fixture.factoryRunUsage),
          );
          fixture.factoryRunUsageAtoms.set(key, atom);
        }
        return atom;
      },
      factorySnapshot: ({ input }: { input: { digest: string } }) => {
        const markdown = fixture.factorySnapshots[input.digest];
        const key = `${input.digest}:${markdown === undefined ? "loading" : "ready"}`;
        let atom = fixture.factorySnapshotAtoms.get(key);
        if (atom === undefined) {
          atom = Atom.make(
            markdown === undefined
              ? AsyncResult.initial(true)
              : AsyncResult.success({ digest: input.digest, markdown }),
          );
          fixture.factorySnapshotAtoms.set(key, atom);
        }
        return atom;
      },
    },
  };
});
vi.mock("../hooks/useSettings", async (importOriginal) => {
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts/settings");
  const { DEFAULT_CLIENT_SETTINGS } = await import("@t3tools/contracts/settings");
  const settings = { ...DEFAULT_CLIENT_SETTINGS, ...DEFAULT_SERVER_SETTINGS };
  return {
    ...(await importOriginal<typeof import("../hooks/useSettings")>()),
    useEnvironmentSettings: () => settings,
    useClientSettings: (select?: (value: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
      select ? select(DEFAULT_CLIENT_SETTINGS) : DEFAULT_CLIENT_SETTINGS,
    useClientSettingsHydrated: () => true,
  };
});
vi.mock("../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => fixture.noopCommand }));
vi.mock("../hooks/useThreadActions", () => ({
  useAcknowledgeThreadWoke: () => fixture.noopCommand,
  useThreadActions: () => ({
    settleThread: fixture.noopCommand,
    pinThread: fixture.noopCommand,
    confirmAndUnpinThread: fixture.noopCommand,
  }),
}));
vi.mock("../browser/ElectronBrowserHost", () => ({ ElectronBrowserHost: () => null }));
vi.mock("../components/QuitHoldOverlay", () => ({ QuitHoldOverlay: () => null }));
vi.mock("../components/chat/ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("../components/BranchToolbar", () => ({ BranchToolbar: () => null }));

// Keep timeline rows mounted so card assertions do not depend on list virtualization.
vi.mock("@legendapp/list/react", () => ({
  useSyncLayout: () => () => {},
  LegendList: ({
    data,
    renderItem,
    ListHeaderComponent,
    ListFooterComponent,
  }: {
    data: Array<{ id: string }>;
    renderItem: (input: { item: { id: string } }) => ReactNode;
    ListHeaderComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
  }) => (
    <div>
      {ListHeaderComponent}
      {data.map((item) => (
        <div data-timeline-row={item.id} key={item.id}>
          {renderItem({ item })}
        </div>
      ))}
      {ListFooterComponent}
    </div>
  ),
}));

const { AppRoot } = await import("../AppRoot");
const { default: ChatView } = await import("../components/ChatView");
const { SidebarProvider } = await import("../components/ui/sidebar");
import { threadEnvironment } from "../state/threads";
import { useComposerDraftStore } from "../composerDraftStore";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";

const environmentId = EnvironmentId.make("factory-approval-environment");
const threadId = ThreadId.make("factory-approval-thread");
const now = "2026-09-28T10:00:00.000Z";
const PLAN_TITLE = "Plan: the Software Factory inside Mesura Code";
const PLAN_PHASES = [
  { title: "Snapshot a plan and present it to the thread", criteria: 7 },
  { title: "Render the plan card and the Factory pane on the web", criteria: 6 },
].map(({ title, criteria }) => ({
  title,
  goal: `The ${title.toLowerCase()} goal.`,
  files: ["apps/web/src/factory/FactoryPlanCard.tsx"],
  acceptance: Array.from({ length: criteria }, (_, index) => `${title}: criterion ${index + 1}.`),
}));
const PLAN_MARKDOWN = [
  `# ${PLAN_TITLE}`,
  "## Context\n\nThe developer builds with the factory from a thread.",
  "## What we will NOT build\n\nA second plan surface.",
  `## The phases\n\n\`\`\`json\n${JSON.stringify(PLAN_PHASES, null, 2)}\n\`\`\``,
].join("\n\n");
const plan = makeFactoryPlanPayload();
const threadModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-fable-5-1",
};
let root: Screen | undefined;
let container: HTMLDivElement;
let restoreDocumentFonts: () => void;

// A workspace snapshot for the project's folder, so the composer does not ask the server to refresh
// its provider list. New environment objects each time, as `useEnvironments` hands out: the React
// compiler memoizes on their identity, so mutating in place would never reach the card.
function setProviders(providers: ReadonlyArray<ServerProvider>) {
  const [environment] = fixture.environments;
  fixture.environments = [
    {
      ...environment!,
      serverConfig: {
        ...environment!.serverConfig,
        providers: providers.map((provider) => ({
          ...provider,
          workspaceSnapshots: [
            {
              cwd: "/tmp/factory-approval",
              checkedAt: now,
              skills: [],
              slashCommands: [],
            },
          ],
        })),
      },
    },
  ];
}

/** A sent message keeps the id its turn carried, as the server keeps it. */
type SentMessage = { readonly messageId: string; readonly text: string };

function setThreadMessages(messages: ReadonlyArray<string | SentMessage>) {
  fixture.turnItems = [
    ...messages.map((message, index) =>
      makeFactoryMessageItem({
        id: typeof message === "string" ? `factory-approval-message-${index}` : message.messageId,
        role: "user",
        text: typeof message === "string" ? message : message.text,
        createdAt: now,
        threadId,
      }),
    ),
    ...fixture.turnItems.filter((item) => item.type === "factory_card"),
  ];
}

async function setupBrowserFixture0() {
  restoreDocumentFonts = installFenceFontEvents();
  appRootFence.sessions.set(environmentId, makeFenceSession());
  fixture.startTurn.mockClear();
  fixture.commands.set(threadEnvironment.startTurn, fixture.startTurn);
  fixture.factorySnapshots = { [FACTORY_PLAN_DIGEST]: PLAN_MARKDOWN };
  fixture.factorySnapshotAtoms.clear();
  setProviders(makeFactoryRouteProviders());
  fixture.thread = makeFenceThreadShell({
    id: threadId,
    environmentId,
    projectId: ProjectId.make("factory-approval-project"),
    title: "Factory approval",
    modelSelection: threadModelSelection,
    createdAt: now,
  });
  fixture.turnItems = [
    makeFactoryCardTurnItem({
      id: "factory-plan:plan-md",
      threadId,
      createdAt: now,
      card: { kind: "plan", payload: makeFactoryPlanPayload() },
    }),
  ];
  container = document.createElement("div");
  document.body.append(container);

  return {
    async [Symbol.asyncDispose]() {
      await root?.[Symbol.asyncDispose]();
      root = undefined;
      container.remove();
      useComposerDraftStore
        .getState()
        .clearComposerContent(scopeThreadRef(environmentId, threadId));
      restoreDocumentFonts();
      appRootFence.sessions.delete(environmentId);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    },
  };
}

async function mountApp() {
  const route = createRootRoute({
    component: () => (
      <SidebarProvider>
        <ChatView environmentId={environmentId} threadId={threadId} routeKind="server" />
      </SidebarProvider>
    ),
  });
  const index = createRoute({ getParentRoute: () => route, path: "/" });
  const router = createRouter({
    routeTree: route.addChildren([index]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  await act(async () => {
    // AppRoot owns this fixture's memory router.
    root = await renderBrowser(null, { container, router: false });
    await root.rerender(<AppRoot router={router as unknown as AppRouter} />);
  });
}

/** The plan card's own timeline row. */
function planRow(): HTMLElement {
  const row = [...container.querySelectorAll<HTMLElement>("[data-timeline-row]")].find((entry) =>
    entry.textContent?.includes(PLAN_TITLE),
  );
  expect(row, `Expected the plan card's row; rendered: ${container.textContent}`).toBeDefined();
  return row!;
}

function combobox(label: string): HTMLElement | null {
  return planRow().querySelector<HTMLElement>(`[role="combobox"][aria-label="${label}"]`);
}

function requireCombobox(label: string): HTMLElement {
  const match = combobox(label);
  expect(match, `Expected the ${label} select; card: ${planRow().textContent}`).not.toBeNull();
  return match!;
}

function approveButton(): HTMLButtonElement | undefined {
  return [...planRow().querySelectorAll<HTMLButtonElement>("button")].find(
    (entry) => entry.textContent?.trim() === "Approve",
  );
}

function cardButton(label: string, root: HTMLElement = planRow()): HTMLButtonElement | undefined {
  return [...root.querySelectorAll<HTMLButtonElement>("button")].find(
    (entry) => entry.textContent?.trim() === label,
  );
}

function denyReasonInput(): HTMLTextAreaElement | null {
  return planRow().querySelector<HTMLTextAreaElement>(
    'textarea[aria-label="Reason for declining the plan (optional)"]',
  );
}

/** Deny, then the optional reason, then the form's Deny plan: the turn that went out. */
async function deny(reason: string) {
  await act(async () => cardButton("Deny")!.click());
  const input = denyReasonInput();
  expect(input, `Expected the reason field; card: ${planRow().textContent}`).not.toBeNull();
  if (reason !== "") await userEvent.type(input!, reason);
  const send = cardButton("Deny plan");
  expect(send?.disabled).toBe(false);
  await act(async () => send!.click());
  await vi.waitFor(() => expect(fixture.startTurn).toHaveBeenCalledOnce());
  return fixture.startTurn.mock.calls[0]![0] as {
    input: { message: SentMessage; runtimeMode?: string; interactionMode?: string };
  };
}

/** Delivers the thread's messages as the server would echo them, to every mounted reader. */
async function deliverThreadMessages(messages: ReadonlyArray<string | SentMessage>) {
  await act(async () => {
    setThreadMessages(messages);
    fixture.thread = { ...fixture.thread! };
    for (const listener of fixture.threadListeners) listener();
  });
}

function budgetInput(): HTMLInputElement | null {
  return planRow().querySelector<HTMLInputElement>('input[aria-label="Implementer budget"]');
}

/** The option labels a select offers, read while it is open, then closed again. */
async function readOptions(label: string): Promise<string[]> {
  const trigger = requireCombobox(label);
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" }));
  });
  const listboxes = [...document.querySelectorAll<HTMLElement>('[role="listbox"]')];
  const controlled = trigger.getAttribute("aria-controls");
  const listbox =
    (controlled ? document.getElementById(controlled) : null) ?? listboxes[listboxes.length - 1];
  expect(listbox, `Expected ${label} to open a list`).toBeDefined();
  const labels = [...listbox!.querySelectorAll('[role="option"]')].map(
    (option) => option.textContent?.trim() ?? "",
  );
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
  });
  return labels;
}

async function choose(label: string, optionText: string) {
  const trigger = requireCombobox(label);
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" }));
  });
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (entry) => entry.textContent?.trim() === optionText,
  );
  expect(option, `Expected ${label} to offer ${optionText}`).toBeDefined();
  await act(async () => {
    option!.click();
    await flushBrowserTasks();
  });
}

async function approve() {
  const button = approveButton();
  expect(button, `Expected Approve; card: ${planRow().textContent}`).toBeDefined();
  expect(button!.disabled).toBe(false);
  await act(async () => button!.click());
  await vi.waitFor(() => expect(fixture.startTurn).toHaveBeenCalledOnce());
  return fixture.startTurn.mock.calls[0]![0] as {
    environmentId: string;
    input: {
      threadId: string;
      message: { role: string; text: string };
      modelSelection?: unknown;
      runtimeMode?: string;
      sourceProposedPlan?: unknown;
    };
  };
}

const isClaude = (label: string) => label.startsWith("Claude");
const isCodex = (label: string) => label.startsWith("GPT");

it("phase4 web AC1 ends the plan card with implementer, reviewer and verifier rows showing the defaults", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  await mountApp();
  const row = planRow();
  // The folded phases section, the plan's last part before the routes.
  const lastPhaseLine = [...row.querySelectorAll("button")].find(
    (entry) => entry.textContent?.trim() === "The phases",
  );
  expect(lastPhaseLine).toBeDefined();
  const rows = ["Implementer", "Reviewer", "Verifier"].map((role) => ({
    role,
    model: requireCombobox(`${role} model`),
    level: requireCombobox(`${role} reasoning`),
  }));
  let previous: Element = lastPhaseLine!;
  for (const entry of rows) {
    expect(
      previous.compareDocumentPosition(entry.model) & Node.DOCUMENT_POSITION_FOLLOWING,
      `${entry.role} comes after what precedes it`,
    ).toBeTruthy();
    expect(row.textContent).toContain(entry.role);
    previous = entry.level;
  }
  // Criterion 2 through the card: newest Opus at medium, Sol at high, Luna at xhigh.
  expect(rows.map((entry) => entry.model.textContent?.trim())).toEqual([
    "Claude Opus 5.5",
    "GPT-6 Sol",
    "GPT-6 Luna",
  ]);
  expect(rows.map((entry) => entry.level.textContent?.trim())).toEqual([
    "Medium",
    "High",
    "Extra High",
  ]);
  expect(approveButton()?.disabled).toBe(false);
});

it("shows no budget field and sends no budget for a Claude implementer", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  await mountApp();
  expect(budgetInput()).toBeNull();
  const sent = await approve();
  const routes = readFactoryApprovalMessage(sent.input.message.text).routes as {
    implementer: Record<string, unknown>;
  };
  expect(routes.implementer).toMatchObject({ harness: "claude", model: "claude-opus-5-5" });
  expect(routes.implementer).not.toHaveProperty("budgetUsd");
});

it("offers every role the models of both harnesses", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  await mountApp();
  for (const label of ["Implementer model", "Reviewer model", "Verifier model"]) {
    const options = await readOptions(label);
    expect(options.some(isClaude) && options.some(isCodex), options.join(", ")).toBe(true);
  }
});

it.each(["Reviewer", "Verifier"] as const)(
  "sends a Claude %s beside a Claude implementer",
  async (role) => {
    await using _browserFixture0 = await setupBrowserFixture0();

    await mountApp();
    await choose(`${role} model`, "Claude Opus 5.5");
    const sent = await approve();
    const routes = readFactoryApprovalMessage(sent.input.message.text).routes as Record<
      "implementer" | "reviewer" | "verifier",
      Record<string, unknown>
    >;
    expect(routes.implementer).toMatchObject({ harness: "claude" });
    expect(routes[role === "Reviewer" ? "reviewer" : "verifier"]).toMatchObject({
      harness: "claude",
      model: "claude-opus-5-5",
    });
  },
);

it("phase4 web AC5 shows a role without a model as unavailable with the reason and keeps Approve disabled", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  setProviders(
    makeFactoryRouteProviders({
      codex: [
        { slug: "gpt-6-sol", name: "GPT-6 Sol" },
        { slug: "gpt-6-astra", name: "GPT-6 Astra" },
      ],
    }),
  );
  await mountApp();
  const text = planRow().textContent ?? "";
  expect(text).toMatch(/unavailable/i);
  expect(text).toMatch(/luna/i);
  expect(approveButton()?.disabled).toBe(true);
  await act(async () => approveButton()?.click());
  expect(fixture.startTurn).not.toHaveBeenCalled();
});

it("phase4 web AC6 sends one approval turn with the digest line, the routes block and the thread's model", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  await mountApp();
  const sent = await approve();
  expect(sent.environmentId).toBe(environmentId);
  expect(sent.input.threadId).toBe(threadId);
  expect(sent.input.message.role).toBe("user");
  const message = readFactoryApprovalMessage(sent.input.message.text);
  expect(message.firstLine).toBe(`Approve plan sha256:${FACTORY_PLAN_DIGEST}`);
  expect(sent.input.message.text).toContain(`Plan: ${plan.planPath}`);
  expect(sent.input.message.text).toContain(`Intent: ${plan.intentPath}`);
  expect(message.routes).toEqual(FACTORY_DEFAULT_TEST_ROUTES);
  expect(sent.input.modelSelection).toEqual(threadModelSelection);
  expect(sent.input.runtimeMode).toBe("full-access");
  expect(sent.input).not.toHaveProperty("sourceProposedPlan");
});

const approvedRoutes = {
  ...FACTORY_DEFAULT_TEST_ROUTES,
  reviewer: { harness: "codex" as const, model: "gpt-6-astra", effort: "xhigh" },
};

it("phase4 web AC7 shows the approved routes read-only and hides Approve for the approved digest", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  setThreadMessages([
    writeFactoryApprovalMessage({
      digest: FACTORY_PLAN_DIGEST,
      planPath: plan.planPath,
      intentPath: plan.intentPath,
      routes: approvedRoutes,
    }),
  ]);
  await mountApp();
  expect(approveButton()).toBeUndefined();
  expect(planRow().querySelectorAll('[role="combobox"]')).toHaveLength(0);
  expect(budgetInput()).toBeNull();
  const text = planRow().textContent ?? "";
  expect(text).toMatch(/GPT-6 Astra|gpt-6-astra/);
  expect(text).toMatch(/Extra High|xhigh/i);
  expect(text).not.toContain("Changed since approval");
});

it("phase4 web AC7 reads Changed since approval with editable rows when the plan changed after approval", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  setThreadMessages([
    writeFactoryApprovalMessage({
      digest: FACTORY_REVISED_PLAN_DIGEST,
      planPath: plan.planPath,
      intentPath: plan.intentPath,
      routes: approvedRoutes,
    }),
  ]);
  await mountApp();
  expect(planRow().textContent).toContain("Changed since approval");
  expect(requireCombobox("Implementer model")).not.toBeNull();
  expect(approveButton()?.disabled).toBe(false);
});

it("phase4 web AC7 ignores an approval of another plan file", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  setThreadMessages([
    writeFactoryApprovalMessage({
      digest: FACTORY_OTHER_PLAN_DIGEST,
      planPath: "/home/dev/plans/another-feature/plan.md",
      intentPath: "/home/dev/plans/another-feature/intent.md",
      routes: approvedRoutes,
    }),
  ]);
  await mountApp();
  expect(planRow().textContent).not.toContain("Changed since approval");
  expect(requireCombobox("Implementer model")).not.toBeNull();
  expect(approveButton()?.disabled).toBe(false);
});

it("phase4 web guard keeps the plan card's title, context, phase count and Open, with every other section folded", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  await mountApp();
  const row = planRow();
  expect(row.textContent).toContain(PLAN_TITLE);
  expect(row.textContent).toContain("The developer builds with the factory from a thread.");
  // Only the context opens, so the card stays short in the chat: the phases wait folded.
  expect(row.textContent).toContain("The phases");
  expect(row.textContent).not.toContain("Snapshot a plan and present it to the thread");
  // Every other section starts folded too.
  expect(row.textContent).toContain("What we will NOT build");
  expect(row.textContent).not.toContain("A second plan surface.");
  expect(
    [...row.querySelectorAll("button")].some((entry) => entry.textContent?.trim() === "Open"),
  ).toBe(true);
  expect(fixture.startTurn).not.toHaveBeenCalled();
});

it("phase4 web guard sends the composer's own message beside a plan card", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  const target = scopeThreadRef(environmentId, threadId);
  useComposerDraftStore.getState().setPrompt(target, "A normal follow-up");
  await mountApp();
  const send = container.querySelector<HTMLButtonElement>('button[aria-label="Submit message"]');
  expect(send).not.toBeNull();
  expect(send!.disabled).toBe(false);
  await act(async () => send!.click());
  const sentTexts = fixture.startTurn.mock.calls.map(
    (call) => (call[0] as { input: { message: { text: string } } }).input.message.text,
  );
  expect(sentTexts.some((text) => text.includes("A normal follow-up"))).toBe(true);
  expect(sentTexts.some((text) => text.includes("Approve plan sha256:"))).toBe(false);
});

it("phase4 web decision 4 shows an approval without routes as approved with sf-team choosing them", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  setThreadMessages([
    `Approve plan sha256:${FACTORY_PLAN_DIGEST}\nPlan: ${plan.planPath}\nBuild it with sf-team.`,
  ]);
  await mountApp();
  expect(approveButton()).toBeUndefined();
  expect(planRow().querySelectorAll('[role="combobox"]')).toHaveLength(0);
  expect(planRow().textContent).toMatch(/routes chosen by sf-team/i);
});

it("phase4 web decision 5 keeps Approve disabled while its turn is sent and after it went out", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  let release: (value: { _tag: string; value: undefined }) => void = () => undefined;
  fixture.startTurn.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await mountApp();
  const button = approveButton()!;
  await act(async () => button.click());
  expect(fixture.startTurn).toHaveBeenCalledOnce();
  expect(approveButton()?.disabled).toBe(true);
  await act(async () => approveButton()!.click());
  expect(fixture.startTurn).toHaveBeenCalledOnce();
  await act(async () => release({ _tag: "Success", value: undefined }));
  expect(approveButton()?.disabled).toBe(true);
});

it("phase4 web decision 5 enables Approve again when the turn could not be sent", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  fixture.startTurn.mockImplementationOnce(async () => ({ _tag: "Failure", value: undefined }));
  await mountApp();
  await act(async () => approveButton()!.click());
  await vi.waitFor(() => expect(approveButton()?.disabled).toBe(false));
  expect(fixture.startTurn).toHaveBeenCalledOnce();
});

it("phase4 web P1-1 disables Approve when an edited route's provider is turned off", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  await mountApp();
  await choose("Reviewer model", "GPT-6 Astra");
  expect(approveButton()?.disabled).toBe(false);
  setProviders(makeFactoryRouteProviders({ codexProvider: { enabled: false } }));
  await act(async () => {
    fixture.thread = { ...fixture.thread! };
    for (const listener of fixture.threadListeners) listener();
  });
  expect(planRow().textContent).toMatch(/Codex is turned off/);
  expect(approveButton()?.disabled).toBe(true);
  await act(async () => approveButton()?.click());
  expect(fixture.startTurn).not.toHaveBeenCalled();
});

it("phase4 web P1-4 says an approval's unreadable routes block could not be read", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  setThreadMessages([
    [
      `Approve plan sha256:${FACTORY_PLAN_DIGEST}`,
      `Plan: ${plan.planPath}`,
      "Build it with sf-team in this thread, with these routes:",
      "```json",
      "{ not json",
      "```",
    ].join("\n"),
  ]);
  await mountApp();
  expect(approveButton()).toBeUndefined();
  expect(planRow().textContent).toContain("The approval's routes block could not be read.");
});

it("Factory v2 approval remains unavailable on a read-only connection", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  appRootFence.sessions.set(
    environmentId,
    makeFenceSession(["orchestration:read", "filesystem:read"]),
  );
  await mountApp();
  expect(approveButton()?.disabled).toBe(true);
  await act(async () => approveButton()?.click());
  expect(fixture.startTurn).not.toHaveBeenCalled();
});

it("Factory v2 approval disables when the destination operate grant is revoked", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  await mountApp();
  expect(approveButton()?.disabled).toBe(false);
  await act(async () => {
    appRootFence.sessions.set(
      environmentId,
      makeFenceSession(["orchestration:read", "filesystem:read"]),
    );
    for (const listener of appRootFence.threadListeners) listener();
  });
  expect(approveButton()?.disabled).toBe(true);
  await act(async () => approveButton()?.click());
  expect(fixture.startTurn).not.toHaveBeenCalled();
});

it("walks the plan card's fold headings from the keyboard, opening and closing them", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  await mountApp();
  const row = planRow();
  const heading = (text: string) => {
    const match = [...row.querySelectorAll<HTMLElement>("[data-fold-trigger]")].find(
      (entry) => entry.textContent?.trim() === text,
    );
    expect(match, `Expected a ${text} heading`).toBeDefined();
    return match!;
  };
  const press = async (key: string) =>
    act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key }));
      await flushBrowserTasks();
    });

  const context = heading("Context");
  context.focus();
  await press("ArrowDown");
  const second = document.activeElement as HTMLElement;
  expect(second).not.toBe(context);
  expect(second.hasAttribute("data-fold-trigger")).toBe(true);
  expect(second.hasAttribute("data-panel-open")).toBe(false);

  await press("l");
  expect(second.hasAttribute("data-panel-open")).toBe(true);
  await press("h");
  expect(second.hasAttribute("data-panel-open")).toBe(false);

  await press("k");
  expect(document.activeElement).toBe(context);
});

it("Deny sends the plan's Deny message with the reason, keeping the thread's model and modes", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  await mountApp();
  expect(denyReasonInput()).toBeNull();
  const sent = await deny("Too broad.");
  expect(sent.input.message.text).toBe(
    [
      `Deny plan sha256:${FACTORY_PLAN_DIGEST}`,
      `Plan: ${plan.planPath}`,
      "The user declined this plan. Do not build it. Revise the plan to address the reason below, then present the revised plan again.",
      "Reason:",
      "Too broad.",
    ].join("\n"),
  );
  expect(sent.input.runtimeMode).toBe("full-access");
  expect(sent.input.interactionMode).toBe(fixture.thread!.interactionMode);
  // Approve and Deny wait for the denial to come back.
  await vi.waitFor(() => expect(approveButton()?.disabled).toBe(true));
});

it("Deny without a reason tells the agent to stop and wait", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  await mountApp();
  const sent = await deny("");
  expect(sent.input.message.text).toBe(
    [
      `Deny plan sha256:${FACTORY_PLAN_DIGEST}`,
      `Plan: ${plan.planPath}`,
      "The user declined this plan. Do not build it, and do not wait for its approval. Wait for the user's next message.",
    ].join("\n"),
  );
});

it("Cancel and Escape close the reason field without sending, and keep Approve", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  await mountApp();
  await act(async () => cardButton("Deny")!.click());
  expect(approveButton()).toBeUndefined();
  await act(async () => cardButton("Cancel")!.click());
  expect(denyReasonInput()).toBeNull();
  expect(approveButton()?.disabled).toBe(false);
  await act(async () => cardButton("Deny")!.click());
  await userEvent.type(denyReasonInput()!, "Draft{Escape}");
  expect(denyReasonInput()).toBeNull();
  expect(fixture.startTurn).not.toHaveBeenCalled();
});

it("folds a declined plan to one line that opens it with Approve alone, and Approve takes the denial back", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  await mountApp();
  await deny("Too broad.");
  const denial = (fixture.startTurn.mock.calls[0]![0] as { input: { message: SentMessage } }).input
    .message;
  await deliverThreadMessages([denial]);

  const line = planRow();
  expect(line.textContent).toContain("Plan declined");
  expect(line.textContent).toContain(PLAN_TITLE);
  expect(line.textContent).not.toContain("The phases");
  expect(approveButton()).toBeUndefined();
  const opener = line.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
  expect(opener).not.toBeNull();
  await act(async () => opener!.click());

  expect(planRow().textContent).toContain("The phases");
  expect(planRow().textContent).toContain("Declined");
  expect(planRow().textContent).toContain("Too broad.");
  expect(cardButton("Deny")).toBeUndefined();
  // The denial came back, so its send no longer holds Approve.
  expect(approveButton()?.disabled).toBe(false);
  await act(async () => approveButton()!.click());
  await vi.waitFor(() => expect(fixture.startTurn).toHaveBeenCalledTimes(2));
  const approval = (fixture.startTurn.mock.calls[1]![0] as { input: { message: SentMessage } })
    .input.message;
  expect(readFactoryApprovalMessage(approval.text).firstLine).toBe(
    `Approve plan sha256:${FACTORY_PLAN_DIGEST}`,
  );
  await deliverThreadMessages([denial, approval]);
  expect(planRow().textContent).toContain("Routes for this build");
  expect(planRow().textContent).not.toContain("Plan declined");
});

it("folds the card when a Deny message follows its approval", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  setThreadMessages([
    writeFactoryApprovalMessage({
      digest: FACTORY_PLAN_DIGEST,
      planPath: plan.planPath,
      intentPath: plan.intentPath,
      routes: approvedRoutes,
    }),
    `Deny plan sha256:${FACTORY_PLAN_DIGEST}\nPlan: ${plan.planPath}`,
  ]);
  await mountApp();
  expect(planRow().textContent).toContain("Plan declined");
  expect(approveButton()).toBeUndefined();
});

it("keeps Deny unavailable on a read-only connection", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  appRootFence.sessions.set(
    environmentId,
    makeFenceSession(["orchestration:read", "filesystem:read"]),
  );
  await mountApp();
  expect(cardButton("Deny")?.disabled).toBe(true);
  await act(async () => cardButton("Deny")?.click());
  expect(denyReasonInput()).toBeNull();
  expect(fixture.startTurn).not.toHaveBeenCalled();
});

it("folds the opened card again when a newer denial follows its approval", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  const denial = `Deny plan sha256:${FACTORY_PLAN_DIGEST}\nPlan: ${plan.planPath}`;
  const approval = writeFactoryApprovalMessage({
    digest: FACTORY_PLAN_DIGEST,
    planPath: plan.planPath,
    intentPath: plan.intentPath,
    routes: approvedRoutes,
  });
  setThreadMessages([denial]);
  await mountApp();
  await act(async () =>
    planRow().querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click(),
  );
  expect(approveButton()?.disabled).toBe(false);
  await deliverThreadMessages([denial, approval]);
  expect(planRow().textContent).toContain("Routes for this build");
  await deliverThreadMessages([denial, approval, denial]);
  expect(planRow().textContent).toContain("Plan declined");
  expect(approveButton()).toBeUndefined();
});

it("lets a Deny message decide only once it is delivered, not while it waits in the queue", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  const held = {
    ...makeFactoryMessageItem({
      id: "factory-approval-held-denial",
      role: "user",
      text: `Deny plan sha256:${FACTORY_PLAN_DIGEST}\nPlan: ${plan.planPath}`,
      createdAt: now,
      threadId,
    }),
    inputIntent: "queued_turn" as const,
    status: "pending" as const,
  };
  fixture.turnItems = [...fixture.turnItems, held];
  await mountApp();
  expect(planRow().textContent).not.toContain("Plan declined");
  expect(approveButton()?.disabled).toBe(false);
});

it("folds the card for a new denial after the opened one was rewound", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  const text = `Deny plan sha256:${FACTORY_PLAN_DIGEST}\nPlan: ${plan.planPath}`;
  await mountApp();
  await deliverThreadMessages([{ messageId: "factory-approval-denial-a", text }]);
  await act(async () =>
    planRow().querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click(),
  );
  expect(approveButton()).toBeDefined();
  await deliverThreadMessages([]);
  await deliverThreadMessages([{ messageId: "factory-approval-denial-b", text }]);
  expect(planRow().textContent).toContain("Plan declined");
  expect(approveButton()).toBeUndefined();
});

it("releases Approve and Deny once the server holds the sent denial, even while it waits in the queue", async () => {
  await using _browserFixture0 = await setupBrowserFixture0();

  await mountApp();
  const sent = await deny("");
  expect(approveButton()?.disabled).toBe(true);
  const held = {
    ...makeFactoryMessageItem({
      id: sent.input.message.messageId,
      role: "user",
      text: sent.input.message.text,
      createdAt: now,
      threadId,
    }),
    inputIntent: "queued_turn" as const,
    status: "pending" as const,
  };
  await act(async () => {
    fixture.turnItems = [...fixture.turnItems, held];
    fixture.thread = { ...fixture.thread! };
    for (const listener of fixture.threadListeners) listener();
  });
  // The held denial decides nothing yet, and a cancelled one never will: the buttons are free.
  expect(planRow().textContent).not.toContain("Plan declined");
  expect(approveButton()?.disabled).toBe(false);
  // Removing the queued denial, or a snapshot that no longer lists it, does not hold them again.
  await act(async () => {
    fixture.turnItems = fixture.turnItems.filter((item) => item !== held);
    fixture.thread = { ...fixture.thread! };
    for (const listener of fixture.threadListeners) listener();
  });
  expect(approveButton()?.disabled).toBe(false);
  expect(cardButton("Deny")?.disabled).toBe(false);
});
