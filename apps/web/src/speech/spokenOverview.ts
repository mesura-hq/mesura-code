/** Mesura: reads a short overview of a reply with the read-aloud player, in the reply's language. */
import { useAtomValue } from "@effect/atom-react";
import type { ReadAloudSource } from "@t3tools/client-runtime/read-aloud";
import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import {
  SPOKEN_OVERVIEW_WS_METHODS,
  type SpokenOverviewInput,
} from "@t3tools/contracts/spokenOverview";

import { connectionAtomRuntime } from "~/connection/runtime";
import { getClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";

/** The reply an overview is written for, on the environment that owns its thread. */
export type OverviewReply = SpokenOverviewInput & { readonly environmentId: EnvironmentId };

export const writeSpokenOverviewCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:spoken-overview:write",
  tag: SPOKEN_OVERVIEW_WS_METHODS.write,
  concurrency: {
    mode: "singleFlight",
    key: ({ environmentId, input }) =>
      JSON.stringify([environmentId, input.threadId, input.itemId]),
  },
});

const OVERVIEW_SUFFIX = ":overview";

/**
 * The player's id for the overview of reply `id`. Its own id, because the words it speaks are not
 * the ones on the page: nothing in the reply can be highlighted or clicked to move the reading.
 */
export const spokenOverviewId = (id: string) => `${id}${OVERVIEW_SUFFIX}`;
export const isSpokenOverviewId = (id: string) => id.endsWith(OVERVIEW_SUFFIX);

/** Without a chosen environment, the one that owns the thread makes the speech. */
export const readAloudSettingsFor = (
  settings: ReadAloudSettings,
  environmentId: EnvironmentId,
): ReadAloudSettings =>
  settings.environmentId === null ? { ...settings, environmentId } : settings;

/**
 * Whether this client may make speech where `settings` make it, which can be another environment
 * than the one that owns the thread. Speech asks the same permission as an overview.
 */
export const useCanMakeSpeech = (settings: ReadAloudSettings): boolean => {
  const allowed = useAtomValue(writeSpokenOverviewCommand.permissionAtom(settings.environmentId));
  return settings.provider === "system" || allowed;
};

/** Writes the overview of `reply`, to read with the settings in force once it is written. */
export const spokenOverviewSource =
  ({ environmentId, threadId, itemId }: OverviewReply): ReadAloudSource =>
  async (signal) => {
    const written = await runAtomCommand(
      appAtomRegistry,
      writeSpokenOverviewCommand,
      { environmentId, input: { threadId, itemId } },
      // The button shows the failure.
      { signal, reportFailure: false },
    );
    if (written._tag === "Failure") throw squashAtomCommandFailure(written);
    const settings = readAloudSettingsFor(getClientSettings().readAloud, environmentId);
    return {
      markdown: written.value.text,
      settings:
        settings.language === "auto" ? { ...settings, language: written.value.language } : settings,
    };
  };
