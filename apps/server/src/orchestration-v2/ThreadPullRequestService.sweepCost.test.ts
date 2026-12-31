/**
 * Spawned-process cost of a steady-state pull-request sweep when every lookup
 * fails for a cause a retry cannot change: the GitHub provider rejects every
 * lookup, as production does when GitHub is unavailable. An unregistered
 * provider no longer fails a lookup; it answers that the branch has no PR.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";

import {
  makeGitManagerOverRealGit,
  makeTrackedBranchesRepository,
} from "../git/GitManager.testkit.ts";
import {
  makeSweepHarness,
  sweepProjectShell,
  sweepThreadShell,
} from "./ThreadPullRequestService.testkit.ts";

const GROUPS = 50;
/** Sweeps before the measured window: long enough for any backoff to settle. */
const WARM_UP_SWEEPS = 60;
const MEASURED_SWEEPS = 30;
/**
 * Processes per steady-state sweep at the base commit 87ef81a2be, measured with
 * the original unregistered-provider fixture (50 groups, sweeps 61-90). The
 * base looks every group up on every sweep.
 */
const BASE_PROCESSES_PER_SWEEP = 157;

describe("PR sweep process cost", () => {
  // oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- The process-count regression runs 90 sweeps over 50 real Git branches; retain the existing subprocess budget.
  it.effect(
    "PR sweep cost: 50 groups that cannot be looked up spawn at least 90% fewer processes per sweep than the base",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const branches = Array.from(
            { length: GROUPS },
            (_, index) => `feature/sweep-${String(index).padStart(2, "0")}`,
          );
          const repo = yield* makeTrackedBranchesRepository({
            // Unknown hosts return an empty result. A recognized host without a
            // registered provider must fail so this fixture measures failure backoff.
            remoteUrl: "https://github.com/acme/widgets.git",
            branches,
          });
          const { manager, repositoryIdentities, spawned } = yield* makeGitManagerOverRealGit({
            listChangeRequests: (lookup) =>
              Effect.fail(
                new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("github"),
                  operation: "listChangeRequests",
                  cwd: lookup.cwd,
                  detail: "GitHub is unavailable.",
                }),
              ),
          });
          // Branches whose lookup reached the manager and failed. A sweep that skipped every
          // lookup, for example because discovery found no repository, would also cost little.
          const failedBranches = new Set<string>();
          const git: typeof manager = {
            ...manager,
            branchPullRequest: (lookup, options) =>
              manager.branchPullRequest(lookup, options).pipe(
                Effect.tapError(() =>
                  Effect.sync(() => {
                    failedBranches.add(lookup.branch);
                  }),
                ),
              ),
          };
          const harness = yield* makeSweepHarness({
            threads: branches.map((branch, index) =>
              sweepThreadShell(`thread-sweep-${index}`, { branch }),
            ),
            project: sweepProjectShell(repo),
            git,
            repositoryIdentities,
          });

          yield* harness.start;
          yield* harness.sweeps(WARM_UP_SWEEPS);
          // The fixture is what it claims: every group's lookup failed for want of a provider, so
          // the measured window prices the failure backoff, and none found a pull request.
          expect([...failedBranches].toSorted()).toEqual(branches);
          expect(harness.dispatched).toHaveLength(0);
          const before = spawned.length;
          yield* harness.sweeps(MEASURED_SWEEPS);
          const perSweep = (spawned.length - before) / MEASURED_SWEEPS;
          // Which git subcommands the window spent, for the failure message.
          const breakdown: Record<string, number> = {};
          for (const process of spawned.slice(before)) {
            const subcommand = process.args.find(
              (arg, index) => !arg.startsWith("-") && process.args[index - 1] !== "-C",
            );
            const name = `${process.command} ${subcommand ?? ""}`;
            breakdown[name] = (breakdown[name] ?? 0) + 1;
          }
          expect(perSweep, JSON.stringify(breakdown)).toBeLessThanOrEqual(
            BASE_PROCESSES_PER_SWEEP * 0.1,
          );
        }),
      ),
    { timeout: 600_000 },
  );
});
