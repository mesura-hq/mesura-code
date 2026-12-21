// Entry point: stable/rehearse.ts over the existing coordinator, peer and launcher contracts.
// The Phase 5 AppRoot guards cover the mounted click. Only a real document reload can close the reload evidence.
// oxlint-disable effecttsgo/node-builtin-import -- Check durable revisions and SQLite rows independently of the rehearsal report.
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { readSelectedRevisionFile } from "../../../packages/shared/src/stableUpdateInstaller.ts";
import {
  candidateRevision,
  laptopId,
  laterRevision,
  makeRehearsalFixture,
  readFixtureData,
  readSuccessfulOutput,
  temporaryRehearsalRoot,
  vigiliaId,
  writeFixtureJson,
} from "./rehearsal.testkit.ts";

type Fixture = ReturnType<typeof makeRehearsalFixture>;
type RehearsalHost = "vigilia" | "desktop";

const parent = { threadId: "phase-six-parent", originalRunId: "phase-six-parent-original" };
const child = { threadId: "phase-six-child", originalRunId: "phase-six-child-original" };
const approval = { threadId: "phase-six-approval", originalRunId: "phase-six-approval-original" };
const queuedMessageId = "phase-six-queued-follow-up";
const approvalId = "phase-six-unanswered-approval";
const writeId = "phase-six-confirmed-write";

function scenario(
  fixture: Fixture,
  {
    migrationFailureOn = "desktop",
    includeApproval = true,
  }: {
    readonly migrationFailureOn?: RehearsalHost;
    readonly includeApproval?: boolean;
  } = {},
) {
  const hosts = [fixture.vigilia, fixture.desktop].map(
    ({ role, environmentId, userHome, baseDir, packageDirectory }) => ({
      role,
      environmentId,
      userHome,
      baseDir,
      packageDirectory,
    }),
  );
  return writeFixtureJson(NodePath.join(fixture.root, "scenario.json"), {
    hosts,
    candidate: { revision: candidateRevision, packages: fixture.packageSet(candidateRevision) },
    nextMain: { revision: laterRevision, packages: fixture.packageSet(laterRevision) },
    disconnectAfterAuthorization: laptopId,
    migrationFailureOn,
    interruptRecoveryOn: migrationFailureOn === "desktop" ? "vigilia" : "desktop",
    providerScript: {
      parent,
      delegation: { parentThreadId: parent.threadId, ...child },
      queuedMessageId,
      ...(includeApproval ? { approval: { ...approval, requestId: approvalId } } : {}),
      confirmedWriteId: writeId,
    },
  });
}

function run(fixture: Fixture, scenarioPath: string, flags: ReadonlyArray<string> = []) {
  return readSuccessfulOutput(
    fixture.run("rehearse", ["run", "--scenario", scenarioPath, ...flags]),
  );
}

function hostEvidence(environmentId: string, fields: Record<string, unknown>) {
  return expect.objectContaining({ environmentId, ...fields });
}

type ObservedInterval = {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
};

const measuredInterval = expect.objectContaining({
  status: "measured",
  startedAt: expect.any(String),
  finishedAt: expect.any(String),
  durationMs: expect.any(Number),
});

function expectMeasuredInterval({ startedAt, finishedAt, durationMs }: ObservedInterval) {
  expect(durationMs).toBeGreaterThanOrEqual(0);
  expect(durationMs).toBe(Date.parse(finishedAt) - Date.parse(startedAt));
}

