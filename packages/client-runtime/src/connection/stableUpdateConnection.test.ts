import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { describe, expect, it } from "vite-plus/test";

import {
  buildStableUpdateClientWorkReport,
  classifyStableUpdateConnection,
  isStableUpdateReconnectCompatible,
  shouldPreloadStableUpdate,
} from "./stableUpdateConnection.ts";

describe("stableUpdateConnection", () => {
  it("preloads only on confirmed online unmetered connections and treats unknown networks safely", () => {
    const offline = classifyStableUpdateConnection({ network: "offline", metered: false });
    const metered = classifyStableUpdateConnection({ network: "online", metered: true });
    const unmetered = classifyStableUpdateConnection({ network: "online", metered: false });
    const unknown = classifyStableUpdateConnection({ network: "online", metered: undefined });

    expect(offline).toBe("offline");
    expect(metered).toBe("metered");
    expect(unmetered).toBe("unmetered");
    expect(unknown).toBe("unknown");

    expect(shouldPreloadStableUpdate(offline)).toBe(false);
    expect(shouldPreloadStableUpdate(metered)).toBe(false);
    expect(shouldPreloadStableUpdate(unknown)).toBe(false);
    expect(shouldPreloadStableUpdate(unmetered)).toBe(true);
  });

  it("builds bounded client work reports with explicit network classification", () => {
    expect(
      buildStableUpdateClientWorkReport({
        unsavedDrafts: ["thread-a"],
        inUse: true,
        network: "online",
      }),
    ).toEqual({
      unsavedDrafts: ["thread-a"],
      inUse: true,
      connection: "unknown",
    });

    expect(
      buildStableUpdateClientWorkReport({
        unsavedDrafts: [],
        inUse: false,
        network: "online",
        metered: false,
      }),
    ).toEqual({
      unsavedDrafts: [],
      inUse: false,
      connection: "unmetered",
    });
  });

  it("checks protocol compatibility before reconnecting after an update", () => {
    expect(
      isStableUpdateReconnectCompatible({
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      }),
    ).toBe(true);
    expect(
      isStableUpdateReconnectCompatible({
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
      }),
    ).toBe(false);
  });
});
