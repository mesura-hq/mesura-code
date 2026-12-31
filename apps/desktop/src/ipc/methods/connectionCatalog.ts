import { GENERIC_SECURE_STORAGE_UNAVAILABLE_MESSAGE } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopConnectionCatalogStore from "../../app/DesktopConnectionCatalogStore.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../../electron/ElectronSafeStorage.ts";
import { resolveLinuxSecretStorageUnavailableMessage } from "../../linuxSecretStorage.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as SshOnboardingClaims from "../SshOnboardingClaims.ts";

export const getConnectionCatalog = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_CONNECTION_CATALOG_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.connectionCatalog.get")(function* () {
    const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
    return Option.getOrNull(yield* store.get);
  }),
});

export const setConnectionCatalog = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_CONNECTION_CATALOG_CHANNEL,
  payload: Schema.Union([
    Schema.String,
    Schema.Struct({ catalog: Schema.String, sshTunnelClaim: Schema.String }),
  ]),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.connectionCatalog.set")(function* (input, event) {
    const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
    if (typeof input === "string") return yield* store.set(input);
    const renderer = event === undefined ? undefined : Electron.webContents.fromId(event.sender.id);
    return renderer === undefined
      ? false
      : yield* SshOnboardingClaims.save(renderer, input.sshTunnelClaim, store.set(input.catalog));
  }),
});

/**
 * Turns "secure storage is unavailable" into an instruction to install a keyring. Hyprland hits
 * this by default: Chromium does not recognise its `XDG_CURRENT_DESKTOP`, so the app forces
 * gnome-libsecret and then finds no `org.freedesktop.secrets` on the session bus.
 */
export const getSecureStorageUnavailableReason = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_SECURE_STORAGE_UNAVAILABLE_REASON_CHANNEL,
  payload: Schema.Void,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.connectionCatalog.secureStorageUnavailableReason")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "linux") {
      return GENERIC_SECURE_STORAGE_UNAVAILABLE_MESSAGE;
    }
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
    const configuredPreference = (yield* settings.get).linuxPasswordStore;
    const selectedBackend = yield* safeStorage.selectedStorageBackend;
    return resolveLinuxSecretStorageUnavailableMessage({
      configuredPreference,
      selectedBackend: Option.getOrNull(selectedBackend),
      env: process.env,
    });
  }),
});
