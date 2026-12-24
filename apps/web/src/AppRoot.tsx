import { useEffect } from "react";
import { RouterProvider } from "@tanstack/react-router";
import { isElectron } from "./env";
import { startDesktopUpdateLaunchNotice } from "./components/sidebar/updateEverythingRun";
import { useMessages } from "gt-react";
import { useEffect } from "react";

import { startBackgroundThreadAnnouncements } from "./components/BackgroundThreadAnnouncer";
import { startHostFreezeToasts } from "./components/HostFreezeToastCoordinator";
import { startLegacyThreadMigrationToast } from "./components/LegacyThreadMigrationToast";
import { startPermissionUpdateNotices } from "./components/PermissionUpdateNotice";
import { startGuideRunNotifications } from "./components/pullRequest/guide/PullRequestGuideRunCoordinator";
import { installChatRouteCommands } from "./shortcuts/chatRouteCommands";
import { installCommandPaletteCommands } from "./shortcuts/commandPaletteCommands";
import { useStableCallback } from "./hooks/useStableCallback";
import { appAtomRegistry } from "./rpc/atomRegistry";

import { ElectronBrowserHost } from "./browser/ElectronBrowserHost";
import { QuitHoldOverlay } from "./components/QuitHoldOverlay";
import { openPushTargets } from "./pushNotifications/notificationTarget";
import { PresenceReporter } from "./pushNotifications/PresenceReporter";
import { AppAtomRegistryProvider } from "./rpc/atomRegistry";
import { I18nProvider } from "./i18n/I18nProvider";
// Mesura: client zones resolve agent snoozes on every host.
import { ClientTimeZoneReporter } from "./state/reportClientTimeZone";
import { StableUpdateRuntime } from "./stableUpdates/StableUpdateRuntime";
import type { AppRouter } from "./router";

function AppNotifications({ router }: { readonly router: AppRouter }) {
  const m = useStableCallback(useMessages());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep notification history and shortcut registrations across language changes.
  useEffect(() => {
    const stop = [
      installChatRouteCommands(router, m),
      installCommandPaletteCommands(router, { messages: m }),
      startBackgroundThreadAnnouncements(appAtomRegistry, router, m),
      startHostFreezeToasts(m),
      startLegacyThreadMigrationToast(m),
      startPermissionUpdateNotices(router, m),
      startGuideRunNotifications(appAtomRegistry, router, m),
    ];
    if (isElectron) stop.push(startDesktopUpdateLaunchNotice(m));
    return () => {
      for (const unsubscribe of stop) unsubscribe();
    };
  }, [router, m]);
  return null;
}

// Keep webviews outside the router but inside its atom registry so route changes preserve them.
export function AppRoot({ router }: { readonly router: AppRouter }) {
  // Mesura: a tapped push notification opens its thread, or its agent search, in this window.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to service-worker notification clicks for the app's lifetime
  useEffect(() => openPushTargets(router), [router]);
  return (
    <I18nProvider>
      <AppAtomRegistryProvider>
        <AppNotifications router={router} />
        <RouterProvider router={router} />
        <ElectronBrowserHost />
        {/* Mesura: while the developer is at this client, the host holds phone pushes. */}
        <PresenceReporter />
        <ClientTimeZoneReporter />
        <StableUpdateRuntime />
        <QuitHoldOverlay />
      </AppAtomRegistryProvider>
    </I18nProvider>
  );
}
