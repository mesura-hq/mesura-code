// Entry points: AppRoot with the production thread, Settings About and Connections routes.
import "./index.css";
import "./mesura.css";
// The thread route loads ChatView lazily.
import "./components/ChatView";
import { AuthEnvironmentMaintainScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { StableUpdateCoordinatorError } from "@t3tools/contracts/stableUpdates";
import {
  serializePersistedStableUpdateOperation,
  STABLE_UPDATE_OPERATION_STORAGE_KEY,
} from "@t3tools/client-runtime/stable-updates";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { COMPOSER_DRAFT_STORAGE_KEY, useComposerDraftStore } from "./composerDraftStore";
import { openCommandPalette } from "./commandPaletteBus";
import { configureKeyEngine, installKeyEngine } from "./keys/keyEngine";
import { installNativeFocus } from "./keys/nativeFocus";
import { focusPane } from "./lib/paneFocus";
import { installPageInputObserver } from "./pushNotifications/pageInput";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { refreshStableUpdateStatus } from "./stableUpdates/store";
import { readEnvironmentScope, readPreparedConnection } from "./state/session";
import { dispatchedCommands } from "../test/fakeEnvironment";
import {
  aboutPath,
  authorizeFromKeyboard,
  mountStableUpdatesApp,
  setupStableUpdates,
  stableFence,
  tap,
  updateButton,
} from "../test/stableUpdatesFixture";

// Production startup listener order (`src/main.tsx`): page input observer -> key engine -> native focus.
installPageInputObserver();
installKeyEngine();
installNativeFocus();

const hostsButton = () => page.getByRole("button", { name: "Hosts", exact: true });
const composer = () => page.getByTestId("composer-editor");
const cancelButton = () => page.getByRole("button", { name: /cancel (?:stable )?update/i });
const retryButton = () => page.getByRole("button", { name: /^retry(?: update| recovery)?$/i });
const authorizeRevisionButton = (revision: string) =>
  page.getByRole("button", { name: new RegExp(`^authorize ${revision.slice(0, 7)}$`, "i") });
const historyHeading = () => page.getByRole("heading", { name: /update history/i });

it.each(["desktop keyboard", "Pixel 7 touch"])(
  "stable updates phase 5 AC1 web fence: Hosts activates Vigilia once using %s",
  async (input) => {
    if (input === "desktop keyboard") {
      await using fixture = await setupStableUpdates({ laptopPrimary: true });
      await page.viewport(1440, 900);
      const { app } = await mountStableUpdatesApp();
      await using _app = app;
      await authorizeFromKeyboard(fixture);
      return;
    }
    await using fixture = await setupStableUpdates();
    // Playwright Pixel 7 CSS viewport and native Chromium touch input.
    await page.viewport(412, 915);
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await using _touch = {
      [Symbol.asyncDispose]: async () => {
        await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
      },
    };
    const { app } = await mountStableUpdatesApp();
    await using _app = app;
    const toggle = page.getByRole("button", { name: "Toggle main sidebar", exact: true });
    await expect.element(toggle).toBeVisible();
    await tap(toggle);
    await expect.element(hostsButton()).toBeVisible();
    await vi.waitFor(() =>
      expect(updateButton().elements(), "one stable update control on Pixel 7").toHaveLength(1),
    );
    using _reply = fixture.holdAuthorize();
    await tap(updateButton());
    await vi.waitFor(() =>
      expect(fixture.authorized).toEqual([
        {
          host: fixture.vigilia,
          input: expect.objectContaining({ revision: stableFence.revision }),
        },
      ]),
    );
  },
);

it("stable updates phase 5 AC2 fence: a read-only session cannot activate and the operator keeps a draft through cancellation and reconnect", async () => {
  {
    await using fixture = await setupStableUpdates({ canMaintain: false });
    await page.viewport(1440, 900);
    const { app } = await mountStableUpdatesApp();
    await using _app = app;
    await expect.element(hostsButton()).toBeVisible();
    await vi.waitFor(() =>
      expect(readEnvironmentScope(fixture.vigilia, AuthOrchestrationReadScope)).toBe(true),
    );
    expect(readEnvironmentScope(fixture.vigilia, AuthEnvironmentMaintainScope)).toBe(false);
    for (const button of updateButton().elements()) {
      expect(button.matches(":disabled, [aria-disabled=true]")).toBe(true);
      (button as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
    }
    expect(fixture.authorized).toEqual([]);
  }

  await using fixture = await setupStableUpdates();
  const privateText = "Private unsent approval notes";
  await page.viewport(1440, 900);
  fixture.prepare();
  {
    const { app } = await mountStableUpdatesApp();
    await using _app = app;
    await expect.element(composer()).toBeVisible();
    await userEvent.click(composer());
    await userEvent.keyboard(privateText);
    await expect.element(composer()).toHaveTextContent(privateText);
    await vi.waitFor(() =>
      expect(
        page.getByText(/preparing (?:the )?(?:stable )?update/i).query(),
        "the operator sees that the update is preparing",
      ).not.toBeNull(),
    );
    await vi.waitFor(() => {
      for (const host of [fixture.vigilia, fixture.laptop]) {
        expect(fixture.reports.some((report) => report.host === host && report.input.inUse)).toBe(
          true,
        );
      }
      expect(
        fixture.reports.some(
          ({ host, input }) => host === fixture.vigilia && input.unsavedDrafts.length > 0,
        ),
      ).toBe(true);
    });
    const draftReport = fixture.reports.find(
      ({ host, input }) => host === fixture.vigilia && input.unsavedDrafts.length > 0,
    )!;
    expect(draftReport.input.unsavedDrafts).toHaveLength(1);
    expect(JSON.stringify(fixture.reports)).not.toContain(privateText);
    expect(
      fixture.reports
        .filter(({ host }) => host === fixture.laptop)
        .every(({ input }) => input.unsavedDrafts.length === 0),
    ).toBe(true);
    window.dispatchEvent(new Event("beforeunload"));
    expect(window.localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)).toContain(privateText);
  }

  // A fresh router and atom registry simulate reopening the app in the same browser.
  // Rehydrate the persisted composer store before checking the editor.
  appAtomRegistry.reset();
  const persistence = useComposerDraftStore.persist;
  const storage = persistence.getOptions().storage!;
  persistence.setOptions({ storage: { ...storage, setItem: () => undefined } });
  try {
    useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
    await persistence.rehydrate();
  } finally {
    persistence.setOptions({ storage });
  }
  fixture.waitForApproval();
  const { app } = await mountStableUpdatesApp();
  await using _app = app;
  await expect.element(composer()).toHaveTextContent(privateText);
  await expect.element(page.getByText(/waiting.*approval|approval.*pending/i)).toBeVisible();
  await userEvent.click(cancelButton());
  await vi.waitFor(() =>
    expect(fixture.cancelled).toEqual([
      { host: fixture.vigilia, input: expect.objectContaining({ updateId: stableFence.updateId }) },
    ]),
  );
  await expect.element(page.getByText(/update cancel(?:l)?ed/i)).toBeVisible();

  // Even after a status refresh where activeAttempt is undefined, the cancelled result stays visible.
  await refreshStableUpdateStatus(fixture.vigilia);
  await expect.element(page.getByText(/update cancel(?:l)?ed/i)).toBeVisible();

  fixture.beginCut();
  await refreshStableUpdateStatus(fixture.vigilia);
  await expect.element(page.getByText(/restarting|cutover/i)).toBeVisible();
  await expect.element(cancelButton()).not.toBeInTheDocument();
  const generation = fixture.connections.get(fixture.vigilia)!.generation;
  fixture.disconnect(fixture.vigilia);
  await expect.element(page.getByText(/reconnecting/i)).toBeVisible();
  fixture.rollBack();
  fixture.reconnect(fixture.vigilia);
  await vi.waitFor(() =>
    expect(fixture.connections.get(fixture.vigilia)?.generation).toBeGreaterThan(generation),
  );
  await vi.waitFor(() =>
    expect(
      fixture.reports.some(
        ({ host, generation: current, input }) =>
          host === fixture.vigilia && current > generation && input.unsavedDrafts.length === 1,
      ),
    ).toBe(true),
  );
  await expect
    .element(page.getByText(/rolled back|restored (?:the )?previous version/i))
    .toBeVisible();
  await expect.element(authorizeRevisionButton(stableFence.revision)).toBeVisible();
  await expect.element(composer()).toHaveTextContent(privateText);
});

it("stable updates phase 5 AC3 fence: Settings preserves host intervals and opens and controls recovery by thread", async () => {
  await using fixture = await setupStableUpdates();
  await page.viewport(1440, 900);
  fixture.partialRecovery();
  const { app, router } = await mountStableUpdatesApp(aboutPath);
  await using _app = app;
  await expect.element(page.getByRole("button", { name: /^Copy version/ })).toBeVisible();
  await vi.waitFor(() =>
    expect(
      historyHeading().query(),
      "the mounted Settings route exposes stable update history",
    ).not.toBeNull(),
  );

  const vigilia = page.getByRole("group", { name: /Vigilia/i });
  const laptop = page.getByRole("group", { name: /Laptop/i });
  await expect.element(vigilia).toMatchTextContent(stableFence.vigiliaPrevious.slice(0, 7));
  await expect.element(laptop).toMatchTextContent(stableFence.laptopPrevious.slice(0, 7));
  for (const host of [vigilia, laptop]) {
    await expect.element(host).toMatchTextContent(stableFence.revision.slice(0, 7));
  }
  const [common, laptopOnly] = stableFence.pullRequests;
  for (const host of [vigilia, laptop]) {
    await expect
      .element(host.getByRole("link", { name: new RegExp(`${common!.number}.*${common!.title}`) }))
      .toHaveAttribute("href", common!.url);
  }
  await expect
    .element(
      laptop.getByRole("link", { name: new RegExp(`${laptopOnly!.number}.*${laptopOnly!.title}`) }),
    )
    .toHaveAttribute("href", laptopOnly!.url);
  await expect
    .element(vigilia.getByRole("link", { name: new RegExp(laptopOnly!.title) }))
    .not.toBeInTheDocument();

  await expect.element(vigilia).toMatchTextContent(/(?:interruption|downtime).*23\s*s/i);
  for (const outcome of ["resumed", "completed", "pending"]) {
    await expect
      .element(vigilia)
      .toMatchTextContent(new RegExp(`(?:1\\s*${outcome}|${outcome}\\s*1)`, "i"));
  }
  await expect
    .element(laptop)
    .toMatchTextContent(/recovery report (?:unavailable|pending|missing)|no recovery report/i);
  await expect.element(page.getByText(/supervisor.*active|review in progress/i)).toBeVisible();
  await userEvent.click(
    page.getByRole("button", { name: /(?:show|view) (?:update |recovery )?details/i }),
  );
  const pending = page.getByRole("group", { name: new RegExp(stableFence.thread.id) });
  await expect.element(pending).toMatchTextContent(/pending/i);
  await expect.element(page.getByText(/uncertain/i)).toBeVisible();

  using _reply = fixture.holdRetry();
  const retry = pending.getByRole("button", { name: /retry/i });
  await userEvent.dblClick(retry);
  await vi.waitFor(() =>
    expect(fixture.retried).toEqual([
      {
        host: fixture.vigilia,
        input: {
          updateId: stableFence.updateId,
          environmentId: fixture.vigilia,
          threadId: stableFence.thread.id,
          originalRunId: stableFence.pendingRun,
        },
      },
    ]),
  );
  await userEvent.click(
    page.getByRole("button", { name: /stop (?:the )?supervisor|stop review/i }),
  );
  await vi.waitFor(() => {
    expect(fixture.stoppedSupervisors).toEqual([
      { host: fixture.vigilia, input: { updateId: stableFence.updateId } },
    ]);
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "run.interrupt",
        threadId: stableFence.supervisorThread.id,
        runId: stableFence.supervisorRun,
      }),
    );
  });
  await expect.element(page.getByText(/supervisor stopped/i)).toBeVisible();
  await userEvent.click(pending.getByRole("link", { name: /open thread|stable-fence-approval/i }));
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${fixture.vigilia}/${stableFence.thread.id}`),
  );
});

it("stable updates phase 5 AC4 fence: the missing laptop, five-minute deferral and partial recovery stay distinct", async () => {
  await using fixture = await setupStableUpdates();
  await page.viewport(1440, 900);
  fixture.disconnect(fixture.laptop);
  fixture.timeOutWithLaptopOffline();
  const { app, router } = await mountStableUpdatesApp();
  await using _app = app;
  await expect.element(composer()).toBeVisible();
  await expect.element(page.getByText(/(?:laptop.*offline|laptop.*disconnected)/i)).toBeVisible();
  await vi.waitFor(() =>
    expect(
      page.getByText(/five minutes|5 minutes|timed out waiting/i).query(),
      "the user sees why the prepared update deferred after five minutes",
    ).not.toBeNull(),
  );
  await expect.element(composer()).toHaveAttribute("contenteditable", "true");
  expect(fixture.authorized).toEqual([]);
  expect(fixture.retried).toEqual([]);
  await userEvent.click(retryButton());
  await vi.waitFor(() =>
    expect(fixture.retried).toEqual([
      {
        host: fixture.vigilia,
        input: { updateId: stableFence.updateId, environmentId: fixture.vigilia },
      },
    ]),
  );
  expect(fixture.authorized).toEqual([]);

  fixture.partialRecovery(true);
  await router.navigate({ to: "/settings/about" });
  await expect.element(historyHeading()).toBeVisible();
  const vigilia = page.getByRole("group", { name: /Vigilia/i });
  const laptop = page.getByRole("group", { name: /Laptop/i });
  await expect.element(vigilia).toMatchTextContent(stableFence.revision.slice(0, 7));
  await expect.element(laptop).toMatchTextContent(stableFence.laptopPrevious.slice(0, 7));
  await expect.element(vigilia).not.toMatchTextContent(stableFence.newerMain.slice(0, 7));
  await expect.element(vigilia).toMatchTextContent(/(?:1 pending|pending\s*1)/i);
  await expect.element(page.getByText(/supervisor.*pending|review deferred/i)).toBeVisible();
  fixture.partialRecovery();
  fixture.reconnect(fixture.laptop);
  await vi.waitFor(() => expect(fixture.connections.get(fixture.laptop)).toBeDefined());
  await expect.element(laptop).toMatchTextContent(stableFence.revision.slice(0, 7));
  await expect.element(laptop).not.toMatchTextContent(stableFence.newerMain.slice(0, 7));
});

it("stable updates phase 5 regression: mixed host states, verification failure, explicit rollback authorization, late evidence, and preserved refusal errors", async () => {
  await using fixture = await setupStableUpdates();
  await page.viewport(1440, 900);

  // 1. Committed Vigilia + pending offline Laptop must not claim complete install,
  // and cancelling while Laptop is offline must remain in-progress ("Cancelling update") until Laptop reconnects (P2-3).
  fixture.committedWithPendingOffline();
  const { app, router } = await mountStableUpdatesApp();
  await using _app = app;
  await expect.element(page.getByText(/waiting for offline host/i)).toBeVisible();
  await expect.element(page.getByText(/installed: vigilia/i)).toBeVisible();
  await expect.element(page.getByText(/offline: laptop/i)).toBeVisible();
  await expect.element(page.getByText(/stable update installed/i)).not.toBeInTheDocument();
  await expect.element(cancelButton()).toBeVisible();
  await userEvent.click(cancelButton());
  await vi.waitFor(() =>
    expect(fixture.cancelled).toEqual([
      { host: fixture.vigilia, input: expect.objectContaining({ updateId: stableFence.updateId }) },
    ]),
  );
  // While Laptop has not reconnected, cancellation stays pending (never falsely terminal).
  expect(fixture.snapshot().activeAttempt).toBeDefined();
  await expect.element(page.getByText(/cancelling update/i)).toBeVisible();
  await expect.element(page.getByText(/installed: vigilia/i)).toBeVisible();
  await expect.element(authorizeRevisionButton(stableFence.newerMain)).not.toBeInTheDocument();
  // Reconnecting Laptop acknowledges the pending cancellation.
  fixture.reconnect(fixture.laptop);
  await refreshStableUpdateStatus(fixture.vigilia);
  expect(fixture.snapshot().activeAttempt).toBeUndefined();
  expect(fixture.snapshot().latestAttempt?.hosts.map((h) => h.status)).toEqual([
    "committed",
    "cancelled",
  ]);
  await expect.element(page.getByText(/remaining update cancelled/i)).toBeVisible();

  // 2. Rolled-back Vigilia + pending offline Laptop with newer main must NOT offer Retry for newer main,
  // and must keep Authorize newerMain unavailable until offline cancel is acknowledged.
  fixture.rolledBackWithPendingOffline();
  await refreshStableUpdateStatus(fixture.vigilia);
  await expect.element(page.getByText(/rolled back to previous version/i)).toBeVisible();
  await expect.element(page.getByText(/offline: laptop/i)).toBeVisible();
  await expect.element(retryButton()).not.toBeInTheDocument();
  await expect.element(authorizeRevisionButton(stableFence.newerMain)).not.toBeInTheDocument();
  await expect.element(cancelButton()).toBeVisible();
  await userEvent.click(cancelButton());
  await expect.element(authorizeRevisionButton(stableFence.newerMain)).not.toBeInTheDocument();
  fixture.reconnect(fixture.laptop);
  await refreshStableUpdateStatus(fixture.vigilia);
  // Once the remaining pending host acknowledges cancellation, authorizing the exact newer main revision becomes available.
  await expect.element(authorizeRevisionButton(stableFence.newerMain)).toBeVisible();
  await expect.element(retryButton()).not.toBeInTheDocument();

  // 3. Verification failure explains the failure instead of spinning in Preparing.
  fixture.verificationFailed();
  await refreshStableUpdateStatus(fixture.vigilia);
  await expect.element(page.getByText(/update verification failed/i)).toBeVisible();
  await expect.element(page.getByText(/preparing stable update/i)).not.toBeInTheDocument();

  // 4. Confirmed authorization refusal preserves the actionable error across a subsequent status refresh.
  fixture.rollBack();
  fixture.setAuthorizeRefusal(
    new StableUpdateCoordinatorError({
      reason: "revision-not-current-main",
      message: "Requested revision is no longer current main.",
    }),
  );
  await refreshStableUpdateStatus(fixture.vigilia);
  await userEvent.click(authorizeRevisionButton(stableFence.newerMain));
  await expect
    .element(page.getByText(/requested revision is no longer current main/i))
    .toBeVisible();
  await refreshStableUpdateStatus(fixture.vigilia);
  await expect
    .element(page.getByText(/requested revision is no longer current main/i))
    .toBeVisible();
  fixture.setAuthorizeRefusal(undefined);

  // 5. Late supervisor completion on a terminal attempt updates status fingerprint and refreshes Settings history.
  fixture.partialRecovery(false, "active");
  await router.navigate({ to: "/settings/about" });
  await expect.element(historyHeading()).toBeVisible();
  await expect.element(page.getByText(/supervisor active: review in progress/i)).toBeVisible();
  fixture.partialRecovery(false, "reviewed");
  await refreshStableUpdateStatus(fixture.vigilia);
  await expect.element(page.getByText(/^supervisor reviewed$/i)).toBeVisible();
});

it("stable updates phase 5 guard: an unsupported channel keeps Hosts and reconnects a saved environment in Settings", async () => {
  await using fixture = await setupStableUpdates({ stable: false });
  await page.viewport(1440, 900);
  const { app, router } = await mountStableUpdatesApp();
  await using _app = app;
  await expect.element(hostsButton()).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Settings", exact: true }));
  await userEvent.click(page.getByRole("button", { name: "Environments", exact: true }));
  await vi.waitFor(() => expect(router.state.location.pathname).toBe("/settings/connections"));
  await vi.waitFor(() => expect(readPreparedConnection(fixture.laptop)).not.toBeNull());
  const generation = fixture.connections.get(fixture.laptop)!.generation;
  fixture.disconnect(fixture.laptop);
  await vi.waitFor(() => expect(readPreparedConnection(fixture.laptop)).toBeNull());
  fixture.reconnect(fixture.laptop);
  await vi.waitFor(() => {
    expect(readPreparedConnection(fixture.laptop)).not.toBeNull();
    expect(fixture.connections.get(fixture.laptop)?.generation).toBeGreaterThan(generation);
  });
  expect(fixture.authorized).toEqual([]);
});

it("stable updates phase 5 rework regressions: Vim input capture, draining & draft deferral, uncertain authorize, fresh startup recovery, coalesced history, transient discovery, and visibility resume", async () => {
  // 1. P1-2: Vim key consumed by keyEngine still reports inUse: true, while pressing Update control does not self-block.
  {
    await using fixture = await setupStableUpdates();
    await page.viewport(1440, 900);
    const { app } = await mountStableUpdatesApp();
    await using _app = app;
    await expect.element(hostsButton()).toBeVisible();
    await vi.waitFor(() => expect(fixture.reports.length).toBeGreaterThan(0));
    configureKeyEngine({ enabled: true });
    try {
      const beforeControl = fixture.reports.length;
      const trigger = updateButton().element() as HTMLElement;
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      expect(
        fixture.reports.slice(beforeControl).some((report) => report.input.inUse),
        "pressing stable update control must not self-block",
      ).toBe(false);

      // Enter Vim chat buffer (`focusPane("chat")`) so keyEngine consumes `j` via stopImmediatePropagation.
      focusPane("chat");
      let reachedDocument = false;
      const noteReach = () => {
        reachedDocument = true;
      };
      document.addEventListener("keydown", noteReach);
      try {
        document.body.dispatchEvent(
          new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true }),
        );
        expect(reachedDocument, "key engine consumed Vim key j").toBe(false);
        await vi.waitFor(() =>
          expect(
            fixture.reports.some((report) => report.host === fixture.vigilia && report.input.inUse),
          ).toBe(true),
        );
      } finally {
        document.removeEventListener("keydown", noteReach);
      }

      // P1-1: Command palette action moves keyboard focus directly to Update under no-Tab focus policy.
      openCommandPalette();
      const paletteInput = page.getByPlaceholder(/search commands/i);
      await expect.element(paletteInput).toBeVisible();
      await userEvent.type(paletteInput, "Update Mesura Code");
      await userEvent.keyboard("{Enter}");
      await expect.element(updateButton()).toHaveFocus();

      // P2-2: Returning to visibility immediately dispatches fresh reportClientWork + status refresh.
      const reportsBeforeResume = fixture.reports.length;
      const statusCallsBeforeResume = fixture.getStatusCalls();
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => {
        expect(fixture.reports.length).toBeGreaterThan(reportsBeforeResume);
        expect(fixture.getStatusCalls()).toBeGreaterThan(statusCallsBeforeResume);
      });
    } finally {
      configureKeyEngine({ enabled: false });
    }
  }

  // 2. P1-3 & P2-1: Draining handoff-in-flight shows approval blocker + cancel; draft deferral shows Unsaved draft.
  {
    await using fixture = await setupStableUpdates();
    await page.viewport(1440, 900);
    fixture.drainingWithApproval();
    const { app } = await mountStableUpdatesApp();
    await using _app = app;
    await expect.element(page.getByText(/waiting.*approval/i)).toBeVisible();
    await expect.element(cancelButton()).toBeVisible();

    fixture.deferWithDraft();
    await refreshStableUpdateStatus(fixture.vigilia);
    await expect.element(page.getByText(/unsaved draft: vigilia/i)).toBeVisible();
    await expect.element(retryButton()).toBeVisible();
  }

  // 3. P1-4: Lost authorize reply stays uncertain, ignores older terminal attempt for same revision,
  // blocks newer main, and retries with the exact same idempotencyKey.
  {
    await using fixture = await setupStableUpdates();
    await page.viewport(1440, 900);
    fixture.olderTerminalAttemptForRevision(stableFence.revision, "older-unrelated-key");
    fixture.setAuthorizeTransportFailures(1);
    const { app } = await mountStableUpdatesApp();
    await using _app = app;
    await expect.element(updateButton()).toBeVisible();
    await userEvent.click(updateButton());

    await expect.element(page.getByText(/authorization outcome uncertain/i)).toBeVisible();
    expect(fixture.authorized).toHaveLength(1);
    const firstKey = fixture.authorized[0]!.input.idempotencyKey;
    expect(firstKey).toBeTruthy();

    // Even when main advances, uncertain authorization stays pinned and blocks authorizing newer main.
    fixture.setCandidateRevision(stableFence.newerMain);
    await userEvent.click(page.getByRole("button", { name: /^check status$/i }));
    await expect.element(page.getByText(/authorization outcome uncertain/i)).toBeVisible();
    await expect.element(updateButton()).toBeDisabled();

    // Explicit same-key retry reuses the exact persisted idempotencyKey and resolves cleanly.
    await userEvent.click(
      page.getByRole("button", {
        name: new RegExp(`^retry ${stableFence.revision.slice(0, 7)}$`, "i"),
      }),
    );
    await vi.waitFor(() => expect(fixture.authorized).toHaveLength(2));
    expect(fixture.authorized[1]!.input.idempotencyKey).toBe(firstKey);
    expect(fixture.authorized[1]!.input.revision).toBe(stableFence.revision);
  }

  // 4. P1-5: Fresh startup with persisted operation in sessionStorage while Vigilia is offline
  // immediately surfaces recovery card with pinned revision and no enabled mutations until reconnect.
  {
    await using fixture = await setupStableUpdates({ laptopPrimary: true });
    await page.viewport(1440, 900);
    fixture.disconnect(fixture.vigilia);
    window.sessionStorage.setItem(
      STABLE_UPDATE_OPERATION_STORAGE_KEY,
      serializePersistedStableUpdateOperation({
        coordinatorEnvironmentId: fixture.vigilia,
        revision: stableFence.revision,
        idempotencyKey: "persisted-reload-key",
        uncertain: true,
        createdAtMs: 1_763_661_600_000,
      }),
    );
    const { app } = await mountStableUpdatesApp();
    await using _app = app;
    await expect.element(page.getByText(/reconnecting after cutover/i)).toBeVisible();
    await expect
      .element(
        page.getByText(
          new RegExp(
            `waiting for host connection to return \\(${stableFence.revision.slice(0, 7)}\\)`,
            "i",
          ),
        ),
      )
      .toBeVisible();
    await expect.element(cancelButton()).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: /^check status$/i }))
      .not.toBeInTheDocument();
  }
});

it("stable updates phase 5 rework regressions: transient discovery retry and coalesced mid-flight history refresh (P1-7, P1-11)", async () => {
  await using fixture = await setupStableUpdates({ initialStatusProbeFailures: 1 });
  await page.viewport(1440, 900);
  fixture.partialRecovery(false, "active");
  const { app } = await mountStableUpdatesApp(aboutPath);
  await using _app = app;
  // Discovery recovers after the initial transient probe failure.
  await vi.waitFor(() => expect(historyHeading().query()).not.toBeNull(), { timeout: 6_000 });
  await expect.element(page.getByText(/supervisor active: review in progress/i)).toBeVisible();

  // Hold history fetch, trigger invalidation mid-flight, release, and assert coalesced follow-up updates Settings.
  const callsBefore = fixture.getHistoryCalls();
  const hold = fixture.holdHistory();
  try {
    fixture.bumpHistoryRevision();
    await refreshStableUpdateStatus(fixture.vigilia);
    await hold.waitUntilEntered();
    // Now mutate supervisor to reviewed while the first history request (which already captured "active") is still in flight!
    fixture.partialRecovery(false, "reviewed");
    fixture.bumpHistoryRevision();
    await refreshStableUpdateStatus(fixture.vigilia);
    hold.release();
  } finally {
    hold[Symbol.dispose]();
  }
  await expect.element(page.getByText(/^supervisor reviewed$/i)).toBeVisible();
  expect(fixture.getHistoryCalls()).toBeGreaterThanOrEqual(callsBefore + 2);
});
