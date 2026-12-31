import { mSource } from "gt-react";
import { assert, describe, expect, it } from "vite-plus/test";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
  parseKeybindingShortcut,
} from "@t3tools/shared/keybindings";

import type { MessageResolver } from "../../i18n/messages";
import { resolveShortcutCommand } from "../../keybindings";

import {
  buildKeybindingCommandOptions,
  buildKeybindingRows,
  buildWhenVariableOptions,
  filterKeybindingRows,
  groupKeybindingRows,
  keybindingConflictLabels,
  keybindingFromKeyboardEvent,
  parseWhenExpressionDraft,
  shortcutToKeybindingInput,
  unknownWhenVariables,
  whenAstToExpression,
} from "./KeybindingsSettings.logic";

describe("KeybindingsSettings.logic", () => {
  it("lists composer, provider, and pull request commands with editable defaults", () => {
    const rows = filterKeybindingRows(buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS), "");
    for (const command of [
      "runContext.toggle",
      "runContext.cycleMachine",
      "runContext.toggleWorkspace",
      "composer.sendAlternate",
      "composer.sendBackground",
      "thread.steerQueuedMessage",
      "thread.editQueuedMessage",
      "composer.mode",
      "composer.workspace",
      "composer.branch",
      "composer.previousWorktree",
      "modelPicker.previousProvider",
      "modelPicker.nextProvider",
      "thread.copyReference",
      "pullRequest.copyNumber",
    ]) {
      expect(rows.find((row) => row.command === command)).toMatchObject({
        source: "Default",
        conflicts: [],
      });
    }
  });
  it("finds the editable shortcut for sending the first queued message", () => {
    expect(
      filterKeybindingRows(buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS), "first queued"),
    ).toContainEqual(
      expect.objectContaining({
        command: "thread.steerQueuedMessage",
        key: "mod+shift+enter",
      }),
    );
  });
  it.each(["pu", "pull request", "copy link", "link or thread", "right panel"])(
    "finds the copy link shortcut with %s",
    (query) => {
      const rows = filterKeybindingRows(buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS), query);
      expect(rows).toContainEqual(
        expect.objectContaining({ command: "thread.copyReference", key: "mod+shift+c" }),
      );
    },
  );
  it("orders Usage bindings and command choices like the page", () => {
    const expected = [
      "usage.open",
      "usage.cost",
      "usage.tokens",
      "usage.period.day",
      "usage.period.week",
      "usage.period.month",
      "usage.period.quarter",
      // Mesura: unbound, so it lists as a row with no shortcut.
      "usage.limits",
      "usage.peek",
    ];
    // The order must not depend on the order of the configured bindings.
    for (const bindings of [
      DEFAULT_RESOLVED_KEYBINDINGS,
      DEFAULT_RESOLVED_KEYBINDINGS.toReversed(),
    ]) {
      // Month and quarter have one binding for macOS and one for the other platforms.
      expect(
        filterKeybindingRows(buildKeybindingRows(bindings), "usage").map((row) => row.command),
      ).toEqual(
        expected.flatMap((command) =>
          command === "usage.period.month" || command === "usage.period.quarter"
            ? [command, command]
            : [command],
        ),
      );
      expect(
        buildKeybindingCommandOptions(bindings).filter((command) => command.startsWith("usage.")),
      ).toEqual(expected);
    }
  });

  it("groups rows by command area in page order and drops empty groups", () => {
    const groups = groupKeybindingRows(
      filterKeybindingRows(buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS), ""),
    );
    expect(groups.map((group) => mSource(group.title))).toEqual([
      "Navigation",
      "Threads",
      "Composer",
      "Terminal",
      "Preview & diff",
      "Appearance",
      "Other",
    ]);
    const composer = groups.find((group) => group.id === "composer");
    expect(composer?.rows.map((row) => row.command)).toEqual(
      // Mesura: composer.host ships unbound here, and runContext joins Composer.
      expect.arrayContaining(["composer.mode", "modelPicker.toggle", "runContext.toggle"]),
    );
  });

  // Mesura: the Working section's toggle is a rebindable Navigation row on Alt+Z.
  it("lists the Working section toggle under Navigation with its Alt+Z default", () => {
    const rows = filterKeybindingRows(buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS), "working");
    expect(rows).toContainEqual(
      expect.objectContaining({ command: "sidebar.toggleWorking", key: "alt+z", conflicts: [] }),
    );
    const navigation = groupKeybindingRows(rows).find((group) => group.id === "navigation");
    expect(navigation?.rows.map((row) => row.command)).toContain("sidebar.toggleWorking");
  });

  // Mesura: the tenth thread jump lists after the ninth, in the rows and the choices.
  it("lists the thread jumps in number order, the tenth after the ninth", () => {
    const jumpCommands = [
      "thread.jump.1",
      "thread.jump.2",
      "thread.jump.3",
      "thread.jump.4",
      "thread.jump.5",
      "thread.jump.6",
      "thread.jump.7",
      "thread.jump.8",
      "thread.jump.9",
      "thread.jump.10",
    ];
    const isJump = (command: string) => command.startsWith("thread.jump.");
    expect(
      buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS)
        .map((row) => row.command)
        .filter(isJump),
    ).toEqual(jumpCommands);
    expect(buildKeybindingCommandOptions(DEFAULT_RESOLVED_KEYBINDINGS).filter(isJump)).toEqual(
      jumpCommands,
    );
  });

  it("finds a shortcut by the label its row shows", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "commandPalette.toggle", key: "mod+k" },
        { command: "chat.new", key: "mod+shift+o" },
      ]),
      "Linux x86_64",
    );
    expect(
      filterKeybindingRows(rows, "Ctrl+K", undefined, "Linux x86_64").map((row) => row.command),
    ).toEqual(["commandPalette.toggle"]);
    expect(
      filterKeybindingRows(rows, "ctrl+shift+o", undefined, "Linux x86_64").map(
        (row) => row.command,
      ),
    ).toEqual(["chat.new"]);
  });

  it("finds disabled and never-bound shortcuts by their Unassigned label", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        // Mesura: the fork's default for the palette, which a disabled row must still name.
        { command: "commandPalette.toggle", key: "mod+o", when: "false" },
        { command: "chat.new", key: "mod+shift+o" },
      ]),
      "Linux x86_64",
    );
    const unassigned = filterKeybindingRows(rows, "unassigned", undefined, "Linux x86_64");
    expect(unassigned.map((row) => row.command)).toContain("commandPalette.toggle");
    expect(unassigned.some((row) => row.binding === null)).toBe(true);
    expect(unassigned.map((row) => row.command)).not.toContain("chat.new");
  });

  it("finds shortcuts with no condition by their Always label", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([
        { command: "commandPalette.toggle", key: "mod+k" },
        { command: "chat.new", key: "mod+shift+o", when: "terminalFocus" },
      ]),
      "Linux x86_64",
    );
    const always = filterKeybindingRows(rows, "always", undefined, "Linux x86_64");
    expect(always.map((row) => row.command)).toContain("commandPalette.toggle");
    expect(always.map((row) => row.command)).not.toContain("chat.new");
    expect(always.some((row) => row.isUnassigned)).toBe(false);
  });

  it("finds an accented label from an unaccented or decomposed query", () => {
    const rows = buildKeybindingRows(
      compileResolvedKeybindingsConfig([{ command: "chat.new", key: "mod+shift+o" }]),
      "Linux x86_64",
    );
    const french = ((message) =>
      mSource(message) === "Chat: New"
        ? "Créer une discussion"
        : mSource(message)) as MessageResolver;
    for (const query of ["creer", "Cre\u0301er"]) {
      expect(
        filterKeybindingRows(rows, query, french, "Linux x86_64").map((row) => row.command),
      ).toEqual(["chat.new"]);
    }
  });

  it("captures platform-specific mod shortcuts", () => {
    expect(
      keybindingFromKeyboardEvent(
        { key: "K", code: "KeyK", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
        "MacIntel",
      ),
    ).toBe("mod+shift+k");
    expect(
      keybindingFromKeyboardEvent(
        { key: "K", code: "KeyK", metaKey: false, ctrlKey: true, altKey: false, shiftKey: true },
        "Win32",
      ),
    ).toBe("mod+shift+k");
  });

  it("captures Insert like the other named keys", () => {
    expect(
      keybindingFromKeyboardEvent(
        {
          key: "Insert",
          code: "Insert",
          metaKey: false,
          ctrlKey: true,
          altKey: false,
          shiftKey: false,
        },
        "Linux x86_64",
        { layoutCharacter: true },
      ),
    ).toBe("mod+insert");
  });

  it("keeps recording after a modifier, a bare dead key or AltGr text input", () => {
    const released = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
    const altGraph = { ...released, getModifierState: (key: string) => key === "AltGraph" };
    for (const { platform, ...pressed } of [
      { ...released, key: "Meta", code: "MetaLeft", metaKey: true, platform: "MacIntel" },
      { ...released, key: "Dead", code: "KeyE", platform: "MacIntel" },
      { ...altGraph, key: "Dead", code: "KeyE", ctrlKey: true, altKey: true, platform: "Win32" },
      { ...altGraph, key: "@", code: "KeyQ", ctrlKey: true, altKey: true, platform: "Win32" },
      { ...altGraph, key: "l", code: "KeyL", platform: "Linux" },
    ]) {
      expect(keybindingFromKeyboardEvent(pressed, platform)).toBeNull();
      expect(keybindingFromKeyboardEvent(pressed, platform, { layoutCharacter: true })).toBeNull();
    }
  });

  it.each([["@", "Digit2", "mod+shift+2"]])(
    "captures %s at %s by physical key",
    (key, code, expected) => {
      expect(
        keybindingFromKeyboardEvent(
          {
            key,
            code,
            metaKey: true,
            ctrlKey: false,
            altKey: false,
            shiftKey: true,
          },
          "MacIntel",
        ),
      ).toBe(expected);
    },
  );

  it("records layout punctuation while preserving physical Alt shortcuts; saved bindings still trigger", () => {
    for (const { key, code, metaKey = false, altKey = false, shiftKey, expected, defaultInput } of [
      { key: "#", code: "Backslash", shiftKey: false, expected: "#", defaultInput: "\\" },
      {
        key: "'",
        code: "Backslash",
        shiftKey: true,
        expected: "shift+'",
        defaultInput: "shift+\\",
      },
      {
        key: "¡",
        code: "Digit1",
        altKey: true,
        shiftKey: false,
        expected: "alt+1",
        defaultInput: "alt+1",
      },
      {
        key: "π",
        code: "KeyP",
        altKey: true,
        shiftKey: false,
        expected: "alt+p",
        defaultInput: "alt+p",
      },
      // Dvorak Option+L and AZERTY Option+A: not the US glyph at its US key.
      {
        key: "¬",
        code: "KeyP",
        altKey: true,
        shiftKey: false,
        expected: "alt+¬",
        defaultInput: "alt+¬",
      },
      {
        key: "æ",
        code: "KeyQ",
        altKey: true,
        shiftKey: false,
        expected: "alt+æ",
        defaultInput: "alt+æ",
      },
      // US Mac Option+E is a dead key; without a layout map only event.code names the letter.
      {
        key: "Dead",
        code: "KeyE",
        metaKey: true,
        altKey: true,
        shiftKey: false,
        expected: "mod+alt+e",
        defaultInput: "mod+alt+e",
      },
      // With Cmd held, Safari reports the dead key's spacing accent instead of "Dead".
      {
        key: "´",
        code: "KeyE",
        metaKey: true,
        altKey: true,
        shiftKey: false,
        expected: "mod+alt+e",
        defaultInput: "mod+alt+e",
      },
    ]) {
      const pressed = {
        key,
        code,
        metaKey,
        ctrlKey: false,
        altKey,
        shiftKey,
        // A macOS browser may report Option as AltGraph.
        getModifierState: (modifier: string) => altKey && modifier === "AltGraph",
      };
      expect(keybindingFromKeyboardEvent(pressed, "MacIntel")).toBe(defaultInput);
      const input = keybindingFromKeyboardEvent(pressed, "MacIntel", { layoutCharacter: true });
      expect(input).toBe(expected);
      assert(input);
      const shortcut = parseKeybindingShortcut(input);
      assert(shortcut);
      expect(
        resolveShortcutCommand(pressed, [{ command: "chat.new", shortcut }], {
          platform: "MacIntel",
        }),
      ).toBe("chat.new");
    }
  });

  it("serializes shortcuts and when expressions for upserts", () => {
    expect(
      shortcutToKeybindingInput({
        key: " ",
        modKey: true,
        metaKey: false,
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
      }),
    ).toBe("mod+alt+space");

    expect(
      whenAstToExpression({
        type: "and",
        left: { type: "identifier", name: "editorFocus" },
        right: {
          type: "not",
          node: { type: "identifier", name: "terminalFocus" },
        },
      }),
    ).toBe("editorFocus && !terminalFocus");

    expect(parseWhenExpressionDraft("editorFocus && (!terminalFocus || modelPickerOpen)")).toEqual({
      ok: true,
      value: {
        type: "and",
        left: { type: "identifier", name: "editorFocus" },
        right: {
          type: "or",
          left: {
            type: "not",
            node: { type: "identifier", name: "terminalFocus" },
          },
          right: { type: "identifier", name: "modelPickerOpen" },
        },
      },
    });
    for (const [expression, condition] of [
      ["previewOpen && !previewFocus", "previewOpen"],
      ["composerFocus && turnRunning && composerEmpty", "composerEmpty"],
    ] as const) {
      const draft = parseWhenExpressionDraft(expression);
      assert(draft.ok);
      expect(unknownWhenVariables(draft.value)).toEqual([]);
      expect(buildWhenVariableOptions()).toContain(condition);
    }
    expect(parseWhenExpressionDraft("editorFocus &&")).toEqual({
      ok: false,
      message: "Use variables with !, &&, ||, and parentheses.",
    });

    expect(parseWhenExpressionDraft("!(terminalFocus || modelPickerOpen)")).toEqual({
      ok: true,
      value: {
        type: "not",
        node: {
          type: "or",
          left: { type: "identifier", name: "terminalFocus" },
          right: { type: "identifier", name: "modelPickerOpen" },
        },
      },
    });
  });

  it("reports conflicting shortcuts that share an active when context", () => {
    const config = [
      {
        command: "chat.new",
        shortcut: {
          key: "n",
          modKey: true,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
        },
        whenAst: {
          type: "not",
          node: { type: "identifier", name: "terminalFocus" },
        },
      },
      {
        command: "chat.newLocal",
        shortcut: {
          key: "n",
          modKey: true,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
        },
        whenAst: {
          type: "not",
          node: { type: "identifier", name: "terminalFocus" },
        },
      },
    ] as const satisfies ResolvedKeybindingsConfig;
    const rows = buildKeybindingRows(config);
    const chatNew = rows.find((row) => row.command === "chat.new");

    expect(chatNew?.conflicts).toEqual(["Chat: New Local"]);
    const disabledRows = buildKeybindingRows([
      config[0],
      { ...config[1], whenAst: { type: "identifier", name: "false" } },
    ]);
    expect(disabledRows.find((row) => row.when === "false")?.previewLabels).toEqual([]);
    expect(disabledRows.flatMap((row) => row.conflicts)).toEqual([]);

    expect(
      keybindingConflictLabels(rows, {
        rowId: chatNew?.id ?? "",
        key: "mod+n",
        when: "",
      }),
    ).toEqual(["Chat: New Local"]);
  });
});

