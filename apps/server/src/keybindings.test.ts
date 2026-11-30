import { KeybindingCommand, KeybindingRule, KeybindingsConfig } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { assertFailure } from "@effect/vitest/utils";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerConfig from "./config.ts";
import * as Keybindings from "./keybindings.ts";
// The migration itself lives in the shared package; the server module wires
// it up but does not re-export it.
import {
  dropWithdrawnKeybindingDefaults,
  migrateRetiredKeybindingDefaults,
} from "@t3tools/shared/keybindings";
import * as SharedKeybindings from "@t3tools/shared/keybindings";
import { KeybindingsConfigError, MAX_KEYBINDINGS_COUNT } from "@t3tools/contracts";

const KeybindingsConfigJson = Schema.fromJsonString(KeybindingsConfig);
const encodeKeybindingsConfigJson = Schema.encodeEffect(KeybindingsConfigJson);
const decodeKeybindingsConfigJson = Schema.decodeUnknownEffect(KeybindingsConfigJson);
const layerKeybindings = () => {
  return Keybindings.layer.pipe(
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-keybindings-test-",
        }),
      ),
    ),
  );
};

const toDetailResult = <A, R>(effect: Effect.Effect<A, KeybindingsConfigError, R>) =>
  effect.pipe(
    Effect.mapError((error) => error.detail),
    Effect.result,
  );

const writeKeybindingsConfig = (configPath: string, rules: readonly KeybindingRule[]) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const encoded = yield* encodeKeybindingsConfigJson(rules);
    yield* fileSystem.makeDirectory(path.dirname(configPath), { recursive: true });
    yield* fileSystem.writeFileString(configPath, encoded);
  });

const readKeybindingsConfig = (configPath: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const rawConfig = yield* fileSystem.readFileString(configPath);
    return yield* decodeKeybindingsConfigJson(rawConfig);
  });

function scriptBindingsAtChatNewCutoff(hiddenChatNewBindings: 0 | 1) {
  const defaults = SharedKeybindings.DEFAULT_RESOLVED_KEYBINDINGS;
  const firstChatNew = defaults.findIndex((binding) => binding.command === "chat.new");
  assert.isAtLeast(firstChatNew, 0);
  const visibleDefaults = defaults.length - firstChatNew - hiddenChatNewBindings;
  return Array.from({ length: MAX_KEYBINDINGS_COUNT - visibleDefaults }, (_, index) => ({
    key: "mod+alt+f1",
    command: `script.filler-${index}.run` as const,
  }));
}

