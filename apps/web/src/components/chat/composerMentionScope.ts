/**
 * An `@` mention can name one kind of reference with a letter before the `@`, as in `t@release`
 * (or `@t:release`): the menu then lists only that kind and runs only that kind's search.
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

const SCOPED_MENTION_TOKEN = new RegExp(
  `^[${COMPOSER_MENTION_SCOPES.map((scope) => COMPOSER_MENTION_SCOPE_LETTER[scope]).join("")}]@`,
  "iu",
);

/** Whether a whitespace-delimited token opens a scoped `@` menu, as `t@` does. */
export function isScopedMentionToken(token: string): boolean {
  return SCOPED_MENTION_TOKEN.test(token);
}

export interface ComposerMentionQuery {
  readonly scope: ComposerMentionScope | null;
  /** The query without its scope prefix. */
  readonly query: string;
}

/**
 * Reads a path trigger's query: `t@release` (the whole token) or `t:release` (after a bare `@`).
 */
export function parseComposerMentionQuery(rawQuery: string): ComposerMentionQuery {
  const match = /^(\p{L})[@:]/u.exec(rawQuery);
  const scope = match ? SCOPE_BY_LETTER.get(match[1]!.toLowerCase()) : undefined;
  if (!match || scope === undefined) return { scope: null, query: rawQuery };
  return { scope, query: rawQuery.slice(match[0].length) };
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
