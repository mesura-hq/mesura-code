/**
 * Dictation outside the main window: the widget, its Hyprland window rules and the session binds.
 * Relays the state on `PUBLISH_DICTATION_WIDGET_STATE_CHANNEL` to the widget window, shows it
 * while no Mesura window has focus, and binds the keys in Hyprland while a session is live.
 * `DesktopClerk` sends a second launch's `--dictation …` through `forwardDictationCommand` too.
 */
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import { ownsSharedDesktopIntegrations } from "../app/mesuraChannel.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import { getDesktopUrl } from "../electron/ElectronProtocol.ts";
import {
  DICTATION_WIDGET_RENDERED_CHANNEL,
  GET_DICTATION_WIDGET_STATE_CHANNEL,
  PUBLISH_DICTATION_WIDGET_STATE_CHANNEL,
} from "../ipc/channels.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import {
  createDictationWidgetWindow,
  type DictationWidgetPresence,
} from "./DictationWidgetWindow.ts";
import {
  dictationCommandSocketPath,
  makeDictationCommandSocket,
} from "./dictationCommandSocket.ts";
import { resolveDictationLauncher } from "./dictationLauncher.ts";
import { createDictationSessionKeys } from "./dictationSessionKeys.ts";
import { executeHyprctl } from "./hyprctl.ts";
import { watchHyprlandConfigReloads } from "./hyprlandConfigReloads.ts";
import { createHyprlandSessionBinds, resolveCommandPath } from "./hyprlandSessionBinds.ts";
import { createHyprlandWidgetRules } from "./hyprlandWidgetRules.ts";

const { logWarning } = makeComponentLogger("dictation-widget");

const causeMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** The query the web bundle's entry reads to draw the widget instead of the app. */
const WIDGET_PAGE_QUERY = "?window=dictation-widget";

/** The published state, as far as this process reads it; the widget page reads the rest. */
type PublishedDictationState = DictationWidgetPresence & {
  /** A recording, or the last stopped job still transcribing: the dictation keys apply. */
  readonly live: boolean;
};

const NOTHING: PublishedDictationState = {
  recording: false,
  transcribing: false,
  deliveredAt: null,
  live: false,
};

function parsePublishedState(raw: unknown): PublishedDictationState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { recording, transcribing, deliveredAt, live } = raw as Record<string, unknown>;
  if (typeof recording !== "boolean" || typeof transcribing !== "boolean") return null;
  if (typeof live !== "boolean") return null;
  if (deliveredAt !== null && typeof deliveredAt !== "number") return null;
  const { failedAt } = raw as Record<string, unknown>;
  if (failedAt !== undefined && failedAt !== null && typeof failedAt !== "number") return null;
  return raw as PublishedDictationState;
}

export class DesktopDictationWidget extends Context.Service<DesktopDictationWidget, {}>()(
  "@t3tools/desktop/dictation/DesktopDictationWidget",
) {}

