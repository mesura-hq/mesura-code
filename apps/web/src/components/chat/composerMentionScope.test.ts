import { describe, expect, it } from "vite-plus/test";

import { detectComposerTrigger } from "../../composer-logic";
import { formatComposerMentionToken, parseComposerMentionQuery } from "./composerMentionScope";

describe("parseComposerMentionQuery", () => {
  it.each([
    ["t@release", "thread", "release"],
    ["T@release", "thread", "release"],
    ["t:release", "thread", "release"],
    ["f@", "file", ""],
    ["m@opus:opencode", "model", "opus:opencode"],
    ["m:opus:opencode", "model", "opus:opencode"],
    ["p@mesura", "project", "mesura"],
    ["e@vps", "machine", "vps"],
  ] as const)("reads %s as a %s mention for %j", (raw, scope, query) => {
    expect(parseComposerMentionQuery(raw)).toEqual({ scope, query });
  });

  it.each(["", "release", "opus:opencode", "x:foo", "x@foo", "t", "tt:foo"])(
    "leaves %j unscoped",
    (raw) => {
      expect(parseComposerMentionQuery(raw)).toEqual({ scope: null, query: raw });
    },
  );

  it("rewrites a scope change as a token, keeping the typed query", () => {
    const { query } = parseComposerMentionQuery("t@rel");
    expect(formatComposerMentionToken("model", query)).toBe("m@rel");
    expect(formatComposerMentionToken(null, query)).toBe("@rel");
  });
});

describe("detectComposerTrigger with a scope letter before @", () => {
  it("opens the path menu for t@ over the whole token", () => {
    expect(detectComposerTrigger("see t@rel", 9)).toEqual({
      kind: "path",
      query: "t@rel",
      rangeStart: 4,
      rangeEnd: 9,
    });
  });

  it.each(["juan@gmail.com", "git@github.com", "x@y", "at@home"])("leaves %s alone", (text) => {
    expect(detectComposerTrigger(text, text.length)).toBeNull();
  });
});
