import type { ComposerCommandItem } from "./ComposerCommandMenu";

/**
 * A letter before the `@` names one kind of reference, as in `t@release`: the menu then lists
 * only that kind and runs only that kind's search.
 */
export type ComposerMentionScope = "file" | "thread" | "model" | "project" | "machine";

export const COMPOSER_MENTION_SCOPE_LETTER: Readonly<Record<ComposerMentionScope, string>> = {
  file: "f",
  thread: "t",
  model: "m",
  project: "p",
  machine: "e",
};

export const COMPOSER_MENTION_SCOPES = Object.keys(
  COMPOSER_MENTION_SCOPE_LETTER,
) as ReadonlyArray<ComposerMentionScope>;

const SCOPE_BY_LETTER = new Map(
  COMPOSER_MENTION_SCOPES.map((scope) => [COMPOSER_MENTION_SCOPE_LETTER[scope], scope]),
);

export interface ComposerScopedMention {
  readonly scope: ComposerMentionScope;
  readonly query: string;
}

/**
 * Reads a scoped mention from the token before the caret (`t@rel`). An email whose local part is
 * one scope letter (`t@example.com`) also opens the menu; a space or Escape closes it.
 */
export function parseScopedMentionToken(token: string): ComposerScopedMention | null {
  const match = /^(\p{L})@/u.exec(token);
  const scope = match ? SCOPE_BY_LETTER.get(match[1]!.toLowerCase()) : undefined;
  if (!match || scope === undefined) return null;
  return { scope, query: token.slice(match[0].length) };
}

/** The mention token for a scope, keeping what the user already typed after the prefix. */
export function formatComposerMentionToken(
  scope: ComposerMentionScope | null,
  query: string,
): string {
  return `${scope === null ? "" : COMPOSER_MENTION_SCOPE_LETTER[scope]}@${query}`;
}

export function includesComposerMentionScope(
  active: ComposerMentionScope | null,
  scope: ComposerMentionScope,
): boolean {
  return active === null || active === scope;
}

/** The kind an `@` menu row references, or null for rows of other menus. */
export function composerItemMentionScope(item: ComposerCommandItem): ComposerMentionScope | null {
  switch (item.type) {
    case "thread":
      return "thread";
    case "model":
      return "model";
    case "environment":
      return "machine";
    case "path":
      return item.id.startsWith("project:") ? "project" : "file";
    default:
      return null;
  }
}
