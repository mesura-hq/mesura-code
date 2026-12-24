import * as Context from "effect/Context";
// Entry point: DesktopPreReadyPlatform.layer, acquired before Electron becomes ready.
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { beforeEach, vi } from "vite-plus/test";

const {
  appendSwitchMock,
  getSwitchValueMock,
  hasSwitchMock,
  registerSchemesMock,
  setDesktopNameMock,
  mkdirSyncMock,
  writeFileSyncMock,
  copyFileSyncMock,
  execFileSyncMock,
  readFileSyncMock,
  symlinkSyncMock,
  electronApp,
  readlinkSyncMock,
} = vi.hoisted(() => ({
  appendSwitchMock: vi.fn(),
  getSwitchValueMock: vi.fn(),
  hasSwitchMock: vi.fn(),
  registerSchemesMock: vi.fn(),
  setDesktopNameMock: vi.fn(),
  mkdirSyncMock: vi.fn(),
  writeFileSyncMock: vi.fn(),
  copyFileSyncMock: vi.fn(),
  execFileSyncMock: vi.fn(),
  readFileSyncMock: vi.fn(),
  symlinkSyncMock: vi.fn(),
  // Mesura: the channel resolver caches per app path, so a channel test uses its own path.
  electronApp: { appPath: "/tmp/.mount_T3/resources/app.asar" },
  readlinkSyncMock: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    on: vi.fn(),
    setDesktopName: setDesktopNameMock,
    getVersion: () => "0.0.37",
    isPackaged: true,
    getAppPath: () => electronApp.appPath,
    commandLine: {
      appendSwitch: appendSwitchMock,
      getSwitchValue: getSwitchValueMock,
      hasSwitch: hasSwitchMock,
    },
  },
  protocol: {
    registerSchemesAsPrivileged: registerSchemesMock,
  },
}));

vi.mock("node:fs", () => ({
  readFileSync: readFileSyncMock,
  existsSync: () => false,
  mkdirSync: mkdirSyncMock,
  writeFileSync: writeFileSyncMock,
  copyFileSync: copyFileSyncMock,
  symlinkSync: symlinkSyncMock,
  readlinkSync: readlinkSyncMock,
}));

vi.mock("node:child_process", () => ({
  execFileSync: execFileSyncMock,
}));

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";

