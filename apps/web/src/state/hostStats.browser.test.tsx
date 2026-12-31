import { act, render as renderBrowser, type Screen } from "../../test/render";
import { RegistryContext } from "@effect/atom-react";
/**
 * Mounts `useHostStatsSources` in its own atom registry. The fixture replaces only the transport:
 * the presentations atom and the `serverEnvironment.hostStats` family, whose atoms outlive a
 * closed dock (as the real ones do for their idle TTL) and count every start.
 */

import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import type { HostStatsSubscription } from "@t3tools/client-runtime/host-stats";
import {
  NO_ACCESS_HOST_ID,
  hostStatsFleet,
  withNoAccessHost,
} from "@t3tools/client-runtime/host-stats/fixtures";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { describe, expect, it, vi } from "vite-plus/test";

type HostStatsResult = AsyncResult.AsyncResult<HostStatsSubscription, unknown>;

const transport = vi.hoisted(() => ({
  presentationsAtom: null as Atom.Writable<
    ReadonlyMap<EnvironmentId, EnvironmentPresentation>
  > | null,
  sources: new Map<string, Atom.Writable<HostStatsResult>>(),
  family: new Map<string, Atom.Atom<HostStatsResult>>(),
  starts: new Map<string, number>(),
}));

vi.mock("./presentation", () => ({
  environmentPresentations: {
    get presentationsAtom() {
      return transport.presentationsAtom;
    },
  },
}));
vi.mock("./server", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const hostStats = (key: { readonly environmentId: string }) => {
    let atom = transport.family.get(key.environmentId);
    if (atom === undefined) {
      atom = Atom.make((get) => {
        transport.starts.set(key.environmentId, (transport.starts.get(key.environmentId) ?? 0) + 1);
        const source = transport.sources.get(key.environmentId);
        return source === undefined
          ? AsyncResult.initial<HostStatsSubscription>(true)
          : get(source);
      }).pipe(Atom.keepAlive);
      transport.family.set(key.environmentId, atom);
    }
    return atom;
  };
  return { serverEnvironment: { hostStats } };
});

import { useHostStatsSources } from "./hostStats";

const NOW = Date.UTC(2026, 8, 29, 10, 0, 0);

let registry: AtomRegistry.AtomRegistry;
let root: Screen | null = null;
let container: HTMLDivElement;

function Dock(props: { readonly open: boolean }) {
  useHostStatsSources(props.open);
  return null;
}

async function render(open: boolean) {
  await act(async () => {
    await root!.rerender(
      <RegistryContext.Provider value={registry}>
        <Dock open={open} />
      </RegistryContext.Provider>,
    );
  });
}

async function setupBrowserFixture0() {
  registry = AtomRegistry.make();
  transport.sources.clear();
  transport.family.clear();
  transport.starts.clear();
  const fleet = withNoAccessHost(hostStatsFleet(NOW));
  transport.presentationsAtom = Atom.make(fleet.presentations).pipe(Atom.keepAlive);
  for (const [environmentId, subscription] of fleet.subscriptions) {
    transport.sources.set(
      environmentId,
      Atom.make<HostStatsResult>(AsyncResult.success(subscription)).pipe(Atom.keepAlive),
    );
  }
  container = document.createElement("div");
  document.body.append(container);
  // The source hook needs an isolated atom registry without route navigation.
  root = await renderBrowser(null, { container, router: false });

  return {
    async [Symbol.asyncDispose]() {
      await root?.[Symbol.asyncDispose]();
      root = null;
      container.remove();
      registry.dispose();
      vi.unstubAllGlobals();
    },
  };
}

describe("Hosts dock sources: a refused subscription", () => {
  const startsOf = (id: string) => transport.starts.get(id) ?? 0;

  it("hosts dock sources: reopening the dock starts a refused subscription again and no other", async () => {
    await using _browserFixture0 = await setupBrowserFixture0();

    await render(true);
    const before = new Map(transport.starts);

    // Closed: the device is paired again in Settings, where the dock does not exist.
    await render(false);
    await render(true);
    expect(startsOf(NO_ACCESS_HOST_ID)).toBe(before.get(NO_ACCESS_HOST_ID)! + 1);
    for (const id of ["vigilia-home", "arch-laptop", "conversa", "old-box"]) {
      expect(startsOf(id), id).toBe(before.get(id));
    }
  });

  it("hosts dock sources: a refused subscription does not restart while the dock stays open", async () => {
    await using _browserFixture0 = await setupBrowserFixture0();

    await render(true);
    const before = startsOf(NO_ACCESS_HOST_ID);
    await render(true);
    await render(true);
    expect(startsOf(NO_ACCESS_HOST_ID)).toBe(before);
  });
});