it.layer(NodeServices.layer)("keybindings", (it) => {
  it.effect("parses shortcuts including plus key", () =>
    Effect.sync(() => {
      assert.deepEqual(SharedKeybindings.parseKeybindingShortcut("mod+j"), {
        key: "j",
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        modKey: true,
      });
      assert.deepEqual(SharedKeybindings.parseKeybindingShortcut("mod++"), {
        key: "+",
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        modKey: true,
      });
    }),
  );

  it.effect("compiles valid rule with parsed when AST", () =>
    Effect.sync(() => {
      const compiled = SharedKeybindings.compileResolvedKeybindingRule({
        key: "mod+d",
        command: "terminal.split",
        when: "terminalOpen && !terminalFocus",
      });

      assert.deepEqual(compiled, {
        command: "terminal.split",
        shortcut: {
          key: "d",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
        whenAst: {
          type: "and",
          left: { type: "identifier", name: "terminalOpen" },
          right: {
            type: "not",
            node: { type: "identifier", name: "terminalFocus" },
          },
        },
      });
    }),
  );

  it.effect("rejects invalid rules", () =>
    Effect.sync(() => {
      assert.isNull(
        SharedKeybindings.compileResolvedKeybindingRule({
          key: "mod+shift+d+o",
          command: "terminal.new",
        }),
      );

      assert.isNull(
        SharedKeybindings.compileResolvedKeybindingRule({
          key: "mod+d",
          command: "terminal.split",
          when: "terminalFocus && (",
        }),
      );

      assert.isNull(
        SharedKeybindings.compileResolvedKeybindingRule({
          key: "mod+d",
          command: "terminal.split",
          when: `${"!".repeat(300)}terminalFocus`,
        }),
      );
    }),
  );

  it.effect("bootstraps default keybindings when config file is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      assert.isFalse(yield* fs.exists(keybindingsConfigPath));

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(persisted, SharedKeybindings.DEFAULT_KEYBINDINGS);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("ships configurable thread navigation defaults", () =>
    Effect.sync(() => {
      // A command may ship more than one default, so collect every key rather
      // than letting the last entry win.
      const defaultsByCommand = new Map<string, string[]>();
      for (const binding of Keybindings.DEFAULT_KEYBINDINGS) {
        defaultsByCommand.set(binding.command, [
          ...(defaultsByCommand.get(binding.command) ?? []),
          binding.key,
        ]);
      }
      const keysFor = (command: string) => defaultsByCommand.get(command) ?? [];
      const soleKeyFor = (command: string) => {
        const keys = keysFor(command);
        assert.equal(keys.length, 1, `expected one default for ${command}, got ${keys.length}`);
        return keys[0];
      };

      // Order matters: the label resolver names the winning (last) binding, so
      // the everywhere-works chord goes last (ctrl+tab never reaches some
      // surfaces). The bare letter goes first: it works only on a focused row.
      assert.deepEqual(keysFor("thread.previous"), ["k", "ctrl+shift+tab", "mod+shift+["]);
      assert.deepEqual(keysFor("thread.next"), ["j", "ctrl+tab", "mod+shift+]"]);
      assert.deepEqual(keysFor("thread.nextPage"), ["mod+d"]);
      assert.deepEqual(keysFor("thread.previousPage"), ["mod+u"]);
      assert.equal(soleKeyFor("thread.jump.1"), "mod+1");
      assert.equal(soleKeyFor("thread.jump.9"), "mod+9");
      assert.equal(soleKeyFor("thread.jump.10"), "mod+0");
      assert.deepEqual(keysFor("modelPicker.toggle"), ["alt+m", "mod+shift+m"]);
      assert.equal(soleKeyFor("themeEditor.toggle"), "mod+alt+shift+t");
      assert.equal(soleKeyFor("usage.peek"), "alt+u");
      assert.equal(soleKeyFor("hosts.peek"), "alt+s");
      assert.equal(soleKeyFor("filePicker.toggle"), "mod+p");
      assert.equal(soleKeyFor("projectSearch.toggle"), "mod+alt+g");
      assert.equal(soleKeyFor("projectScope.toggle"), "mod+shift+f");
      assert.equal(soleKeyFor("sidebar.toggle"), "mod+b");
      assert.equal(soleKeyFor("rightPanel.toggle"), "mod+alt+b");
      assert.deepEqual(keysFor("rightPanel.toggleMaximized"), []);
      assert.equal(soleKeyFor("terminal.splitVertical"), "mod+shift+d");
      assert.equal(soleKeyFor("modelPicker.jump.1"), "mod+1");
      assert.equal(soleKeyFor("modelPicker.jump.9"), "mod+9");
      assert.equal(soleKeyFor("traitsPicker.toggle"), "alt+e");
      // alt+w opens the whole run context drawer; the workspace picker
      // command stays, unbound, and lands on the drawer's Workspace tab.
      assert.deepEqual(keysFor("workspacePicker.toggle"), []);
      assert.equal(soleKeyFor("runContext.toggle"), "alt+w");
      assert.equal(soleKeyFor("runContext.cycleMachine"), "mod+shift+h");
      assert.deepEqual(keysFor("composer.host"), []);
      assert.deepEqual(keysFor("runContext.toggleWorkspace"), ["alt+shift+w", "mod+shift+w"]);
      assert.equal(soleKeyFor("branchPicker.toggle"), "alt+b");
      assert.equal(soleKeyFor("question.toggleCollapse"), "alt+q");
      // Upstream's thread.settle owns this chord since the 2026-W35 sync; the
      // retired fork alias migrates to this command, including custom chords.
      // mod+s is composer.stash, so this sits one Shift away from it, and the
      // same-shortcut-context guard below proves the two stay apart.
      assert.equal(soleKeyFor("thread.settle"), "mod+shift+s");
      assert.equal(soleKeyFor("thread.pin"), "mod+shift+p");
      assert.equal(soleKeyFor("thread.copyReference"), "mod+shift+c");
      assert.equal(soleKeyFor("chat.scrollHalfPageUp"), "mod+u");
      assert.equal(soleKeyFor("chat.scrollHalfPageDown"), "mod+d");
      assert.equal(soleKeyFor("dictation.toggle"), "mod+shift+d");
      assert.equal(soleKeyFor("diff.toggle"), "mod+alt+d");
    }),
  );

  it.effect("uses defaults in runtime when config is malformed without overriding file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(keybindingsConfigPath, "{ not-json");

      const configState = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        return yield* keybindings.loadConfigState;
      });

      assert.deepEqual(
        configState.keybindings,
        SharedKeybindings.compileResolvedKeybindingsConfig(SharedKeybindings.DEFAULT_KEYBINDINGS),
      );
      assert.deepEqual(configState.issues, [
        {
          kind: "keybindings.malformed-config",
          message: configState.issues[0]?.message ?? "",
        },
      ]);
      assert.equal(yield* fs.readFileString(keybindingsConfigPath), "{ not-json");
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("ignores invalid entries in runtime and reports them as issues", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(
        keybindingsConfigPath,
        JSON.stringify([
          { key: "mod+j", command: "terminal.toggle" },
          { key: "mod+shift+d+o", command: "terminal.new" },
          { key: "mod+x", command: "invalid.command" },
          { key: "mod+", command: "sidebar.toggle" },
          { key: "mod+a+++", command: "sidebar.toggle" },
        ]),
      );

      const configState = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        return yield* keybindings.loadConfigState;
      });

      assert.isTrue(configState.keybindings.some((entry) => entry.command === "terminal.toggle"));
      assert.isFalse(
        configState.keybindings.some((entry) => String(entry.command) === "invalid.command"),
      );
      assert.deepEqual(configState.issues, [
        {
          kind: "keybindings.invalid-entry",
          index: 1,
          message: configState.issues[0]?.message ?? "",
        },
        {
          kind: "keybindings.invalid-entry",
          index: 2,
          message: configState.issues[1]?.message ?? "",
        },
        {
          kind: "keybindings.invalid-entry",
          index: 3,
          message: configState.issues[2]?.message ?? "",
        },
        {
          kind: "keybindings.invalid-entry",
          index: 4,
          message: configState.issues[3]?.message ?? "",
        },
      ]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect(
    "upserts missing default keybindings on startup without overriding existing command rules",
    () =>
      Effect.gen(function* () {
        const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
        yield* writeKeybindingsConfig(keybindingsConfigPath, [
          { key: "mod+shift+y", command: "terminal.toggle" },
          { key: "mod+shift+r", command: "script.run-tests.run" },
          { key: "mod+shift+b", command: "script.custom-panel.run" },
          {
            key: "mod+shift+b",
            command: "script.custom-composer.run",
            when: "composerFocus",
          },
        ]);

        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;

        const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
        const byCommand = new Map(persisted.map((entry) => [entry.command, entry]));

        const persistedToggle = byCommand.get("terminal.toggle");
        assert.isNotNull(persistedToggle);
        assert.equal(persistedToggle?.key, "mod+shift+y");
        assert.isFalse(
          persisted.some((entry) => entry.command === "terminal.toggle" && entry.key === "mod+j"),
        );

        for (const defaultRule of SharedKeybindings.DEFAULT_KEYBINDINGS) {
          assert.isTrue(byCommand.has(defaultRule.command), `expected ${defaultRule.command}`);
        }
        assert.isTrue(byCommand.has("script.run-tests.run"));

        const configState = yield* keybindings.loadConfigState;
        assert.deepEqual(
          configState.keybindings
            .filter((entry) => entry.shortcut.key === "b" && entry.shortcut.shiftKey)
            .map((entry) => entry.command),
          ["threadPanel.toggle", "script.custom-panel.run", "script.custom-composer.run"],
        );
      }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("adds a late default to an existing command once", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const when = "composerFocus && draftThreadRoute";
      const existing = { key: "mod+alt+enter", command: "composer.sendBackground", when } as const;
      const backgroundRules = Effect.map(readKeybindingsConfig(keybindingsConfigPath), (rules) =>
        rules.filter((entry) => entry.command === "composer.sendBackground"),
      );
      yield* writeKeybindingsConfig(keybindingsConfigPath, [existing]);

      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.deepStrictEqual(yield* backgroundRules, [
        { key: "mod+enter", command: "composer.sendBackground", when },
        existing,
      ]);

      yield* writeKeybindingsConfig(keybindingsConfigPath, [existing]);
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.deepStrictEqual(yield* backgroundRules, [existing]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("leaves a customized command without the late default", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const custom = {
        key: "alt+b",
        command: "composer.sendBackground",
        when: "composerFocus && draftThreadRoute",
      } as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [custom]);

      yield* keybindings.syncDefaultKeybindingsOnStartup;
      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepStrictEqual(
        persisted.filter((entry) => entry.command === "composer.sendBackground"),
        [custom],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("keeps a late default pending while the config is full", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const when = "composerFocus && draftThreadRoute";
      const existing = { key: "mod+alt+enter", command: "composer.sendBackground", when } as const;
      const fillers = Array.from({ length: MAX_KEYBINDINGS_COUNT - 1 }, (_, index) => ({
        key: "mod+alt+f1",
        command: `script.filler-${index}.run` as const,
      }));
      const hasModEnter = Effect.map(readKeybindingsConfig(keybindingsConfigPath), (rules) =>
        rules.some(
          (entry) => entry.command === "composer.sendBackground" && entry.key === "mod+enter",
        ),
      );

      yield* writeKeybindingsConfig(keybindingsConfigPath, [existing, ...fillers]);
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.isFalse(yield* hasModEnter);

      yield* writeKeybindingsConfig(keybindingsConfigPath, [existing]);
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.isTrue(yield* hasModEnter);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("keeps every retired default entry consistent with the shipped defaults", () =>
    Effect.sync(() => {
      // A wrong entry here rewrites a real config on startup, so the table is
      // checked against the defaults rather than trusted.
      for (const entry of Keybindings.RETIRED_KEYBINDING_DEFAULTS) {
        assert.isNotNull(
          Keybindings.parseKeybindingShortcut(entry.toKey),
          `retired default ${entry.from.command} moves to an unparseable key`,
        );
        // Compared as a whole rule, `when` included: an entry that moves a
        // rule's context rather than its key would otherwise pass this by
        // matching the key it never left.
        assert.isTrue(
          Keybindings.DEFAULT_KEYBINDINGS.some((rule) =>
            Keybindings.isSameKeybindingRule(rule, {
              ...entry.from,
              key: entry.toKey,
              ...(entry.toWhen === undefined ? {} : { when: entry.toWhen }),
            }),
          ),
          `retired default ${entry.from.command} moves to a rule it no longer ships`,
        );
        assert.isFalse(
          Keybindings.DEFAULT_KEYBINDINGS.some((rule) =>
            Keybindings.isSameKeybindingRule(rule, entry.from),
          ),
          `retired default ${entry.from.command} is still a live default, so the rewrite would fight it every startup`,
        );
      }
    }),
  );

  it.effect("never withdraws a rule it still ships", () =>
    Effect.sync(() => {
      // A withdrawn rule that is also a live default would be removed from an
      // upgraded config while a fresh install still gets it.
      for (const { rule } of Keybindings.WITHDRAWN_KEYBINDING_DEFAULTS) {
        assert.isFalse(
          Keybindings.DEFAULT_KEYBINDINGS.some((entry) =>
            Keybindings.isSameKeybindingRule(entry, rule),
          ),
          `withdrawn default ${rule.command} is still a live default`,
        );
      }
    }),
  );

  it.effect("withdraws only an exact match, and records the offer either way", () =>
    Effect.sync(() => {
      const withdrawn = {
        key: "mod+shift+e",
        command: "composer.effort",
        when: "!terminalFocus",
      } as const;
      const other = { key: "mod+j", command: "terminal.toggle" } as const;
      const exact = dropWithdrawnKeybindingDefaults({
        config: [withdrawn, other],
        appliedIds: new Set(),
      });
      assert.deepEqual(exact.config, [other]);
      // Keyed by the rule, not by position: the list grows as defaults move.
      const outcomeFor = (results: typeof exact.results) =>
        results.find((entry) => entry.rule.command === withdrawn.command)?.outcome;
      assert.equal(outcomeFor(exact.results), "dropped");

      // No `when` is a different rule, and so the user's own.
      const edited = { key: "mod+shift+e", command: "composer.effort" } as const;
      const kept = dropWithdrawnKeybindingDefaults({ config: [edited], appliedIds: new Set() });
      assert.deepEqual(kept.config, [edited]);
      assert.equal(outcomeFor(kept.results), "absent");

      const recorded = dropWithdrawnKeybindingDefaults({
        config: [withdrawn],
        appliedIds: new Set(kept.results.map((entry) => entry.id)),
      });
      assert.deepEqual(recorded.config, [withdrawn]);
      assert.deepEqual(recorded.results, []);
    }),
  );

  it.effect("ships no two defaults on the same shortcut context", () =>
    Effect.sync(() => {
      // Resolution is last-wins, so two defaults sharing key and `when` would
      // silently make one command unreachable. mod+1 legitimately appears
      // twice under different `when` clauses, which this key separates, and
      // so does mod+j once a pane chord shares it with the terminal toggle.
      const seen = new Set<string>();
      for (const rule of Keybindings.DEFAULT_KEYBINDINGS) {
        const context = `${rule.key}\u0000${rule.when ?? ""}`;
        assert.isFalse(seen.has(context), `two defaults share the context ${context}`);
        seen.add(context);
      }
    }),
  );

  it.effect("persists a rewrite even when there is nothing to backfill", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // Every default present, but diff.toggle still on its retired key. The
      // backfill has nothing to add, so only the rewrite justifies a write.
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        ...Keybindings.DEFAULT_KEYBINDINGS.filter((rule) => rule.command !== "diff.toggle"),
        { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "diff.toggle").map((entry) => entry.key),
        ["mod+alt+d"],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("moves the content search off mod+shift+f and backfills the project scope picker", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // A config written before the chord moved: the content search still holds
      // mod+shift+f and projectScope.toggle does not appear in it at all. The
      // rewrite has to run before the backfill, or the backfill finds the chord
      // taken and silently skips the new command.
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        ...Keybindings.DEFAULT_KEYBINDINGS.filter(
          (rule) =>
            rule.command !== "projectSearch.toggle" && rule.command !== "projectScope.toggle",
        ),
        { key: "mod+shift+f", command: "projectSearch.toggle", when: "!terminalFocus" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted
          .filter((entry) => entry.command === "projectSearch.toggle")
          .map((entry) => entry.key),
        ["mod+alt+g"],
      );
      assert.deepEqual(
        persisted
          .filter((entry) => entry.command === "projectScope.toggle")
          .map((entry) => entry.key),
        ["mod+shift+f"],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("installs the hosts peek on alt+s in a config written before it existed", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // A config from before the Hosts dock: every other default, and no
      // hosts.peek at all. The per-command startup backfill has to add it.
      yield* writeKeybindingsConfig(
        keybindingsConfigPath,
        Keybindings.DEFAULT_KEYBINDINGS.filter((rule) => rule.command !== "hosts.peek"),
      );

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "hosts.peek").map((entry) => entry.key),
        ["alt+s"],
      );
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "usage.peek").map((entry) => entry.key),
        ["alt+u"],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  // Mesura: the developer's file binds the nine jumps without a when clause
  // and keeps the preview's mod+0, and the tenth still has to arrive.
  it.effect("installs the tenth thread jump on mod+0 beside the preview's reset zoom", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        ...Keybindings.DEFAULT_KEYBINDINGS.filter(
          (rule) => !rule.command.startsWith("thread.jump."),
        ),
        ...Array.from({ length: 9 }, (_, index) => ({
          key: `mod+${index + 1}`,
          command: `thread.jump.${index + 1}` as KeybindingCommand,
        })),
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "thread.jump.10").map((entry) => entry.key),
        ["mod+0"],
      );
      assert.deepEqual(
        persisted
          .filter((entry) => entry.command === "preview.resetZoom")
          .map((entry) => entry.key),
        ["mod+0"],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect(
    "migrates the retired settle command without changing custom keys, conditions, or order",
    () => {
      const migrationLogs: unknown[] = [];
      const logger = Logger.make(({ message }) => {
        if (Array.isArray(message) && message[0] === "applied keybinding command migration")
          migrationLogs.push(message[1]);
      });
      return Effect.gen(function* () {
        const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const legacyRules = [
          ...Keybindings.DEFAULT_KEYBINDINGS,
          { key: "mod+shift+s", command: "thread.toggleSettled", when: "!terminalFocus" },
          { key: "alt+shift+s", command: "thread.toggleSettled", when: "chatFocus" },
          { key: "alt+shift+s", command: "thread.pin", when: "chatFocus" },
        ];
        yield* fs.makeDirectory(path.dirname(keybindingsConfigPath), { recursive: true });
        yield* fs.writeFileString(keybindingsConfigPath, JSON.stringify(legacyRules));
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
        const expectedLog = {
          path: keybindingsConfigPath,
          from: "thread.toggleSettled",
          to: "thread.settle",
          id: "rename:thread.toggleSettled:thread.settle",
          count: 2,
        };
        assert.deepEqual(migrationLogs, [expectedLog]);
        const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
        assert.deepEqual(persisted.slice(-3), [
          { key: "mod+shift+s", command: "thread.settle", when: "!terminalFocus" },
          { key: "alt+shift+s", command: "thread.settle", when: "chatFocus" },
          { key: "alt+shift+s", command: "thread.pin", when: "chatFocus" },
        ]);
        const state = yield* keybindings.loadConfigState;
        assert.deepEqual(state.issues, []);
        assert.isFalse(
          state.keybindings.some((rule) => String(rule.command) === "thread.toggleSettled"),
        );
        const ledgerPath = path.join(path.dirname(keybindingsConfigPath), "keybindings-migrations");
        const ledger = yield* fs.readFileString(ledgerPath);
        assert.include(ledger, "rename:thread.toggleSettled:thread.settle");
        const afterFirstStartup = yield* fs.readFileString(keybindingsConfigPath);
        yield* keybindings.syncDefaultKeybindingsOnStartup;
        assert.equal(yield* fs.readFileString(keybindingsConfigPath), afterFirstStartup);
        assert.equal(yield* fs.readFileString(ledgerPath), ledger);
        // A restored backup can contain an old id after the ledger records its migration.
        // Startup invalidates the cached snapshot, but the reader must normalize independently.
        yield* fs.writeFileString(keybindingsConfigPath, JSON.stringify(legacyRules));
        yield* keybindings.syncDefaultKeybindingsOnStartup;
        assert.deepEqual(migrationLogs, [expectedLog, expectedLog]);
        assert.deepEqual(yield* readKeybindingsConfig(keybindingsConfigPath), persisted);
        const restored = yield* keybindings.loadConfigState;
        assert.deepEqual(restored.issues, []);
        assert.deepEqual(
          restored.keybindings.slice(-3).map((rule) => rule.command),
          ["thread.settle", "thread.settle", "thread.pin"],
        );
        assert.equal(yield* fs.readFileString(ledgerPath), ledger);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(layerKeybindings(), Logger.layer([logger], { mergeWithExisting: false })),
        ),
      );
    },
  );

  it.effect("does not rewrite or log command renames when the config contains no old ids", () => {
    const messages: string[] = [];
    const logger = Logger.make(({ message }) => {
      messages.push(String(message));
    });
    return Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, Keybindings.DEFAULT_KEYBINDINGS);
      const fs = yield* FileSystem.FileSystem;
      const original = JSON.stringify(Keybindings.DEFAULT_KEYBINDINGS, null, 4) + "\n";
      yield* fs.writeFileString(keybindingsConfigPath, original);
      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      assert.equal(yield* fs.readFileString(keybindingsConfigPath), original);
      assert.isFalse(
        messages.some((message) => message.includes("applied keybinding command migration")),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(layerKeybindings(), Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
  });

  it.effect("leaves an already-migrated config untouched on the next startup", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        ...Keybindings.DEFAULT_KEYBINDINGS.filter(
          (rule) =>
            rule.command !== "projectSearch.toggle" && rule.command !== "projectScope.toggle",
        ),
        { key: "mod+shift+f", command: "projectSearch.toggle", when: "!terminalFocus" },
      ]);

      const sync = Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      yield* sync;
      const afterFirstStartup = yield* readKeybindingsConfig(keybindingsConfigPath);
      yield* sync;
      const afterSecondStartup = yield* readKeybindingsConfig(keybindingsConfigPath);

      // A retirement that re-fired would move the rule a second time, and a
      // backfill that forgot its ledger would append the same rule twice. Both
      // failures look like a working migration until someone boots twice.
      assert.deepEqual(afterSecondStartup, afterFirstStartup);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("keeps a retired default when its new key is already taken", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // Moving onto mod+alt+d would put two commands on one chord and, since
      // resolution is last-wins, silently disable one of them.
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
        { key: "mod+alt+d", command: "preview.toggle", when: "!terminalFocus" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "diff.toggle").map((entry) => entry.key),
        ["mod+d"],
      );
      assert.isTrue(
        persisted.some((entry) => entry.command === "preview.toggle" && entry.key === "mod+alt+d"),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("rewrites when a same-command rule differs only by its when clause", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // An unrelated diff.toggle rule already sits on mod+alt+d but under a
      // different `when`, so the destination context is free.
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
        { key: "mod+alt+d", command: "diff.toggle", when: "terminalOpen" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.isTrue(
        persisted.some(
          (entry) =>
            entry.command === "diff.toggle" &&
            entry.key === "mod+alt+d" &&
            entry.when === "!terminalFocus",
        ),
      );
      assert.isFalse(
        persisted.some((entry) => entry.key === "mod+d" && entry.command === "diff.toggle"),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("collapses a retired default that appears twice into one rule", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
        { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "diff.toggle").map((entry) => entry.key),
        ["mod+alt+d"],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("adds a default introduced for a command the config already binds", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // Per-command backfill would skip alt+m entirely: modelPicker.toggle is
      // already here, so the second default would never reach this install.
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+shift+m", command: "modelPicker.toggle", when: "!terminalFocus" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.isTrue(
        persisted.some((entry) => entry.command === "modelPicker.toggle" && entry.key === "alt+m"),
      );
      assert.isTrue(
        persisted.some((entry) => entry.command === "thread.next" && entry.key === "ctrl+tab"),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("offers an introduced default once, so deleting it makes it stay deleted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+shift+m", command: "modelPicker.toggle", when: "!terminalFocus" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      // The user removes the shortcut that was just offered.
      const afterFirstRun = yield* readKeybindingsConfig(keybindingsConfigPath);
      yield* writeKeybindingsConfig(
        keybindingsConfigPath,
        afterFirstRun.filter((entry) => entry.key !== "alt+m"),
      );

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.isFalse(
        persisted.some((entry) => entry.key === "alt+m"),
        "an introduced default came back after the user deleted it",
      );
      assert.isTrue(
        yield* fs.exists(`${keybindingsConfigPath.replace(/\.json$/, "")}.applied.json`),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("never lets an introduced default take a key the user already bound", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+shift+m", command: "modelPicker.toggle", when: "!terminalFocus" },
        { key: "alt+m", command: "preview.toggle", when: "!terminalFocus" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((entry) => entry.key === "alt+m").map((entry) => entry.command),
        ["preview.toggle"],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("does not let an addition suppress that command's other defaults", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // thread.next is unbound here, so the ordinary per-command backfill owes
      // this config every thread.next default, not just the introduced one.
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+b", command: "sidebar.toggle" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      // Upstream prepends backfilled defaults so persisted custom rules keep
      // last-wins priority. The introduced j and ctrl+tab rules are already
      // persisted here; backfilling mod+shift+] must precede those rules.
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "thread.next"),
        [
          { key: "mod+shift+]", command: "thread.next" },
          { key: "j", command: "thread.next", when: "sidebarFocus && !sidebarSearchFocus" },
          { key: "ctrl+tab", command: "thread.next", when: "!terminalFocus" },
        ],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("stays within the entry cap instead of failing the write", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // A config already at the cap. Appending an addition would push the
      // encode past its max-length check and fail startup outright.
      const filler = Array.from({ length: 255 }, (_unused, index) => ({
        key: `mod+alt+shift+f${index}`,
        command: "sidebar.toggle" as const,
      }));
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+shift+m", command: "modelPicker.toggle", when: "!terminalFocus" },
        ...filler,
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.isAtMost(persisted.length, 256);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("keeps a deleted shortcut deleted when the ledger cannot be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath, keybindingsAppliedPath } = yield* ServerConfig.ServerConfig;
      // The user was offered alt+m, removed it, and the ledger later got
      // corrupted. Reading it as empty would undo their deletion.
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+shift+m", command: "modelPicker.toggle", when: "!terminalFocus" },
      ]);
      yield* fs.writeFileString(keybindingsAppliedPath, "{ not-json");

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.isFalse(persisted.some((entry) => entry.key === "alt+m"));
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("seeds the ledger on a fresh install so nothing is re-offered", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath, keybindingsAppliedPath } = yield* ServerConfig.ServerConfig;

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const ledger = yield* fs.readFileString(keybindingsAppliedPath);
      for (const addition of Keybindings.ADDED_KEYBINDING_DEFAULTS) {
        assert.isTrue(ledger.includes(addition.id), `ledger is missing ${addition.id}`);
      }

      // A user removing one of them on a fresh install must also make it stay
      // removed, which only holds because the ledger was seeded above.
      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      yield* writeKeybindingsConfig(
        keybindingsConfigPath,
        persisted.filter((entry) => entry.key !== "alt+m"),
      );
      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const afterDelete = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.isFalse(afterDelete.some((entry) => entry.key === "alt+m"));
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("keeps every introduced default consistent with the shipped defaults", () =>
    Effect.sync(() => {
      const seenIds = new Set<string>();
      for (const addition of Keybindings.ADDED_KEYBINDING_DEFAULTS) {
        assert.isFalse(seenIds.has(addition.id), `duplicate addition id ${addition.id}`);
        seenIds.add(addition.id);
        // An addition that is not a shipped default would hand out a binding
        // a fresh install never gets, so the two would drift apart.
        assert.isTrue(
          Keybindings.DEFAULT_KEYBINDINGS.some((rule) =>
            Keybindings.isSameKeybindingRule(rule, addition.rule),
          ),
          `introduced default ${addition.id} is not in DEFAULT_KEYBINDINGS`,
        );
        if (!addition.insertBefore) continue;
        const additionIndex = Keybindings.DEFAULT_KEYBINDINGS.findIndex((rule) =>
          Keybindings.isSameKeybindingRule(rule, addition.rule),
        );
        const beforeIndex = Keybindings.DEFAULT_KEYBINDINGS.findIndex((rule) =>
          Keybindings.isSameKeybindingRule(rule, addition.insertBefore!),
        );
        assert.isAtLeast(beforeIndex, 0, `insertBefore of ${addition.id} is not a shipped default`);
        assert.isBelow(
          additionIndex,
          beforeIndex,
          `${addition.id} must precede its insertBefore in DEFAULT_KEYBINDINGS too, or a fresh install and an upgraded one would advertise different chords`,
        );
      }
    }),
  );

  it("keeps an unconditional override ahead of migrated Diff in shortcut priority", () => {
    const override = { key: "mod+alt+d", command: "preview.toggle" } as const;
    const diff = { key: "mod+shift+d", command: "diff.toggle", when: "!terminalFocus" } as const;
    assert.deepEqual(migrateRetiredKeybindingDefaults([override, diff]).config, [
      { ...diff, key: "mod+alt+d" },
      override,
    ]);
  });

  it.effect("moves the previous Diff default and preserves a custom dictation shortcut", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const custom = {
        key: "ctrl+shift+y",
        command: "dictation.toggle",
        when: "!terminalFocus",
      } as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+shift+d", command: "diff.toggle", when: "!terminalFocus" },
        custom,
      ]);
      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((rule) => rule.command === "diff.toggle"),
        [{ key: "mod+alt+d", command: "diff.toggle", when: "!terminalFocus" }],
      );
      assert.deepEqual(
        persisted.filter((rule) => rule.command === "dictation.toggle"),
        [custom],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("moves a retired default onto its current key and backfills what it freed", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // The rule an install written before the diff.toggle move still carries.
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "diff.toggle").map((entry) => entry.key),
        ["mod+alt+d"],
      );
      // Freeing mod+d is the whole point. Without the rewrite the scroll
      // default reads as conflicting and is skipped, so half the shipped pair
      // ends up with no binding at all and nothing says so.
      assert.isTrue(
        persisted.some(
          (entry) => entry.command === "chat.scrollHalfPageDown" && entry.key === "mod+d",
        ),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("ships the half-page scroll pair scoped to the chat pane", () =>
    Effect.sync(() => {
      // The pair used to fire wherever the terminal did not have focus, which
      // included the editor, where those keys belong to Neovim.
      for (const command of ["chat.scrollHalfPageUp", "chat.scrollHalfPageDown"] as const) {
        const rules = Keybindings.DEFAULT_KEYBINDINGS.filter((rule) => rule.command === command);
        assert.deepEqual(
          rules.map((rule) => rule.when),
          ["chatFocus"],
          `${command} must belong to the chat pane and nothing else`,
        );
      }
    }),
  );

  it.effect("moves a retired default to a new context on the key it already had", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // The rule an install written before the pane model still carries.
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+u", command: "chat.scrollHalfPageUp", when: "!terminalFocus" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "chat.scrollHalfPageUp"),
        [{ key: "mod+u", command: "chat.scrollHalfPageUp", when: "chatFocus" }],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("reports a context move on the rewrite, so the startup log can say so", () =>
    Effect.sync(() => {
      // A context move keeps its key, so fromKey and toKey are equal and the
      // log line would otherwise read as a no-op.
      const contextMove = migrateRetiredKeybindingDefaults([
        { key: "mod+u", command: "chat.scrollHalfPageUp", when: "!terminalFocus" },
      ]);
      assert.deepEqual(contextMove.rewrites, [
        {
          command: "chat.scrollHalfPageUp",
          fromKey: "mod+u",
          toKey: "mod+u",
          toWhen: "chatFocus",
        },
      ]);

      // A plain key move carries no context, so the field stays absent.
      const keyMove = migrateRetiredKeybindingDefaults([
        { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
      ]);
      assert.deepEqual(keyMove.rewrites, [
        { command: "diff.toggle", fromKey: "mod+d", toKey: "mod+alt+d" },
      ]);
    }),
  );

  it.effect("gives mod+shift+e back to the file manager in one startup", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // An install from v0.0.42 until now: the effort picker holds
      // mod+shift+e and the file manager sits on mod+alt+e. The drop has to
      // run first, or the move sees mod+shift+e as taken and stays blocked.
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+shift+e", command: "composer.effort", when: "!terminalFocus" },
        { key: "mod+alt+e", command: "fileTree.miller", when: "!terminalFocus" },
        { key: "alt+e", command: "traitsPicker.toggle", when: "!terminalFocus" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      // Both chords, mod+shift+e last so it is the label, as on a fresh install.
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "fileTree.miller"),
        [
          { key: "mod+alt+e", command: "fileTree.miller", when: "!terminalFocus" },
          { key: "mod+shift+e", command: "fileTree.miller", when: "!terminalFocus" },
        ],
      );
      // Not backfilled either: the command no longer ships a default.
      assert.isFalse(persisted.some((entry) => entry.command === "composer.effort"));
      // The picker stays reachable from the keyboard.
      assert.isTrue(
        persisted.some((entry) => entry.command === "traitsPicker.toggle" && entry.key === "alt+e"),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("hands mod+shift+h and alt+w to the run context drawer in one startup", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // An install from before the drawer: the host menu and the workspace
      // picker hold the two chords the drawer's commands ship on.
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+shift+h", command: "composer.host", when: "!terminalFocus" },
        { key: "alt+w", command: "workspacePicker.toggle", when: "!terminalFocus" },
        { key: "alt+b", command: "branchPicker.toggle", when: "!terminalFocus" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      const keysFor = (command: string) =>
        persisted.filter((entry) => entry.command === command).map((entry) => entry.key);
      assert.deepEqual(keysFor("runContext.cycleMachine"), ["mod+shift+h"]);
      assert.deepEqual(keysFor("runContext.toggle"), ["alt+w"]);
      assert.deepEqual(keysFor("runContext.toggleWorkspace"), ["alt+shift+w", "mod+shift+w"]);
      // The old commands no longer ship a default, so nothing brings them back.
      assert.deepEqual(keysFor("composer.host"), []);
      assert.deepEqual(keysFor("workspacePicker.toggle"), []);
      // The branch chord is untouched; it now opens the drawer's branch tab.
      assert.deepEqual(keysFor("branchPicker.toggle"), ["alt+b"]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("drops and adds once, so a later choice of the user's stands", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const sync = Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+shift+e", command: "composer.effort", when: "!terminalFocus" },
        { key: "mod+alt+e", command: "fileTree.miller", when: "!terminalFocus" },
      ]);
      yield* sync;

      // The user takes mod+shift+e back for the effort picker, the exact rule
      // that was withdrawn, and so gives the file manager's copy up.
      const afterFirst = yield* readKeybindingsConfig(keybindingsConfigPath);
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        ...afterFirst.filter(
          (entry) => !(entry.command === "fileTree.miller" && entry.key === "mod+shift+e"),
        ),
        { key: "mod+shift+e", command: "composer.effort", when: "!terminalFocus" },
      ]);
      yield* sync;

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((entry) => entry.key === "mod+shift+e"),
        [{ key: "mod+shift+e", command: "composer.effort", when: "!terminalFocus" }],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("keeps an effort binding the user chose", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+alt+r", command: "composer.effort", when: "!terminalFocus" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "composer.effort"),
        [{ key: "mod+alt+r", command: "composer.effort", when: "!terminalFocus" }],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("moves the palette onto the key the favourite editor vacates", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // An install from before the pane chords: the palette still holds
      // mod+k and the favourite editor still holds mod+o, which is where the
      // palette has to land.
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+k", command: "commandPalette.toggle", when: "!terminalFocus" },
        { key: "mod+o", command: "editor.openFavorite" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "commandPalette.toggle"),
        [{ key: "mod+o", command: "commandPalette.toggle", when: "!terminalFocus" }],
      );
      // alt+o rather than mod+shift+o: that key already carries a second
      // chat.new default, which an unconditional rule there would shadow.
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "editor.openFavorite"),
        [{ key: "alt+o", command: "editor.openFavorite" }],
      );
      // Freeing mod+k is the whole point: pane.focusUp has to be able to
      // take it in the same startup.
      assert.isTrue(
        persisted.some((entry) => entry.command === "pane.focusUp" && entry.key === "mod+k"),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("keeps the two mod+j defaults in the one order that works", () =>
    Effect.sync(() => {
      // Regression guard (both broke once). Separate contexts, or backfill
      // skips the pane rule for existing configs. Pane rule first, or
      // last-wins resolves it over the toggle and ChatView drops the key.
      const onModJ = Keybindings.DEFAULT_KEYBINDINGS.filter((rule) => rule.key === "mod+j");
      assert.deepEqual(onModJ, [
        { key: "mod+j", command: "pane.focusDown", when: "chatFocus" },
        { key: "mod+j", command: "terminal.toggle" },
      ]);
    }),
  );

  it.effect("ships no default that another default shadows outright", () =>
    Effect.sync(() => {
      // Last-wins: a rule with no `when` hides every earlier rule on its key
      // (how editor.openFavorite took mod+shift+o from chat.new). The exemption
      // names the exact pair, not a `pane.` prefix: usePaneNavigation matches
      // pane.focusDown directly, so its shadowing on mod+j is by design.
      const INTENTIONALLY_SHADOWED = [{ key: "mod+j", command: "pane.focusDown" }];

      const byKey = new Map<string, Array<{ command: string; when?: string }>>();
      for (const rule of Keybindings.DEFAULT_KEYBINDINGS) {
        const rules = byKey.get(rule.key) ?? [];
        rules.push({
          command: rule.command,
          ...(rule.when === undefined ? {} : { when: rule.when }),
        });
        byKey.set(rule.key, rules);
      }

      const shadowed: string[] = [];
      for (const [key, rules] of byKey) {
        for (let earlier = 0; earlier < rules.length; earlier += 1) {
          const victim = rules[earlier];
          if (victim === undefined || victim.when === undefined) continue;
          if (
            INTENTIONALLY_SHADOWED.some(
              (allowed) => allowed.key === key && allowed.command === victim.command,
            )
          ) {
            continue;
          }
          for (let later = earlier + 1; later < rules.length; later += 1) {
            if (rules[later]?.when === undefined) {
              shadowed.push(`${key}: ${victim.command} is shadowed by ${rules[later]?.command}`);
            }
          }
        }
      }
      assert.deepEqual(shadowed, []);
    }),
  );

  it.effect("leaves a scroll rule whose context the user already changed alone", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // Same key and command as the retired default, different `when`, so it
      // is the user's own rule.
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+u", command: "chat.scrollHalfPageUp", when: "terminalOpen" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "chat.scrollHalfPageUp"),
        [{ key: "mod+u", command: "chat.scrollHalfPageUp", when: "terminalOpen" }],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("leaves a rule that only partly matches a retired default alone", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      // Same key and command as the retired default but a different `when`,
      // so it is the user's own rule and must not be rewritten.
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+d", command: "diff.toggle", when: "terminalOpen" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "diff.toggle"),
        [{ key: "mod+d", command: "diff.toggle", when: "terminalOpen" }],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("rewrites a retired default only once", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(
        persisted.filter((entry) => entry.command === "diff.toggle").map((entry) => entry.key),
        ["mod+alt+d"],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("skips conflicting default keybindings on startup and logs a detailed warning", () => {
    const messages: string[] = [];
    const logger = Logger.make(({ message }) => {
      messages.push(String(message));
    });

    return Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+j", command: "script.custom-action.run" },
      ]);

      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.syncDefaultKeybindingsOnStartup;
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.isFalse(persisted.some((entry) => entry.command === "terminal.toggle"));
      assert.isTrue(persisted.some((entry) => entry.command === "script.custom-action.run"));

      assert.isTrue(
        messages.some((message) =>
          message.includes("skipping default keybinding due to shortcut conflict"),
        ),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(layerKeybindings(), Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
  });

  it.effect("appends additional custom keybindings for the same command", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+r", command: "script.run-tests.run" },
      ]);
      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        return yield* keybindings.upsertKeybindingRule({
          key: "mod+shift+r",
          command: "script.run-tests.run",
        });
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      const persistedView = persisted.map(({ key, command }) => ({ key, command }));
      assert.deepEqual(persistedView, [
        { key: "mod+r", command: "script.run-tests.run" },
        { key: "mod+shift+r", command: "script.run-tests.run" },
      ]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("replaces only the targeted custom keybinding", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+r", command: "script.run-tests.run" },
        { key: "mod+shift+r", command: "script.run-tests.run" },
      ]);
      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        return yield* keybindings.upsertKeybindingRule({
          key: "mod+alt+r",
          command: "script.run-tests.run",
          replace: { key: "mod+r", command: "script.run-tests.run" },
        });
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      const persistedView = persisted.map(({ key, command }) => ({ key, command }));
      assert.deepEqual(persistedView, [
        { key: "mod+shift+r", command: "script.run-tests.run" },
        { key: "mod+alt+r", command: "script.run-tests.run" },
      ]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("replacing with a rule that already exists elsewhere does not duplicate it", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+r", command: "script.run-tests.run" },
        { key: "mod+alt+r", command: "script.run-tests.run" },
      ]);
      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        return yield* keybindings.upsertKeybindingRule({
          key: "mod+alt+r",
          command: "script.run-tests.run",
          replace: { key: "mod+r", command: "script.run-tests.run" },
        });
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      const persistedView = persisted.map(({ key, command }) => ({ key, command }));
      assert.deepEqual(persistedView, [{ key: "mod+alt+r", command: "script.run-tests.run" }]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("removes only the targeted custom keybinding", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+r", command: "script.run-tests.run" },
        { key: "mod+shift+r", command: "script.run-tests.run" },
      ]);
      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        return yield* keybindings.removeKeybindingRule({
          key: "mod+r",
          command: "script.run-tests.run",
        });
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      const persistedView = persisted.map(({ key, command }) => ({ key, command }));
      assert.deepEqual(persistedView, [{ key: "mod+shift+r", command: "script.run-tests.run" }]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("preserves sibling shortcuts when editing an inherited shortcut", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const target = { key: "mod+shift+o", command: "chat.new", when: "!terminalFocus" } as const;
      const sibling = { ...target, key: "mod+n" };
      const unrelated = { ...sibling, command: "threadPanel.toggle" } as const;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [unrelated]);

      const replacement = { ...target, key: "f8" };
      const saved = yield* keybindings.upsertKeybindingRule({
        ...replacement,
        replace: { ...target, key: "Shift+Mod+O", when: "!(terminalFocus)" },
      });
      const relevant = (rule: (typeof saved.keybindings)[number]) =>
        rule.command === target.command || rule.command === unrelated.command;
      const expected = SharedKeybindings.compileResolvedKeybindingsConfig([
        sibling,
        unrelated,
        replacement,
      ]);
      assert.deepEqual(saved.keybindings.filter(relevant), expected);

      yield* keybindings.syncDefaultKeybindingsOnStartup;
      const snapshot = yield* keybindings.getSnapshot;
      assert.deepEqual(snapshot.keybindings.filter(relevant), expected);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("preserves sibling shortcuts when adding to an inherited command", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      yield* writeKeybindingsConfig(keybindingsConfigPath, []);

      const added = { key: "f9", command: "chat.new" } as const;
      const saved = yield* keybindings.upsertKeybindingRule(added);
      assert.deepEqual(
        saved.keybindings.filter((rule) => rule.command === added.command),
        SharedKeybindings.compileResolvedKeybindingsConfig([
          { key: "mod+n", command: added.command, when: "!terminalFocus" },
          { key: "mod+shift+o", command: added.command, when: "!terminalFocus" },
          added,
        ]),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("preserves sibling shortcuts by rejecting an edit that would evict saved rules", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      const original = JSON.stringify([
        { key: "f7", command: "terminal.new" },
        ...Array.from({ length: MAX_KEYBINDINGS_COUNT - 2 }, (_, index) => ({
          key: "f1",
          command: `future.command-${index}`,
        })),
      ]);
      yield* fs.writeFileString(keybindingsConfigPath, original);

      const target = { key: "mod+n", command: "chat.new", when: "!terminalFocus" } as const;
      const result = yield* toDetailResult(
        keybindings.upsertKeybindingRule({ ...target, key: "f8", replace: target }),
      );
      assertFailure(result, "Not enough room to save this shortcut and its inherited shortcuts.");
      assert.equal(yield* fs.readFileString(keybindingsConfigPath), original);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("preserves sibling shortcuts only if visible within the binding limit", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const keybindings = yield* Keybindings.Keybindings;
      yield* writeKeybindingsConfig(keybindingsConfigPath, scriptBindingsAtChatNewCutoff(1));

      const target = { key: "mod+shift+o", command: "chat.new", when: "!terminalFocus" } as const;
      const local = { ...target, key: "mod+shift+n", command: "chat.newLocal" } as const;
      const relevant = (rule: { readonly command: KeybindingCommand }) =>
        rule.command === target.command || rule.command === local.command;
      const before = yield* keybindings.getSnapshot;
      assert.deepEqual(
        before.keybindings.filter(relevant),
        SharedKeybindings.compileResolvedKeybindingsConfig([target, local]),
      );

      const replacement = { ...target, key: "f8" };
      const saved = yield* keybindings.upsertKeybindingRule({ ...replacement, replace: target });
      assert.deepEqual(
        saved.keybindings.filter(relevant),
        SharedKeybindings.compileResolvedKeybindingsConfig([local, replacement]),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect(
    "preserves sibling shortcuts when an inherited edit target has since become hidden",
    () =>
      Effect.gen(function* () {
        const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
        const keybindings = yield* Keybindings.Keybindings;
        yield* writeKeybindingsConfig(keybindingsConfigPath, scriptBindingsAtChatNewCutoff(0));

        const target = { key: "mod+n", command: "chat.new", when: "!terminalFocus" } as const;
        const sibling = { ...target, key: "mod+shift+o" };
        const isChatNew = (binding: { readonly command: KeybindingCommand }) =>
          binding.command === target.command;
        const before = yield* keybindings.getSnapshot;
        assert.deepEqual(
          before.keybindings.filter(isChatNew),
          SharedKeybindings.compileResolvedKeybindingsConfig([target, sibling]),
        );

        const afterUnrelatedSave = yield* keybindings.upsertKeybindingRule({
          key: "mod+alt+f1",
          command: "script.extra.run",
        });
        assert.deepEqual(
          afterUnrelatedSave.keybindings.filter(isChatNew),
          SharedKeybindings.compileResolvedKeybindingsConfig([sibling]),
        );

        const replacement = { ...target, key: "f8" };
        const saved = yield* keybindings.upsertKeybindingRule({ ...replacement, replace: target });
        assert.deepEqual(
          saved.keybindings.filter(isChatNew),
          SharedKeybindings.compileResolvedKeybindingsConfig([sibling, replacement]),
        );
      }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("unassigns a shortcut without restoring it on startup and can reassign it", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, []);
      const keybindings = yield* Keybindings.Keybindings;
      const target = SharedKeybindings.DEFAULT_KEYBINDINGS.find(
        (rule) => rule.command === "composer.sendBackground",
      )!;
      const siblings = SharedKeybindings.DEFAULT_KEYBINDINGS.filter(
        (rule) => rule.command === target.command && rule !== target,
      );
      const removed = yield* keybindings.upsertKeybindingRule({
        ...target,
        when: "false",
        replace: target,
      });
      const expected = SharedKeybindings.compileResolvedKeybindingsConfig([
        ...siblings,
        { ...target, when: "false" },
      ]);
      assert.deepEqual(
        removed.keybindings.filter((rule) => rule.command === target.command),
        expected,
      );
      yield* keybindings.syncDefaultKeybindingsOnStartup;
      const snapshot = yield* keybindings.getSnapshot;
      assert.deepEqual(
        snapshot.keybindings.filter((rule) => rule.command === target.command),
        expected,
      );
      const restored = yield* keybindings.upsertKeybindingRule({
        ...target,
        replace: { ...target, when: "false" },
      });
      assert.deepEqual(
        restored.keybindings.filter((rule) => rule.command === target.command),
        SharedKeybindings.compileResolvedKeybindingsConfig([...siblings, target]),
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("keeps entries it cannot decode when editing other keybindings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      const futureCommand = { key: "mod+shift+k", command: "command.from-a-newer-build" };
      const badShortcut = { key: "mod+shift+d+o", command: "terminal.new" };
      yield* fs.writeFileString(
        keybindingsConfigPath,
        JSON.stringify([
          { key: "mod+r", command: "script.run-tests.run" },
          futureCommand,
          badShortcut,
        ]),
      );
      const keybindings = yield* Keybindings.Keybindings;
      const persisted = Effect.map(fs.readFileString(keybindingsConfigPath), JSON.parse);

      const saved = yield* keybindings.upsertKeybindingRule({
        key: "mod+shift+r",
        command: "script.run-tests.run",
      });
      assert.equal(saved.issues.length, 2);
      assert.deepEqual(yield* persisted, [
        { key: "mod+r", command: "script.run-tests.run" },
        futureCommand,
        badShortcut,
        { key: "mod+shift+r", command: "script.run-tests.run" },
      ]);

      const removed = yield* keybindings.removeKeybindingRule({
        key: "mod+r",
        command: "script.run-tests.run",
      });
      assert.deepEqual(yield* persisted, [
        futureCommand,
        badShortcut,
        { key: "mod+shift+r", command: "script.run-tests.run" },
      ]);
      const { issues } = yield* keybindings.loadConfigState;
      assert.deepEqual(removed.issues, issues);
      assert.deepEqual(
        issues.map((issue) => issue.kind === "keybindings.invalid-entry" && issue.index),
        [0, 1],
      );
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("removes a hand-written keybinding targeted by its settings spelling", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        {
          key: "Shift+Cmd+R",
          command: "script.run-tests.run",
          when: "terminalFocus&&!previewFocus",
        },
        { key: "mod+shift+r", command: "script.run-tests.run" },
        { key: "x\u0000true", command: "script.run-tests.run" },
        { key: "x", command: "script.run-tests.run", when: "true" },
      ]);
      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.removeKeybindingRule({
          key: "meta+shift+r",
          command: "script.run-tests.run",
          when: "terminalFocus && !previewFocus",
        });
        yield* keybindings.removeKeybindingRule({
          key: "x",
          command: "script.run-tests.run",
          when: "true",
        });
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(persisted, [
        { key: "mod+shift+r", command: "script.run-tests.run" },
        { key: "x\u0000true", command: "script.run-tests.run" },
      ]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("replaces a hand-written keybinding targeted by its settings spelling", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "escape", command: "script.run-tests.run", when: "a && b && c" },
      ]);
      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        return yield* keybindings.upsertKeybindingRule({
          key: "mod+alt+r",
          command: "script.run-tests.run",
          replace: { key: "esc", command: "script.run-tests.run", when: "(a && b) && c" },
        });
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      assert.deepEqual(persisted, [{ key: "mod+alt+r", command: "script.run-tests.run" }]);
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("refuses to overwrite malformed keybindings config", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(keybindingsConfigPath, "{ not-json");

      const result = yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        return yield* keybindings.upsertKeybindingRule({
          key: "mod+shift+r",
          command: "script.run-tests.run",
        });
      }).pipe(toDetailResult);
      assertFailure(result, "expected JSON array");

      const persistedRaw = yield* fs.readFileString(keybindingsConfigPath);
      assert.equal(persistedRaw, "{ not-json");
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("retries a failed config read instead of keeping the failure", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* fileSystem.makeDirectory(keybindingsConfigPath, { recursive: true });

      const keybindings = yield* Keybindings.Keybindings;
      const failed = yield* toDetailResult(keybindings.loadConfigState);
      assertFailure(failed, "failed to read keybindings config");

      yield* fileSystem.remove(keybindingsConfigPath, { recursive: true });
      yield* writeKeybindingsConfig(keybindingsConfigPath, [
        { key: "mod+j", command: "terminal.toggle" },
      ]);

      const configState = yield* keybindings.loadConfigState;
      assert.deepEqual(configState.issues, []);
      assert.isTrue(configState.keybindings.some((entry) => entry.command === "terminal.toggle"));
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect("serializes concurrent upserts to avoid lost updates", () =>
    Effect.gen(function* () {
      const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
      yield* writeKeybindingsConfig(keybindingsConfigPath, []);

      const commands = Array.from(
        { length: 20 },
        (_, index): KeybindingCommand => `script.concurrent-${index}.run`,
      );
      yield* Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        yield* Effect.forEach(
          commands,
          (command, index) =>
            keybindings.upsertKeybindingRule({
              key: `mod+${String.fromCharCode(97 + index)}`,
              command,
            }),
          { concurrency: "unbounded", discard: true },
        );
      });

      const persisted = yield* readKeybindingsConfig(keybindingsConfigPath);
      const persistedCommands = new Set(persisted.map((entry) => entry.command));
      for (const command of commands) {
        assert.isTrue(persistedCommands.has(command), `expected persisted command ${command}`);
      }
    }).pipe(Effect.provide(layerKeybindings())),
  );

  it.effect(
    "suppresses change emission when revalidating unchanged keybindings configuration",
    () =>
      Effect.gen(function* () {
        const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
        yield* writeKeybindingsConfig(keybindingsConfigPath, [
          { key: "mod+j", command: "terminal.toggle" },
        ]);

        const keybindings = yield* Keybindings.Keybindings;
        yield* keybindings.start;

        const changes = yield* keybindings.subscribeChanges;

        // Revalidate when config on disk has not changed (e.g. atime bump on Windows).
        // `revalidate` publishes before it returns, so a wrongly emitted event would be
        // buffered in the subscription ahead of the real change observed below.
        yield* keybindings.revalidate;

        yield* writeKeybindingsConfig(keybindingsConfigPath, [
          { key: "mod+j", command: "terminal.toggle" },
          { key: "mod+k", command: "threadPanel.toggle" },
        ]);
        yield* keybindings.revalidate;

        // The first buffered event must be the real change, not the unchanged state.
        const change = Option.getOrThrow(yield* Stream.runHead(changes));
        assert.isTrue(
          change.keybindings.some(
            (rule) =>
              rule.command === "threadPanel.toggle" &&
              rule.shortcut.key === "k" &&
              rule.shortcut.modKey,
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(layerKeybindings())),
  );
});

it("binds threadSearch.toggle to mod+alt+k outside terminal focus", () => {
  const rules = Keybindings.DEFAULT_KEYBINDINGS.filter(
    (rule) => rule.command === "threadSearch.toggle",
  );
  assert.strictEqual(rules.length, 1, "expected exactly one default for threadSearch.toggle");
  assert.strictEqual(rules[0]?.key, "mod+alt+k");
  assert.strictEqual(rules[0]?.when, "!terminalFocus");
});

it("gives the thread search a chord no other default claims in the same context", () => {
  const clashes = Keybindings.DEFAULT_KEYBINDINGS.filter(
    (rule) =>
      rule.key === "mod+alt+k" &&
      rule.command !== "threadSearch.toggle" &&
      rule.when === "!terminalFocus",
  );
  assert.deepEqual(clashes, []);
});

// Do not restore the old no-retirement assertion: v0.0.42 gave mod+shift+k to
// pullRequest.copyNumber, so installed configs need this rewrite to follow the
// move. It is only removable if the default returns to a chord upstream leaves
// alone.
it("retires threadSearch.toggle off the chord v0.0.42 claimed", () => {
  assert.deepEqual(
    Keybindings.RETIRED_KEYBINDING_DEFAULTS.filter(
      (entry) => entry.from.command === "threadSearch.toggle",
    ).map((entry) => [entry.from.key, entry.toKey]),
    [["mod+shift+k", "mod+alt+k"]],
  );
  // Still no ADDED entry: that mechanism is for a SECOND default on a command a
  // config already binds, and this command has exactly one.
  assert.deepEqual(
    Keybindings.ADDED_KEYBINDING_DEFAULTS.filter(
      (entry) => entry.rule.command === "threadSearch.toggle",
    ),
    [],
  );
});
