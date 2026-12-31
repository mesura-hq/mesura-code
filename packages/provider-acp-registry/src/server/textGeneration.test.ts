import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  THREAD_SEARCH_STEP_CWD,
  THREAD_SEARCH_STEP_REQUEST,
} from "@t3tools/provider-testing/threadSearchStep";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import { makeAcpRegistryTextGeneration } from "./textGeneration.ts";

const instanceId = ProviderInstanceId.make("acpRegistry_test");
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

describe("AcpRegistryTextGeneration", () => {
  // Mesura: a thread search runs several steps, and each one gets the step's own deadline
  // (THREAD_SEARCH_STEP_TIMEOUT_MS, one minute) instead of the runner's three minutes.
  it.effect("ends a thread search step at the step's deadline", () =>
    Effect.gen(function* () {
      const agentStarting = yield* Deferred.make<void>();
      const catalog: AcpRegistrySupport.AcpRegistryCatalog["Service"] = {
        search: () => Effect.die("unused search"),
        prepare: () => Effect.die("unused prepare"),
        refreshIndex: () => Effect.succeed(false),
        invalidateIndex: () => Effect.void,
        inspect: () => Effect.die("unused inspect"),
        // An agent that never answers.
        resolve: () =>
          Deferred.succeed(agentStarting, undefined).pipe(Effect.andThen(Effect.never)),
        uninstallManagedBinary: () => Effect.die("unused uninstall"),
      };
      const textGeneration = yield* makeAcpRegistryTextGeneration({
        instanceId,
        settings: decodeSettings({ agentId: "test-agent" }),
        environment: {},
      }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));

      const step = yield* textGeneration
        .generateThreadSearchStep({
          ...THREAD_SEARCH_STEP_REQUEST,
          cwd: THREAD_SEARCH_STEP_CWD,
          modelSelection: { instanceId, model: "default" },
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(agentStarting);
      yield* TestClock.adjust("2 minutes");

      const error = yield* Fiber.join(step);
      expect(error.operation).toBe("generateThreadSearchStep");
      expect(error.detail).toBe("The ACP agent did not answer in time.");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
