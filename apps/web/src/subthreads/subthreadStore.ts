import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";
import { persist } from "zustand/middleware";

const useExpansion = create<Record<string, boolean>>()(
  persist(() => ({}), { name: "mesura.subthreads.expanded.v1" }),
);

const useResolvedExpansion = create<Record<string, boolean>>()(
  persist(() => ({}), { name: "mesura.subthreads.resolvedExpanded.v1" }),
);

export function useSubthreadsExpanded(parent: ScopedThreadRef) {
  return useExpansion((state) => state[scopedThreadKey(parent)] === true);
}

export function toggleSubthreads(parent: ScopedThreadRef) {
  const key = scopedThreadKey(parent);
  useExpansion.setState((state) => ({ [key]: !state[key] }));
}

export function useResolvedSubthreadsExpanded(parent: ScopedThreadRef) {
  return useResolvedExpansion((state) => state[scopedThreadKey(parent)] === true);
}

export function toggleResolvedSubthreads(parent: ScopedThreadRef) {
  const key = scopedThreadKey(parent);
  useResolvedExpansion.setState((state) => ({ [key]: !state[key] }));
}
