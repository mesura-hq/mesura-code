// oxlint-disable effecttsgo/node-builtin-import -- reads repository files as an external consumer.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "vite-plus/test";

import { repositoryRoot } from "./contractHarness.ts";

/**
 * Fork features a sync can leave present but unwired, with every suite green: `/compact` gated on
 * a provider session, `projectScope.toggle` writing the store the sidebar reads, and
 * `composer.attachFiles` (ADR-003) reaching the composer's shortcut handler. Each is asserted at
 * the call site, because a behaviour test passes when the function is right and the caller is wrong.
 */

const read = (relativePath: string) =>
  NodeFS.readFileSync(NodePath.join(repositoryRoot, relativePath), "utf8");

function between(source: string, startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  assert.isAbove(start, -1, `the wiring owner "${startMarker}" is gone`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.isAbove(end, start, `the boundary "${endMarker}" after "${startMarker}" is gone`);
  return source.slice(start, end);
}

it("keeps the sidebar project scope on the store the keybinding writes", () => {
  const sidebar = read("apps/web/src/components/Sidebar.tsx");
  assert.include(
    sidebar,
    "useProjectScopeStore((store) => store.projectScopeKeys)",
    "the sidebar reads a local project scope again, so projectScope.toggle writes a store nothing reads",
  );
  assert.notInclude(
    sidebar,
    "const [projectScopeKey, setProjectScopeKey] = useState",
    "the sidebar holds project scope in local state, which the command palette's picker cannot reach",
  );
});

it("handles the attach shortcut in the composer that owns the file input", () => {
  const chatView = read("apps/web/src/components/ChatView.tsx");
  const composer = read("apps/web/src/components/chat/ChatComposer.tsx");
  const shortcuts = read("apps/web/src/components/chat/useChatShortcuts.ts");
  const commands = read("apps/web/src/components/chat/composerShortcuts.ts");
  const attachButton = read("apps/web/src/components/chat/ComposerAttachmentStrip.tsx");

  assert.match(
    between(chatView, "useChatShortcuts({", "fallback:"),
    /\bcomposerRef\s*,/,
    "the chat shortcut listener no longer receives the mounted composer's handle",
  );
  assert.match(
    chatView,
    /<ChatComposer\b[\s\S]*?composerRef=\{composerRef\}/,
    "ChatView no longer gives the shortcut listener the same handle as ChatComposer",
  );
  assert.include(
    shortcuts,
    'import { COMPOSER_SHORTCUT_COMMANDS, composerShortcutCommands } from "./composerShortcuts";',
    "the shortcut listener no longer imports the composer command map",
  );
  assert.include(
    between(commands, "const COMPOSER_SHORTCUT_KEYS = [", "] as const"),
    '"composer.attachFiles"',
    "the shortcut filter no longer admits the attachment command",
  );
  const dispatch = between(
    shortcuts,
    "const command = resolveChatShortcutCommand(",
    "const handleEscape =",
  );
  assert.include(dispatch, "COMPOSER_SHORTCUT_COMMANDS.has(candidate)");
  assert.include(
    dispatch,
    "composerShortcutCommands(input.composerRef, input.branchToolbarRef)[command]",
    "the normal chord listener no longer reaches the composer's attach command",
  );
  const claim = dispatch.indexOf("event.preventDefault()");
  const missing = dispatch.indexOf("if (!run) return;");
  const declined = dispatch.search(/if \(\s*handled === false &&[\s\S]*?\)\s*return;/);
  assert.isAbove(missing, -1, "a shortcut without a handler must return before claiming the event");
  assert.isAbove(
    declined,
    missing,
    "an unavailable shortcut must return before claiming the event",
  );
  assert.include(
    dispatch,
    "const handled = run({ event, terminalFocusOwner });",
    "the chord listener no longer reads whether the command ran",
  );
  assert.isAbove(
    claim,
    declined,
    "the attach shortcut claims alt+a before deciding whether the picker opens",
  );
  assert.match(
    shortcuts,
    /const target:[^=]*= embedded\s*\?[\s\S]*?:\s*view;/,
    "the main chat's chord handler no longer listens on its own window",
  );
  assert.include(
    shortcuts,
    "const view = useOwnerWindow();",
    "the chat listener no longer finds the window that holds it, main or pop-out",
  );
  assert.include(
    shortcuts,
    "const paneWindow = view;",
    "the chat listener no longer receives keys in its own window",
  );
  assert.include(
    shortcuts,
    "pane ? handleSideChatShortcut(event, pane) : handleShortcut(event);",
    "the chat listener no longer dispatches keys to the active composer",
  );
  assert.include(
    shortcuts,
    'paneWindow.addEventListener("keydown", onKeyDownCapture, true);',
    "the chat chord handler no longer listens for normal keyboard input",
  );
  assert.include(
    shortcuts,
    'paneWindow.removeEventListener("keydown", onKeyDownCapture, true);',
    "the chat chord handler no longer releases its listener",
  );
  const command = between(commands, '"composer.attachFiles":', '"modelPicker.toggle":');
  assert.match(
    command,
    /!event\.repeat && \(composerRef\.current\?\.openAttachmentPicker\(\) \?\? false\)/,
    "the attach chord must return the picker's result, including false for an absent handle",
  );

  assert.include(
    composer,
    "openAttachmentPicker: () => boolean;",
    "the composer handle no longer reports whether the attachment picker opened",
  );
  assert.match(
    composer,
    /useImperativeHandle\(\s*composerRef,\s*\(\) => \({\s*openAttachmentPicker,/,
    "the composer handle no longer exposes the same picker the registry uses",
  );
  assert.match(
    composer,
    /useCommandHandlers\(\{\s*"composer.attachFiles": openAttachmentPicker,/,
    "the registry no longer uses the chord's shared attachment picker",
  );
  const picker = between(
    composer,
    "const openAttachmentPicker = useStableCallback(",
    "useCommandHandlers({",
  );
  const unavailable = picker.match(/if\s*\(([\s\S]*?)\)\s*(?:\{\s*)?return false;/);
  assert.isNotNull(
    unavailable,
    "the picker no longer returns false when attachment is unavailable",
  );
  for (const guard of [
    "!showComposerAttachAction",
    "isCommandPaletteOpen()",
    "isComposerApprovalState",
    "projectSelectionRequired",
    "isRevertingCheckpoint",
  ]) {
    assert.include(unavailable![1], guard, `the attachment picker no longer checks ${guard}`);
  }
  assert.include(picker, "return false;", "an unavailable picker must leave the chord unclaimed");
  assert.match(
    picker,
    /composerFormRef\.current\?\.querySelector<HTMLButtonElement>\(\s*"\[data-composer-attach-button\]"/,
    "the attach shortcut no longer reaches the visible upstream attach button by its attribute",
  );
  const availability = picker.indexOf("if (!button || button.disabled) return false;");
  const click = picker.indexOf("button.click();");
  assert.isAbove(
    availability,
    -1,
    "the picker no longer rejects a missing or disabled attach button",
  );
  assert.isAbove(
    click,
    availability,
    "the picker clicks before checking the attach button's availability",
  );
  assert.isAbove(
    picker.indexOf("return true;"),
    click,
    "the picker reports success before clicking the button",
  );

  // Follow the button into its extracted owner. A live registry and a live
  // chord are insufficient if either stops reaching the one real file input.
  assert.match(
    composer,
    /const composerAttachButton =\s*showComposerAttachAction && !dictationTakesFooter && !speechInput\.freezesEditor \? \(\s*<ComposerAttachButton\s+onOpenPicker=\{\(\) => composerAttachInputRef\.current\?\.click\(\)\}\s+onOpenMediaPicker=\{\(\) => composerAttachMediaInputRef\.current\?\.click\(\)\}/,
    "the composer's attach button no longer opens the composer's own file and photo inputs",
  );
  assert.match(
    composer,
    /<ComposerAttachInput\s+ref=\{composerAttachInputRef\}\s+mediaRef=\{composerAttachMediaInputRef\}\s+onPickFiles=\{addComposerAttachmentsAndFocus\}/,
    "the composer no longer mounts the file inputs with the shared attachment intake",
  );
  const buttonStart = attachButton.indexOf("export function ComposerAttachButton(");
  assert.isAbove(buttonStart, -1, "the extracted attachment button owner is gone");
  const button = attachButton.slice(buttonStart);
  // Both triggers (the plain button and the Files / Folder / Photos menu) are what the chord presses.
  assert.equal(
    button.split('data-composer-attach-button=""').length - 1,
    2,
    "a trigger of the attach button lost the attribute the shortcut presses",
  );
  const input = between(
    attachButton,
    "export function ComposerAttachInput(",
    "export function ComposerAttachButton(",
  );
  assert.match(
    input,
    /<input ref=\{ref\} type="file" multiple/,
    "the attach input no longer owns upstream's multiple-file input",
  );
  assert.match(
    input,
    /<input\s+ref=\{mediaRef\}\s+type="file"\s+accept="image\/\*,video\/\*"/,
    "the phone photo picker input no longer accepts only images and videos",
  );
  assert.include(
    input,
    "onPickFiles(files);",
    "the extracted file input no longer passes picked files to its owner",
  );
  assert.include(
    between(composer, "const addComposerAttachmentsAndFocus =", "const onComposerCommandKeyStable"),
    "void addComposerAttachments(files)",
    "the picked files no longer reach the composer's attachment intake",
  );
  assert.equal(
    input.split("onChange={onChange}").length - 1,
    2,
    "one of the attach inputs no longer hands its files to the shared intake",
  );
});

it("orders the active sidebar list through the fork's sort setting", () => {
  // This wiring was lost once already: upstream's v2 sidebar replaced #33's
  // recency ordering with a static anchor, and the setting kept existing while
  // nothing on that surface read it. The settings row and the command palette
  // both kept working, so no suite noticed.
  const sidebar = read("apps/web/src/components/Sidebar.tsx");
  const hook = between(sidebar, "function useSidebarThreads(", "function partitionSidebarThreads(");
  assert.include(
    hook,
    "useClientSettings((s) => s.sidebarThreadSortOrder)",
    "the active-list owner no longer subscribes to the fork's sort setting",
  );
  // One input object feeds both partitions: the project filter's and the search's,
  // which reaches past the filter (sidebarSearchScope.ts).
  const partitionCall = between(hook, "const partitionInput = {", "};");
  assert.include(
    hook,
    "const partition = partitionSidebarThreads(partitionInput);",
    "the active list is no longer partitioned from the shared input",
  );
  assert.match(
    partitionCall,
    /\bsidebarThreadSortOrder\s*,/,
    "the partition no longer receives the live sort setting",
  );
  assert.include(
    partitionCall,
    "clockKey: `${snoozeWakeClock}:",
    "the partition no longer receives snooze wake changes",
  );
  assert.notInclude(
    partitionCall,
    "=>",
    "the partition call became deferred; verify its memo dependencies before accepting this change",
  );
  assert.include(hook, "...partition,", "the sidebar hook no longer returns the sorted partition");
  const partition = between(
    sidebar,
    "function partitionSidebarThreads(",
    "function isOptimisticDropReleased(",
  );
  assert.match(
    partition,
    /sortActive: \(active, context\) =>\s*sortActiveThreadsForSidebar\(active, input\.sidebarThreadSortOrder, context\)/,
    "the sidebar sorts the active list without the thread sort setting, so the setting is inert again",
  );
  const threadList = read("packages/client-runtime/src/state/threadList.ts");
  assert.match(
    between(threadList, "const activeThreads = input.sortActiveBySend", "const workingThreads ="),
    /input\.sortActive\s*\? input\.sortActive\(active, visibleThreads\)/,
    "the shared partition no longer calls the supplied active sort before grouping",
  );
  assert.match(
    partition,
    /activeThreads:\s*optimisticDrop\?\.section[^?]*\? partition\.activeThreads\s*:/,
    "the partition no longer returns its sorted active list",
  );
  assert.match(
    sidebar,
    /activeThreads,[\s\S]*?\}\s*= useSidebarThreads\(\{/,
    "the sidebar no longer consumes the active list from its subscribed hook",
  );
  assert.include(
    sidebar,
    'const activeRows = rowsOf(activeThreads, "active");',
    "the active sidebar rows no longer use the sorted active list",
  );
  assert.include(
    sidebar,
    "items.push(...activeRows);",
    "the sorted active rows no longer enter the rendered list",
  );
});

// No build or behaviour test knows the order of the five footer controls: each renders anywhere.
// A sync once moved the attach button out of this group and separated the microphone from send.
it("renders the composer footer controls in one group, in order", () => {
  const composer = read("apps/web/src/components/chat/ChatComposer.tsx");
  // The meter is shared with the collapsed composer. Check its rendered element
  // here; looking for its inline JSX rejected the shared meter after the dev sync.
  const group = between(composer, 'data-chat-composer-actions="right"', "</div>");

  const row = [
    // On a phone the meter moves to its own row above (`stackPhoneFooterRows`), so the group
    // renders it conditionally; the marker matches that expression's end.
    ["context meter", "contextWindowMeterElement}"],
    ["attach button", "{composerAttachButton}"],
    ["voice call", "{voiceConversationControl}"],
    ["dictation microphone", "{dictationStartControl}"],
    ["send button", "<ComposerFooterPrimaryActions"],
  ] as const;

  let previousIndex = -1;
  let previousLabel = "the start of the group";
  for (const [label, marker] of row) {
    const index = group.indexOf(marker);
    assert.isAbove(index, -1, `the ${label} no longer renders inside the right-hand footer group`);
    assert.isAbove(
      index,
      previousIndex,
      `the composer footer reads ${label} before ${previousLabel}; the row must read context, attach, voice, microphone, send`,
    );
    previousIndex = index;
    previousLabel = label;
  }
  assert.match(
    composer,
    /const contextWindowMeterElement =[\s\S]*?<ContextWindowMeter/,
    "the shared context meter no longer renders the meter component",
  );
  assert.include(
    composer,
    "{stackPhoneFooterRows && contextWindowMeterElement ? (",
    "the phone's stacked footer no longer gives the context meter its own row",
  );
  assert.include(
    composer,
    'import { ComposerFooterPrimaryActions } from "./ComposerFooterControls";',
    "the footer no longer uses the extracted primary controls",
  );
  const primary = between(
    read("apps/web/src/components/chat/ComposerFooterControls.tsx"),
    "export const ComposerFooterPrimaryActions = memo(",
    "export function ComposerModelPicker(",
  );
  assert.include(primary, "<ComposerPrimaryActions", "the extracted footer no longer renders send");
  assert.notInclude(
    primary,
    "<ContextWindowMeter",
    "the extracted controls render a second context meter",
  );
  assert.include(
    group,
    "onSubmitMessage={handleSubmitMessageStable}",
    "the footer no longer reaches submit",
  );
  assert.include(
    primary,
    "onSubmitMessage={props.onSubmitMessage}",
    "the extracted send control loses submit",
  );
  assert.match(
    read("apps/web/src/components/ChatView.tsx"),
    /dictationStartControl=\{\s*<DictationStartButton\b/,
    "ChatView no longer supplies the footer microphone",
  );
});
