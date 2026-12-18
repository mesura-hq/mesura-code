/**
 * Approve and Deny messages are a contract: `sf-plan` reads them, and clients read them back to show
 * a plan's state; the latest one for a plan wins. Reading is stricter than writing, since a person
 * may edit them. Routes are the one `json` fence after the routes instruction.
 */
import * as Schema from "effect/Schema";

import { FactoryRoutes, type FactoryRoute } from "./routes.ts";

const APPROVAL_LINE = /^Approve plan sha256:([0-9a-f]{64})$/;
const DENIAL_LINE = /^Deny plan sha256:([0-9a-f]{64})$/;
const PLAN_LINE_PREFIX = "Plan: ";
const INTENT_LINE_PREFIX = "Intent: ";
const ROUTES_INSTRUCTION = "Build it with sf-team in this thread, with these routes:";
const ROUTES_FENCE_OPEN = "```json";
const FENCE_CLOSE = "```";
const DENIAL_WITHOUT_REASON =
  "The user declined this plan. Do not build it, and do not wait for its approval. Wait for the user's next message.";
const DENIAL_WITH_REASON =
  "The user declined this plan. Do not build it. Revise the plan to address the reason below, then present the revised plan again.";
const REASON_LINE = "Reason:";

const isFactoryRoutes = Schema.is(FactoryRoutes);

/**
 * Exactly the `--routes` keys the card sets, whatever else an object carries. A `budgetUsd` from a
 * card edited before the budget field was removed is dropped: sf-team in Mesura Code cannot enforce it.
 */
function routeFileEntry(route: FactoryRoute): FactoryRoute {
  return { harness: route.harness, model: route.model, effort: route.effort };
}

function routesFile(routes: FactoryRoutes): FactoryRoutes {
  return {
    implementer: routeFileEntry(routes.implementer),
    reviewer: routeFileEntry(routes.reviewer),
    verifier: routeFileEntry(routes.verifier),
  };
}

export function formatPlanApprovalMessage(input: {
  readonly digest: string;
  readonly planPath: string;
  readonly intentPath: string;
  readonly routes: FactoryRoutes;
}): string {
  return [
    `Approve plan sha256:${input.digest}`,
    `${PLAN_LINE_PREFIX}${input.planPath}`,
    `${INTENT_LINE_PREFIX}${input.intentPath}`,
    ROUTES_INSTRUCTION,
    ROUTES_FENCE_OPEN,
    JSON.stringify(routesFile(input.routes), null, 2),
    FENCE_CLOSE,
  ].join("\n");
}

/**
 * No routes instruction is `absent` (sf-team picks routes); no fence after it, several, or an
 * invalid routes object is `invalid`.
 */
export type FactoryApprovalRoutesBlock = "present" | "absent" | "invalid";

/** What an approved card says when the approval carries no routes it can show. */
export function approvedWithoutRoutesText(routesBlock: FactoryApprovalRoutesBlock): string {
  return routesBlock === "invalid"
    ? "The approval's routes block could not be read."
    : "Routes chosen by sf-team.";
}

export interface FactoryPlanApproval {
  readonly kind: "approve";
  readonly digest: string;
  /** The `Plan:` line: which plan file the digest belongs to. Null when the message has none. */
  readonly planPath: string | null;
  /** The routes block, when `routesBlock` is `present`; null otherwise. */
  readonly routes: FactoryRoutes | null;
  readonly routesBlock: FactoryApprovalRoutesBlock;
}

function readRoutesBlock(lines: ReadonlyArray<string>): {
  readonly routes: FactoryRoutes | null;
  readonly routesBlock: FactoryApprovalRoutesBlock;
} {
  const instruction = lines.findIndex((line) => line.trim() === ROUTES_INSTRUCTION);
  if (instruction === -1) return { routes: null, routesBlock: "absent" };
  const blocks: string[] = [];
  let open: string[] | null = null;
  for (let index = instruction + 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (open === null) {
      if (line.trim() === ROUTES_FENCE_OPEN) open = [];
    } else if (line.trim() === FENCE_CLOSE) {
      blocks.push(open.join("\n"));
      open = null;
    } else {
      open.push(line);
    }
  }
  // An unclosed fence or a second block makes the routes ambiguous.
  if (blocks.length !== 1 || open !== null) return { routes: null, routesBlock: "invalid" };
  try {
    const value: unknown = JSON.parse(blocks[0]!);
    return isFactoryRoutes(value)
      ? { routes: routesFile(value), routesBlock: "present" }
      : { routes: null, routesBlock: "invalid" };
  } catch {
    return { routes: null, routesBlock: "invalid" };
  }
}

/**
 * The message states its meaning in prose, so an agent whose skill does not know it still stops.
 * The user's reason is optional: an empty or blank one is sent as no reason.
 */
