// Mesura: shell origins of a server that sends idle subthreads, beside upstream's ShellSync story.
import { describe, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Shell } = Story;
const { CURRENT_ORIGIN, FAMILY_FLAGS, HTTP_SEQUENCE, NOW } = Shell;

describe("Spec: Mesura environment shell synchronization", () => {
  it.effect("reloads the shell when the server now includes idle subthreads", () => {
    const relay = Shell.familyBox("env-subthreads", {
      shellThreadFamilies: true,
      shellOlderSettled: true,
      subthreads: true,
    });

    return Story.make({
      name: "mesura-shell-subthreads-origin",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [relay],
    })(
      Shell.setClock(NOW),
      Shell.open(relay, { transport: "relay", holdConfig: true, http: "incrementing" }),
      Shell.acceptSub(relay, {
        match: {
          afterSequence: HTTP_SEQUENCE,
          knownProjectIdentities: "identities-1",
          ...FAMILY_FLAGS,
        },
      }),
      Shell.releaseConfig(relay, { awaitPhase: "connected" }),
      Shell.acceptSub(relay, {
        match: {
          afterSequence: HTTP_SEQUENCE + 1,
          knownProjectIdentities: "identities-2",
          ...FAMILY_FLAGS,
        },
      }),
      Shell.push(relay, Shell.synced()),
      Shell.expectLive(relay, { sequence: HTTP_SEQUENCE + 1 }),
      Story.advance("500 millis"),
      Shell.expectHttpQueries(relay, [
        { ...FAMILY_FLAGS, resumeFrom: undefined },
        { ...FAMILY_FLAGS, resumeFrom: undefined },
      ]),
      Shell.expectDiskCache(relay, {
        sequence: HTTP_SEQUENCE + 1,
        origin: { ...CURRENT_ORIGIN, ...FAMILY_FLAGS, subthreads: true, snapshotAt: NOW },
      }),
    );
  });
});
