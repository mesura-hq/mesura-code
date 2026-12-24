import * as Schema from "effect/Schema";
import { ForwardCompatibleArray, TrimmedString } from "./baseSchemas.ts";

const MAX_KEYBINDING_VALUE_LENGTH = 64;
const MAX_KEYBINDING_WHEN_LENGTH = 256;
export const MAX_WHEN_EXPRESSION_DEPTH = 64;
export const MAX_SCRIPT_ID_LENGTH = 24;
export const MAX_KEYBINDINGS_COUNT = 256;

export const THREAD_JUMP_KEYBINDING_COMMANDS = [
  "thread.jump.1",
  "thread.jump.2",
  "thread.jump.3",
  "thread.jump.4",
  "thread.jump.5",
  "thread.jump.6",
  "thread.jump.7",
  "thread.jump.8",
  "thread.jump.9",
  // Mesura: a tenth, on mod+0, so every row on screen has a key.
  "thread.jump.10",
] as const;
export type ThreadJumpKeybindingCommand = (typeof THREAD_JUMP_KEYBINDING_COMMANDS)[number];

export const MODEL_PICKER_JUMP_KEYBINDING_COMMANDS = [
  "modelPicker.jump.1",
  "modelPicker.jump.2",
  "modelPicker.jump.3",
  "modelPicker.jump.4",
  "modelPicker.jump.5",
  "modelPicker.jump.6",
  "modelPicker.jump.7",
  "modelPicker.jump.8",
  "modelPicker.jump.9",
] as const;
export type ModelPickerJumpKeybindingCommand =
  (typeof MODEL_PICKER_JUMP_KEYBINDING_COMMANDS)[number];

const THREAD_KEYBINDING_COMMANDS = [
  "thread.stop",
  "thread.steerQueuedMessage",
  "thread.editQueuedMessage",
  "thread.previous",
  "thread.next",
  // The sidebar's page step, five threads at a time. Separate commands
  // rather than a modifier on the two above, because a command is what a
  // keybinding row can name and what a user can rebind.
  "thread.previousPage",
  "thread.nextPage",
  "thread.previousTurn",
  "thread.nextTurn",
  "thread.recent.next",
  "thread.recent.previous",
  "thread.copyReference",
  "thread.toggleRead",
  "thread.settle",
  "thread.pin",
  "thread.popout",
  "thread.regenerateTitle",
  "thread.undo",
  ...THREAD_JUMP_KEYBINDING_COMMANDS,
] as const;

const MODEL_PICKER_KEYBINDING_COMMANDS = [
  "modelPicker.toggle",
  "modelPicker.previousProvider",
  "modelPicker.nextProvider",
  ...MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
] as const;

/**
 * Half-viewport reading scroll over the chat timeline. Half a viewport keeps
 * the other half on screen as a visual anchor, which is what stops a reader
 * losing their place in a long thread; a full-viewport jump does not.
 */
export const CHAT_SCROLL_KEYBINDING_COMMANDS = [
  "chat.scrollHalfPageUp",
  "chat.scrollHalfPageDown",
] as const;
export type ChatScrollKeybindingCommand = (typeof CHAT_SCROLL_KEYBINDING_COMMANDS)[number];

/**
 * Mesura's own dictation. The mode commands only select where the transcript goes, as
 * Symmetria Shell's keys do; stopping is `dictation.toggle` or the strip's stop button.
 * The rename warning on `question.toggleCollapse` below applies to every id here.
 */
export const DICTATION_KEYBINDING_COMMANDS = [
  "dictation.toggle",
  "dictation.mode.clipboard",
  "dictation.mode.inject",
  "dictation.mode.submit",
  "dictation.pause",
  "dictation.restart",
  "dictation.cancel",
] as const;
export type DictationKeybindingCommand = (typeof DICTATION_KEYBINDING_COMMANDS)[number];

