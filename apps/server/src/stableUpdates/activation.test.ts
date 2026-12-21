// Entry point: the Vigilia service launcher's local stable update mode.
import { it } from "vite-plus/test";

import {
  continueAfterConfirmation,
  postConfirmationFailures,
  preConfirmationFailures,
  preflightBlockers,
  refuseThenRetry,
  restoreBeforeConfirmation,
  snapshotAfterShutdown,
  snapshotModes,
} from "../../../../scripts/mesura-channel/stable/activation.testkit.ts";

it.each(preflightBlockers)(
  "stable Vigilia preflight preserves the serving runtime on %s",
  (blocker) => refuseThenRetry("vigilia", blocker),
);

it.each(snapshotModes)(
  "stable Vigilia snapshots both SQLite families after shutdown via %s",
  (mode) => snapshotAfterShutdown("vigilia", mode),
);

it.each(preConfirmationFailures)(
  "stable Vigilia restores the prior runtime and the last WAL write after %s",
  (failure) => restoreBeforeConfirmation("vigilia", failure),
);

it.each(postConfirmationFailures)(
  "stable Vigilia preserves the confirmed revision and accepted work across %s",
  (failure) => continueAfterConfirmation("vigilia", failure),
);