// Mesura: upstream's recorder now records plain keys and Tab, superseding the fork's own capture
// wrapper. These keep the chords this fork relies on covered.
describe("keybindingFromKeyboardEvent for the fork's chords", () => {
  const event = (
    key: string,
    modifiers: Partial<
      Pick<KeyboardEvent, "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">
    > = {},
  ) => ({
    key,
    // v0.0.42 reads the chord off the physical key. These fixtures name the
    // layout key alone, which is what a US layout reports for both.
    code: "",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...modifiers,
  });

  it("records a Tab held with a modifier", () => {
    // Thread traversal on Ctrl+Tab was unreachable while every Tab was
    // discarded: the only way to set it was to hand-edit keybindings.json.
    expect(keybindingFromKeyboardEvent(event("Tab", { ctrlKey: true }), "Linux")).toBe("mod+tab");
    expect(
      keybindingFromKeyboardEvent(event("Tab", { ctrlKey: true, shiftKey: true }), "Linux"),
    ).toBe("mod+shift+tab");
  });

  it("records the Alt shortcuts this fork uses for the composer pickers", () => {
    expect(keybindingFromKeyboardEvent(event("e", { altKey: true }), "Linux")).toBe("alt+e");
    expect(keybindingFromKeyboardEvent(event("m", { altKey: true }), "Linux")).toBe("alt+m");
  });
});