describe("DesktopPreReadyPlatform", () => {
  beforeEach(() => {
    appendSwitchMock.mockReset();
    getSwitchValueMock.mockReset();
    hasSwitchMock.mockReset();
    registerSchemesMock.mockReset();
    setDesktopNameMock.mockReset();
    mkdirSyncMock.mockReset();
    writeFileSyncMock.mockReset();
    copyFileSyncMock.mockReset();
    execFileSyncMock.mockReset();
    readFileSyncMock.mockReset().mockReturnValue("{}");
    symlinkSyncMock.mockReset();
    readlinkSyncMock.mockReset();
    electronApp.appPath = "/tmp/.mount_T3/resources/app.asar";
  });

  it.effect("prepares the packaged Lab channel's own desktop entry and settings home", () => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    vi.stubEnv("T3CODE_HOME", "");
    getSwitchValueMock.mockReturnValue("");
    electronApp.appPath = "/tmp/.mount_Lab/resources/app.asar";
    const files = new Map([
      ["/tmp/.mount_Lab/resources/app.asar/package.json", '{"mesuraChannel":"lab"}'],
    ]);
    const readPaths: Array<string> = [];
    readFileSyncMock.mockImplementation((path: string) => {
      readPaths.push(path);
      const contents = files.get(path);
      if (contents === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return contents;
    });
    writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
      files.set(path, String(contents));
    });

    return Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/home/alice")),
            Layer.provide(DesktopConfig.layerTest({ XDG_DATA_HOME: "/xdg" })),
          ),
        );
        assert.deepEqual(setDesktopNameMock.mock.calls, [["mesura-code-channel-lab.desktop"]]);
        assert.include(
          files.get("/xdg/applications/mesura-code-channel-lab.desktop"),
          "Name=Mesura Code Lab",
        );
        assert.isFalse(files.has("/xdg/applications/mesura-code.desktop"));
        assert.include(
          readPaths,
          "/home/alice/.mesura-code-channel-lab/userdata/desktop-settings.json",
        );
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect("starts the packaged Lab channel's entry through the staged channel launcher", () => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    vi.stubEnv("T3CODE_HOME", "");
    getSwitchValueMock.mockReturnValue("");
    electronApp.appPath = "/tmp/.mount_LabLauncher/resources/app.asar";
    const files = new Map([
      ["/tmp/.mount_LabLauncher/resources/app.asar/package.json", '{"mesuraChannel":"lab"}'],
    ]);
    readFileSyncMock.mockImplementation((path: string) => {
      const contents = files.get(path);
      if (contents === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return contents;
    });
    writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
      files.set(path, String(contents));
    });

    return Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/home/alice")),
            Layer.provide(
              DesktopConfig.layerTest({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: "/home/alice/Applications/Mesura-Code-Lab.AppImage",
                T3CODE_DESKTOP_LAUNCHER_PATH: "/home/alice/.local/bin/mesura-code-lab",
              }),
            ),
          ),
        );
        assert.include(
          files.get("/xdg/applications/mesura-code-channel-lab.desktop"),
          "Exec=/home/alice/.local/bin/mesura-code-lab %U",
        );
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect.each([
    { channel: "dev", name: "Mesura Code Dev" },
    { channel: "lab", name: "Mesura Code Lab" },
  ])(
    "desktop channels AC1: early startup writes a visible launcher for packaged $channel",
    ({ channel, name }) => {
      vi.stubEnv("VITE_DEV_SERVER_URL", "");
      vi.stubEnv("T3CODE_HOME", "");
      getSwitchValueMock.mockReturnValue("");
      const slug = `mesura-code-channel-${channel}`;
      electronApp.appPath = `/tmp/${slug}/resources/app.asar`;
      const iconBytes = Buffer.from(`bundled ${channel} icon`);
      const iconSource = `${electronApp.appPath}/apps/desktop/prod-resources/icon.png`;
      const iconPath = `/xdg/icons/${slug}.desktop.png`;
      readFileSyncMock.mockImplementation((path: string) =>
        path === iconSource ? iconBytes : JSON.stringify({ mesuraChannel: channel }),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            DesktopPreReadyPlatform.layer.pipe(
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/home/alice")),
              Layer.provide(
                DesktopConfig.layerTest({
                  XDG_DATA_HOME: "/xdg",
                  APPIMAGE: `/Applications/${slug}.AppImage`,
                }),
              ),
            ),
          );
          const entries = writeFileSyncMock.mock.calls.filter(([path]) =>
            String(path).endsWith(".desktop"),
          );
          assert.deepEqual(
            entries.map(([path]) => path),
            [`/xdg/applications/${slug}.desktop`],
          );
          const entry = String(entries[0]?.[1]);
          assert.include(entry, `Name=${name}\n`);
          assert.match(entry, new RegExp(`^Exec=/Applications/${slug}\\.AppImage(?: |$)`, "m"));
          assert.include(entry, `Icon=${iconPath}\n`);
          assert.deepEqual(
            writeFileSyncMock.mock.calls.find(([path]) => path === iconPath)?.[1],
            iconBytes,
          );
          assert.notInclude(entry, "NoDisplay=true");
          assert.notInclude(entry, "MimeType=");
          assert.include(entry, `StartupWMClass=${slug}\n`);
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
    },
  );

  it.effect("persists Linux scaling synchronously across relaunches and settings rewrites", () => {
    vi.stubEnv("T3CODE_HOME", "/isolated");
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    const settingsPath = "/isolated/userdata/desktop-settings.json";
    const files = new Map([[settingsPath, "{}"]]);
    const commandLine = new Map<string, string>();
    readFileSyncMock.mockImplementation((path: string) => {
      const contents = files.get(path);
      if (contents === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return contents;
    });
    writeFileSyncMock.mockImplementation((path: string, contents: string) => {
      files.set(path, contents);
    });
    hasSwitchMock.mockImplementation((name: string) => commandLine.has(name));
    getSwitchValueMock.mockImplementation((name: string) => commandLine.get(name) ?? "");
    appendSwitchMock.mockImplementation((name: string, value: string) => {
      commandLine.set(name, value);
    });
    const launch = Effect.gen(function* () {
      const startup = Promise.resolve().then(() => commandLine.get("force-device-scale-factor"));
      yield* DesktopPreReadyPlatform.make;
      return yield* Effect.promise(() => startup);
    });

    return Effect.gen(function* () {
      for (const explicitScale of ["1.75", "1"]) {
        commandLine.clear();
        commandLine.set("force-device-scale-factor", explicitScale);
        appendSwitchMock.mockClear();
        assert.equal(yield* launch, explicitScale);
        assert.isFalse(
          appendSwitchMock.mock.calls.some(([name]) => name === "force-device-scale-factor"),
        );

        // The settings service discards fields it does not own when rewriting its document.
        files.set(settingsPath, JSON.stringify({ linuxPasswordStore: "basic" }));
        commandLine.clear();
        assert.equal(yield* launch, explicitScale);
      }
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
    );
  });

  it.effect.each([
    { previousEntry: undefined, label: "missing" },
    { previousEntry: 'Exec="/Applications/deleted-previous.AppImage" %U', label: "stale" },
  ])("prepares a $label Linux desktop entry before startup yields", ({ previousEntry }) => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");
    let desktopName = "t3code.desktop";
    let desktopEntry = previousEntry;
    let iconInstalled = false;
    let handler: string | undefined;
    const iconSource = "/tmp/.mount_T3/resources/app.asar/apps/desktop/prod-resources/icon.png";
    const iconPath = "/xdg/icons/mesura-code.desktop.png";
    const iconBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    readFileSyncMock.mockImplementation((path: string) => {
      if (path === iconSource) return iconBytes;
      return "{}";
    });
    setDesktopNameMock.mockImplementation((name: string) => {
      desktopName = name;
    });
    writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
      if (path === "/xdg/applications/mesura-code.desktop") desktopEntry = String(contents);
      if (path === "/xdg/mesura-code/open-url") handler = String(contents);
      if (path === iconPath) iconInstalled = Buffer.compare(Buffer.from(contents), iconBytes) === 0;
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const portalIdentity = Promise.resolve().then(() => ({
          desktopName,
          desktopEntry,
          iconInstalled,
          handler,
        }));
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(
              DesktopConfig.layerTest({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: "/Applications/current.AppImage",
                T3CODE_HOME: " /home/alice/.t3-desktop ",
              }),
            ),
          ),
        );
        const identity = yield* Effect.promise(() => portalIdentity);
        assert.equal(identity.desktopName, "mesura-code.desktop");
        assert.include(identity.desktopEntry ?? "", "Exec=/xdg/mesura-code/open-url %U");
        assert.include(identity.handler ?? "", "/Applications/current.AppImage");
        assert.include(identity.handler ?? "", "T3CODE_HOME='/home/alice/.t3-desktop'");
        assert.include(identity.desktopEntry ?? "", "Name=Mesura Code (Beta)");
        assert.include(identity.desktopEntry ?? "", "NoDisplay=true");
        assert.include(identity.desktopEntry ?? "", "MimeType=x-scheme-handler/t3code;");
        assert.include(identity.desktopEntry ?? "", "Icon=/xdg/icons/mesura-code.desktop.png");
        assert.equal(
          copyFileSyncMock.mock.calls.length,
          0,
          "icon must not be copied out of the app bundle",
        );
        assert.isTrue(identity.iconInstalled, "icon must be written from the bundled bytes");
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect.each([{ relaunchedByUpdater: "true", restored: true }])(
    "restores the versioned AppImage path an update removed (updater relaunch: $relaunchedByUpdater)",
    ({ relaunchedByUpdater, restored }) => {
      vi.stubEnv("VITE_DEV_SERVER_URL", "");
      getSwitchValueMock.mockReturnValue("");
      const entryPath = "/xdg/applications/mesura-code.desktop";
      const files = new Map([
        [entryPath, "Exec=/Applications/Mesura-Code-0.1.8-x86_64.AppImage %U\n"],
      ]);
      readFileSyncMock.mockImplementation((path: string) => files.get(path) ?? "{}");
      writeFileSyncMock.mockImplementation((path: string, contents: string | Buffer) => {
        files.set(path, String(contents));
      });

      return Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            DesktopPreReadyPlatform.layer.pipe(
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(
                DesktopConfig.layerTest({
                  XDG_DATA_HOME: "/xdg",
                  APPIMAGE: "/Applications/Mesura-Code-x86_64.AppImage",
                  APPIMAGE_SILENT_INSTALL: relaunchedByUpdater,
                }),
              ),
            ),
          );
          assert.deepEqual(
            symlinkSyncMock.mock.calls,
            restored
              ? [["Mesura-Code-x86_64.AppImage", "/Applications/Mesura-Code-0.1.8-x86_64.AppImage"]]
              : [],
          );
          assert.include(files.get(entryPath), "Exec=/xdg/mesura-code/open-url %U");
        }),
      ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
    },
  );

  it.effect("points the early portal entry at a configured distribution launcher", () => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");

    return Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(
              DesktopConfig.layerTest({
                XDG_DATA_HOME: "/xdg",
                APPIMAGE: "/Applications/current.AppImage",
                T3CODE_DESKTOP_LAUNCHER_PATH: " /opt/T3 Code/t3code ",
              }),
            ),
          ),
        );
        const entry = writeFileSyncMock.mock.calls.find(
          ([path]) => path === "/xdg/applications/mesura-code.desktop",
        )?.[1];
        assert.include(entry, 'Exec="/opt/T3 Code/t3code" %U');
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
  });

  it.effect(
    "acquires a synchronous pre-ready layer before an asynchronous Clerk-shaped layer",
    () =>
      Effect.gen(function* () {
        class ClerkShaped extends Context.Service<ClerkShaped, { readonly ready: true }>()(
          "@t3tools/desktop/app/DesktopPreReadyPlatform.test/ClerkShaped",
        ) {}

        const events: Array<string> = [];
        registerSchemesMock.mockImplementation(() => {
          events.push("pre-ready");
        });

        const layerPreReady = DesktopPreReadyPlatform.layer.pipe(
          Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
        );

        const layerClerkShaped = Layer.effect(
          ClerkShaped,
          Effect.promise(() => Promise.resolve()).pipe(
            Effect.map(() => {
              events.push("clerk");
              return { ready: true as const };
            }),
          ),
        );

        const layerRuntime = layerClerkShaped.pipe(
          Layer.flatMap((clerkContext) => Layer.succeedContext(clerkContext)),
          Layer.provideMerge(layerPreReady),
        );

        const result = yield* Effect.all({
          clerk: ClerkShaped,
          preReady: DesktopPreReadyPlatform.DesktopPreReadyElectronOptions,
        }).pipe(Effect.provide(layerRuntime));

        assert.deepEqual(result, {
          clerk: { ready: true },
          preReady: {
            linux: null,
            linuxPasswordStoreCommandLine: null,
          },
        });
        assert.deepEqual(events, ["pre-ready", "clerk"]);
        assert.equal(registerSchemesMock.mock.calls.length, 1);
        assert.equal(appendSwitchMock.mock.calls.length, 0);
        assert.equal(setDesktopNameMock.mock.calls.length, 0);
      }),
  );

  it.effect("keeps the .deb entry on the link a running instance registered", () => {
    vi.stubEnv("VITE_DEV_SERVER_URL", "");
    getSwitchValueMock.mockReturnValue("");
    const execPath = process.execPath;
    process.execPath = "/opt/T3 Code (Beta)/t3code";
    readlinkSyncMock.mockReturnValue(process.execPath);

    return Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          DesktopPreReadyPlatform.layer.pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
            Layer.provide(DesktopConfig.layerTest({ XDG_DATA_HOME: "/xdg" })),
          ),
        );
        const entry = writeFileSyncMock.mock.calls.find(([path]) => path.endsWith(".desktop"))?.[1];
        assert.include(String(entry), "Exec=/xdg/mesura-code/t3code %U");
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          process.execPath = execPath;
          vi.unstubAllEnvs();
        }),
      ),
    );
  });
});