export const STATIC_KEYBINDING_COMMANDS = [
  // Directional pane focus. The application claims these in the capture
  // phase in every pane, the embedded editor and the terminal included, so a
  // chord means one thing wherever it is typed. See
  // apps/web/src/lib/usePaneNavigation.ts.
  "pane.focusLeft",
  "pane.focusRight",
  "pane.focusUp",
  "pane.focusDown",
  "workspace.focusNext",
  "workspace.focusPrevious",
  "sidebar.toggle",
  "navigation.back",
  "navigation.forward",
  "terminal.toggle",
  "terminal.split",
  "terminal.splitVertical",
  "terminal.new",
  "terminal.close",
  "terminal.previous",
  "terminal.next",
  "rightPanel.toggle",
  "rightPanel.new",
  "threadPanel.toggle",
  "rightPanel.toggleMaximized",
  "rightPanel.close",
  "rightPanel.nextTab",
  "rightPanel.newTab",
  "rightPanel.previousTab",
  "view.reopenClosed",
  "pullRequest.copyNumber",
  "diff.toggle",
  "preview.toggle",
  "preview.refresh",
  "preview.focusUrl",
  "preview.zoomIn",
  "preview.zoomOut",
  "preview.resetZoom",
  "preview.find",
  "commandPalette.toggle",
  "filePicker.toggle",
  "projectSearch.toggle",
  // Opens the sidebar's project filter, which narrows the thread list to one
  // project. The rename warning below applies to this id too:
  // RETIRED_KEYBINDING_DEFAULTS matches on the command, so it can move a rule's
  // key but never carry it to a new command name.
  "projectScope.toggle",
  // Flips the sidebar's project filter between All projects and the last
  // project it held.
  "projectScope.toggleAll",
  "thread.openKosmos",
  // Focuses the sidebar's Search field, which searches every project while it
  // has text. The rename warning below applies to this id too.
  "threadSearch.toggle",
  "usage.open",
  "theme.select",
  "appearance.cycle",
  "themeEditor.toggle",
  "composer.stash",
  "composer.sendAlternate",
  "composer.sendBackground",
  "composer.sendAndNewThread",
  "composer.sendAndNextThread",
  "composer.dictation",
  "composer.host",
  "composer.cycleHost",
  "composer.effort",
  "composer.increaseEffort",
  "composer.decreaseEffort",
  "composer.mode",
  "composer.workspace",
  "composer.previousWorktree",
  "composer.branch",
  // Fork additions, kept as one block after upstream's run so that upstream's additions to that run
  // do not conflict. Upstream ships no keyboard route to attaching (ADR-003), so retiring the
  // fork's attachment stack would have taken the only one.
  "composer.attachFiles",
  // Reaches the Symmetria file tree in the files surface and leaves it again,
  // and opens the file manager over the window. The rename warning below
  // applies here too; this fork's one rename so far is carried by
  // RENAMED_KEYBINDING_COMMANDS in packages/shared.
  "fileTree.toggle",
  "fileTree.miller",
  // The Diff surface's Tree diff mode: the working tree's changed files.
  // Opens the surface on that mode, or closes it when that mode is showing.
  "treeDiff.toggle",
  // Opens the Diff surface's mode menu (Tree diff, Files diff, Branch changes,
  // Latest turn, Turn).
  "diff.modeMenu",
  "usage.peek",
  // Held like usage.peek, and opens the sidebar's Hosts dock instead.
  "hosts.peek",
  // Collapses or expands the sidebar's Working section. The rename warning below applies to this
  // id too.
  "sidebar.toggleWorking",
  // Mesura: keyboard and palette snooze actions, without default modifier chords.
  "thread.snooze",
  "thread.unsnooze",
  "sidebar.toggleSnoozed",
  "chat.new",
  "chat.newLocal",
  "chat.newWithoutProject",
  "chat.find",
  "chat.citeSelection",
  "editor.openFavorite",
  "traitsPicker.toggle",
  // Both open a branch-toolbar control. The workspace one exists only while
  // the thread can still change workspace, which is why it has no counterpart
  // once a thread owns a worktree.
  "workspacePicker.toggle",
  "branchPicker.toggle",
  // The run context drawer: machine, workspace and branch in one keyboard-first
  // surface under the composer. The two quick toggles change the draft without
  // opening it. The rename warning below applies to these ids too.
  "runContext.toggle",
  "runContext.cycleMachine",
  "runContext.toggleWorkspace",
  // Folds the agent's question prompt into its header so the thread stays readable while the answer
  // is composed. Never rename this id: it is written verbatim into every user's keybindings.json,
  // and RETIRED_KEYBINDING_DEFAULTS matches on the command, so it cannot move a rule to a new name.
  // A rename silently orphans the rule in every config that already has it.
  "question.toggleCollapse",
  // Opens the chat header's inline title rename for the open thread, like a double-click on the
  // title. Kept out of THREAD_KEYBINDING_COMMANDS: that group is traversal, dispatched by the
  // sidebar, and this acts on the open thread from the chat header. The rename warning above
  // applies to this id too.
  "thread.rename",
  ...CHAT_SCROLL_KEYBINDING_COMMANDS,
  "usage.cost",
  "usage.tokens",
  "usage.limits",
  "usage.period.day",
  "usage.period.week",
  "usage.period.month",
  "usage.period.quarter",
  // Fork: the scratchpad overlay (apps/web/src/scratchpad).
  "scratchpad.toggle",
  ...MODEL_PICKER_KEYBINDING_COMMANDS,
  ...THREAD_KEYBINDING_COMMANDS,
  ...DICTATION_KEYBINDING_COMMANDS,
] as const;

