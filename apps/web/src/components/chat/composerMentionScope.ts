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

// `t@example.com` is an email. File names have dots too (`f@composer.md`), so files stay open.
const EMAIL_DOMAIN = /^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}$/u;

export interface ComposerScopedMention {
  readonly scope: ComposerMentionScope;
  readonly query: string;
}

/**
 * Reads a scoped mention from the token before the caret (`t@rel`). `restOfWord` is the text
 * after the caret up to the next whitespace, so a whole email address is recognized.
 */
export function parseScopedMentionToken(
  token: string,
  restOfWord: string,
): ComposerScopedMention | null {
  const match = /^(\p{L})@/u.exec(token);
  const scope = match ? SCOPE_BY_LETTER.get(match[1]!.toLowerCase()) : undefined;
  if (!match || scope === undefined) return null;
  const query = token.slice(match[0].length);
  if (scope !== "file" && EMAIL_DOMAIN.test(query + restOfWord)) return null;
  return { scope, query };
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
