import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { AccountLimitDetails } from "./AccountLimitDetails";

vi.mock("../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  const checkedAt = "2026-11-01T00:00:00Z";
  const window = { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 };
  const serverConfig = {
    providers: [],
    usageLimitSources: [
      {
        id: "hub",
        kind: "cliproxy",
        label: "Hub",
        checkedAt,
        accounts: [{ id: "work", driver: "codex", usageLimits: { checkedAt, windows: [window] } }],
      },
      {
        id: "external",
        kind: "http",
        label: "External quota",
        checkedAt,
        accounts: [],
        quotaAccounts: [{ id: "primary", label: "Work budget", windows: [window] }],
      },
    ],
  };
  return {
    environmentPresentations: {
      presentationsWithProvidersAtom: Atom.make(
        new Map([["desk", { entry: { target: { label: "Desk" } }, serverConfig }]]),
      ),
    },
  };
});

describe("Account details in the sidebar", () => {
  it("shows hub accounts and standalone HTTP quotas when opened", async () => {
    await using screen = await render(<AccountLimitDetails />);
    await screen.getByRole("button", { name: "Account details" }).click();
    const dialog = page.getByRole("dialog", { name: "Account limits" });
    await expect.element(dialog.getByRole("heading", { name: "Codex" })).toBeVisible();
    await expect.element(dialog.getByRole("heading", { name: "Work budget" })).toBeVisible();
  });
});
