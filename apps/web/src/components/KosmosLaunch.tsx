import { KOSMOS_AGENT_TITLE } from "@t3tools/contracts/kosmosThread";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { workspaceAreaProps } from "../lib/workspaceFocus";
import { expectsPrimaryEnvironment } from "../state/shell";
import { KosmosDot, useKosmosTarget, useOpenKosmosThread } from "./KosmosThread";
import { Button } from "./ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "./ui/empty";
import { RefreshIcon } from "./ui/refresh-icon";
import { SidebarInset } from "./ui/sidebar";

/**
 * The page the installed app's shortcut lands on: it opens Kosmos Agent as soon as the
 * environment allows it and, when asked, leaves a dictation running in its composer.
 */
export function KosmosLaunch({ dictate }: { readonly dictate: boolean }) {
  const gt = useGT();
  const { environmentId, canOpenKosmos } = useKosmosTarget();
  const openKosmos = useOpenKosmosThread();
  const [launch, setLaunch] = useState<{ attempt: number; refusal: string | null }>({
    attempt: 0,
    refusal: null,
  });
  const startedAttempt = useRef<number | null>(null);
  const open = useEffectEvent(() =>
    openKosmos({ dictate, replace: true }).then(
      (refusal) => {
        if (refusal !== null) setLaunch((current) => ({ ...current, refusal }));
      },
      () => setLaunch((current) => ({ ...current, refusal: gt`The thread could not be shown.` })),
    ),
  );
  const ready = environmentId !== null && canOpenKosmos;
  // A hosted client, or a desktop with its local environment off, has no environment of its own
  // for this page to pick, and never will.
  const refusal =
    launch.refusal ??
    (environmentId === null && !expectsPrimaryEnvironment()
      ? gt`This app has no environment of its own. Open Kosmos Agent from a thread of the environment you want.`
      : null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens Kosmos Agent on the server once the connection allows it, then leaves this page
  useEffect(() => {
    if (!ready || startedAttempt.current === launch.attempt) return;
    startedAttempt.current = launch.attempt;
    void open();
  }, [launch.attempt, ready]);

  const contentArea = workspaceAreaProps("home", 1, KOSMOS_AGENT_TITLE);
  return (
    <SidebarInset
      {...contentArea}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <Empty className="flex-1">
        <EmptyMedia variant="icon">
          <KosmosDot />
        </EmptyMedia>
        <EmptyHeader className="max-w-md">
          <EmptyTitle>{KOSMOS_AGENT_TITLE}</EmptyTitle>
          <EmptyDescription>{refusal ?? <T>Opening…</T>}</EmptyDescription>
          {launch.refusal === null ? null : (
            <div className="mt-5 flex justify-center">
              <Button
                size="sm"
                onClick={() =>
                  setLaunch(({ attempt }) => ({ attempt: attempt + 1, refusal: null }))
                }
              >
                <RefreshIcon size="md" />
                <T>Try again</T>
              </Button>
            </div>
          )}
        </EmptyHeader>
      </Empty>
    </SidebarInset>
  );
}
