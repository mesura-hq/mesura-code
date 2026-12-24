import type {
  StableUpdateInstallationOutcome,
  StableUpdateSupervisorReport,
} from "@t3tools/contracts/stableUpdates";
import * as Schema from "effect/Schema";

import type * as Inventory from "./inventory.ts";

export class SupervisorPortError extends Schema.TaggedError<SupervisorPortError>()(
  "SupervisorPortError",
  {
    operation: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Supervisor port ${this.operation} failed: ${this.reason}`;
  }
}

export interface SupervisorPeerHostEvidence {
  readonly revision: string;
  readonly installation?: StableUpdateInstallationOutcome;
  readonly inventory: Inventory.StableUpdateInventory;
  readonly findings: ReadonlyArray<string>;
  readonly rawLog: string;
}

export interface SupervisorPeerAuditDescriptor {
  readonly updateId: string;
  readonly revision: string;
  readonly attemptedRevision: string;
  readonly previousRevision: string;
  readonly installation: StableUpdateInstallationOutcome;
}

export type StopSupervisorAuditOutcome =
  | { readonly kind: "stopped"; readonly report: StableUpdateSupervisorReport }
  | { readonly kind: "already-reviewed"; readonly report: StableUpdateSupervisorReport }
  | { readonly kind: "not-found" };
