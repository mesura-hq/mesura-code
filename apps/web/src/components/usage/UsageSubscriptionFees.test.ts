import { expect, it } from "vite-plus/test";

import { clientId } from "./UsageClientsDialog";
import { parseFee } from "./UsageSubscriptionFees";

it.each([
  ["200", 200],
  [" 19,99 ", 19.99],
  ["", null],
  ["1.234,50", undefined],
  ["-5", undefined],
  ["abc", undefined],
] as const)("reads the fee %j as %s", (text, fee) => {
  expect(parseFee(text)).toBe(fee);
});

it("gives one client the same id however its name is typed", () => {
  expect(clientId("  Ácme Norte ")).toBe(clientId("acme norte"));
});
