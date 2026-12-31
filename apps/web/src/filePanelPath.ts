import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import {
  parseFileUrlHref,
  resolvePathLinkTarget,
  splitFilePathPosition,
} from "@t3tools/shared/fileLinks";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import { resolveWorkspaceFilePath, workspaceRelativeFilePath } from "@t3tools/shared/path";

/**
 * Mesura: the path the file panel opens for a host file. A file inside the panel's root opens by
 * its relative path; any other file opens as a host file.
 */
function filePanelPath(absolutePath: string, workspaceRoot: string): string {
  const relativePath = workspaceRelativeFilePath(absolutePath, workspaceRoot);
  return relativePath === null ? absolutePath : projectPanelPath(relativePath);
}

/** Where a terminal runs, and the root its thread's file panel opens paths relative to. */
export interface TerminalPathLocation {
  readonly cwd: string;
  readonly worktreePath?: string | null | undefined;
  /** The thread's file panel root; a terminal can run in a subfolder of it. */
  readonly fileWorkspaceRoot?: string | undefined;
}

/**
 * A terminal link, a path or a local `file://` URI, resolves against the terminal's cwd. Null
 * when `~` cannot resolve.
 */
export function terminalPathPanelTarget(
  linkTarget: string,
  location: TerminalPathLocation,
): { readonly path: string; readonly line: number | undefined } | null {
  const fileUrl = /^file:\/\//iu.test(linkTarget) ? parseFileUrlHref(linkTarget) : null;
  const { path, line } = fileUrl
    ? splitFilePathPosition(safeDecodeURIComponent(fileUrl.path), fileUrl.hash)
    : splitFilePathPosition(resolvePathLinkTarget(linkTarget, location.cwd));
  if (path.startsWith("~")) return null;
  const workspaceRoot = location.fileWorkspaceRoot ?? location.worktreePath ?? location.cwd;
  return { path: filePanelPath(path, workspaceRoot), line };
}

/** A changed file's path is relative to its repository, which can hold the project in a subfolder. */
export function changedFilePanelPath(
  repositoryRelativePath: string,
  repositoryRoot: string,
  workspaceRoot: string,
): string {
  return filePanelPath(
    resolveWorkspaceFilePath(repositoryRelativePath, repositoryRoot),
    workspaceRoot,
  );
}
