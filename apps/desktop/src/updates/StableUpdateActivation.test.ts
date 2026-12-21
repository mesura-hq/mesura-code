// Entry point: the Linux desktop application's local stable update launcher.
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
  "stable desktop preflight preserves the open installation on %s",
  (blocker) => refuseThenRetry("desktop", blocker),
);

it.each(snapshotModes)(
  "stable desktop snapshots both SQLite families after shutdown via %s",
  (mode) => snapshotAfterShutdown("desktop", mode),
);

it.each(preConfirmationFailures)(
  "stable desktop restores the prior application and the last WAL write after %s",
  (failure) => restoreBeforeConfirmation("desktop", failure),
);

it.each(postConfirmationFailures)(
  "stable desktop preserves the confirmed revision and accepted work across %s",
  (failure) => continueAfterConfirmation("desktop", failure),
);
