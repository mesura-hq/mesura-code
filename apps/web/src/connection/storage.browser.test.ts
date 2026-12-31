import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { makeThreadProjectionFixture } from "../test-fixtures";
import * as ConnectionStorage from "./storage";

function idbRequest<A>(request: IDBRequest<A>): Promise<A> {
  return new Promise((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result), { once: true });
    request.addEventListener("error", () => reject(request.error), { once: true });
  });
}

it.effect.each(["voice-history-outbox", "query"])(
  "upgrades the %s version-5 layout without losing its rows",
  (existingStore) =>
    Effect.gen(function* () {
      const name = "t3code:connection-runtime";
      yield* Effect.promise(() => idbRequest(indexedDB.deleteDatabase(name)));
      const request = indexedDB.open(name, 5);
      request.addEventListener("upgradeneeded", () => {
        const store = request.result.createObjectStore(existingStore);
        if (existingStore === "query") {
          store.createIndex("environment-updated", ["environmentId", "updatedAt", "bytes"]);
        }
        store.put({ transcript: "unconfirmed", payload: "cached" }, "retained");
      });
      const old = yield* Effect.promise(() => idbRequest(request));
      old.close();

      // The layer opens IndexedDB lazily. Read through its store before checking the upgrade.
      yield* Effect.gen(function* () {
        yield* (yield* Persistence.ConnectionTargetStore).list;
      }).pipe(Effect.provide(ConnectionStorage.layer));
      const upgraded = yield* Effect.acquireRelease(
        Effect.promise(() => idbRequest(indexedDB.open(name, 6))),
        (database) => Effect.sync(() => database.close()),
      );
      expect(upgraded.objectStoreNames.contains("voice-history-outbox")).toBe(true);
      expect(upgraded.objectStoreNames.contains("query")).toBe(true);
      const row = yield* Effect.promise(() =>
        idbRequest(upgraded.transaction(existingStore).objectStore(existingStore).get("retained")),
      );
      expect(row).toEqual({ transcript: "unconfirmed", payload: "cached" });
    }),
);

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("IndexedDB thread cache", () => {
  it.effect("a background save fills a missing copy and replaces only an older one", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-background-save");
      const projection = makeThreadProjectionFixture();
      const sequenceAfter = (snapshotSequence: number, wanted = true) =>
        cache
          .saveThreadIfNewer(environmentId, { snapshotSequence, projection }, () => wanted)
          .pipe(
            Effect.andThen(cache.loadThread(environmentId, projection.thread.id)),
            Effect.map(Option.map((snapshot) => snapshot.snapshotSequence)),
          );
      expect(yield* sequenceAfter(11, false)).toEqual(Option.none());
      expect(yield* sequenceAfter(11)).toEqual(Option.some(11));
      yield* cache.saveThread(environmentId, { snapshotSequence: 12, projection });
      expect(yield* sequenceAfter(11)).toEqual(Option.some(12));
      expect(yield* sequenceAfter(13)).toEqual(Option.some(13));
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
