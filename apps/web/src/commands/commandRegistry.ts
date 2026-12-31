import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";

/**
 * Owners register the function their chord branch already calls, so a Vim leader key and a chord
 * run one effect. A stack per command: two owners can be mounted together (chat and pull requests
 * both own the right panel), the newest wins, and disposing it restores the previous one. A thread
 * pop-out's chat registers the same commands, so each entry belongs to the window that shows it.
 */

/** An owner's handlers; a command left `undefined` is not registered, so an owner can opt out while it does not apply. */
export type CommandHandlers = {
  readonly [Command in KeybindingCommand]?: (() => void) | undefined;
};

interface CommandEntry {
  /** The thread pop-out that shows the owner, or undefined for this page's own window. */
  readonly popout: Window | undefined;
  readonly run: () => void;
}

// Read from `globalThis`: unit tests load the owners without a page.
const popoutOf = (view: Window | undefined) => (view === globalThis.window ? undefined : view);

const handlers = new Map<KeybindingCommand, CommandEntry[]>();

/** Registers every handler in the map; the returned function removes them all. */
export function registerCommandHandlers(entries: CommandHandlers, view?: Window): () => void {
  const registered: Array<readonly [KeybindingCommand, CommandEntry]> = [];
  for (const [command, run] of Object.entries(entries) as Array<
    [KeybindingCommand, (() => void) | undefined]
  >) {
    if (run === undefined) continue;
    // Each registration gets its own entry, so disposing removes exactly it
    // even when one function is registered twice.
    const entry = { popout: popoutOf(view), run };
    const stack = handlers.get(command) ?? [];
    stack.push(entry);
    handlers.set(command, stack);
    registered.push([command, entry]);
  }
  return () => {
    for (const [command, entry] of registered) {
      const stack = handlers.get(command);
      if (!stack) continue;
      const index = stack.lastIndexOf(entry);
      if (index !== -1) stack.splice(index, 1);
      if (stack.length === 0) handlers.delete(command);
    }
  };
}

/** Runs the command's current handler in `view`; false when no owner there has registered one. */
export function runRegisteredCommand(command: KeybindingCommand, view?: Window): boolean {
  const popout = popoutOf(view);
  const entry = handlers.get(command)?.findLast((candidate) => candidate.popout === popout);
  if (entry === undefined) return false;
  entry.run();
  return true;
}

/**
 * Registers a component's handlers while it is mounted. The callbacks are read
 * through a ref, so the owner may pass fresh closures on every render; the
 * registration changes only when the set of commands does.
 */
export function useCommandHandlers(entries: CommandHandlers): void {
  const view = useOwnerWindow();
  const latest = useRef(entries);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- latest-ref: the registered closures read the newest handlers without re-registering
  useLayoutEffect(() => {
    latest.current = entries;
  });
  const commandsKey = (Object.keys(entries) as KeybindingCommand[])
    .filter((command) => entries[command] !== undefined)
    .sort()
    .join(" ");

  const stable = useMemo(() => {
    const commands = commandsKey === "" ? [] : (commandsKey.split(" ") as KeybindingCommand[]);
    return Object.fromEntries(
      commands.map((command) => [command, () => latest.current[command]?.()]),
    ) as CommandHandlers;
  }, [commandsKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers in the module-level registry while mounted; cleanup unregisters
  useEffect(() => registerCommandHandlers(stable, view), [stable, view]);
}
