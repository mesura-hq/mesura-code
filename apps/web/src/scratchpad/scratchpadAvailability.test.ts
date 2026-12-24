import { describe, expect, it } from "vite-plus/test";

import { scratchpadAvailability } from "./scratchpadAvailability";

const host = { environment: { label: "Studio" } };

describe("scratchpad availability", () => {
  it("waits for the server config", () => {
    expect(scratchpadAvailability(undefined)).toEqual({ status: "loading" });
  });

  it("identifies a host without a scratchpad folder", () => {
    expect(scratchpadAvailability(host)).toEqual({ status: "unsupported", label: "Studio" });
  });

  it("uses the folder supplied by the host", () => {
    expect(scratchpadAvailability({ ...host, scratchpadRoot: "/notes" })).toEqual({
      status: "available",
      root: "/notes",
    });
  });
});
