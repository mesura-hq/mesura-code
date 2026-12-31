/**
 * Entry point: `createIssueEnvironmentAtoms` `detail` and `list`, reached through the real
 * `request` path over one fake RPC session per environment.
 */
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerKind,
  type IssueDetail,
  type IssueListEntry,
  type IssueListInput,
  type IssueListResult,
  type IssueRef,
} from "@t3tools/contracts/issue";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createIssueEnvironmentAtoms } from "./issues.ts";
import * as PullRequestRefreshes from "./pullRequestRefreshes.ts";

const firstEnvironmentId = EnvironmentId.make("issues-environment-a");
const secondEnvironmentId = EnvironmentId.make("issues-environment-b");
// The same project id and issue key exist on both environments.
const projectId = ProjectId.make("shared-project-id");
const tracker = IssueTrackerKind.make("github");
const listInput: IssueListInput = { state: "open", projectId, limit: 25 };
const detailInput: IssueRef = { projectId, tracker, scope: "acme/app", key: "7" };

function entryFrom(environmentId: EnvironmentId, key: string): IssueListEntry {
  return {
    tracker,
    host: "github.com",
    scope: "acme/app",
    key,
    displayKey: `#${key}`,
    title: `Issue ${key} on ${environmentId}`,
    url: `https://github.com/acme/app/issues/${key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId,
    projectTitle: `App on ${environmentId}`,
  };
}

function issueFrom(environmentId: EnvironmentId, key: string): IssueDetail {
  return {
    ...entryFrom(environmentId, key),
    writable: false,
    capabilities: {
      create: false,
      edit: false,
      comment: false,
      labels: false,
      assignees: false,
      reactions: false,
      templates: false,
      linkedPullRequests: false,
      events: false,
      search: false,
    },
    viewerPermissions: {
      setState: false,
      comment: false,
      edit: false,
      labels: false,
      assignees: false,
    },
    states: [],
    viewer: null,
    body: `Body from ${environmentId}`,
    comments: [],
    commentsCursor: null,
    events: [],
    linkedPullRequests: [],
  };
}

const makeTwoEnvironmentRuntime = Effect.fn("TestIssueQueries.makeRuntime")(function* () {
  const requests: Array<readonly [EnvironmentId, string]> = [];
  const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>();
  for (const environmentId of [firstEnvironmentId, secondEnvironmentId]) {
    const client = {
      [WS_METHODS.issuesList]: (input: IssueListInput) =>
        Effect.sync((): IssueListResult => {
          requests.push([environmentId, WS_METHODS.issuesList]);
          return {
            viewers: {},
            trackers: [],
            entries: [entryFrom(environmentId, "7")].slice(0, input.limit),
            errors: [],
            nextCursors: {},
          };
        }),
      [WS_METHODS.issuesDetail]: (input: IssueRef) =>
        Effect.sync(() => {
          requests.push([environmentId, WS_METHODS.issuesDetail]);
          return issueFrom(environmentId, input.key);
        }),
    } as unknown as WsRpcProtocolClient;
    supervisors.set(
      environmentId,
      EnvironmentSupervisor.of({
        target: new PrimaryConnectionTarget({
          environmentId,
          label: environmentId,
          httpBaseUrl: `https://${environmentId}.test`,
          wsBaseUrl: `wss://${environmentId}.test`,
        }),
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(Option.some({ client } as RpcSession)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      }),
    );
  }
  const environments = EnvironmentRegistry.of({
    run: (id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisors.get(id)!),
    followStream: (id, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor, supervisors.get(id)!),
  } as EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    PullRequestRefreshes.layer.pipe(
      Layer.provideMerge(Layer.succeed(EnvironmentRegistry, environments)),
    ),
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const { detail, list } = createIssueEnvironmentAtoms(runtime);
  return { requests, registry, issueDetail: detail, issueList: list };
});

describe("environment-scoped issue queries", () => {
  it.effect(
    "keeps identical issue detail targets on different environments in separate caches",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* makeTwoEnvironmentRuntime();
          const first = harness.issueDetail({
            environmentId: firstEnvironmentId,
            input: detailInput,
          });
          const second = harness.issueDetail({
            environmentId: secondEnvironmentId,
            input: detailInput,
          });
          const firstAgain = harness.issueDetail({
            environmentId: firstEnvironmentId,
            input: { ...detailInput },
          });

          expect(first).not.toBe(second);
          expect(firstAgain).toBe(first);
          const firstDetail = yield* AtomRegistry.getResult(harness.registry, first, {
            suspendOnWaiting: true,
          });
          const secondDetail = yield* AtomRegistry.getResult(harness.registry, second, {
            suspendOnWaiting: true,
          });
          expect(firstDetail.body).toBe(`Body from ${firstEnvironmentId}`);
          expect(secondDetail.body).toBe(`Body from ${secondEnvironmentId}`);
          expect(harness.requests).toEqual([
            [firstEnvironmentId, WS_METHODS.issuesDetail],
            [secondEnvironmentId, WS_METHODS.issuesDetail],
          ]);
        }),
      ),
  );

  it.effect("keeps identical issue list targets on different environments in separate caches", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeTwoEnvironmentRuntime();
        const first = harness.issueList({ environmentId: firstEnvironmentId, input: listInput });
        const second = harness.issueList({ environmentId: secondEnvironmentId, input: listInput });

        expect(first).not.toBe(second);
        const firstList = yield* AtomRegistry.getResult(harness.registry, first, {
          suspendOnWaiting: true,
        });
        const secondList = yield* AtomRegistry.getResult(harness.registry, second, {
          suspendOnWaiting: true,
        });
        expect(firstList.entries[0]?.projectTitle).toBe(`App on ${firstEnvironmentId}`);
        expect(secondList.entries[0]?.projectTitle).toBe(`App on ${secondEnvironmentId}`);
        expect(harness.requests).toEqual([
          [firstEnvironmentId, WS_METHODS.issuesList],
          [secondEnvironmentId, WS_METHODS.issuesList],
        ]);
      }),
    ),
  );

  it.effect("sends no issue request until an issue query atom is read", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeTwoEnvironmentRuntime();
        harness.issueList({ environmentId: firstEnvironmentId, input: listInput });
        harness.issueDetail({ environmentId: secondEnvironmentId, input: detailInput });
        yield* Effect.yieldNow;
        expect(harness.requests).toEqual([]);
      }),
    ),
  );
});
