import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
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
  const minutesFromNow = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
  const fiveHour = (id: string, resetsAt: string, windowMinutes: number | null = 300) => ({
    id,
    label: id,
    usedPercent: 40,
    resetsAt,
    windowMinutes,
  });

  async function renderWindows(windows: ReadonlyArray<ReturnType<typeof fiveHour>>) {
    const base = view(null);
    return render(
      <div style={{ width: 300 }}>
        <AccountLimitsPanelContent
          open
          shortcutLabel={null}
          view={{
            ...base,
            rows: [
              {
                ...base.rows[0]!,
                windows: windows.map((window) => ({ window, environmentNowMs: NOW, ageMs: 0 })),
              },
            ],
          }}
        />
      </div>,
    );
  }

  /** The caret's center and edges as shares of its bar's track. */
  function caretPlacement(caret: Element) {
    const track = caret.parentElement!.firstElementChild!.getBoundingClientRect();
    const box = caret.getBoundingClientRect();
    return {
      center: (box.left + box.width / 2 - track.left) / track.width,
      insideTrack: box.left >= track.left && box.right <= track.right,
    };
  }

  it("places the caret at the elapsed share of each window, inside the bar at both ends", async () => {
    await using screen = await renderWindows([
      // Three of five hours elapsed: an even pace has used 60% by now.
      fiveHour("midway", minutesFromNow(120)),
      fiveHour("due", minutesFromNow(-1)),
      fiveHour("not started", minutesFromNow(360)),
    ]);

    await expect.element(screen.getByText("Even pace: 60% used by now")).toBeInTheDocument();
    const [midway, due, notStarted] = [
      ...screen.container.querySelectorAll("[data-pace-caret]"),
    ].map(caretPlacement);
    expect(midway!.center).toBeCloseTo(0.6, 2);
    expect(due).toMatchObject({ insideTrack: true });
    expect(due!.center).toBeGreaterThan(0.98);
    expect(notStarted).toMatchObject({ insideTrack: true });
    expect(notStarted!.center).toBeLessThan(0.02);
  });

  it("draws no caret for a window that does not report its length", async () => {
    await using screen = await renderWindows([
      fiveHour("timed", minutesFromNow(120)),
      fiveHour("untimed", minutesFromNow(120), null),
    ]);

    await expect.element(screen.getByText("Even pace: 60% used by now")).toBeInTheDocument();
    expect(screen.container.querySelectorAll("[data-pace-caret]")).toHaveLength(1);
  });
});
