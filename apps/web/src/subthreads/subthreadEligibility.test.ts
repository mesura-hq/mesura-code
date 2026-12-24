import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";
import { canStartSideChat, isPromotableChild } from "./subthreadEligibility";

const parent = ThreadId.make("parent");
const child = ThreadId.make("child");
const task = { threadId: parent, childThreadId: child, origin: "app_owned" } as const;
const lineage: OrchestrationV2AppThreadLineage = {
  parentThreadId: parent,
  rootThreadId: parent,
  relationshipToParent: "subagent",
};
const shell = { lineage, creationSource: "mcp", archivedAt: null, deletedAt: null } as const;
const chat = {
  ...shell,
  lineage: { ...lineage, relationshipToParent: "fork", sideChat: true },
} as const;

describe("subthread eligibility", () => {
  it("requires the direct app-owned task even when its shell is trimmed", () => {
    expect(isPromotableChild(parent, shell, task)).toBe(true);
    expect(isPromotableChild(parent, null, task)).toBe(true);
    expect(isPromotableChild(parent, null, undefined)).toBe(false);
    expect(isPromotableChild(parent, null, { ...task, origin: "provider_native" })).toBe(false);
    expect(isPromotableChild(parent, { ...shell, creationSource: "provider" }, task)).toBe(false);
    expect(
      isPromotableChild(parent, { ...shell, lineage: { ...lineage, workflowStep: true } }, task),
    ).toBe(false);
    expect(isPromotableChild(child, shell, task)).toBe(false);
    expect(isPromotableChild(child, null, task)).toBe(false);
  });
  it("only promotes side chats previously demoted by this parent", () => {
    expect(isPromotableChild(parent, chat, undefined)).toBe(false);
    expect(
      isPromotableChild(
        parent,
        { ...chat, lineage: { ...chat.lineage, subthread: false } },
        undefined,
      ),
    ).toBe(true);
    expect(
      isPromotableChild(
        parent,
        { ...chat, lineage: { ...chat.lineage, subthread: true } },
        undefined,
      ),
    ).toBe(false);
  });
  it("allows listed forks and blocks side chats under hidden children", () => {
    const fork = { lineage: { ...chat.lineage, sideChat: false } };
    expect(canStartSideChat(fork)).toBe(true);
    expect(canStartSideChat(shell)).toBe(false);
    expect(canStartSideChat(chat)).toBe(false);
    expect(canStartSideChat({ lineage: { ...fork.lineage, workflowStep: true } })).toBe(false);
    expect(canStartSideChat({ ...fork, delegatedFrom: { threadId: parent } })).toBe(false);
  });
});