it.each(["desktop", "vigilia"] as const)(
  "stable Phase 6 rehearses one pinned update through laptop reconnect, %s migration rollback and a second recovery interruption",
  async (failedRole) => {
    using parentDir = temporaryRehearsalRoot();
    const fixture = makeRehearsalFixture(parentDir.path);
    const failed = fixture[failedRole];
    const interrupted = failedRole === "desktop" ? fixture.vigilia : fixture.desktop;
    const originalRows = readFixtureData(interrupted.databases);
    const originalFailedRows = readFixtureData(failed.databases);
    const report = run(fixture, scenario(fixture, { migrationFailureOn: failedRole }));

    expect(report).toMatchObject({
      authorizedRevision: candidateRevision,
      authorizationCount: 1,
      checkpoints: expect.any(Array),
    });
    const { checkpoints } = report as { checkpoints: ReadonlyArray<{ kind: string }> };
    const requiredCheckpoints = ["authorized", "peer-offline", "main-advanced", "peer-reconnected"];
    expect(checkpoints.filter(({ kind }) => requiredCheckpoints.includes(kind))).toEqual([
      expect.objectContaining({ kind: "authorized", revision: candidateRevision }),
      expect.objectContaining({
        kind: "peer-offline",
        environmentId: laptopId,
        installedRevision: fixture.desktop.revision,
      }),
      expect.objectContaining({ kind: "main-advanced", revision: laterRevision }),
      expect.objectContaining({
        kind: "peer-reconnected",
        environmentId: laptopId,
        requestedRevision: candidateRevision,
      }),
    ]);
    expect(report).toMatchObject({
      hosts: expect.arrayContaining([
        hostEvidence(failed.environmentId, {
          previousRevision: failed.revision,
          trialRevision: candidateRevision,
          installedRevision: failed.revision,
          installation: "rolled-back",
          failure: "migration",
          committedDataBefore: originalFailedRows,
          committedDataAfter: originalFailedRows,
        }),
        hostEvidence(interrupted.environmentId, {
          previousRevision: interrupted.revision,
          installedRevision: candidateRevision,
          installation: "committed",
          recoveryInterruptions: 1,
          committedDataBefore: originalRows,
        }),
      ]),
    });
    expect(await readSelectedRevisionFile(failed.baseDir)).toBe(failed.revision);
    expect(await readSelectedRevisionFile(interrupted.baseDir)).toBe(candidateRevision);
    expect(readFixtureData(failed.databases)).toEqual(originalFailedRows);
    const durableRows = readFixtureData(interrupted.databases);
    for (const [index, rows] of durableRows.entries()) {
      expect(rows.slice(0, originalRows[index]!.length)).toEqual(originalRows[index]);
      expect(rows.filter((event) => event === writeId)).toHaveLength(1);
    }
    expect(report).toMatchObject({
      hosts: expect.arrayContaining([
        hostEvidence(interrupted.environmentId, {
          committedDataAfter: durableRows,
          originalInventory: expect.arrayContaining([
            expect.objectContaining(parent),
            expect.objectContaining(child),
            expect.objectContaining(approval),
          ]),
          recoveredTurns: expect.arrayContaining([
            expect.objectContaining({ ...parent, continuationRunId: expect.any(String) }),
            expect.objectContaining({ ...child, continuationRunId: expect.any(String) }),
            expect.objectContaining({ ...approval, outcome: "pending" }),
          ]),
        }),
      ]),
      browserReload: {
        status: "pending",
        requiredChecks: expect.arrayContaining([
          "coordinator-temporarily-unreachable",
          "same-pinned-operation",
          "unsent-draft-preserved",
          "no-second-authorization",
        ]),
      },
    });
  },
);

it("stable Phase 6 records simulated turn control and requires separate conclusive real Codex and Claude evidence", () => {
  using parentDir = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parentDir.path);
  const report = run(fixture, scenario(fixture));
  expect(report).toMatchObject({
    providerRehearsal: {
      originalRun: {
        ...parent,
        continuationRunId: expect.any(String),
        accepted: true,
        activityObserved: true,
        stopConfirmed: true,
        outcome: "stopped",
        executorStarts: 1,
      },
      delegatedRun: {
        ...child,
        parentThreadId: parent.threadId,
        continuationRunId: expect.any(String),
        accepted: true,
        executorStarts: 1,
      },
      queuedFollowUp: { messageId: queuedMessageId, acceptedCount: 1, deliveryCount: 1 },
      pendingApproval: { ...approval, requestId: approvalId, outcome: "pending", responseCount: 0 },
      confirmedWrite: { id: writeId, count: 1 },
    },
    deployment: {
      ready: false,
      providers: {
        codex: { status: "missing" },
        claude: { status: "missing" },
      },
    },
  });

  // These are negative observations. The test never manufactures a successful real run.
  const evidenceCases = [
    { provider: "codex", status: "synthetic-only", reason: "provider-was-simulated" },
    { provider: "claude", status: "blocked", reason: "provider-run-blocked" },
    { provider: "codex", status: "failed", reason: "stop-control-lost" },
    { provider: "claude", status: "failed", reason: "approval-unverified" },
  ];
  for (const { provider, status, reason } of evidenceCases) {
    const evidence = writeFixtureJson(NodePath.join(fixture.root, "provider-observation.json"), {
      [provider]: { status, reason },
    });
    expect(
      readSuccessfulOutput(fixture.run("rehearse", ["report", "--provider-evidence", evidence])),
    ).toMatchObject({
      deployment: { ready: false, providers: { [provider]: { status, reason } } },
    });
  }
});

