import { useGT, useMessages } from "gt-react";
import { snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";
import type { ReactNode } from "react";
import * as Schema from "effect/Schema";
import { writeLocalStorageValue } from "../../hooks/useLocalStorage";

import { SidebarSeparateSection } from "./SidebarSeparateSection";

export const SNOOZED_SECTION_EXPANDED_KEY = "t3code:sidebar:snoozed-expanded";

/** Shares the existing shelf state and notifies the mounted Sidebar in this tab. */
export function toggleSnoozedSection(reveal: boolean): void {
  writeLocalStorageValue(
    SNOOZED_SECTION_EXPANDED_KEY,
    (expanded) => reveal || !expanded,
    false,
    Schema.Boolean,
  );
}

/** Mesura: a compact Snoozed entry immediately before the separate Working section. */
export function SidebarSnoozedSection(props: {
  readonly count: number;
  readonly nextWakeAt: string | null;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly now: string;
  /** The existing shelf decides which rows remain visible while collapsed. */
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  if (props.count === 0) return null;

  return (
    <li className="list-none">
      <SidebarSeparateSection
        rowId="shelf:snoozed"
        label={gt("Snoozed", { $context: "sidebar section" })}
        expanded={props.expanded}
        onToggle={props.onToggle}
        accessory={
          <span className="flex shrink-0 items-center gap-2 whitespace-nowrap font-normal tabular-nums">
            <span>{props.count}</span>
            {props.nextWakeAt === null ? null : (
              <span>{snoozeWakeLabel(props.nextWakeAt, { now: props.now }, messages)}</span>
            )}
          </span>
        }
      >
        {props.children}
      </SidebarSeparateSection>
    </li>
  );
}
