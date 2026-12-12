import type { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { openMediaFile, readMediaFileHeader } from "../assets/MediaFile.ts";
import { AGENT_IMAGE_DIRECTORY, makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { guestHostImageType, matchesImageSignature } from "../guest/guestAttachments.ts";
import { optionOnNotFound } from "../project/ProjectFaviconResolver.ts";

const maxBytes = 10 * 1024 * 1024;
const validDigest = /^[a-f0-9]{64}$/;
const temporaryBlob = /^\.[a-f0-9-]{36}\.tmp$/;

export const makeSnapshotStore = Effect.fn("AgentImageSnapshots.makeStore")(function* (
  budgetBytes: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* SecureRandom.SecureRandom;
  const digests = yield* Digest.Digest;
  const config = yield* ServerConfig.ServerConfig;
  const directory = path.join(config.stateDir, AGENT_IMAGE_DIRECTORY);
  const internal = yield* makeIsServerInternalPath;
  // Recovery and the live subscriber share one publisher. Never hold a database transaction across I/O.
  const exclusive = (yield* Semaphore.make(1)).withPermits(1);
  const hash = (bytes: Uint8Array) =>
    digests.digest(Digest.sha256, bytes).pipe(Effect.map(Hex.encode));
  const readImage = Effect.fn("AgentImageSnapshots.readImage")(function* (
    filePath: string,
    mimeType: string,
  ) {
    const file = yield* openMediaFile(filePath);
    if (!file || file.info.size > maxBytes || file.info.size <= 0n) return null;
    const bytes = yield* readMediaFileHeader(filePath, file, Number(file.info.size));
    return bytes.length === Number(file.info.size) && matchesImageSignature(mimeType, bytes)
      ? bytes
      : null;
  }, Effect.scoped);

  const publish = Effect.fn("AgentImageSnapshots.publish")(function* (
    digest: string,
    bytes: Uint8Array,
  ) {
    const target = path.join(directory, digest);
    const [known] =
      yield* sql`SELECT 1 FROM mesura_agent_image_snapshots WHERE digest=${digest} LIMIT 1`;
    if (known && (yield* fs.exists(target))) return true;
    if (!known) {
      const [usage] = yield* sql<{ total: number }>`
        SELECT COALESCE(SUM(size_bytes),0) AS total FROM
          (SELECT MAX(size_bytes) AS size_bytes FROM mesura_agent_image_snapshots GROUP BY digest)
      `;
      if (!usage || usage.total + bytes.length > budgetBytes) {
        yield* Effect.logWarning("Agent image snapshot budget exhausted");
        return false;
      }
    }
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    if ((yield* fs.lstat(directory)).type !== "Directory") return false;
    const temporary = path.join(directory, `.${yield* crypto.uuidV4()}.tmp`);
    yield* fs
      .writeFile(temporary, bytes, { flag: "wx", mode: 0o600 })
      .pipe(
        Effect.andThen(fs.rename(temporary, target)),
        Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
      );
    return true;
  });

  const capture = Effect.fn("AgentImageSnapshots.capture")(
    function* (threadId: string, sourceId: string, sourcePath: string) {
      const mimeType = guestHostImageType(sourcePath);
      if (!mimeType) return;
      const [existing] = yield* sql`
        SELECT 1 FROM mesura_agent_image_snapshots
        WHERE thread_id = ${threadId} AND source_path = ${sourcePath} AND source_id = ${sourceId}
      `;
      if (existing || (yield* internal(sourcePath))) return;
      // openMediaFile compares the descriptor with both lstat calls and rejects noncanonical paths.
      const bytes = yield* readImage(sourcePath, mimeType);
      if (!bytes) return;
      const digest = yield* hash(bytes);
      yield* exclusive(
        Effect.gen(function* () {
          const [active] =
            yield* sql`SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id=${threadId} AND deleted_at IS NULL`;
          if (!active || !(yield* publish(digest, bytes))) return;
          yield* sql`
            INSERT OR IGNORE INTO mesura_agent_image_snapshots
              (thread_id, source_path, source_id, digest, size_bytes, captured_at)
            VALUES (${threadId}, ${sourcePath}, ${sourceId}, ${digest}, ${bytes.length}, ${yield* Clock.currentTimeMillis})
          `;
        }),
      );
    },
    Effect.catchCause(() => Effect.logDebug("Could not capture an agent image")),
  );

  const collect = Effect.fn("AgentImageSnapshots.collect")(
    function* (threadId: ThreadId | undefined) {
      const removed =
        threadId === undefined
          ? yield* sql<{ digest: string }>`
          DELETE FROM mesura_agent_image_snapshots WHERE NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_threads t
            WHERE t.thread_id = mesura_agent_image_snapshots.thread_id AND t.deleted_at IS NULL
          ) RETURNING digest
        `
          : yield* sql<{ digest: string }>`
          DELETE FROM mesura_agent_image_snapshots WHERE thread_id = ${threadId} RETURNING digest
        `;
      const dir = yield* optionOnNotFound(fs.lstat(directory));
      if (Option.isNone(dir) || dir.value.type !== "Directory") return;
      // A crash between publishing a blob and committing its reference leaves an orphan.
      const candidates =
        threadId === undefined
          ? yield* fs.readDirectory(directory)
          : new Set(removed.map((row) => row.digest));
      const references =
        threadId === undefined
          ? new Set(
              (yield* sql<{
                digest: string;
              }>`SELECT DISTINCT digest FROM mesura_agent_image_snapshots`).map(
                (row) => row.digest,
              ),
            )
          : null;
      for (const digest of candidates) {
        if (!validDigest.test(digest) && !temporaryBlob.test(digest)) continue;
        const used = references
          ? references.has(digest)
          : (yield* sql`SELECT 1 FROM mesura_agent_image_snapshots WHERE digest = ${digest} LIMIT 1`)
              .length > 0;
        if (!used)
          yield* fs.remove(path.join(directory, digest), { force: true }).pipe(Effect.ignore);
      }
    },
    (operation) => exclusive(operation),
    Effect.catchCause(() => Effect.logWarning("Agent image snapshot cleanup failed")),
  );

  const read = Effect.fn("AgentImageSnapshots.read")(
    function* (threadId: ThreadId, sourcePath: string, digest: string) {
      const mimeType = guestHostImageType(sourcePath);
      if (!mimeType || !validDigest.test(digest)) return null;
      const [reference] = yield* sql`
        SELECT 1 FROM mesura_agent_image_snapshots s
        JOIN orchestration_v2_projection_threads t USING(thread_id)
        WHERE s.thread_id = ${threadId} AND s.source_path = ${sourcePath} AND s.digest = ${digest}
          AND t.deleted_at IS NULL LIMIT 1
      `;
      if (!reference) return null;
      const bytes = yield* readImage(path.join(directory, digest), mimeType);
      return bytes && (yield* hash(bytes)) === digest ? { bytes, mimeType } : null;
    },
    Effect.orElseSucceed(() => null),
  );

  const lookup = Effect.fn("AgentImageSnapshots.lookup")(
    function* (threadId: ThreadId, sourcePath: string) {
      if (!guestHostImageType(sourcePath) || (yield* internal(sourcePath))) return null;
      const [row] = yield* sql<{
        digest: string;
      }>`
        SELECT digest FROM mesura_agent_image_snapshots
        WHERE thread_id = ${threadId} AND source_path = ${sourcePath}
        ORDER BY captured_at DESC, rowid DESC LIMIT 1
      `;
      if (!row) return null;
      // realpath also reports ENOENT for a dangling link. Require a missing entry under a canonical directory.
      let current = sourcePath;
      while (true) {
        const entry = yield* optionOnNotFound(fs.lstat(current));
        if (Option.isSome(entry)) {
          if (
            current === sourcePath ||
            entry.value.type !== "Directory" ||
            (yield* fs.realPath(current)) !== current
          )
            return null;
          break;
        }
        const parent = path.dirname(current);
        if (parent === current) return null;
        current = parent;
      }
      const image = yield* read(threadId, sourcePath, row.digest);
      return image ? { digest: row.digest, bytes: image.bytes } : null;
    },
    Effect.orElseSucceed(() => null),
  );
  return { capture, collect, lookup, read };
});
