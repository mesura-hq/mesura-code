import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageAllocationMonth } from "@t3tools/contracts/usageAllocation";
import { type AllocationEnvironment, buildUsageAllocation } from "@t3tools/shared/usageAllocation";
import { useState } from "react";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import type { UsageAllocationDecision } from "../../state/usageAllocation";
import { UsageProjectsTable } from "./UsageProjectsTable";

const hour = Math.floor(Date.parse("2026-11-03T12:00:00Z") / 3_600_000);
const data: UsageAllocationMonth = {
  storedAt: null,
  readings: [],
  records: [],
  ledger: {
    month: "2026-11",
    timeZone: "UTC",
    readAt: "2026-12-01T00:00:00.000Z",
    sources: [
      {
        status: "ok",
        fingerprint: {
          hostId: "host",
          provider: "claude",
          resolvedHomePath: "/home/dev/.claude/projects",
          volumeId: "1:1",
        },
      },
    ],
    owners: [
      { kind: "thread", id: "a", title: "Thread A", project: "proposals" },
      { kind: "thread", id: "b", title: "Thread B", project: "proposals" },
    ],
    sessions: [
      { id: "s1", owner: 0 },
      { id: "s2", owner: 1 },
    ],
    accounts: [{ provider: "claude", subscription: "anthropic:me", label: "me" }],
    rows: [
      { source: 0, session: 0, account: 0, hour, tokens: 3e6, costUsd: 3, unpricedTokens: 0 },
      { source: 0, session: 1, account: 0, hour, tokens: 1e6, costUsd: 1, unpricedTokens: 0 },
    ],
    unpriced: [],
  },
};
const environment: AllocationEnvironment = {
  environmentId: EnvironmentId.make("server"),
  label: "server",
  data,
};
const CLIENTS = [
  { id: "mesura", name: "Mesura" },
  { id: "acme", name: "Acme" },
];

/** Applies each decision as the page does, so the table is tested on what it caused. */
function Harness() {
  const [decisions, setDecisions] = useState<readonly UsageAllocationDecision[]>([
    { kind: "price", month: "2026-11", subscription: "anthropic:me", amount: 100, currency: "USD" },
  ]);
  const records = decisions.map((decision, index) => ({
    ...decision,
    updatedAt: `2026-12-01T00:00:0${index}.000Z`,
  })) as UsageAllocationMonth["records"];
  return (
    <UsageProjectsTable
      allocation={buildUsageAllocation("2026-11", [environment], CLIENTS, records)}
      onSave={async (...next) => setDecisions((current) => [...current, ...next])}
    />
  );
}

it("gives one thread of a project its own client, and splits the fee between both", async () => {
  await using screen = await render(<Harness />);
  await screen.getByRole("button", { name: "proposals" }).click();

  await screen.getByRole("combobox", { name: "Client of this project" }).click();
  await screen.getByRole("option", { name: "Mesura" }).click();
  // Assigning keeps the project open, so its threads can be corrected next.
  await screen.getByRole("combobox", { name: "Client of Thread B" }).click();
  await screen.getByRole("option", { name: "Acme" }).click();
  await expect.element(screen.getByText("Mesura, Acme")).toBeVisible();

  await screen.getByRole("button", { name: "Client", exact: true }).click();
  const row = (name: RegExp) => screen.getByRole("row", { name });
  await expect.element(row(/^Mesura/).getByText("$75.00")).toBeVisible();
  await expect.element(row(/^Acme/).getByText("$25.00")).toBeVisible();
  await expect.element(row(/^Total/).getByText("$100.00")).toBeVisible();
});