export function formatPlanDenialMessage(input: {
  readonly digest: string;
  readonly planPath: string;
  readonly reason: string;
}): string {
  const reason = input.reason.trim();
  return [
    `Deny plan sha256:${input.digest}`,
    `${PLAN_LINE_PREFIX}${input.planPath}`,
    ...(reason === "" ? [DENIAL_WITHOUT_REASON] : [DENIAL_WITH_REASON, REASON_LINE, reason]),
  ].join("\n");
}

export interface FactoryPlanDenial {
  readonly kind: "deny";
  readonly digest: string;
  /** The `Plan:` line, as an approval's. Null when the message has none. */
  readonly planPath: string | null;
  /** The lines after `Reason:`, trimmed; null when the message gives none. */
  readonly reason: string | null;
}

export type FactoryPlanDecision = FactoryPlanApproval | FactoryPlanDenial;

function readPlanPath(header: ReadonlyArray<string>): string | null {
  const planPath = header
    .find((line) => line.startsWith(PLAN_LINE_PREFIX))
    ?.slice(PLAN_LINE_PREFIX.length)
    .trim();
  return planPath === undefined || planPath === "" ? null : planPath;
}

function readApproval(digest: string, lines: ReadonlyArray<string>): FactoryPlanApproval {
  const instruction = lines.findIndex((line) => line.trim() === ROUTES_INSTRUCTION);
  return {
    kind: "approve",
    digest,
    planPath: readPlanPath(lines.slice(1, instruction === -1 ? lines.length : instruction)),
    ...readRoutesBlock(lines),
  };
}

/** `Plan:` is read only before `Reason:`, so a reason that quotes one cannot retarget the denial. */
function readDenial(digest: string, lines: ReadonlyArray<string>): FactoryPlanDenial {
  const reasonLine = lines.findIndex((line) => line.trim() === REASON_LINE);
  const reason =
    reasonLine === -1
      ? ""
      : lines
          .slice(reasonLine + 1)
          .join("\n")
          .trim();
  return {
    kind: "deny",
    digest,
    planPath: readPlanPath(lines.slice(1, reasonLine === -1 ? lines.length : reasonLine)),
    reason: reason === "" ? null : reason,
  };
}

/** Every Approve and Deny message a thread's user messages hold, in message order. */
export function findPlanDecisions(
  messages: ReadonlyArray<{ readonly role: string; readonly text: string }>,
): ReadonlyArray<FactoryPlanDecision> {
  const decisions: FactoryPlanDecision[] = [];
  for (const message of messages) {
    if (message.role !== "user") continue;
    const lines = message.text.split(/\r?\n/);
    const firstLine = lines[0] ?? "";
    const approved = APPROVAL_LINE.exec(firstLine)?.[1];
    if (approved !== undefined) {
      decisions.push(readApproval(approved, lines));
      continue;
    }
    const denied = DENIAL_LINE.exec(firstLine)?.[1];
    if (denied !== undefined) decisions.push(readDenial(denied, lines));
  }
  return decisions;
}

export type FactoryPlanApprovalState =
  | { readonly kind: "open" }
  | {
      readonly kind: "approved";
      readonly routes: FactoryRoutes | null;
      readonly routesBlock: FactoryApprovalRoutesBlock;
    }
  /** The latest decision on these bytes is a Deny message; an Approve message after it wins. */
  | { readonly kind: "denied"; readonly reason: string | null }
  /** An older digest of the same plan file was approved; the rows are editable again. */
  | { readonly kind: "changed" };

/** Whether the plan's card waits for a decision: pinned last in the timeline, with Approve. */
export function isPlanAwaitingDecision(state: FactoryPlanApprovalState): boolean {
  return state.kind === "open" || state.kind === "changed";
}

/**
 * Two plan files with identical bytes share a digest, so a decision with a `Plan:` path decides
 * only that path; one without (typed by hand) matches on the digest alone.
 */
export function planDecisionApplies(
  decision: FactoryPlanDecision,
  plan: { readonly digest: string; readonly planPath: string },
): boolean {
  return (
    decision.digest === plan.digest &&
    (decision.planPath === plan.planPath || decision.planPath === null)
  );
}

/**
 * The latest decision that applies to these bytes wins. `changed` means only an older digest of
 * the same plan file was approved: the `Plan:` path ties it to the moved activity.
 */
export function resolvePlanApprovalState(
  decisions: ReadonlyArray<FactoryPlanDecision>,
  plan: { readonly digest: string; readonly planPath: string },
): FactoryPlanApprovalState {
  let changed = false;
  for (let index = decisions.length - 1; index >= 0; index -= 1) {
    const decision = decisions[index]!;
    if (planDecisionApplies(decision, plan)) {
      return decision.kind === "approve"
        ? { kind: "approved", routes: decision.routes, routesBlock: decision.routesBlock }
        : { kind: "denied", reason: decision.reason };
    }
    if (decision.kind === "approve" && decision.planPath === plan.planPath) changed = true;
  }
  return changed ? { kind: "changed" } : { kind: "open" };
}
