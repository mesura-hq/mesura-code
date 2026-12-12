import { describe, expect, it } from "vite-plus/test";

import { detectComposerTrigger } from "../../composer-logic";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import {
  composerItemMentionScope,
  formatComposerMentionToken,
  includesComposerMentionScope,
  parseScopedMentionToken,
} from "./composerMentionScope";

describe("parseScopedMentionToken", () => {
  it.each([
    ["t@release", "thread", "release"],
    ["T@release", "thread", "release"],
    ["f@", "file", ""],
    ["f@composer.md", "file", "composer.md"],
    ["m@opus:opencode", "model", "opus:opencode"],
    ["m@gpt-6.3", "model", "gpt-6.3"],
    ["p@mesura", "project", "mesura"],
    ["e@vps", "machine", "vps"],
  ] as const)("reads %s as a %s mention for %j", (token, scope, query) => {
    expect(parseScopedMentionToken(token, "")).toEqual({ scope, query });
  });

  it.each([
    ["", ""],
    ["release", ""],
    ["x@foo", ""],
    ["@t@x", ""],
    ["t:x", ""],
    ["t@example.com", ""],
    ["T@EXAMPLE.COM", ""],
    ["m@exa", "mple.com"],
    ["e@mail.example.org", ""],
  ])("does not read %j (rest %j) as a scoped mention", (token, rest) => {
    expect(parseScopedMentionToken(token, rest)).toBeNull();
  });

  it("rewrites a scope change as a token, keeping the typed query", () => {
    expect(formatComposerMentionToken("model", "rel")).toBe("m@rel");
    expect(formatComposerMentionToken(null, "rel")).toBe("@rel");
  });
});

describe("detectComposerTrigger with a scope letter before @", () => {
  it("opens a scoped path menu for t@ over the whole token", () => {
    expect(detectComposerTrigger("see t@rel", 9)).toEqual({
      kind: "path",
      query: "rel",
      rangeStart: 4,
      rangeEnd: 9,
      mentionScope: "thread",
    });
  });

  it("keeps @t@x and @t:x in the mixed menu with their literal query", () => {
    expect(detectComposerTrigger("@t@x", 4)).toEqual({
      kind: "path",
      query: "t@x",
      rangeStart: 0,
      rangeEnd: 4,
    });
    expect(detectComposerTrigger("@t:x", 4)?.mentionScope).toBeUndefined();
  });

  it("reads an email around the caret as an email", () => {
    expect(detectComposerTrigger("write m@example.com now", 9)).toBeNull();
  });

  it.each(["juan@gmail.com", "git@github.com", "x@y", "at@home", "t@example.com"])(
    "leaves %s alone",
    (text) => {
      expect(detectComposerTrigger(text, text.length)).toBeNull();
    },
  );
});

describe("composerItemMentionScope", () => {
  const base = { label: "", description: "" };
  it("names the kind of each @ row so a row from another scope can be refused", () => {
    const projectRow = { ...base, id: "project:env:p1", type: "path" } as ComposerCommandItem;
    const fileRow = { ...base, id: "path:file:src/a.ts", type: "path" } as ComposerCommandItem;
    expect(composerItemMentionScope(projectRow)).toBe("project");
    expect(composerItemMentionScope(fileRow)).toBe("file");
    expect(includesComposerMentionScope("thread", composerItemMentionScope(fileRow)!)).toBe(false);
    expect(includesComposerMentionScope(null, composerItemMentionScope(fileRow)!)).toBe(true);
  });
});
