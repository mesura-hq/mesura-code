/**
 * Mesura: the environment a query atom reads from, recorded where the atom is built, so a failed
 * query is reported to that environment. Held weakly: the record goes when the atom does.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as Atom from "effect/reactivity/Atom";

const queryOwners = new WeakMap<Atom.Atom<unknown>, EnvironmentId>();

/** A pipeable step that records `environmentId` as the owner of the atom it receives. */
export const withEnvironmentQueryOwner =
  (environmentId: EnvironmentId) =>
  <A extends Atom.Atom<any>>(atom: A): A => {
    queryOwners.set(atom, environmentId);
    return atom;
  };

/** The recorded owner, or `null` for an atom no environment query factory built. */
export const environmentQueryOwner = (atom: Atom.Atom<unknown>): EnvironmentId | null =>
  queryOwners.get(atom) ?? null;