export const SCRIPT_RUN_COMMAND_PATTERN = Schema.TemplateLiteral([
  Schema.Literal("script."),
  Schema.NonEmptyString.check(
    Schema.isMaxLength(MAX_SCRIPT_ID_LENGTH),
    Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/),
  ),
  Schema.Literal(".run"),
]);

export const KeybindingCommand = Schema.Union([
  Schema.Literals(STATIC_KEYBINDING_COMMANDS),
  SCRIPT_RUN_COMMAND_PATTERN,
]);
export type KeybindingCommand = typeof KeybindingCommand.Type;

export const KeybindingValue = TrimmedString.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_KEYBINDING_VALUE_LENGTH),
);

export const KeybindingWhen = TrimmedString.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_KEYBINDING_WHEN_LENGTH),
);
export const KeybindingRule = Schema.Struct({
  key: KeybindingValue,
  command: KeybindingCommand,
  when: Schema.optional(KeybindingWhen),
});
export type KeybindingRule = typeof KeybindingRule.Type;

export const KeybindingsConfig = Schema.Array(KeybindingRule).check(
  Schema.isMaxLength(MAX_KEYBINDINGS_COUNT),
);
export type KeybindingsConfig = typeof KeybindingsConfig.Type;

// Untrimmed: the `space` token resolves to the key " ".
const KeybindingShortcutKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_KEYBINDING_VALUE_LENGTH),
);

export const KeybindingShortcut = Schema.Struct({
  key: KeybindingShortcutKey,
  metaKey: Schema.Boolean,
  ctrlKey: Schema.Boolean,
  shiftKey: Schema.Boolean,
  altKey: Schema.Boolean,
  modKey: Schema.Boolean,
});
export type KeybindingShortcut = typeof KeybindingShortcut.Type;

export const PreviewForwardedShortcut = Schema.Struct({
  command: KeybindingCommand,
  shortcut: KeybindingShortcut,
});
export type PreviewForwardedShortcut = typeof PreviewForwardedShortcut.Type;

const KeybindingWhenNodeRef = Schema.suspend(
  (): Schema.Codec<KeybindingWhenNode> => KeybindingWhenNode,
);
export const KeybindingWhenNode = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("identifier"),
    name: Schema.NonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("not"),
    node: KeybindingWhenNodeRef,
  }),
  Schema.Struct({
    type: Schema.Literal("and"),
    left: KeybindingWhenNodeRef,
    right: KeybindingWhenNodeRef,
  }),
  Schema.Struct({
    type: Schema.Literal("or"),
    left: KeybindingWhenNodeRef,
    right: KeybindingWhenNodeRef,
  }),
]);
export type KeybindingWhenNode =
  | { type: "identifier"; name: string }
  | { type: "not"; node: KeybindingWhenNode }
  | { type: "and"; left: KeybindingWhenNode; right: KeybindingWhenNode }
  | { type: "or"; left: KeybindingWhenNode; right: KeybindingWhenNode };

export const ResolvedKeybindingRule = Schema.Struct({
  command: KeybindingCommand,
  shortcut: KeybindingShortcut,
  whenAst: Schema.optional(KeybindingWhenNode),
}).annotate({ parseOptions: { onExcessProperty: "ignore" } });
export type ResolvedKeybindingRule = typeof ResolvedKeybindingRule.Type;

/** Drops undecodable rules without failing the connection. */
export const ResolvedKeybindingsConfig = ForwardCompatibleArray(ResolvedKeybindingRule).check(
  Schema.isMaxLength(MAX_KEYBINDINGS_COUNT),
);
export type ResolvedKeybindingsConfig = typeof ResolvedKeybindingsConfig.Type;

export class KeybindingsConfigError extends Schema.TaggedError<KeybindingsConfigError>()(
  "KeybindingsConfigParseError",
  {
    configPath: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Unable to parse keybindings config at ${this.configPath}: ${this.detail}`;
  }
}
