import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DictationJobId } from "@t3tools/contracts/dictation";
import * as Effect from "effect/Effect";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { deletePendingAttachmentUpload, runAttachmentUploadCycle } from "../state/attachments.ts";

type UploadCycleInput<E, RE, TE> = Parameters<typeof runAttachmentUploadCycle<E, RE, TE>>[0];

/**
 * Uploads one recording through the signed attachment route and returns its attachment id.
 * A recording that did not reach the server has its pending upload deleted, and the failure is
 * thrown, so the caller marks the job failed. Each client supplies only its byte transport.
 */
export async function uploadDictationRecording<E, RE, TE>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly createUploadUrl: UploadCycleInput<E, RE, TE>["createUploadUrl"];
  readonly remove: UploadCycleInput<E, RE, TE>["remove"];
  readonly environmentId: EnvironmentId;
  readonly jobId: DictationJobId;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly resolveUploadUrl: (relativeUrl: string) => string | null;
  readonly transport: UploadCycleInput<E, RE, TE>["transport"];
}): Promise<string> {
  const extension = input.mimeType.startsWith("audio/mp4") ? "m4a" : "webm";
  const result = await Effect.runPromise(
    runAttachmentUploadCycle({
      registry: input.registry,
      createUploadUrl: input.createUploadUrl,
      remove: input.remove,
      environmentId: input.environmentId,
      upload: {
        type: "file",
        name: `dictation-${input.jobId}.${extension}`,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
      },
      resolveUploadUrl: input.resolveUploadUrl,
      transport: input.transport,
    }),
  );
  if (result.status === "uploaded") return result.attachmentId;
  if (result.attachmentId) {
    deletePendingAttachmentUpload({
      registry: input.registry,
      remove: input.remove,
      environmentId: input.environmentId,
      attachmentId: result.attachmentId,
    });
  }
  throw result.error;
}
