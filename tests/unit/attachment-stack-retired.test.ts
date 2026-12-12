// oxlint-disable effecttsgo/node-builtin-import -- reads the repository tree as an external consumer.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "vite-plus/test";

import { repositoryRoot } from "./contractHarness.ts";

/**
 * ADR-003 retired the fork's attachment stack for upstream's. Both failure modes are silent:
 * a surviving fork file leaves two upload paths, and deleting upstream's `attachmentStore.ts` or
 * `PROVIDER_SEND_TURN_MAX_IMAGE_BYTES` with it takes image attachments out without a suite failing.
 */

const read = (relativePath: string) =>
  NodeFS.readFileSync(NodePath.join(repositoryRoot, relativePath), "utf8");

const exists = (relativePath: string) =>
  NodeFS.existsSync(NodePath.join(repositoryRoot, relativePath));

// Every production file the fork's stack owned. Naming them individually rather
// than globbing on "attachment" keeps this from matching upstream's own files,
// which predate the fork's stack and must survive.
const RETIRED_STACK_FILES = [
  "apps/server/src/attachmentUploadHttp.ts",
  "apps/server/src/attachmentUploadStore.ts",
  "apps/server/src/attachmentUploadRoute.test.ts",
  "apps/server/src/attachmentUploadCleanup.ts",
  "apps/server/src/provider/attachmentDelivery.ts",
  "apps/web/src/lib/attachmentUpload.ts",
  "apps/web/src/components/chat/composerAttachments.ts",
  "apps/web/src/components/chat/ComposerAttachmentList.tsx",
  // `apps/mobile/src/lib/attachmentUpload.ts` and `composerAttachmentFiles.ts` are absent on purpose:
  // upstream chose the same filenames for its own mobile code, so asserting on them would fail on
  // upstream's files rather than on a resurrected fork file.
  "apps/mobile/src/state/attachment-upload-progress.ts",
  "packages/client-runtime/src/state/attachmentUploadHttp.ts",
];

it("removes every file of the fork's own attachment stack", () => {
  const surviving = RETIRED_STACK_FILES.filter(exists);
  assert.deepEqual(
    surviving,
    [],
    "the fork's retired upload stack is still present, so this fork carries two upload paths",
  );
});

it("keeps upstream's attachment store, which image attachments need", () => {
  // Predates the fork's stack. Reverting it would take image attachments with it.
  assert.isTrue(
    exists("apps/server/src/attachmentStore.ts"),
    "attachmentStore.ts was deleted, not reverted — image attachments depend on it",
  );
});

it("drops the fork's file ceiling and keeps upstream's image ceiling", () => {
  const contracts = read("packages/contracts/src/chatAttachment.ts");
  // Upstream owns this constant now, at 50 MB. What must not come back is the
  // fork's own 2 GB ceiling, which only made sense with the resumable
  // transport ADR-003 retired.
  assert.notInclude(
    contracts,
    "PROVIDER_SEND_TURN_MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024",
    "the fork's 2 GB file ceiling came back; upstream's stack sets its own limit",
  );
  assert.include(
    contracts,
    "PROVIDER_SEND_TURN_MAX_IMAGE_BYTES",
    "upstream's image ceiling was removed along with the fork's file ceiling",
  );
});
