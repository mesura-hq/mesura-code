import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type ScopedThreadRef,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { useContext, useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

import { useCommandHandlers } from "~/commands/commandRegistry";
import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import { useAgentSearchPopupStore } from "~/components/searches/agentSearchPopupStore";
import { useConversationOwnsShortcuts } from "~/components/searches/conversationShortcutOwner";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { type DraftId } from "~/composerDraftStore";
import { resolveShortcutCommand } from "~/keybindings";
import { isPreviewFocused } from "~/lib/previewFocus";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { useServerConfigs } from "~/state/entities";
import { primaryServerKeybindingsAtom } from "~/state/server";

import { ScratchpadOverlay } from "./ScratchpadOverlay";
import { type ScratchpadOwner } from "./scratchpadScopes";
import { retireScratchpadSession } from "./scratchpadEditorSession";
import { scratchpadOwnerKey, useScratchpadStore, useScratchpadViewKey } from "./scratchpadStore";
import { scratchpadAvailability } from "./scratchpadAvailability";

interface ScratchpadHostProps {
  readonly environmentId: EnvironmentId;
  readonly owner: ScratchpadOwner;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
}

/**
 * One per chat view; the overlay covers the thread, not the window. A background view (side chat,
 * thread kept behind Settings) takes no command and mounts no overlay; one that goes to the
 * background with its overlay open closes it and keeps it mounted until the close settles.
 */
export function ScratchpadHost(props: ScratchpadHostProps) {
  const availability = scratchpadAvailability(useServerConfigs().get(props.environmentId));
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  return (
    <ScratchpadController
      {...props}
      availability={availability}
      keybindings={keybindings}
      Overlay={ScratchpadOverlay}
    />
  );
}

export function ScratchpadController({
  environmentId,
  owner,
  composerDraftTarget,
  availability,
  keybindings,
  Overlay,
}: ScratchpadHostProps & {
  readonly availability: ReturnType<typeof scratchpadAvailability>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly Overlay: typeof ScratchpadOverlay;
}) {
  const background = useContext(BackgroundThreadContext);
  const ownsShortcuts = useConversationOwnsShortcuts();
  const conversationOwnsShortcuts = useSyncExternalStore(
    useAgentSearchPopupStore.subscribe,
    ownsShortcuts,
  );
  const handlesShortcuts = !background && conversationOwnsShortcuts;
  const root = availability.status === "available" ? availability.root : undefined;
  const phase = useScratchpadStore((state) => state.phase);
  const openOwner = useScratchpadStore((state) => state.owner);
  const ownerKey = useScratchpadViewKey(scratchpadOwnerKey(composerDraftTarget));
  const mounted = phase !== "closed";
  // Whether this host's overlay is the one on screen; derived during render, not synced. Claimed
  // only for an open made for this view, then kept until the close ends, even if the view's
  // thread changes meanwhile (the overlay closes itself then, settling its note).
  const [claimedOwner, setClaimedOwner] = useState<string | null>(null);
  const ownsOverlay = claimedOwner !== null && claimedOwner === openOwner && mounted;
  if (!ownsOverlay) {
    if (phase === "open" && handlesShortcuts && openOwner === ownerKey && root !== undefined) {
      setClaimedOwner(ownerKey);
    } else if (claimedOwner !== null) {
      setClaimedOwner(null);
    }
  }
  // A view replaced outright (a draft route is keyed) unmounts with its overlay: the open ends
  // with it rather than passing to the next view, and its Neovim session is retired, so keys
  // still queued for it can never reach the next note. A no-op after an ordinary close.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases this view's open in the global store when the view unmounts
  useEffect(() => {
    if (claimedOwner === null) return;
    return () => {
      const store = useScratchpadStore.getState();
      if (store.owner !== claimedOwner || store.phase === "closed") return;
      store.abandonScratchpad(claimedOwner);
      retireScratchpadSession();
    };
  }, [claimedOwner]);
  // A reopen queued behind a settling close belongs to the view that asked; if this view has
  // moved to another thread since, it is dropped rather than opened over the wrong thread.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels this view's queued request when it loses its shortcuts, moves, or unmounts
  useEffect(() => {
    if (!handlesShortcuts) return;
    return () => useScratchpadStore.getState().dropReopenFor(ownerKey);
  }, [handlesShortcuts, ownerKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- settles the open note when another view takes the keyboard
  useEffect(() => {
    if (!handlesShortcuts && ownsOverlay && phase === "open") {
      useScratchpadStore.getState().closeScratchpad();
    }
  }, [handlesShortcuts, ownsOverlay, phase]);
  const openCount = useScratchpadStore((state) => state.openCount);
  // Without a folder, opening the store would leave it with no overlay to close it.
  const toggle = useEffectEvent(() => {
    if (background || !ownsShortcuts()) return;
    if (availability.status === "unsupported") {
      toastManager.add({
        type: "info",
        title: m(msg`Scratchpad isn't available on ${{ host: availability.label }}`),
        description: m(
          msg(
            "That machine runs an older Mesura Code, or it could not create its scratchpad folder.",
          ),
        ),
      });
    } else if (availability.status === "available") {
      useScratchpadStore.getState().toggleScratchpad(ownerKey);
    }
  });
  // The key engine's leader row and the palette run the command through the registry.
  useCommandHandlers(handlesShortcuts ? { "scratchpad.toggle": () => toggle() } : {});

  // The chord itself: each command owner listens on the window, as the sidebar's host does. The
  // scratchpad's Neovim lets it through because the command outranks Neovim.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener for the scratchpad chord while the chat view is mounted
  useEffect(() => {
    if (background || availability.status === "loading") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !ownsShortcuts()) return;
      const command = resolveShortcutCommand(event, keybindings, {
        context: { terminalFocus: isTerminalFocused(), previewFocus: isPreviewFocused() },
      });
      if (command !== "scratchpad.toggle") return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) toggle();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [availability.status, background, keybindings, ownsShortcuts]);

  if (!mounted || !ownsOverlay || root === undefined) return null;
  return (
    <Overlay
      key={`${environmentId}:${root}:${openCount}`}
      environmentId={environmentId}
      root={root}
      owner={owner}
      composerDraftTarget={composerDraftTarget}
    />
  );
}
