// Entry point: AppRoot inside the Linux Electron preload contract on the production thread route.
import "./index.css";
import "./mesura.css";
import "./components/ChatView";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { isElectron } from "./env";
import { installNativeFocus } from "./keys/nativeFocus";
import {
  authorizeFromKeyboard,
  mountStableUpdatesApp,
  setupStableUpdates,
  updateButton,
} from "../test/stableUpdatesFixture";

installNativeFocus();

const desktopUpdateControl = await vi.hoisted(async () => {
  const { PRIMARY_LOCAL_ENVIRONMENT_ID } = await import("@t3tools/contracts/ipc");
  const { installDesktopBridgeLoadStub } = await import("./test/desktopBridgeLoadStub");
  installDesktopBridgeLoadStub();
  let catalog: string | null = null;
  let currentUpdateState: DesktopUpdateState | null = null;
  const listeners = new Set<(state: DesktopUpdateState) => void>();
  let downloadCalls = 0;
  let installCalls = 0;

  const setUpdateState = (next: DesktopUpdateState | null) => {
    currentUpdateState = next;
    if (next !== null) {
      for (const listener of listeners) {
        listener(next);
      }
    }
  };

  Object.assign(window.desktopBridge!, {
    getLocalEnvironmentBootstraps: () => [
      {
        id: PRIMARY_LOCAL_ENVIRONMENT_ID,
        httpBaseUrl: window.location.origin,
        wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
      },
    ],
    getClientPlatform: () => "linux",
    getLocalEnvironmentBearerToken: async () => "stable-fence-synthetic-local-token",
    getConnectionCatalog: async () => catalog,
    setConnectionCatalog: async (value: string) => {
      catalog = value;
      return true;
    },
    getWindowZoomFactor: () => 1,
    onMenuAction: () => () => {},
    onQuitShortcut: () => () => {},
    onUpdateState: (listener: (state: DesktopUpdateState) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getUpdateState: async () => currentUpdateState,
    downloadUpdate: async () => {
      downloadCalls += 1;
      const downloaded: DesktopUpdateState = {
        ...currentUpdateState!,
        status: "downloaded",
        downloadedVersion: currentUpdateState?.availableVersion ?? "0.0.50-nightly.2",
        downloadPercent: 100,
      };
      setUpdateState(downloaded);
      return { accepted: true, completed: true, state: downloaded };
    },
    installUpdate: async () => {
      installCalls += 1;
      return { accepted: true, completed: true, state: currentUpdateState! };
    },
  });

  return {
    setUpdateState,
    reset: () => {
      currentUpdateState = null;
      downloadCalls = 0;
      installCalls = 0;
    },
    getDownloadCalls: () => downloadCalls,
    getInstallCalls: () => installCalls,
  };
});

it("stable updates phase 5 AC1 Electron fence: the Linux laptop activates remote Vigilia once", async () => {
  expect(isElectron).toBe(true);
  desktopUpdateControl.reset();
  await using fixture = await setupStableUpdates({ laptopPrimary: true });
  await page.viewport(1440, 900);
  const { app } = await mountStableUpdatesApp();
  await using _app = app;
  await vi.waitFor(() => expect(fixture.connections.has(fixture.vigilia)).toBe(true));
  await authorizeFromKeyboard(fixture);
});

it("stable updates phase 5 P1-6 regression: Nightly desktop download and install stay usable alongside remote Vigilia discovery", async () => {
  expect(isElectron).toBe(true);
  desktopUpdateControl.reset();
  desktopUpdateControl.setUpdateState({
    enabled: true,
    status: "available",
    channel: "nightly",
    currentVersion: "0.0.50-nightly.1",
    hostArch: "x64",
    appArch: "x64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50-nightly.2",
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  });
  await using _fixture = await setupStableUpdates({ laptopPrimary: true });
  await page.viewport(1440, 900);
  const { app } = await mountStableUpdatesApp();
  await using _app = app;

  // Vigilia stable Update button is discovered AND Nightly download button remains visible.
  await vi.waitFor(() => expect(updateButton().elements()).toHaveLength(1));
  const downloadBtn = page.getByRole("button", { name: /update available|download/i });
  await expect.element(downloadBtn).toBeVisible();
  await userEvent.click(downloadBtn);
  await vi.waitFor(() => expect(desktopUpdateControl.getDownloadCalls()).toBe(1));

  // After download completes, Nightly install button remains visible and triggers installUpdate.
  const installBtn = page.getByRole("button", { name: /restart|install/i });
  await expect.element(installBtn).toBeVisible();
  await userEvent.click(installBtn);
  const confirmBtn = page.getByRole("button", { name: /^confirm$/i });
  await expect.element(confirmBtn).toBeVisible();
  await userEvent.click(confirmBtn);
  await vi.waitFor(() => expect(desktopUpdateControl.getInstallCalls()).toBe(1));

  // Conversely, when the local desktop runs on the stable ("latest") channel managed by Vigilia,
  // SidebarUpdatePill suppresses the duplicate desktop stable control while Update stays visible.
  desktopUpdateControl.setUpdateState({
    enabled: true,
    status: "available",
    channel: "latest",
    currentVersion: "0.0.50",
    hostArch: "x64",
    appArch: "x64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.51",
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  });
  await expect
    .element(page.getByRole("button", { name: /update available|download/i }))
    .not.toBeInTheDocument();
  await expect.element(updateButton()).toBeVisible();
  desktopUpdateControl.reset();
});
