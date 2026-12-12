import { msg, useGT, useMessages, type Msg } from "gt-react";

import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  COMPOSER_MENTION_SCOPE_LETTER,
  COMPOSER_MENTION_SCOPES,
  type ComposerMentionScope,
} from "./composerMentionScope";

const ALL_SCOPES = "all";

const SCOPE_LABEL: Record<ComposerMentionScope, string | Msg> = {
  file: msg({ context: "@ mention filter" })`Files`,
  thread: msg({ context: "@ mention filter" })`Threads`,
  model: msg({ context: "@ mention filter" })`Models`,
  project: msg({ context: "@ mention filter" })`Projects`,
  machine: msg({ context: "@ mention filter" })`Machines`,
};

/** Filters the `@` menu to one kind; each filter shows the prefix that types it, as in `t@`. */
export function ComposerMentionScopeBar(props: {
  scope: ComposerMentionScope | null;
  onScopeChange: (scope: ComposerMentionScope | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div
      className="flex shrink-0 overflow-x-auto px-3 pt-1 pb-2.5"
      // Tapping a filter must leave focus, and the caret, in the composer.
      onMouseDown={(event) => event.preventDefault()}
    >
      <ToggleGroup
        aria-label={gt`Mention filter`}
        variant="segmented"
        value={[props.scope ?? ALL_SCOPES]}
        onValueChange={(value) => {
          const next = value[0];
          if (next === undefined) return;
          props.onScopeChange(
            next === ALL_SCOPES
              ? null
              : (COMPOSER_MENTION_SCOPES.find((scope) => scope === next) ?? null),
          );
        }}
      >
        <Toggle value={ALL_SCOPES} tabIndex={-1}>
          {gt({ context: "@ mention filter" })`All`}
        </Toggle>
        {COMPOSER_MENTION_SCOPES.map((scope) => (
          <Toggle key={scope} value={scope} tabIndex={-1}>
            {m(SCOPE_LABEL[scope])}
            {/* The letter teaches the typed prefix; a touch screen taps the filter instead. */}
            <span className="text-muted-foreground/60 font-mono pointer-coarse:hidden">
              {COMPOSER_MENTION_SCOPE_LETTER[scope]}@
            </span>
          </Toggle>
        ))}
      </ToggleGroup>
    </div>
  );
}
