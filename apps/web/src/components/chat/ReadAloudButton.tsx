import { useAtomValue } from "@effect/atom-react";
import { useEffect, useSyncExternalStore } from "react";
import { useGT } from "gt-react";
import { Volume2Icon } from "lucide-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { useClientSettings } from "../../hooks/useSettings";
import { readAloudButtonAction } from "@t3tools/client-runtime/read-aloud";
import { readAloudController, warmReadAloud } from "../../speech/readAloud";
import {
  type OverviewReply,
  readAloudSettingsFor,
  spokenOverviewId,
  spokenOverviewSource,
  useCanMakeSpeech,
  writeSpokenOverviewCommand,
} from "../../speech/spokenOverview";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import { threadLinkOrigins } from "./MarkdownThreadLink";

/** Shows `title` and the error when reading message `id` failed. */
export function toastReadAloudError(id: string, title: string) {
  const result = readAloudController.getSnapshot();
  if (result.id === id && result.status === "error")
    toastManager.add({ type: "error", title, description: result.error });
}

type ReadAloudButtonProps = {
  id: string;
  text: string;
  /** Owns the thread, and makes the speech when no environment is chosen in Settings. */
  environmentId: EnvironmentId;
  /** The reply's host's `windowsDrivePaths` capability. */
  windowsDrivePaths: boolean | undefined;
  /** Absent for a reply the environment cannot look up, which is then read as written. */
  overviewReply: OverviewReply | null;
};

export function ReadAloudButton(props: ReadAloudButtonProps) {
  const settings = useClientSettings((value) => value.readAloud);
  if (settings.provider === "off") return null;
  return <EnabledReadAloudButton {...props} settings={settings} />;
}

function EnabledReadAloudButton({
  id: replyId,
  text,
  settings: savedSettings,
  environmentId,
  windowsDrivePaths,
  overviewReply,
}: ReadAloudButtonProps & { settings: ReadAloudSettings }) {
  const settings = readAloudSettingsFor(savedSettings, environmentId);
  const overview = settings.summarize ? overviewReply : null;
  const canWriteOverview = useAtomValue(writeSpokenOverviewCommand.permissionAtom(environmentId));
  const canMakeSpeech = useCanMakeSpeech(settings);
  // "Read from here" reads the reply itself, and this button stops that too.
  const id = useSyncExternalStore(readAloudController.subscribe, () =>
    overview && readAloudButtonAction(readAloudController.getSnapshot(), replyId) === "read"
      ? spokenOverviewId(replyId)
      : replyId,
  );
  const action = useSyncExternalStore(readAloudController.subscribe, () =>
    readAloudButtonAction(readAloudController.getSnapshot(), id),
  );
  const error = useSyncExternalStore(readAloudController.subscribe, () => {
    const state = readAloudController.getSnapshot();
    return state.id === id ? state.error : undefined;
  });
  // An overview loads the voice while it is written, so replies on screen keep none in memory.
  const warmOnView = canMakeSpeech && overview === null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loading the environment's local model while replies are on screen hides its startup from the first click.
  useEffect(() => {
    if (warmOnView) warmReadAloud(readAloudSettingsFor(savedSettings, environmentId));
  }, [warmOnView, savedSettings, environmentId]);
  const gt = useGT();
  const reading = action !== "read";
  if (!reading && !(canMakeSpeech && (overview === null || canWriteOverview))) return null;
  const label =
    action === "stop" || action === "cancel"
      ? gt`Stop reading`
      : action === "resume"
        ? gt`Resume reading`
        : overview
          ? gt`Read an overview aloud`
          : gt`Read aloud`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            // The player above the composer shows what is being read; this only marks which reply.
            variant={reading ? "ghost" : "ghost-muted"}
            aria-label={label}
            aria-pressed={reading}
            onClick={async () => {
              if (overview && action === "read") warmReadAloud(settings);
              await readAloudController.toggle(
                id,
                overview ? spokenOverviewSource(overview) : text,
                settings,
                { windowsDrivePaths, appOrigins: threadLinkOrigins(environmentId) },
              );
              toastReadAloudError(id, gt`Could not read aloud`);
            }}
          >
            <Volume2Icon className="size-3" />
          </Button>
        }
      />
      <TooltipPopup>
        {action === "cancel" ? gt`Cancel speech generation` : (error ?? label)}
      </TooltipPopup>
    </Tooltip>
  );
}
