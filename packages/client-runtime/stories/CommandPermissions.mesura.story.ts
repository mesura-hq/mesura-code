// Mesura: the permissions of the commands this fork adds, beside upstream's CommandPermissions story.
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
} from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { THREAD_SEARCH_WS_METHODS } from "@t3tools/contracts/threadSearchEvidence";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { createPreviewEnvironmentAtoms } from "../src/state/preview.ts";
import { type HostRef, makeAtomRuntime } from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const { Commands } = Story;

const threadId = ThreadId.make("thread-link-command");
const PREVIEW_METHODS = [WS_METHODS.previewOpenLinkTarget, WS_METHODS.previewImportCookies];

const expectPreviewCommandsRejected = (host: HostRef) =>
  Story.do("preview commands run without the grant fail before the socket", (state) =>
    Effect.gen(function* () {
      const { openLinkTarget, importCookies } = createPreviewEnvironmentAtoms(
        yield* makeAtomRuntime(state),
      );
      const { environmentId } = host;
      const exits: ReadonlyArray<Exit.Exit<unknown, unknown>> = [
        yield* Effect.exit(
          openLinkTarget.run(state.atomRegistry, { environmentId, input: { threadId } }),
        ),
        yield* Effect.exit(
          importCookies.run(state.atomRegistry, {
            environmentId,
            input: { profileId: "default", cookies: [] },
          }),
        ),
      ];
      for (const exit of exits) {
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthPreviewOperateScope,
          });
        }
      }
      for (const method of PREVIEW_METHODS) {
        expect(state.host(host).sockets[0]!.sentRequests(method)).toHaveLength(0);
      }
    }),
  );

describe("Spec: Mesura command permissions", () => {
  it.effect("needs the target's preview grant to open a thread link and to import cookies", () => {
    const target = Commands.host("target", { label: "Target Host" });
    const other = Commands.host("other", { label: "Other Host" });

    return Story.make({ name: "mesura-preview-command-permissions", hosts: [target, other] })(
      Commands.connect(target),
      Commands.connect(other),
      Commands.grant(other, [AuthOrchestrationOperateScope]),
      ...PREVIEW_METHODS.flatMap((method) => [
        Commands.grant(target, [AuthOrchestrationOperateScope]),
        Commands.expectDenied(target, method, { requiredPermission: AuthPreviewOperateScope }),
        Commands.grant(target, [AuthPreviewOperateScope]),
        Commands.expectAllowed(target, method),
        Commands.expectDenied(other, method),
      ]),
      Commands.grant(target, []),
      expectPreviewCommandsRejected(target),
      Commands.expectUnguardedRejected(target, "unary", WS_METHODS.previewOpenLinkTarget, {
        threadId,
      }),
    );
  });

  // regression: reviewer-1 P2-1 — a read-only connection was offered the agent search
  // and met the server's rejection instead of the client's permission check.
  it.effect("needs the operate grant to start an agent search conversation", () => {
    const target = Commands.host("target", { label: "Target Host" });
    const method = THREAD_SEARCH_WS_METHODS.startThreadSearchChat;

    return Story.make({ name: "mesura-agent-search-permission", hosts: [target] })(
      Commands.connect(target),
      Commands.grant(target, [AuthOrchestrationReadScope]),
      Commands.expectDenied(target, method, { requiredPermission: AuthOrchestrationOperateScope }),
      Commands.grant(target, [AuthOrchestrationOperateScope]),
      Commands.expectAllowed(target, method),
    );
  });
});
