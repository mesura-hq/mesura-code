import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";
import { persist } from "zustand/middleware";

const useExpansion = create<Record<string, boolean>>()(
  persist(() => ({}), { name: "mesura.subthreads.expanded.v1" }),
);

export function useSubthreadsExpanded(parent: ScopedThreadRef) {
  return useExpansion((state) => state[scopedThreadKey(parent)] === true);
}

export function toggleSubthreads(parent: ScopedThreadRef) {
  const key = scopedThreadKey(parent);
  useExpansion.setState((state) => ({ [key]: !state[key] }));
}
