import { lazy, Suspense, type ComponentProps } from "react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { FactoryTimelineItem } from "@t3tools/client-runtime/factory/plan-activities";
import { RightPanelSurfaceContent } from "./RightPanelSurfaceContent";
import { ExternalEditingContext, useExternalEditSurface } from "../files/useExternalFileEdit";
import { useRightPanelStore } from "../../rightPanelStore";

const FactoryPane = lazy(() => import("../../factory/FactoryPane"));
const FilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));
const BoardPanel = lazy(() => import("../board/BoardPanel"));
const DiffPanel = lazy(() => import("../DiffPanel"));

/** Fork-only surfaces and editor state compose with upstream's surface renderer. */
export function MesuraRightPanelSurfaceContent(
  props: ComponentProps<typeof RightPanelSurfaceContent> & {
    readonly pendingProjectKey: string | null;
    readonly factoryItems: ReadonlyArray<FactoryTimelineItem>;
    readonly latestFactoryRunId: string | null;
    readonly initialGitScope: "branch" | "unstaged";
    readonly diffModeMenuRequestId: number;
  },
) {
  const { threadRef, files } = props;
  const { surface, setEditingExternal } = useExternalEditSurface(props.surface, props.visible);
  if (!surface) return null;
  if (surface.kind === "factory")
    return (
      <Suspense fallback={null}>
        <FactoryPane
          surface={surface}
          factoryItems={props.factoryItems}
          latestRunId={props.latestFactoryRunId}
          threadRef={threadRef}
          visible={props.visible}
          cwd={files.workspaceRoot}
        />
      </Suspense>
    );
  if (surface.kind === "boards")
    return files.projectId === undefined ? null : (
      <Suspense fallback={null}>
        <BoardPanel
          key={files.projectId}
          environmentId={props.environmentId}
          projectId={files.projectId}
          onAttachFile={files.onAttachFile}
        />
      </Suspense>
    );
  if (surface.kind === "diff")
    return (
      <Suspense fallback={null}>
        <DiffPanel
          key={scopedThreadKey(threadRef)}
          mode="embedded"
          composerDraftTarget={props.composerDraftTarget}
          workspaceMutationId={props.workspaceMutationId}
          initialGitScope={props.initialGitScope}
          modeMenuRequestId={props.diffModeMenuRequestId}
          visible={props.visible}
        />
      </Suspense>
    );
  if (surface.kind === "file" || surface.kind === "files") {
    const attachment = surface.kind === "file" ? surface.attachment : undefined;
    if (!attachment && (files.projectName === null || !files.workspaceRoot)) return null;
    return (
      <Suspense fallback={null}>
        <ExternalEditingContext value={setEditingExternal}>
          <FilePreviewPanel
            key={`${props.environmentId}:${attachment ? `attachment:${attachment.id}` : files.workspaceRoot}`}
            environmentId={props.environmentId}
            cwd={files.workspaceRoot ?? ""}
            projectName={files.projectName ?? ""}
            projectId={files.projectId}
            threadRef={threadRef}
            composerDraftTarget={props.composerDraftTarget}
            relativePath={surface.kind === "file" ? surface.relativePath : null}
            {...(attachment ? { attachment } : {})}
            revealLine={surface.kind === "file" ? (surface.revealLine ?? null) : null}
            revealRequestId={surface.kind === "file" ? surface.revealRequestId : 0}
            onOpenFile={files.onOpenFile}
            onAttachFile={files.onAttachFile}
            onPendingChange={files.onPendingChange}
            onNavigateFolder={(path, folderTrail, keepSource) =>
              useRightPanelStore
                .getState()
                .navigateFolder(threadRef, surface.id, path, folderTrail, keepSource)
            }
            folderTrail={surface.folderTrail}
            pendingProjectKey={props.pendingProjectKey}
            explorerHidden={surface.kind === "file" && surface.explorerHidden === true}
            onRevealExplorer={() =>
              useRightPanelStore.getState().revealFileExplorer(threadRef, surface.id)
            }
            selectedFilePending={surface.kind === "file" && files.pendingSurfaceIds.has(surface.id)}
            workspaceMutationId={props.workspaceMutationId}
          />
        </ExternalEditingContext>
      </Suspense>
    );
  }
  return <RightPanelSurfaceContent {...props} />;
}
