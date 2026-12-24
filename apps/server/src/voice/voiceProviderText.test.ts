import { describe, expect, it } from "vite-plus/test";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { draftReviewReply } from "@t3tools/contracts/draftReview";

import { projectUserMessageForProvider } from "./voiceProviderText.ts";

describe("projectUserMessageForProvider", () => {
  const threadId = ThreadId.make("voice");
  it.each(["What carries the audio?", "/compact", "/logout"])(
    "sends voice instructions with the spoken text %s",
    (text) => {
      const message = {
        threadId,
        text,
        context: {
          version: 1,
          records: [],
          voice: {
            mode: "research",
            handsFree: true,
            promptEffort: "ultrathink",
            transcript: [{ role: "assistant", text: "We are discussing voice." }],
          },
        },
      } as const;

      const prompt = projectUserMessageForProvider(message);

      expect(prompt).toMatch(/^Ultrathink:/);
      expect(prompt).toContain("Research mode:");
      expect(prompt).toContain("We are discussing voice.");
      expect(prompt).toContain(text);
      expect(message.text).toBe(text);
    },
  );

  it("preserves literal composer references in a confirmed draft", () => {
    const draft = {
      title: "Draft",
      channel: "text",
      fields: [],
      body: "  [file](t3-context://v1/file/abc)\n",
    };

    const prompt = projectUserMessageForProvider({ threadId, text: draftReviewReply(draft) });
    const payload = prompt.slice(prompt.indexOf("\n") + 1);

    expect(JSON.parse(payload)).toEqual(draft);
  });
});
