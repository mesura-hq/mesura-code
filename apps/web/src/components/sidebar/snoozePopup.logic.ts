import { msg } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";
import type { SnoozePreset } from "../Sidebar.snooze";

export type SnoozePopupRow =
  | { readonly kind: "wake"; readonly hint: "w"; readonly label: string }
  | {
      readonly kind: "preset";
      readonly hint: string;
      readonly label: string;
      readonly preset: SnoozePreset;
    }
  | { readonly kind: "custom"; readonly hint: "c"; readonly label: string };

/** Presets arrive resolved by upstream, including its order and when-labels. */
export function snoozePopupRows(
  presets: ReadonlyArray<SnoozePreset>,
  snoozed: boolean,
  resolve: MessageResolver,
): ReadonlyArray<SnoozePopupRow> {
  return [
    ...(snoozed ? [{ kind: "wake", hint: "w", label: resolve(msg("Wake now")) } as const] : []),
    ...presets.map((preset, index): SnoozePopupRow => ({
      kind: "preset",
      hint: String(index + 1),
      label: preset.label,
      preset,
    })),
    { kind: "custom", hint: "c", label: resolve(msg("Custom…")) },
  ];
}

export function moveSnoozeHighlight(index: number, delta: number, count: number): number {
  return count === 0 ? 0 : (index + delta + count) % count;
}