export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const ipc = yield* DesktopIpc.DesktopIpc;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);

  const ownsSharedKeys = ownsSharedDesktopIntegrations(environment);
  const widgetRules = createHyprlandWidgetRules({
    env: process.env,
    ownsSharedDesktopIntegrations: ownsSharedKeys,
    execute: executeHyprctl,
    onError: (cause) =>
      runFork(
        logWarning("hyprctl did not apply the dictation widget rules", {
          message: causeMessage(cause),
        }),
      ),
  });

  // `DesktopIpc` answers only the main window, so the widget's own two channels
  // go through a guard for its window. Without them it never acknowledges and never shows.
  let widgetContents: Electron.WebContents | null = null;
  const widgetIpc = DesktopIpc.make(Electron.ipcMain, (event) =>
    Effect.sync(
      () =>
        widgetContents !== null &&
        !widgetContents.isDestroyed() &&
        event.sender.id === widgetContents.id &&
        event.senderFrame === widgetContents.mainFrame,
    ),
  );

  const widgetUrl = `${getDesktopUrl(environment.isDevelopment)}${WIDGET_PAGE_QUERY}`;
  const widget = createDictationWidgetWindow({
    createWindow: (options) => {
      const window = new Electron.BrowserWindow({
        ...options,
        webPreferences: {
          preload: environment.preloadPath,
          backgroundThrottling: false,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      widgetContents = window.webContents;
      window.setIgnoreMouseEvents(true);
      void window.loadURL(widgetUrl).catch(() => undefined);
      return window;
    },
    workArea: () =>
      Electron.screen.getDisplayNearestPoint(Electron.screen.getCursorScreenPoint()).workArea,
    beforeFirstShow: widgetRules.apply,
  });

  const launcher = resolveDictationLauncher({
    appImagePath: Option.getOrNull(environment.appImagePath),
    isDevelopment: environment.isDevelopment,
    execPath: process.execPath,
    argv: process.argv,
    cwd: process.cwd(),
    env: process.env,
  });
  const socketPath = dictationCommandSocketPath({
    env: process.env,
    pid: process.pid,
    userDataPath: Electron.app.getPath("userData"),
  });
  // The external toggle needs a predictable address before the first recording.
  // Session binds keep their PID-specific socket path as their compositor ownership token.
  if (
    environment.platform === "linux" &&
    environment.isPackaged &&
    !environment.isDevelopment &&
    ownsSharedKeys
  ) {
    const path = yield* Path.Path;
    const runtimeDir = yield* Config.String("XDG_RUNTIME_DIR").pipe(
      Config.withDefault(""),
      Effect.orDie,
    );
    if (path.isAbsolute(runtimeDir)) {
      const globalSocket = yield* makeDictationCommandSocket({
        socketPath: path.join(runtimeDir, "mesura-code", "dictation.sock"),
        sharedAcrossProfiles: true,
      });
      yield* globalSocket.setSessionActive(true);
    }
  }
  // Closed with the session, and by this layer's scope on quit.
  const commandSocket = yield* makeDictationCommandSocket({ socketPath });
  const binds = createHyprlandSessionBinds({
    env: process.env,
    ownsSharedDesktopIntegrations: ownsSharedKeys,
    launcher,
    socketPath,
    resolveCommand: resolveCommandPath,
    execute: executeHyprctl,
    onError: (cause) =>
      runFork(
        logWarning("hyprctl did not apply the dictation binds", {
          message: causeMessage(cause),
        }),
      ),
  });

  if (widgetRules.enabled) {
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        watchHyprlandConfigReloads({
          env: process.env,
          // A reload drops every runtime rule and bind, the session's keys included.
          onReload: () => {
            void widgetRules.reapply();
            void binds.reapply();
          },
          onError: (cause) =>
            runFork(
              logWarning(
                "the Hyprland event socket closed; a config reload drops the widget rules and dictation keys",
                {
                  message: causeMessage(cause),
                },
              ),
            ),
        }),
      ),
      (stop) => Effect.sync(stop),
    );
  }

  const runPromise = Effect.runPromiseWith(context);
  const sessionKeys = createDictationSessionKeys({
    binds,
    setSocketActive: (active) => runPromise(commandSocket.setSessionActive(active)),
    onError: (cause) =>
      runFork(
        logWarning("the dictation keys did not follow the session", {
          message: causeMessage(cause),
        }),
      ),
  });

  const apply = (state: PublishedDictationState) => {
    widget.update(state);
    sessionKeys.setLive(state.live);
  };

  // Blur fires before the next window's focus, so read the outcome once both have landed.
  const syncFocus = () =>
    setImmediate(() => widget.setFocusedWindow(Electron.BrowserWindow.getFocusedWindow()));
  yield* electronApp.on("browser-window-focus", syncFocus);
  yield* electronApp.on("browser-window-blur", syncFocus);
  // `binds.dispose` runs a bind removal that failed at session end once more.
  const disposeKeys = () => sessionKeys.dispose().then(binds.dispose);
  yield* electronApp.on("before-quit", () => void disposeKeys());

  /** The renderer that publishes; when it goes away its dictation goes with it. */
  const publishers = new Set<number>();

  yield* ipc.handle({
    channel: PUBLISH_DICTATION_WIDGET_STATE_CHANNEL,
    handler: (raw, event) =>
      Effect.sync(() => {
        const state = parsePublishedState(raw);
        if (state === null) return;
        const senderId = event?.sender.id;
        if (senderId !== undefined && !publishers.has(senderId)) {
          publishers.add(senderId);
          Electron.webContents.fromId(senderId)?.once("destroyed", () => {
            publishers.delete(senderId);
            apply(NOTHING);
            // A hidden widget would otherwise keep the app alive after its last window closed.
            widget.dispose();
          });
        }
        apply(state);
      }),
  });

  yield* widgetIpc.handle({
    channel: DICTATION_WIDGET_RENDERED_CHANNEL,
    handler: (raw) =>
      Effect.sync(() => {
        if (typeof raw === "number") widget.acknowledge(raw);
      }),
  });

  // The widget page pulls the latest state when it starts listening.
  yield* widgetIpc.handle({
    channel: GET_DICTATION_WIDGET_STATE_CHANNEL,
    handler: () => Effect.sync(() => widget.state()),
  });

  // Runs before the socket's own finalizer, which was registered first: the binds are restored
  // and the socket closed in order, after any start still running.
  yield* Effect.addFinalizer(() =>
    Effect.promise(disposeKeys).pipe(Effect.andThen(Effect.sync(widget.dispose))),
  );

  return DesktopDictationWidget.of({});
});

export const layer = Layer.effect(DesktopDictationWidget, make);
