import { EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import "~/index.css";
import type { AccountLimitsRow, AccountLimitsView } from "../../state/accountLimits";
import { AccountLimitsPanelContent } from "./AccountLimitsPanel";

const NOW = Date.parse("2026-11-04T01:00:00.000Z");

function view(resetCredits: AccountLimitsRow["resetCredits"]): AccountLimitsView {
  return {
    environments: [],
    rows: [
      {
        key: "openai:me@example.com",
        driver: ProviderDriverKind.make("codex"),
        namespace: "openai",
        providerLabel: "ChatGPT",
        plan: "pro",
        subtitle: null,
        environments: [{ environmentId: EnvironmentId.make("local"), label: "Laptop" }],
        windows: [],
        resetCredits,
        state: "current",
        readingAgeMs: 60_000,
      },
    ],
    isPending: false,
    isPartial: false,
    refresh: () => {},
  };
}

describe("AccountLimitsPanel reset credits", () => {
  it("lists every dated reset when the summary line is hovered or tapped", async () => {
    await using _screen = await render(
      <AccountLimitsPanelContent
        open
        shortcutLabel={null}
        view={view({
          credits: {
            availableCount: 3,
            nextExpiresAt: "2026-11-06T23:17:53.000Z",
            expiries: ["2026-11-06T23:17:53.000Z", "2026-11-30T19:47:22.000Z"],
          },
          environmentNowMs: NOW,
        })}
      />,
    );

    const trigger = page.getByRole("button", { name: /^3 resets · next expires/ });
    await expect.element(trigger).toBeVisible();
    await userEvent.hover(trigger);
    const list = page.getByRole("dialog", { name: "3 resets saved" });
    await expect.element(list.getByText("in 2d 22h")).toBeVisible();
    await expect.element(list.getByText("in 26d 18h")).toBeVisible();
    await expect.element(list.getByText("1 without an expiry")).toBeVisible();
  });

  it("lists only the nearest date from an environment that predates the expiry list", async () => {
    await using _screen = await render(
      <AccountLimitsPanelContent
        open
        shortcutLabel={null}
        view={view({
          credits: { availableCount: 2, nextExpiresAt: "2026-11-06T23:17:53.000Z" },
          environmentNowMs: NOW,
        })}
      />,
    );

    await userEvent.hover(page.getByRole("button", { name: /^2 resets · next expires/ }));
    const list = page.getByRole("dialog", { name: "2 resets saved" });
    await expect.element(list.getByText("in 2d 22h")).toBeVisible();
    expect(list.getByRole("listitem").elements()).toHaveLength(1);
  });

  it("counts resets that carry no expiry instead of opening an empty list", async () => {
    await using _screen = await render(
      <AccountLimitsPanelContent
        open
        shortcutLabel={null}
        view={view({ credits: { availableCount: 2, expiries: [] }, environmentNowMs: NOW })}
      />,
    );

    await userEvent.hover(page.getByRole("button", { name: "2 resets", exact: true }));
    const list = page.getByRole("dialog", { name: "2 resets saved" });
    await expect.element(list.getByText("2 without an expiry")).toBeVisible();
  });

  it("says when the agent reports banked resets but none are left", async () => {
    await using _screen = await render(
      <AccountLimitsPanelContent
        open
        shortcutLabel={null}
        view={view({ credits: { availableCount: 0 }, environmentNowMs: NOW })}
      />,
    );

    await expect.element(page.getByText("No resets saved")).toBeVisible();
    expect(page.getByRole("button", { name: /resets ·/ }).elements()).toHaveLength(0);
  });
});

describe("AccountLimitsPanel pace caret", () => {
  it("marks even pace under a window that reports its length, and not under one that does not", async () => {
    const base = view(null);
    const resetsAt = new Date(NOW + 2 * 60 * 60 * 1000).toISOString();
    const timed = { id: "five-hour", label: "5h", usedPercent: 72, resetsAt, windowMinutes: 300 };
    const untimed = { ...timed, id: "weekly", label: "7d", windowMinutes: null };
    await using screen = await render(
      <AccountLimitsPanelContent
        open
        shortcutLabel={null}
        view={{
          ...base,
          rows: [
            {
              ...base.rows[0]!,
              windows: [timed, untimed].map((window) => ({
                window,
                environmentNowMs: NOW,
                ageMs: 0,
              })),
            },
          ],
        }}
      />,
    );

    // Three of five hours elapsed: an even pace has used 60% by now.
    await expect.element(screen.getByText("Even pace: 60% used by now")).toBeInTheDocument();
    expect(screen.container.querySelectorAll("[data-pace-caret]")).toHaveLength(1);
  });
});
