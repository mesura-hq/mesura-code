// Loads the apps/server Phase 1 rehearsal runner dynamically at runtime so scripts/ keeps a narrow compile boundary while apps/server typechecks the full orchestration runtime.

export interface RehearsalTurnSpec {
  readonly threadId: string;
  readonly originalRunId: string;
}

export interface RehearsalProviderScript {
  readonly parent: RehearsalTurnSpec;
  readonly delegation: RehearsalTurnSpec & { readonly parentThreadId: string };
  readonly queuedMessageId: string;
  readonly approval?: RehearsalTurnSpec & { readonly requestId: string };
  readonly confirmedWriteId: string;
}

export interface RehearsalInventoryTurnRecord {
  readonly threadId: string;
  readonly originalRunId: string;
  readonly orchestrationThreadId: string;
  readonly orchestrationOriginalRunId: string;
  readonly continuationRunId?: string;
  readonly outcome: string;
}

export interface RehearsalOrchestrationBindings {
  readonly parent: {
    readonly threadId: string;
    readonly originalRunId: string;
    readonly orchestrationThreadId: string;
    readonly orchestrationOriginalRunId: string;
  };
  readonly delegation: {
    readonly parentThreadId: string;
    readonly threadId: string;
    readonly originalRunId: string;
    readonly orchestrationThreadId: string;
    readonly orchestrationOriginalRunId: string;
  };
  readonly queuedMessageId: string;
  readonly approval?: {
    readonly threadId: string;
    readonly originalRunId: string;
    readonly requestId: string;
    readonly orchestrationThreadId: string;
    readonly orchestrationOriginalRunId: string;
  };
  readonly confirmedWriteId: string;
}

export interface RehearsalApprovalBarrierEvidence {
  readonly checked: boolean;
  readonly cutBlocked: boolean;
  readonly blockerKinds: ReadonlyArray<string>;
  readonly responseCount: number;
}

export interface RehearsalPreparedOrchestration {
  readonly dbPath: string;
  readonly environmentId: string;
  readonly updateId: string;
  readonly packageId: string;
  readonly bindings: RehearsalOrchestrationBindings;
  readonly originalInventory: ReadonlyArray<RehearsalInventoryTurnRecord>;
  readonly approvalBarrier?: RehearsalApprovalBarrierEvidence;
  readonly confirmedWriteRecordedAt: string;
}

export interface RehearsalProviderEvidence {
  readonly originalRun: {
    readonly threadId: string;
    readonly originalRunId: string;
    readonly orchestrationThreadId: string;
    readonly orchestrationOriginalRunId: string;
    readonly continuationRunId: string | null;
    readonly accepted: boolean;
    readonly activityObserved: boolean;
    readonly stopConfirmed: boolean;
    readonly outcome: string;
    readonly executorStarts: number;
  };
  readonly delegatedRun: {
    readonly parentThreadId: string;
    readonly threadId: string;
    readonly originalRunId: string;
    readonly orchestrationThreadId: string;
    readonly orchestrationOriginalRunId: string;
    readonly continuationRunId: string | null;
    readonly accepted: boolean;
    readonly activityObserved: boolean;
    readonly outcome: string;
    readonly executorStarts: number;
  };
  readonly queuedFollowUp: {
    readonly messageId: string;
    readonly acceptedCount: number;
    readonly deliveryCount: number;
  };
  readonly pendingApproval?: {
    readonly threadId: string;
    readonly originalRunId: string;
    readonly requestId: string;
    readonly outcome: string;
    readonly responseCount: number;
    readonly cutBlockedInBarrierScenario: boolean;
  };
  readonly confirmedWrite: {
    readonly id: string;
    readonly count: number;
    readonly countsPerDatabase: ReadonlyArray<number>;
  };
}

export interface RehearsalCompletedOrchestration {
  readonly recoveredTurns: ReadonlyArray<RehearsalInventoryTurnRecord>;
  readonly providerRehearsal: RehearsalProviderEvidence;
  readonly recoveredAt: string;
}

interface StableUpdateRehearsalRunnerModule {
  readonly prepareAndInterruptOrchestrationRehearsal: (input: {
    readonly stateDir: string;
    readonly environmentId: string;
    readonly updateId: string;
    readonly packageId: string;
    readonly hostDatabases: ReadonlyArray<string>;
    readonly script: RehearsalProviderScript;
  }) => Promise<RehearsalPreparedOrchestration>;
  readonly completeOrchestrationRehearsal: (input: {
    readonly prepared: RehearsalPreparedOrchestration;
    readonly hostDatabases: ReadonlyArray<string>;
  }) => Promise<RehearsalCompletedOrchestration>;
}

const RUNNER_MODULE_URL = new URL(
  "../../../apps/server/src/orchestration-v2/testkit/StableUpdateRehearsalRunner.ts",
  import.meta.url,
).href;

let cachedRunner: Promise<StableUpdateRehearsalRunnerModule> | undefined;

function loadRehearsalRunner(): Promise<StableUpdateRehearsalRunnerModule> {
  if (cachedRunner === undefined) {
    cachedRunner = import(RUNNER_MODULE_URL) as Promise<StableUpdateRehearsalRunnerModule>;
  }
  return cachedRunner;
}

export async function prepareAndInterruptOrchestrationRehearsal(input: {
  readonly stateDir: string;
  readonly environmentId: string;
  readonly updateId: string;
  readonly packageId: string;
  readonly hostDatabases: ReadonlyArray<string>;
  readonly script: RehearsalProviderScript;
}): Promise<RehearsalPreparedOrchestration> {
  const runner = await loadRehearsalRunner();
  return runner.prepareAndInterruptOrchestrationRehearsal(input);
}

export async function completeOrchestrationRehearsal(input: {
  readonly prepared: RehearsalPreparedOrchestration;
  readonly hostDatabases: ReadonlyArray<string>;
}): Promise<RehearsalCompletedOrchestration> {
  const runner = await loadRehearsalRunner();
  return runner.completeOrchestrationRehearsal(input);
}
