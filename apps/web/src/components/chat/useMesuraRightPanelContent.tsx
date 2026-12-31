import { lazy, Suspense, type ComponentProps } from "react";
import type { FactoryTimelineItem } from "@t3tools/client-runtime/factory/plan-activities";
import { RightPanelSurfaceContent } from "./RightPanelSurfaceContent";
import { ExternalEditingContext, useExternalEditSurface } from "../files/useExternalFileEdit";

const FactoryPane = lazy(() => import("../../factory/FactoryPane"));
const BoardPanel = lazy(() => import("../board/BoardPanel"));

/** Fork-only surfaces and editor state compose with upstream's surface renderer. */
export function MesuraRightPanelSurfaceContent({
  factoryItems,
  latestFactoryRunId,
  ...props
}: ComponentProps<typeof RightPanelSurfaceContent> & {
  readonly factoryItems: ReadonlyArray<FactoryTimelineItem>;
  readonly latestFactoryRunId: string | null;
}) {
  const { threadRef, files } = props;
  const { surface, setEditingExternal } = useExternalEditSurface(props.surface, props.visible);
  return (
    <>
      {surface?.kind === "factory" ? (
        <Suspense fallback={null}>
          <FactoryPane
            surface={surface}
            factoryItems={factoryItems}
            latestRunId={latestFactoryRunId}
            threadRef={threadRef}
            visible={props.visible}
            cwd={files.workspaceRoot}
          />
        </Suspense>
      ) : null}
      {surface?.kind === "boards" && files.projectId !== undefined ? (
        <Suspense fallback={null}>
          <BoardPanel
            key={files.projectId}
            environmentId={props.environmentId}
            projectId={files.projectId}
            onAttachFile={files.onAttachFile}
          />
        </Suspense>
      ) : null}
      {/* Mounted behind a fork surface too: it keeps the open Office documents loaded. */}
      <ExternalEditingContext value={setEditingExternal}>
        <RightPanelSurfaceContent {...props} surface={surface} />
      </ExternalEditingContext>
    </>
  );
}