it("stable Phase 6 reports separate timing observations and stops the rollout without restoring post-confirmation data", async () => {
  using parentDir = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parentDir.path);
  const initial = run(fixture, scenario(fixture, { includeApproval: false }), [
    "--pause-before-cut",
    laptopId,
  ]);
  expect(initial).toMatchObject({
    updateId: expect.any(String),
    hosts: expect.arrayContaining([
      hostEvidence(vigiliaId, { installation: "committed" }),
      hostEvidence(laptopId, {
        installedRevision: fixture.desktop.revision,
        installation: "pending",
      }),
    ]),
    timing: {
      preparation: measuredInterval,
      hosts: {
        [vigiliaId]: {
          transfer: measuredInterval,
          downtime: measuredInterval,
          lastAgentRecovery: expect.objectContaining({
            status: "pending",
            reason: expect.any(String),
          }),
        },
        [laptopId]: {
          transfer: measuredInterval,
          downtime: expect.objectContaining({ status: "unknown", reason: expect.any(String) }),
          lastAgentRecovery: expect.objectContaining({
            status: "unknown",
            reason: expect.any(String),
          }),
        },
      },
      targets: { normalDowntimeMs: { minimum: 10_000, maximum: 30_000 } },
    },
  });
  const { timing, updateId } = initial as {
    updateId: string;
    timing: {
      preparation: ObservedInterval;
      hosts: {
        [vigiliaId]: { transfer: ObservedInterval; downtime: ObservedInterval };
        [laptopId]: { transfer: ObservedInterval };
      };
    };
  };
  expectMeasuredInterval(timing.preparation);
  expectMeasuredInterval(timing.hosts[vigiliaId].transfer);
  expectMeasuredInterval(timing.hosts[vigiliaId].downtime);
  expectMeasuredInterval(timing.hosts[laptopId].transfer);
  expect(Date.parse(timing.hosts[vigiliaId].downtime.startedAt)).toBeGreaterThanOrEqual(
    Date.parse(timing.preparation.finishedAt),
  );
  const beforeStop = readFixtureData(fixture.vigilia.databases);
  for (const rows of beforeStop) expect(rows.filter((event) => event === writeId)).toHaveLength(1);

  const stopped = readSuccessfulOutput(fixture.run("rehearse", ["stop", "--update-id", updateId]));
  expect(stopped).toMatchObject({
    updateId,
    hosts: expect.arrayContaining([
      hostEvidence(laptopId, {
        installation: "cancelled",
        installedRevision: fixture.desktop.revision,
      }),
      hostEvidence(vigiliaId, { installation: "committed", installedRevision: candidateRevision }),
    ]),
  });
  const recovered = readSuccessfulOutput(
    fixture.run("rehearse", ["recover", "--update-id", updateId, "--host", vigiliaId]),
  );
  expect(recovered).toMatchObject({
    updateId,
    hosts: expect.arrayContaining([
      hostEvidence(vigiliaId, {
        installation: "committed",
        installedRevision: candidateRevision,
        recoveredTurns: expect.arrayContaining([expect.objectContaining(parent)]),
      }),
      hostEvidence(laptopId, { installation: "cancelled" }),
    ]),
    timing: {
      hosts: {
        [vigiliaId]: {
          lastAgentRecovery: measuredInterval,
        },
      },
    },
    deployment: { ready: false },
  });
  const recoveredTiming = recovered as {
    timing: { hosts: { [vigiliaId]: { lastAgentRecovery: ObservedInterval } } };
  };
  const lastAgentRecovery = recoveredTiming.timing.hosts[vigiliaId].lastAgentRecovery;
  expectMeasuredInterval(lastAgentRecovery);
  expect(Date.parse(lastAgentRecovery.finishedAt)).toBeGreaterThanOrEqual(
    Date.parse(timing.hosts[vigiliaId].downtime.finishedAt),
  );
  expect(await readSelectedRevisionFile(fixture.vigilia.baseDir)).toBe(candidateRevision);
  expect(await readSelectedRevisionFile(fixture.desktop.baseDir)).toBe(fixture.desktop.revision);
  expect(readFixtureData(fixture.vigilia.databases)).toEqual(beforeStop);
});
