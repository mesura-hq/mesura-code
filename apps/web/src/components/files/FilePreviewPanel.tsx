import { joinPath } from "@symmetria/fm-core/pane";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { projectEntryPath, projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import { type FileTabMode, useRightPanelStore } from "~/rightPanelStore";
import { DownloadIcon, CopyIcon, CheckIcon, Code2Icon, EyeIcon, Table2Icon } from "lucide-react";
import { msg, T, useGT, useMessages, Var, plural, part } from "gt-react";
import { type MessageResolver } from "~/i18n/messages";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { namedClipboardTarget, useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { Spinner } from "~/components/ui/spinner";
import { useFileSurfacePending } from "./fileSurfacePendingStore";
import type { AssetResource } from "@t3tools/contracts/assets";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { filePreviewDelimiter } from "@t3tools/shared/delimitedPreview";
import { Button } from "~/components/ui/button";
import { requestConfirmDialog } from "~/confirmDialog";
import { AuthTerminalOperateScope, AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspaceFontPreviewPath,
  isWorkspaceVideoPreviewPath,
  officePreviewKind,
  binaryPreviewKind,
} from "@t3tools/shared/filePreview";
import * as Atom from "effect/reactivity/Atom";
import { VirtualizedFile } from "@pierre/diffs";
import { type FileOptions } from "@pierre/diffs/react";
import { useFilesystemReadAccess } from "~/state/filesystem";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { mediaFileReference } from "@t3tools/client-runtime/media-reference";
import { FolderTree, Globe2, WrapTextIcon } from "lucide-react";
import * as Schema from "effect/Schema";
import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";

import { isBrowserPreviewFile, openFileInPreview } from "~/browser/openFileInPreview";
import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useOpenAssetUrlState } from "~/assets/openAssetUrl";
import { clientHostEnvironmentAtom } from "~/state/clientHostEnvironment";
import { MediaVideoPlayer } from "~/components/media/MediaVideoPlayer";
import { MediaActions, type MediaActionSource } from "~/components/media/MediaActions";
import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { previewFocusTargetRef } from "~/lib/panelSurfaceFocus";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import type { ChatFileAttachment } from "~/types";
import { isHostPath } from "@t3tools/shared/path";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { ScrollArea } from "~/components/ui/scroll-area";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { buildFileReviewComment } from "~/reviewCommentContext";
import { assetEnvironment } from "~/state/assets";
import { useFileDownload } from "./useFileDownload";
import { usePreviewAvailable } from "~/browser/previewRuntime";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import { useFileTreeStore } from "./mesuraTree/fileTreeStore";
import { MesuraFileTree } from "./mesuraTree/MesuraFileTree";
import type { AttachPreviewFile } from "../media/mediaContent";
import { AttachmentFilePreview } from "./AttachmentFilePreview";
import { AudioPreview, browserCanPlayAudio } from "./AudioPreview";
import { BrowserDocumentFrame, isPdfPreviewFile } from "./BrowserDocumentFrame";
import { DelimitedTablePreview } from "./DelimitedTablePreview";
import { PreviewImage } from "./PreviewImage";
import { FileExplorerPane } from "./FileExplorerPane";
import { FileBreadcrumbs } from "./FileBreadcrumbs";
import { breadcrumbPathOf, retainedBreadcrumbTrail, trailChildOf } from "./filePath";
import { ChunkedMarkdown } from "./ChunkedMarkdown";
import { createPositionMemory, PreviewPositionKey, previewPositionKey } from "./previewPosition";
import { splitMarkdown } from "@t3tools/shared/markdownChunks";
import { nextFileCommentId } from "./fileCommentAnnotations";
import {
  FILE_LINK_REVEAL_ATTRIBUTE,
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
} from "./fileSurfaceChrome";
import SourceFilePreview, { type ReadOnlySourceQuoteSelection } from "./ReadOnlySourcePreview";
import { projectFileCacheKey } from "./fileContentRevision";
import LargeFilePreview from "./LargeFilePreview";
import { FULL_TEXT_MAX_BYTES } from "./largeTextProtocol";
import { resolveCenteredFileLineScrollTop } from "./fileLineReveal";
import { useProjectEditorModels } from "./monaco/useProjectEditorModels";
import { useExternalFileEdit } from "./useExternalFileEdit";
import { useProjectFileWatch } from "./useProjectFileWatch";
import { MonacoFileSurface } from "./monaco/MonacoFileSurface";
import {
  filePreviewReadErrorMessage,
  isMarkdownPreviewFile,
  RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY,
  RENDER_MARKDOWN_STORAGE_KEY,
  resolveFilePreviewPath,
  shouldShowFileExplorer,
  workspaceAssetResource,
} from "./filePreviewMode";
import {
  changeFileSaveSession,
  discardExternalDraft,
  dropFileDraft,
  saveOverChangedFile,
  useFileSaveSession,
  type FilePendingListener,
  type FileSaveTarget,
} from "./fileSaveSessions";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  getOptimisticProjectFileQueryData,
  getProjectFileQueryAtom,
  setProjectFileQueryData,
  useProjectFileQuery,
} from "./projectFilesQueryState";

const NO_FILE_REVISION_ATOM = Atom.make(null);

interface FilePreviewPanelProps {
  environmentId: EnvironmentId;
  cwd: string;
  projectName: string;
  projectId?: ProjectId | undefined;
  relativePath: string | null;
  attachment?: ChatFileAttachment;
  /**
   * Workspace documents whose previews stay mounted while the panel shows another file, in a
   * stable order. The right panel keeps the Office documents of its recent tabs this way.
   */
  keptDocumentPaths?: ReadonlyArray<string> | undefined;
  onAttachFile?: AttachPreviewFile | undefined;
  threadRef: ScopedThreadRef;
  /** Shown over the chat to read one file: Markdown opens rendered and the explorer closed. */
  dialog?: boolean;
  composerDraftTarget: ScopedThreadRef | DraftId;
  revealLine: number | null;
  revealRequestId: number;
  onOpenFile: (relativePath: string, tabMode?: FileTabMode) => void;
  onNavigateFolder: (relativePath: string, folderTrail: string, keepSource: boolean) => void;
  /** Retained descendant breadcrumb path after navigating up; see navigateFolder. */
  folderTrail: string | undefined;
  onPendingChange: (relativePath: string, pending: boolean) => void;
  /** Mesura: the project the pending-save flags are kept under; see `fileSurfacePendingStore`. */
  pendingProjectKey?: string | null;
  selectedFilePending?: boolean;
  workspaceMutationId: string | null;
  /** Fork addition: this tab hides the explorer whatever the shared preference says. */
  explorerHidden?: boolean;
  onRevealExplorer?: () => void;
}

const MermaidFilePreview = lazy(() =>
  import("./MermaidFilePreview").then((module) => ({ default: module.MermaidFilePreview })),
);

const RENDER_BROWSER_FILE_STORAGE_KEY = "t3code.renderBrowserFile";
const RENDER_TABLE_STORAGE_KEY = "t3code.renderTable";
type FilePostRender = NonNullable<FileOptions<unknown, undefined>["onPostRender"]>;

function WorkspaceImagePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly alt: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
}) {
  const isLocalFile = useAtomValue(clientHostEnvironmentAtom(props.environmentId));
  const reference = mediaFileReference(props.absolutePath, props.workspaceRoot);
  const media = workspaceAssetResource({
    kind: "media-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  // A missing workspace image must not fall back to the same path on the client.
  const resource =
    media._tag === "media-file" && reference.relativePath !== undefined
      ? { ...media, hostOnly: true as const }
      : media;
  const assetRevision = withRefreshRevision(props.workspaceMutationId, props.refreshRevision);
  const { assetUrl } = useOpenAssetUrlState(props.environmentId, resource, assetRevision);
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  // An explicit refresh must retry a failed image even when the file hasn't changed.
  const revision = withRefreshRevision(
    fileRevision ?? props.workspaceMutationId,
    props.refreshRevision,
  );
  const revisionSuffix =
    revision === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;
  const imageUrl = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;
  const actionsSource: MediaActionSource = {
    kind: "image",
    name: props.alt,
    src: imageUrl,
    reference,
    asset: { environmentId: props.environmentId, resource },
  };

  if (assetUrl._tag === "Failure") {
    return (
      <MediaActions source={actionsSource}>
        <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs leading-relaxed text-destructive">
          <T>Unable to load workspace image.</T>
        </div>
      </MediaActions>
    );
  }

  return assetUrl._tag === "Success" && imageUrl !== null ? (
    // The entry sits outside MediaActions: its trigger takes tabIndex 0, and a focusable
    // entry takes focus itself instead of the image's scroll region.
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-pane-entry="2"
      ref={previewFocusTargetRef}
    >
      <MediaActions source={actionsSource}>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <PreviewImage isLocalFile={isLocalFile} key={imageUrl} src={imageUrl} name={props.alt} />
        </div>
      </MediaActions>
    </div>
  ) : (
    <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
      <Spinner size="lg" />
    </div>
  );
}

interface HtmlPreviewFrame {
  readonly revision: string | null;
  readonly url: string;
  /** The reconnect it was loaded after: a frame does not tell a cut or failed page from a whole one. */
  readonly reconnects: number;
  /** When the loaded page's grant is about to expire and a fresh URL has to replace it. */
  readonly renewAt: number;
}

const HTML_PREVIEW_RENEW_BEFORE_EXPIRY_MS = 2 * 60_000;
// Grants last an hour. A client clock far from the server's would otherwise renew at once, forever.
const HTML_PREVIEW_MIN_GRANT_HOLD_MS = 3 * 60_000;
const HTML_PREVIEW_MAX_GRANT_HOLD_MS = 60 * 60_000;

const htmlPreviewFrame = (
  minted: {
    readonly revision: string | null;
    readonly url: string;
    readonly reconnects: number;
    readonly expiresAt: number;
  },
  now: number,
): HtmlPreviewFrame => ({
  revision: minted.revision,
  url: minted.url,
  reconnects: minted.reconnects,
  renewAt: Math.min(
    Math.max(
      minted.expiresAt - HTML_PREVIEW_RENEW_BEFORE_EXPIRY_MS,
      now + HTML_PREVIEW_MIN_GRANT_HOLD_MS,
    ),
    now + HTML_PREVIEW_MAX_GRANT_HOLD_MS,
  ),
});

function withRefreshRevision(
  workspaceMutationId: string | null,
  refreshRevision: number,
): string | null {
  if (refreshRevision === 0) return workspaceMutationId;
  return workspaceMutationId === null
    ? `refresh:${refreshRevision}`
    : `${workspaceMutationId}:refresh:${refreshRevision}`;
}

export function WorkspaceBrowserPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly title: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision?: number;
}) {
  const messages = useMessages();
  const isLocalFile = useAtomValue(clientHostEnvironmentAtom(props.environmentId));
  const pdf = isPdfPreviewFile(props.absolutePath);
  const resource = workspaceAssetResource({
    kind: pdf ? "media-file" : "workspace-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  const assetRevision = withRefreshRevision(props.workspaceMutationId, props.refreshRevision ?? 0);
  // Each workspace mutation or manual refresh re-mints the URL: a file outside the workspace is
  // signed by its inode, which an atomic replace changes.
  const { assetUrl, reconnects } = useOpenAssetUrlState(
    props.environmentId,
    resource,
    assetRevision,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  // Servers that report the file's revision let an unchanged page stay loaded; older ones only
  // offer the workspace mutation, which changes after every command.
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  const latestRevision = fileRevision ?? assetRevision;
  // The HTML frame keeps the URL it loaded, so it moves only once a re-minted URL has arrived.
  const [frame, setFrame] = useState<HtmlPreviewFrame | null>(null);
  const [endingGrant, setEndingGrant] = useState<string | null>(null);
  const grantEnding = frame !== null && endingGrant === frame.url;
  if (
    !pdf &&
    assetUrl._tag === "Success" &&
    (frame === null ||
      (!assetUrl.waiting &&
        (frame.revision !== latestRevision ||
          frame.reconnects !== reconnects ||
          (grantEnding && frame.url !== assetUrl.url))))
  ) {
    const { url, expiresAt } = assetUrl;
    setFrame(() =>
      htmlPreviewFrame({ revision: latestRevision, url, reconnects, expiresAt }, Date.now()),
    );
  }
  const renewGrant = useEffectEvent((url: string) => {
    setEndingGrant(url);
    // A command may have minted the next URL already; otherwise ask for it.
    if (assetUrl._tag === "Success" && assetUrl.url === url) {
      void refreshAssetUrl().catch(() => undefined);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mints a fresh URL shortly before the loaded page's grant expires
  useEffect(() => {
    if (frame === null) return;
    const timer = setTimeout(() => renewGrant(frame.url), frame.renewAt - Date.now());
    return () => clearTimeout(timer);
  }, [frame]);
  const revision = pdf ? latestRevision : (frame?.revision ?? latestRevision);
  const url =
    assetUrl._tag !== "Success" ? null : pdf ? assetUrl.url : (frame?.url ?? assetUrl.url);
  const revisionSuffix =
    revision === null
      ? ""
      : `${url?.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;

  if (assetUrl._tag === "Failure") {
    return (
      <FileSurfaceFailure
        message={messages(msg("This file is unavailable."))}
        onRetry={() => void refreshAssetUrl().catch(() => undefined)}
      />
    );
  }
  if (
    assetUrl._tag !== "Success" ||
    (pdf && assetUrl.fileRevision === undefined && assetUrl.waiting)
  ) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
        <Spinner size="lg" />
      </div>
    );
  }
  const documentId = `${props.environmentId}:${resource._tag}:${props.threadRef.threadId}:${props.absolutePath}`;
  return (
    <BrowserDocumentFrame
      src={`${url}${revisionSuffix}`}
      documentKey={`${documentId}:${revision}${pdf ? "" : `:${frame?.renewAt}:${frame?.reconnects}`}`}
      documentId={documentId}
      reconnects={reconnects}
      title={props.title}
      pdf={pdf}
      isLocalFile={isLocalFile}
      threadRef={props.threadRef}
      pdfActions={
        <WorkspacePdfSaveAction
          environmentId={props.environmentId}
          resource={resource}
          name={props.title}
        />
      }
    />
  );
}

function WorkspacePdfSaveAction(props: {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
  readonly name: string;
}) {
  const m = useMessages();
  const gt = useGT();
  const [saving, setSaving] = useState(false);
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, props.resource);
  return (
    <FileSurfaceAction
      label={saving ? gt`Preparing file…` : gt`Save file`}
      disabled={saving}
      onPress={() => {
        setSaving(true);
        void (async () => {
          const url = await refreshAssetUrl();
          if (!url) throw new Error(gt`Reconnect to the environment and try again.`);
          const response = await fetch(url);
          if (!response.ok) throw new Error(gt`The file could not be loaded. Try again.`);
          // Blob downloads keep desktop's custom app scheme from navigating to an external browser.
          const downloadUrl = URL.createObjectURL(await response.blob());
          setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
          const anchor = document.createElement("a");
          anchor.href = downloadUrl;
          anchor.download = props.name.split(/[\\/]/).at(-1) || props.name;
          anchor.click();
        })()
          .catch((cause: unknown) =>
            toastManager.add({
              type: "error",
              title: gt`Could not save file`,
              description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
            }),
          )
          .finally(() => setSaving(false));
      }}
    >
      <DownloadIcon className="size-3.5" />
    </FileSurfaceAction>
  );
}

function WorkspaceVideoPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly name: string;
  readonly workspaceMutationId: string | null;
}) {
  const resource = workspaceAssetResource({
    kind: "media-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  // Each workspace mutation re-mints the URL, so an edited file loads its new bytes.
  const { assetUrl } = useOpenAssetUrlState(
    props.environmentId,
    resource,
    props.workspaceMutationId ?? undefined,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  // Servers that report the file's revision let an unchanged file stay loaded; older ones
  // only offer the workspace mutation, which changes after every command. The revision also
  // goes in the URL, since two mints in the same millisecond sign identical URLs.
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  const revision = fileRevision ?? props.workspaceMutationId;
  const revisionSuffix =
    revision === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;
  const latestUrl = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
      <MediaVideoPlayer
        src={latestUrl}
        sourceFailed={assetUrl._tag === "Failure"}
        label={props.name}
        revision={revision}
        preload="metadata"
        className="flex h-full min-h-0 w-full max-w-5xl items-center justify-center"
        videoClassName="aspect-auto max-h-full w-auto max-w-full"
        onRetry={refreshAssetUrl}
        actionsSource={{
          kind: "video",
          name: props.name,
          src: latestUrl,
          reference: mediaFileReference(props.absolutePath, props.workspaceRoot),
          asset: { environmentId: props.environmentId, resource },
        }}
      />
    </div>
  );
}

function WorkspaceAudioPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly name: string;
  readonly workspaceMutationId: string | null;
}) {
  const gt = useGT();
  const resource = workspaceAssetResource({
    kind: "media-file",
    threadRef: props.threadRef,
    draft: props.draft,
    workspaceRoot: props.workspaceRoot,
    absolutePath: props.absolutePath,
  });
  const { assetUrl } = useOpenAssetUrlState(
    props.environmentId,
    resource,
    props.workspaceMutationId ?? undefined,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const fileRevision = assetUrl._tag === "Success" ? assetUrl.fileRevision : undefined;
  const revision = fileRevision ?? props.workspaceMutationId;
  const revisionSuffix =
    revision === null
      ? ""
      : `${assetUrl._tag === "Success" && assetUrl.url.includes("?") ? "&" : "?"}${fileRevision !== undefined ? "file" : "workspace"}-revision=${encodeURIComponent(revision)}`;
  const url = assetUrl._tag === "Success" ? `${assetUrl.url}${revisionSuffix}` : null;
  if (assetUrl._tag === "Failure" || (url !== null && failedUrl === url)) {
    return (
      <FileSurfaceFailure
        message={gt`Unable to load audio.`}
        onRetry={() => {
          setFailedUrl(null);
          void refreshAssetUrl().catch(() => undefined);
        }}
      />
    );
  }
  if (url === null) return <FileSurfaceLoading />;
  return (
    <AudioPreview
      src={url}
      name={props.name}
      revision={revision}
      onError={() => setFailedUrl(url)}
    />
  );
}

function WorkspaceDocumentPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly draft: boolean;
  readonly document: boolean;
  readonly sourceOnly: boolean;
  readonly absolutePath: string;
  readonly workspaceRoot: string;
  readonly name: string;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
  readonly actionsTarget: HTMLElement | null | undefined;
}) {
  const resource =
    props.draft && props.document
      ? {
          _tag: "draft-workspace-file" as const,
          cwd: props.workspaceRoot,
          path: props.absolutePath,
        }
      : {
          _tag: "media-file" as const,
          threadId: props.threadRef.threadId,
          path: props.absolutePath,
          ...(props.document ? {} : { disposition: "attachment" as const }),
        };
  const gt = useGT();
  // Drafts keep reloading on every workspace mutation, as before.
  const revisioned = resource._tag === "media-file";
  const { assetUrl } = useOpenAssetUrlState(
    props.environmentId,
    revisioned ? resource : null,
    props.workspaceMutationId ?? undefined,
  );
  const resolved =
    assetUrl._tag === "Success" ? (assetUrl.fileRevision ?? props.workspaceMutationId) : undefined;
  // A reconnect reports Loading and keeps the last revision, so the open file stays loaded;
  // a failure (say the file was deleted) remounts so the preview shows its error.
  const [shown, setShown] = useState(resolved);
  if (resolved !== undefined && resolved !== shown) setShown(resolved);
  const revision = !revisioned
    ? props.workspaceMutationId
    : assetUrl._tag === "Failure"
      ? `failure:${props.workspaceMutationId}`
      : (resolved ?? shown);
  // Waiting on the first revision keeps the preview from mounting twice when it opens.
  if (revisioned && revision === undefined && assetUrl._tag === "Loading") {
    return <FileSurfaceLoading />;
  }
  return (
    <AttachmentFilePreview
      key={`${revision}:${props.refreshRevision}`}
      name={props.name}
      mimeType="application/octet-stream"
      sizeBytes={0}
      asset={{ environmentId: props.environmentId, resource }}
      origin={gt({ context: "label for a file opened from the workspace" })`File`}
      sourceOnly={props.sourceOnly}
      actionsTarget={props.actionsTarget}
    />
  );
}

/**
 * A document preview that stays mounted, at the size it had, while the panel shows another
 * file. Hidden, it keeps the revision it last showed, so it reloads only once it is read again.
 */
function KeptWorkspaceDocument(props: {
  readonly shown: boolean;
  readonly workspaceMutationId: string | null;
  readonly refreshRevision: number;
  readonly children: (revision: {
    readonly workspaceMutationId: string | null;
    readonly refreshRevision: number;
  }) => ReactNode;
}) {
  const live = {
    workspaceMutationId: props.workspaceMutationId,
    refreshRevision: props.refreshRevision,
  };
  const [latest, setLatest] = useState(live);
  if (
    props.shown &&
    (latest.workspaceMutationId !== live.workspaceMutationId ||
      latest.refreshRevision !== live.refreshRevision)
  ) {
    setLatest(live);
  }
  return (
    <div
      inert={!props.shown}
      className={
        props.shown
          ? "contents"
          : "pointer-events-none invisible absolute inset-0 flex flex-col overflow-hidden"
      }
    >
      {props.children(props.shown ? live : latest)}
    </div>
  );
}

/** Clamps to the file's last line; null while a file still loading has not reached the line. */
function resolveRevealLine(contents: string | undefined, line: number | null, complete = true) {
  if (line === null || contents === undefined) return null;
  // A loading file's trailing line break ends its last line; the next one has not arrived.
  const trim = complete ? 0 : contents.endsWith("\r\n") ? 2 : /[\r\n]$/.test(contents) ? 1 : 0;
  const end = contents.length - trim;
  let lineCount = 1;
  for (let index = 0; index < end && lineCount < line; index += 1) {
    const character = contents.charCodeAt(index);
    if (character === 10) {
      lineCount += 1;
    } else if (character === 13) {
      lineCount += 1;
      if (contents.charCodeAt(index + 1) === 10) index += 1;
    }
  }
  return lineCount >= line ? Math.max(1, line) : complete ? lineCount : null;
}

function updateFileLinkReveal(fileContainer: HTMLElement, line: number | null): void {
  const root = fileContainer.shadowRoot ?? fileContainer;
  for (const element of root.querySelectorAll<HTMLElement>(`[${FILE_LINK_REVEAL_ATTRIBUTE}]`)) {
    element.removeAttribute(FILE_LINK_REVEAL_ATTRIBUTE);
  }
  if (line === null) return;

  root
    .querySelector<HTMLElement>(`[data-line="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
  root
    .querySelector<HTMLElement>(`[data-column-number="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
}

const REVEAL_MAX_ATTEMPTS = 30;
/** Hold the reveal target against late focus/restoration scroll resets. */
const REVEAL_GUARD_FRAMES = 20;
const REVEAL_GUARD_TOLERANCE_PX = 2;

interface FileRevealState {
  frameId: number | null;
  cancelGuard: (() => void) | null;
  handledRequestId: number | null;
  latestRequestId: number | null;
  /** The path's code view offset when it last unmounted, restored when it is shown again. */
  scrollTop: number;
  scrollContainer: HTMLElement | null;
  restoreFrameId: number | null;
  /** Where CodeView settled on the revealed line, while the view is still there. */
  revealedScrollTop: number | null;
}

const codeScrollPositions = createPositionMemory<number>();

function useFileLineReveal(
  relativePath: string | null,
  positionKey: string | null,
  revealLine: number | null,
  revealRequestId: number,
): (scroller: "virtualizer" | "codeView", complete?: boolean) => FilePostRender {
  const [revealStatesByPath] = useState(() => new Map<string, FileRevealState>());

  return (scroller, complete) => (fileContainer, instance, phase) => {
    if (relativePath === null) return;

    const stateKey = positionKey ?? relativePath;
    const existingState = revealStatesByPath.get(stateKey);
    const state: FileRevealState = existingState ?? {
      frameId: null,
      cancelGuard: null,
      handledRequestId: null,
      latestRequestId: null,
      scrollTop: codeScrollPositions.get(positionKey) ?? 0,
      scrollContainer: null,
      restoreFrameId: null,
      revealedScrollTop: null,
    };
    if (!existingState) revealStatesByPath.set(stateKey, state);

    const cancelPendingReveal = () => {
      if (state.frameId !== null) {
        cancelAnimationFrame(state.frameId);
        state.frameId = null;
      }
      state.cancelGuard?.();
      if (state.restoreFrameId !== null) {
        cancelAnimationFrame(state.restoreFrameId);
        state.restoreFrameId = null;
      }
    };

    const scrollContainer = fileContainer.closest<HTMLElement>(".file-preview-virtualizer");

    if (phase === "unmount") {
      // A view torn down before its restore ran never showed the saved offset, so keep it.
      const restorePending = state.restoreFrameId !== null;
      cancelPendingReveal();
      if (scrollContainer && !restorePending) state.scrollTop = scrollContainer.scrollTop;
      codeScrollPositions.set(positionKey, state.scrollTop);
      // A rebuilt CodeView estimates its line heights again, so a saved offset no longer points at
      // the line. Starting the worker pool rebuilds the viewer right after its first render.
      if (state.revealedScrollTop !== null && state.revealedScrollTop === state.scrollTop) {
        state.handledRequestId = null;
      }
      state.revealedScrollTop = null;
      state.scrollContainer = null;
      return;
    }

    const contents = instance.file?.contents;
    const targetLine = resolveRevealLine(contents, revealLine, complete);
    updateFileLinkReveal(fileContainer, targetLine);

    if (!(instance instanceof VirtualizedFile)) return;

    if (state.latestRequestId !== revealRequestId) {
      cancelPendingReveal();
      state.latestRequestId = revealRequestId;
      state.handledRequestId = null;
    }

    if (scrollContainer && state.scrollContainer !== scrollContainer) {
      state.scrollContainer = scrollContainer;
      const savedScrollTop = state.scrollTop;
      // A pending line reveal owns the scroll position.
      if (
        savedScrollTop > 0 &&
        (revealLine === null || state.handledRequestId === revealRequestId)
      ) {
        const restoreScroll = (attempt: number) => {
          state.restoreFrameId = requestAnimationFrame(() => {
            state.restoreFrameId = null;
            if (!scrollContainer.isConnected || scrollContainer.scrollTop !== 0) return;
            // Wait for the virtualizer to size the file so the offset is not clamped.
            const fits =
              scrollContainer.scrollHeight - scrollContainer.clientHeight >= savedScrollTop;
            if (fits || attempt >= REVEAL_MAX_ATTEMPTS) {
              scrollContainer.scrollTop = savedScrollTop;
              return;
            }
            restoreScroll(attempt + 1);
          });
        };
        restoreScroll(0);
      }
    }

    if (revealLine === null) {
      fileContainer.style.minHeight = "";
      return;
    }

    if (!scrollContainer) return;
    // CodeView's file element is the mounted window of rows, which the viewer sizes and places.
    if (scroller === "virtualizer") {
      fileContainer.style.minHeight = `${Math.ceil(
        Math.max(instance.height, scrollContainer.clientHeight),
      )}px`;
    }

    if (state.handledRequestId === revealRequestId || state.frameId !== null) {
      return;
    }
    if (targetLine === null && contents !== undefined && complete === false) return;

    const resolveScrollTarget = (line: number): number | null => {
      const linePosition = instance.getLinePosition(line);
      if (!linePosition) return null;

      const scrollContainerRect = scrollContainer.getBoundingClientRect();
      const fileTop =
        scrollContainer.scrollTop +
        fileContainer.getBoundingClientRect().top -
        scrollContainerRect.top;
      const root = fileContainer.shadowRoot ?? fileContainer;
      const renderedLineElement = root.querySelector<HTMLElement>(`[data-line="${line}"]`);
      const renderedLineRect = renderedLineElement?.getBoundingClientRect();

      return resolveCenteredFileLineScrollTop({
        scrollTop: scrollContainer.scrollTop,
        scrollHeight: scrollContainer.scrollHeight,
        viewportTop: scrollContainerRect.top,
        viewportHeight: scrollContainer.clientHeight,
        fileTop,
        estimatedLine: linePosition,
        ...(renderedLineRect && renderedLineRect.height > 0
          ? {
              renderedLine: {
                top: renderedLineRect.top,
                height: renderedLineRect.height,
              },
            }
          : {}),
      });
    };

    const guardScrollTarget = (line: number) => {
      let framesLeft = REVEAL_GUARD_FRAMES;
      let guardFrameId: number | null = null;
      const view = scrollContainer.ownerDocument.defaultView ?? window;
      const cancelGuard = () => {
        if (guardFrameId !== null) {
          cancelAnimationFrame(guardFrameId);
          guardFrameId = null;
        }
        scrollContainer.removeEventListener("wheel", cancelGuard);
        scrollContainer.removeEventListener("touchstart", cancelGuard);
        scrollContainer.removeEventListener("pointerdown", cancelGuard, true);
        view.removeEventListener("keydown", cancelGuard, true);
        if (state.cancelGuard === cancelGuard) state.cancelGuard = null;
      };
      scrollContainer.addEventListener("wheel", cancelGuard, { passive: true });
      scrollContainer.addEventListener("touchstart", cancelGuard, { passive: true });
      // Capture gutter pointer events before Pierre stops propagation so comments can cancel the reveal
      // guard.
      scrollContainer.addEventListener("pointerdown", cancelGuard, {
        passive: true,
        capture: true,
      });
      view.addEventListener("keydown", cancelGuard, true);
      const holdTarget = () => {
        guardFrameId = null;
        framesLeft -= 1;
        if (framesLeft <= 0 || !scrollContainer.isConnected) {
          cancelGuard();
          return;
        }
        // CodeView's file element holds only its mounted rows, so only a mounted row places the line.
        const targetTop =
          scroller === "codeView" &&
          !(fileContainer.shadowRoot ?? fileContainer).querySelector(`[data-line="${line}"]`)
            ? null
            : resolveScrollTarget(line);
        if (
          targetTop !== null &&
          Math.abs(scrollContainer.scrollTop - targetTop) > REVEAL_GUARD_TOLERANCE_PX
        ) {
          scrollContainer.scrollTop = targetTop;
        }
        if (scroller === "codeView") state.revealedScrollTop = scrollContainer.scrollTop;
        guardFrameId = requestAnimationFrame(holdTarget);
      };
      guardFrameId = requestAnimationFrame(holdTarget);
      state.cancelGuard = cancelGuard;
    };

    const scheduleReveal = (attempt: number) => {
      state.frameId = requestAnimationFrame(() => {
        state.frameId = null;
        if (state.latestRequestId !== revealRequestId || !fileContainer.isConnected) {
          return;
        }

        // Wait for contents and metrics; missing data would clamp fresh-mount reveals to line 1 and mark them
        // handled.
        const currentContents = instance.file?.contents;
        const line = resolveRevealLine(currentContents, revealLine, complete);
        if (line === null && currentContents !== undefined && complete === false) return;
        const targetTop = line === null ? null : resolveScrollTarget(line);
        if (line === null || targetTop === null) {
          if (attempt < REVEAL_MAX_ATTEMPTS) scheduleReveal(attempt + 1);
          return;
        }
        updateFileLinkReveal(fileContainer, line);

        state.handledRequestId = revealRequestId;
        if (scroller === "codeView") {
          // That window's geometry cannot place the line, so the viewer scrolls to it.
          // It centers its estimate of the line, and rows it mounts on arrival can still move it.
          instance.scrollToLine(line, "center", (result) => {
            if (result !== "settled") return;
            state.revealedScrollTop = scrollContainer.scrollTop;
            guardScrollTarget(line);
          });
          return;
        }
        scrollContainer.scrollTop = targetTop;
        guardScrollTarget(line);
      });
    };

    scheduleReveal(0);
  };
}

function RenderedMarkdownSurface({
  environmentId,
  cwd,
  relativePath,
  contents,
  threadRef,
  workspaceMutationId,
  readOnly,
  onPendingChange,
}: FileSaveTarget & {
  onPendingChange: FilePendingListener;
  contents: string;
  threadRef: ScopedThreadRef;
  readOnly: boolean;
  workspaceMutationId: string | null;
}) {
  const saveTarget = { environmentId, cwd, relativePath };
  useFileSaveSession(saveTarget, onPendingChange, !readOnly);
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const onTaskListChange = readOnly
    ? undefined
    : ({ markerOffset, checked }: { readonly markerOffset: number; readonly checked: boolean }) => {
        const currentContents =
          getOptimisticProjectFileQueryData(environmentId, cwd, relativePath)?.contents ?? contents;
        const nextContents = setMarkdownTaskChecked(currentContents, markerOffset, checked);
        if (nextContents === currentContents) return;
        setProjectFileQueryData(environmentId, cwd, relativePath, nextContents, currentContents);
        changeFileSaveSession(saveTarget, nextContents);
      };

  return (
    // Mesura: the pane entry wraps the list, so keyboard focus into the panel lands in its scroll region.
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      data-pane-entry="2"
      ref={previewFocusTargetRef}
    >
      <ChunkedMarkdown
        {...splitMarkdown(contents, undefined, { math, mathHtmlBlocks: true })}
        cwd={cwd}
        relativePath={relativePath}
        threadRef={threadRef}
        workspaceMutationId={workspaceMutationId}
        onTaskListChange={onTaskListChange}
      />
    </div>
  );
}

function renderedToggleLabel(
  mode: "markdown" | "mermaid" | "html" | "table",
  rendered: boolean,
  resolve: MessageResolver,
): string {
  if (mode === "mermaid")
    return rendered ? resolve(msg("Show Mermaid source")) : resolve(msg("Show rendered diagram"));
  if (mode === "markdown")
    return rendered ? resolve(msg("Show markdown source")) : resolve(msg("Show rendered markdown"));
  if (mode === "table") return rendered ? resolve(msg("Show source")) : resolve(msg("Show table"));
  return rendered ? resolve(msg("Show HTML source")) : resolve(msg("Show rendered page"));
}

export default function FilePreviewPanel(props: FilePreviewPanelProps) {
  const relativePath =
    props.attachment === undefined
      ? resolveFilePreviewPath(props.relativePath, props.cwd)
      : props.relativePath;
  const positionKey =
    props.attachment === undefined && relativePath !== null
      ? previewPositionKey(props.environmentId, props.threadRef.threadId, props.cwd, relativePath)
      : null;
  return (
    <PreviewPositionKey value={positionKey}>
      <FilePreviewPanelContent {...props} />
    </PreviewPositionKey>
  );
}

function FilePreviewPanelContent({
  environmentId,
  cwd,
  projectName,
  relativePath: requestedPath,
  attachment,
  keptDocumentPaths,
  onAttachFile,
  threadRef,
  dialog = false,
  composerDraftTarget,
  revealLine,
  revealRequestId,
  onOpenFile,
  onNavigateFolder,
  folderTrail,
  onPendingChange,
  pendingProjectKey = null,
  selectedFilePending: upstreamSelectedFilePending = false,
  workspaceMutationId,
  explorerHidden = false,
  onRevealExplorer,
}: FilePreviewPanelProps) {
  const handlePendingChange = useStableCallback((path: string, pending: boolean) => {
    if (pending) useRightPanelStore.getState().keepFile(threadRef, path);
    onPendingChange(path, pending);
  });
  const external = useExternalFileEdit(
    JSON.stringify([environmentId, threadRef.threadId, cwd, attachment?.id]),
    attachment === undefined ? resolveFilePreviewPath(requestedPath, cwd) : requestedPath,
  );
  const relativePath = external.path;
  const storedFilePending = useFileSurfacePending(
    pendingProjectKey,
    attachment === undefined && requestedPath !== null ? `file:${requestedPath}` : null,
  );
  const selectedFilePending = storedFilePending || upstreamSelectedFilePending;
  // A draft's composer target is its draft id; a thread the server knows is a ref.
  const draft = typeof composerDraftTarget === "string";
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const quoteReadOnlySelection = (filePath: string, selection: ReadOnlySourceQuoteSelection) => {
    addReviewComment(
      composerDraftTarget,
      buildFileReviewComment({
        id: nextFileCommentId(),
        filePath,
        startLine: selection.startLine,
        endLine: selection.endLine,
        text: "",
        contents: selection.contents,
      }),
    );
  };
  const gt = useGT();
  const sizeFormat = new Intl.NumberFormat(useFormattingLocale());
  const m = useMessages();
  const { resolvedTheme } = useTheme();
  const defaultWordWrap = useClientSettings((settings) => settings.wordWrap);
  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const wordWrap = wordWrapOverride ?? defaultWordWrap;
  const canOperatePreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const modalEditing = useClientSettings((settings) => settings.modalEditing);
  // The editor's models live in a registry outside React: the undo stack lives in the Monaco
  // model, and this panel unmounts on route changes (opening Settings, switching to a thread
  // in another project), which no component survives.
  const { models, retention } = useProjectEditorModels(environmentId, cwd);
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const previewAvailable = usePreviewAvailable(environmentId);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const isVideo = relativePath !== null && isWorkspaceVideoPreviewPath(relativePath);
  const isAudioPath =
    relativePath !== null && !isVideo && isWorkspaceAudioPreviewPath(relativePath);
  const isAudio = isAudioPath && browserCanPlayAudio({ name: relativePath });
  const isImage = relativePath !== null && !isVideo && isWorkspaceImagePreviewPath(relativePath);
  const isMedia = isImage || isVideo || isAudio;
  const isPdf = relativePath !== null && isPdfPreviewFile(relativePath);
  const isDocument =
    relativePath !== null &&
    ((isAudioPath && !isAudio) ||
      binaryPreviewKind({ name: relativePath }) !== null ||
      officePreviewKind({ name: relativePath }) !== null ||
      isWorkspaceFontPreviewPath(relativePath));
  const isHtml = relativePath !== null && !isPdf && isBrowserPreviewFile(relativePath);
  const isHostFile =
    attachment !== undefined || (relativePath !== null && isHostPath(relativePath));
  const fileAccess = useFilesystemReadAccess(environmentId, m);
  const { canReadFiles } = fileAccess;
  const canWriteFiles = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const file = useProjectFileQuery(
    environmentId,
    cwd,
    relativePath,
    attachment === undefined && relativePath !== null,
    m,
  );
  const [fileRefreshRevision, setFileRefreshRevision] = useState(0);
  const attemptedPath = file.readError?.resolvedPath ?? file.readError?.operationPath;
  // Folder links fail file reads; retain mutation refresh to detect conversion to files. Host folders own
  // roots; folderTrail keeps descendants.
  const breadcrumbPath =
    attachment !== undefined ? null : (relativePath ?? (folderTrail === undefined ? null : ""));
  // Reset crumbs when a host trail reaches the workspace root and no longer passes through the current path.
  const breadcrumbTrail =
    breadcrumbPath === null ? null : retainedBreadcrumbTrail(folderTrail, breadcrumbPath);
  // A trail implies a folder before reads settle, preventing file-preview flashes while navigating up.
  const isFolder =
    attachment === undefined &&
    (file.isNotFile || (folderTrail !== undefined && file.data === null && file.error === null));
  const hostFolderPath = isFolder && isHostFile ? relativePath : null;
  // Everything preview-related keys off previewPath; a folder has no preview.
  const previewPath = isFolder ? null : relativePath;
  const [documentActionsSlot, setDocumentActionsSlot] = useState<HTMLElement | null>(null);
  // The explorer's open state stays in the file tree store rather than in local
  // state here: the tree and the panel header both read it, and v0.0.42's local
  // copy would be a second one that drifts.
  const storedExplorerOpen = useFileTreeStore((state) => state.explorerOpen);
  const toggleStoredExplorer = useFileTreeStore((state) => state.toggleExplorer);
  // The dialog opens to read one file, so its explorer starts closed and leaves the preference alone.
  const [dialogExplorerOpen, setDialogExplorerOpen] = useState(false);
  const explorerOpen = dialog ? dialogExplorerOpen : storedExplorerOpen;
  const toggleExplorer = dialog
    ? () => setDialogExplorerOpen((open) => !open)
    : toggleStoredExplorer;
  const showExplorer =
    !explorerHidden &&
    shouldShowFileExplorer({
      relativePath: previewPath,
      explorerOpen,
      attachmentOpen: attachment !== undefined,
    });
  // Reading markdown rendered is a preference, not a property of one file. Keeping
  // it on the panel meant a thread switch dropped it and forced source back.
  const [renderMarkdownPreferred, setRenderMarkdownPreferred] = useLocalStorage(
    dialog ? RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY : RENDER_MARKDOWN_STORAGE_KEY,
    dialog,
    Schema.Boolean,
  );
  const [renderBrowserFilePreferred, setRenderBrowserFilePreferred] = useLocalStorage(
    RENDER_BROWSER_FILE_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  const [renderTablePreferred, setRenderTablePreferred] = useLocalStorage(
    RENDER_TABLE_STORAGE_KEY,
    true,
    Schema.Boolean,
  );
  // Reveal ids restart at one per file; pair with the path so dismissal cannot swallow another file's reveal.
  const [handledReveal, setHandledReveal] = useState<{ path: string; requestId: number } | null>(
    null,
  );
  /**
   * The file the editor shows, one read behind the selected one. Holding it keeps the editor
   * mounted while the next file is read, with the spinner drawn on top: a spinner *instead of*
   * the editor unmounts it and loses the undo stack, caret and scroll of the file being left.
   */
  const [editorFile, setEditorFile] = useState<{
    readonly relativePath: string;
    readonly contents: string;
  } | null>(null);
  const breadcrumbRef = useRef<HTMLDivElement>(null);
  const isMarkdown = previewPath ? isMarkdownPreviewFile(previewPath) : false;
  const isMermaid = previewPath !== null && /\.(mmd|mermaid)$/i.test(previewPath);
  const [renderMermaidPreferred, setRenderMermaidPreferred] = useLocalStorage(
    "t3code.renderMermaid",
    true,
    Schema.Boolean,
  );
  const tableDelimiter =
    previewPath && attachment === undefined ? filePreviewDelimiter({ name: previewPath }) : null;
  const revealHandled =
    revealLine === null ||
    (handledReveal?.path === relativePath && handledReveal.requestId === revealRequestId);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const externalText =
    isHostFile &&
    previewPath !== null &&
    attachment === undefined &&
    !isMedia &&
    !isDocument &&
    !isPdf &&
    file.data !== null &&
    !file.data.truncated;
  const canEditExternal =
    externalText &&
    canWriteFiles &&
    canReadFiles &&
    canOperateTerminal &&
    file.data?.externalRevision &&
    !file.data.readOnly &&
    file.data.relativePath === previewPath;
  if (external.editing && !canEditExternal) external.revoke();
  const editingExternal = Boolean(canEditExternal && external.editing);
  // Reading the registry imperatively here left the status cached after a failed save.
  const externalDraft = externalText && file.unsaved ? file.data : null;
  const markdownRenderable = isMarkdown && (file.data?.byteLength ?? 0) <= FULL_TEXT_MAX_BYTES;
  const renderMarkdown =
    markdownRenderable && renderMarkdownPreferred && revealHandled && !editingExternal;
  const renderMermaid = isMermaid && renderMermaidPreferred && revealHandled && !editingExternal;
  const renderBrowserFile =
    isPdf || (isHtml && renderBrowserFilePreferred && revealHandled && !editingExternal);
  const renderTable =
    tableDelimiter !== null && renderTablePreferred && revealHandled && !editingExternal;
  const renderedMode = isMermaid
    ? ("mermaid" as const)
    : isMarkdown
      ? ("markdown" as const)
      : tableDelimiter
        ? ("table" as const)
        : isHtml
          ? ("html" as const)
          : null;
  // Document and binary file previews render their own actions, including the rendered toggle.
  const rendersDocumentPreview =
    !isMedia && !renderBrowserFile && (isDocument || file.readError?.failure === "binary_file");
  const canToggleRendered =
    !editingExternal &&
    previewPath !== null &&
    attachment === undefined &&
    renderedMode !== null &&
    // HTML keeps it: it swaps in the browser preview, which the document preview cannot.
    (isHtml || !rendersDocumentPreview) &&
    (!isMarkdown || markdownRenderable);
  const showsRawText =
    previewPath !== null &&
    !isMedia &&
    file.data !== null &&
    !(isMarkdown && renderMarkdown) &&
    !renderMermaid &&
    !(tableDelimiter && renderTable) &&
    !renderBrowserFile &&
    !isDocument;
  const copyableContents =
    previewPath !== null &&
    !isMedia &&
    !isDocument &&
    !isPdf &&
    file.data &&
    !file.data.truncated &&
    file.data.contents.length > 0
      ? file.data.contents
      : null;
  const showsLargeText =
    previewPath !== null &&
    attachment === undefined &&
    !isMedia &&
    !renderBrowserFile &&
    !isDocument &&
    !renderMermaid &&
    file.data?.truncated === true;
  const copyLargeText = useRef<(() => Promise<string>) | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const { copyToClipboard, isCopied: hasCopied } = useCopyToClipboard<string>({
    target: namedClipboardTarget(previewPath ?? ""),
    onCopy: setCopiedPath,
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: gt`Could not copy file`,
        description: thrownErrorMessage(error, m) ?? error.message,
      }),
  });
  const isCopied = hasCopied && copiedPath === previewPath;
  const rendered = isMermaid
    ? renderMermaid
    : isMarkdown
      ? renderMarkdown
      : tableDelimiter
        ? renderTable
        : renderBrowserFile;
  const setRenderedPreferred = isMermaid
    ? setRenderMermaidPreferred
    : isMarkdown
      ? setRenderMarkdownPreferred
      : tableDelimiter
        ? setRenderTablePreferred
        : setRenderBrowserFilePreferred;

  // What the editor may show: a read workspace text file. Media, documents, a
  // rendered view and an over-sized file draw something else, and release it.
  // Mesura: folders and connections without write access never reach it either.
  const editorEligible =
    relativePath !== null &&
    !isFolder &&
    canWriteFiles &&
    !isMedia &&
    !isDocument &&
    (!isHostFile || editingExternal) &&
    !renderMarkdown &&
    !renderMermaid &&
    !renderBrowserFile;
  // A read-only file (a link out of the workspace root) refuses writes, so it never reaches the editor.
  const loadedContents =
    editorEligible && file.data !== null && !file.data.truncated && file.data.readOnly !== true
      ? file.data.contents
      : null;
  if (
    editorFile !== null &&
    (!editorEligible ||
      (isHostPath(editorFile.relativePath) &&
        editorFile.relativePath !== relativePath &&
        loadedContents === null))
  ) {
    setEditorFile(null);
  } else if (
    editorEligible &&
    loadedContents !== null &&
    relativePath !== null &&
    (editorFile?.relativePath !== relativePath || editorFile.contents !== loadedContents)
  ) {
    setEditorFile({ relativePath, contents: loadedContents });
  }

  const canOpenInBrowser =
    canOperatePreview &&
    previewPath !== null &&
    attachment === undefined &&
    !isVideo &&
    previewAvailable &&
    isBrowserPreviewFile(previewPath);
  // Navigating up preserves the file tab; retain the trail's path spelling to find its folder tab.
  const navigateToFolder = (crumbPath: string) => {
    const path =
      breadcrumbTrail !== null && breadcrumbPathOf(breadcrumbTrail) === crumbPath
        ? breadcrumbTrail
        : crumbPath;
    onNavigateFolder(path, retainedBreadcrumbTrail(breadcrumbTrail ?? undefined, path), !isFolder);
  };
  const absolutePath =
    breadcrumbPath === ""
      ? cwd
      : relativePath && attachment === undefined
        ? resolvePathLinkTarget(relativePath, cwd)
        : null;
  const downloadFile = useFileDownload(environmentId);
  // PDFs, large text, and binary or document files render their own Save button.
  const rendersOwnSave = isPdf || showsLargeText || rendersDocumentPreview;
  const handleSave =
    downloadFile && previewPath !== null && absolutePath !== null && !rendersOwnSave
      ? () => downloadFile(cwd, absolutePath)
      : null;
  const positionKey = useContext(PreviewPositionKey);
  const fileLineReveal = useFileLineReveal(relativePath, positionKey, revealLine, revealRequestId);
  // Mounting the file read under the workspace mutation id refetches it after each mutation.
  useAtomMount(
    canReadFiles &&
      attachment === undefined &&
      relativePath !== null &&
      // Skip mutation reads for media and documents; folders still detect conversion to files.
      (isFolder || (!isMedia && !isPdf && !isDocument)) &&
      !selectedFilePending
      ? revisionedQuery(
          getProjectFileQueryAtom(environmentId, cwd, relativePath),
          workspaceMutationId,
        )
      : NO_FILE_REVISION_ATOM,
  );
  // Watches the open file on disk, beside the mutation heuristic above (which also refreshes
  // the tree). Our own save's event arrives while `selectedFilePending` is true and refreshes
  // once the write confirms: one extra read per save, which also shows another writer's
  // change made in that window.
  useProjectFileWatch({
    environmentId,
    cwd,
    relativePath: relativePath !== null && !isMedia && !isHostFile ? relativePath : null,
    enabled: relativePath !== null && !isMedia && !selectedFilePending,
    refresh: file.refresh,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the breadcrumb DOM so the deepest and current crumbs are in view after commit and when it narrows
  useEffect(() => {
    const breadcrumbs = breadcrumbRef.current;
    if (!breadcrumbs) return;
    const current = () =>
      breadcrumbs.querySelector<HTMLElement>("[data-current-file-crumb='true']");
    const crumbs = breadcrumbs.querySelectorAll<HTMLElement>("[data-file-crumb]");
    // Show the deepest crumb when it fits, but never at the cost of the current one.
    crumbs[crumbs.length - 1]?.scrollIntoView({ block: "nearest", inline: "end" });
    current()?.scrollIntoView({ block: "nearest", inline: "nearest" });
    // Toolbar actions that appear once the file loads narrow the breadcrumbs; only a shrink
    // that clips a current crumb the user could see scrolls, so widening keeps their place.
    let width = breadcrumbs.getBoundingClientRect().width;
    return observeResize(breadcrumbs, () => {
      const bounds = breadcrumbs.getBoundingClientRect();
      const element = current();
      const crumb = element?.getBoundingClientRect();
      if (
        crumb &&
        bounds.width < width &&
        crumb.left >= bounds.left - 1 &&
        crumb.right <= bounds.left + width + 1 &&
        crumb.right > bounds.right + 1
      ) {
        element?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      width = bounds.width;
    });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new path or trail re-renders the crumbs, and read access mounts them, so the current one scrolls back into view.
  }, [breadcrumbPath, breadcrumbTrail, canReadFiles]);

  const handleOpenInBrowser = () => {
    if (!canReadFiles || !canOperatePreview || !absolutePath || !environmentHttpBaseUrl) return;
    void (async () => {
      const result = await openFileInPreview({
        threadRef,
        filePath: absolutePath,
        workspaceRoot: cwd,
        httpBaseUrl: environmentHttpBaseUrl,
        createAssetUrl,
        openPreview,
      });
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Unable to open file in browser`,
          description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
        }),
      );
    })();
  };

  if (attachment === undefined && !canReadFiles) {
    if (fileAccess.isPending) {
      return (
        <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-4" />
          <T>Checking file access...</T>
        </div>
      );
    }
    return (
      <div className="p-4 text-sm text-muted-foreground">
        {fileAccess.error ?? gt`This connection cannot read host files.`}
      </div>
    );
  }

  const showsHeader = breadcrumbPath !== null && breadcrumbTrail !== null;
  const keptDocuments = attachment === undefined ? (keptDocumentPaths ?? []) : [];
  const showsKeptDocument = previewPath !== null && keptDocuments.includes(previewPath);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {showsHeader ? (
        <div className={FILE_SURFACE_SUBHEADER_CLASS} data-surface-subheader>
          <ScrollArea
            radius="none"
            ref={breadcrumbRef}
            hideScrollbars
            scrollFade
            className="min-w-0 flex-1"
            data-file-breadcrumbs
          >
            <div className="flex h-full w-max min-w-full items-center text-xs">
              <FileBreadcrumbs
                cwd={cwd}
                environmentId={environmentId}
                onNavigateFolder={navigateToFolder}
                onOpenFile={onOpenFile}
                projectName={projectName}
                relativePath={breadcrumbPath}
                trail={breadcrumbTrail}
                workspaceMutationId={workspaceMutationId}
              />
            </div>
          </ScrollArea>
          {showsRawText ? (
            <FileSurfaceAction
              label={wordWrap ? gt`Disable word wrap` : gt`Enable word wrap`}
              pressed={wordWrap}
              onPress={() => setWordWrapOverride(!wordWrap)}
            >
              <WrapTextIcon className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          {canToggleRendered && renderedMode ? (
            <FileSurfaceAction
              label={renderedToggleLabel(renderedMode, rendered, m)}
              pressed={rendered}
              onPress={() => {
                const pressed = !rendered;
                setRenderedPreferred(pressed);
                setHandledReveal(
                  pressed && relativePath !== null
                    ? { path: relativePath, requestId: revealRequestId }
                    : null,
                );
                // The local flag resets on remount; settle the stored reveal so the choice sticks.
                if (pressed && !dialog && requestedPath !== null && attachment === undefined) {
                  useRightPanelStore
                    .getState()
                    .settleFileReveal(threadRef, requestedPath, revealRequestId);
                }
              }}
            >
              {rendered ? (
                <Code2Icon className="size-3.5" />
              ) : renderedMode === "table" ? (
                <Table2Icon className="size-3.5" />
              ) : (
                <EyeIcon className="size-3.5" />
              )}
            </FileSurfaceAction>
          ) : null}
          {copyableContents !== null && previewPath !== null ? (
            <FileSurfaceAction
              label={isCopied ? gt`Copied` : gt`Copy contents`}
              onPress={() => copyToClipboard(copyableContents, previewPath)}
            >
              {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            </FileSurfaceAction>
          ) : null}
          {showsLargeText && absolutePath && relativePath ? (
            <LargeFileActions
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              draftCwd={draft ? cwd : null}
              name={relativePath}
              copyContents={copyLargeText}
            />
          ) : null}
          {canOpenInBrowser ? (
            <FileSurfaceAction
              label={gt`Open file in preview browser`}
              onPress={handleOpenInBrowser}
            >
              <Globe2 className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          {handleSave ? (
            <FileSurfaceAction label={gt`Save file`} onPress={handleSave}>
              <DownloadIcon className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
          {/* Document previews render their actions here instead of a second header row. */}
          <div ref={setDocumentActionsSlot} className="contents" />
          {!isHostFile && previewPath !== null ? (
            <FileSurfaceAction
              label={showExplorer ? gt`Hide file explorer` : gt`Show file explorer`}
              pressed={showExplorer}
              onPress={() => {
                // A tab opened without the explorer brings it back, open.
                if (explorerHidden) {
                  if (!explorerOpen) toggleExplorer();
                  onRevealExplorer?.();
                  return;
                }
                toggleExplorer();
              }}
            >
              <FolderTree className="size-3.5" />
            </FileSurfaceAction>
          ) : null}
        </div>
      ) : null}
      {externalText && previewPath && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1 text-xs text-muted-foreground">
          {externalDraft || (editingExternal && external.failed) ? (
            <T>Unsaved changes</T>
          ) : editingExternal ? (
            <T>External file · Autosave</T>
          ) : (
            <T>Outside this project · Read only</T>
          )}
          {externalDraft && !editingExternal && (
            <Button
              size="sm"
              variant="ghost"
              onClick={async () => {
                if (
                  (await requestConfirmDialog(
                    gt`Discard your unsaved changes and reload ${{ path: previewPath }}?`,
                    { initialFocus: "cancel", variant: "destructive" },
                  )) &&
                  discardExternalDraft(
                    { environmentId, cwd, relativePath: previewPath },
                    externalDraft,
                  )
                ) {
                  onPendingChange(previewPath, false);
                  file.refresh();
                }
              }}
            >
              <T>Discard</T>
            </Button>
          )}
          {canEditExternal && (
            <Button
              disabled={external.settling}
              size="sm"
              variant="outline"
              onClick={async () => {
                if (editingExternal) {
                  external.stop();
                } else if (
                  await requestConfirmDialog(
                    gt`Edit this external file? Changes save automatically to ${{ path: previewPath }}`,
                    { initialFocus: "cancel" },
                  )
                ) {
                  external.approve(previewPath);
                }
              }}
            >
              {editingExternal ? <T>Stop editing</T> : <T>Edit this file</T>}
            </Button>
          )}
        </div>
      )}
      {relativePath && !attachment && !isHostFile && !canWriteFiles && !fileAccess.isPending ? (
        <div className="shrink-0 border-b px-3 py-1.5 text-2xs text-muted-foreground">
          <T>Read-only connection. Unsaved edits are kept until write access returns.</T>
        </div>
      ) : null}
      {relativePath && file.changedOnDisk ? (
        <div
          role="status"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs"
        >
          <span className="min-w-48 flex-1 text-muted-foreground">
            <T>The file changed on disk while you were editing. Saving replaces that change.</T>
          </span>
          <Button
            size="xs"
            variant="outline"
            disabled={!canWriteFiles || file.isOverwriting}
            onClick={() =>
              saveOverChangedFile({ environmentId, cwd, relativePath }, handlePendingChange)
            }
          >
            <T>Save</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={file.isOverwriting}
            onClick={() => {
              dropFileDraft({ environmentId, cwd, relativePath });
              handlePendingChange(relativePath, false);
              file.refresh();
            }}
          >
            <T>Load the file and drop my changes</T>
          </Button>
        </div>
      ) : null}
      {previewPath &&
      attachment === undefined &&
      !isMedia &&
      !renderBrowserFile &&
      file.data?.truncated &&
      renderMermaid ? (
        <div className="shrink-0 border-b border-warning/20 bg-warning-surface px-3 py-1.5 text-2xs text-warning-foreground">
          {gt`${plural(
            { count: file.data.byteLength },
            {
              one: part`Preview limited to the first 1 MB of a ${{ formatted: sizeFormat.format(file.data.byteLength) }} byte file.`,
              other: part`Preview limited to the first 1 MB of a ${{ formatted: sizeFormat.format(file.data.byteLength) }} byte file.`,
            },
          )}`}
        </div>
      ) : null}
      <div
        className={cn(
          "flex min-h-0 flex-1 overflow-hidden",
          keptDocuments.length > 0 && "relative",
        )}
      >
        <div
          inert={external.settling}
          className={cn(
            "min-w-0 flex-1 flex-col overflow-hidden",
            previewPath
              ? // `relative` positions the reading spinner over the editor rather than in
                // place of it, and the hidden kept documents.
                "relative flex"
              : keptDocuments.length > 0
                ? // Kept documents need a laid-out box while the explorer has the panel.
                  "pointer-events-none invisible absolute inset-0 flex"
                : "hidden",
          )}
        >
          {keptDocuments.map((path) => {
            const shown = path === previewPath;
            return (
              <KeptWorkspaceDocument
                key={path}
                shown={shown}
                workspaceMutationId={workspaceMutationId}
                refreshRevision={fileRefreshRevision}
              >
                {(revision) => (
                  <WorkspaceDocumentPreview
                    key={`${environmentId}:${threadRef.threadId}:${resolvePathLinkTarget(path, cwd)}`}
                    environmentId={environmentId}
                    threadRef={threadRef}
                    draft={draft}
                    document
                    sourceOnly={false}
                    absolutePath={resolvePathLinkTarget(path, cwd)}
                    workspaceRoot={cwd}
                    name={path.split(/[\\/]/).at(-1) || path}
                    workspaceMutationId={revision.workspaceMutationId}
                    refreshRevision={revision.refreshRevision}
                    // Only the shown document draws its actions in the panel's header.
                    actionsTarget={showsHeader ? (shown ? documentActionsSlot : null) : undefined}
                  />
                )}
              </KeptWorkspaceDocument>
            );
          })}
          {isFolder || showsKeptDocument ? null : relativePath && attachment ? (
            <AttachmentFilePreview
              key={`${environmentId}:${attachment.id}`}
              name={attachment.name}
              mimeType={attachment.mimeType}
              sizeBytes={attachment.sizeBytes}
              asset={{ environmentId, attachmentId: attachment.id }}
              htmlRender={attachment.htmlRender === true}
              onAttachFile={onAttachFile}
              threadRef={threadRef}
            />
          ) : relativePath && isVideo && absolutePath ? (
            <WorkspaceVideoPreview
              key={`${environmentId}:${threadRef.threadId}:${absolutePath}`}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              name={relativePath}
              workspaceMutationId={withRefreshRevision(workspaceMutationId, fileRefreshRevision)}
            />
          ) : relativePath && isAudio && absolutePath ? (
            <WorkspaceAudioPreview
              key={`${environmentId}:${threadRef.threadId}:${absolutePath}`}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              name={relativePath}
              workspaceMutationId={withRefreshRevision(workspaceMutationId, fileRefreshRevision)}
            />
          ) : relativePath && isImage && absolutePath ? (
            <WorkspaceImagePreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              alt={relativePath}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
            />
          ) : relativePath && renderBrowserFile && absolutePath ? (
            <WorkspaceBrowserPreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              title={relativePath}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
            />
          ) : relativePath && absolutePath && showsLargeText ? (
            <WorkspaceLargeTextPreview
              key={`${threadRef.threadId}:${absolutePath}:${renderTable}:${renderMarkdown}:${fileRefreshRevision}`}
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              draftCwd={draft ? cwd : null}
              name={relativePath}
              delimiter={renderTable ? tableDelimiter : null}
              markdownCwd={renderMarkdown ? cwd : null}
              copyContents={copyLargeText}
              preview={file.data?.contents ?? ""}
              sizeBytes={file.data?.byteLength ?? 0}
              onPostRender={(complete) => fileLineReveal("codeView", complete)}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
              revealLine={revealLine}
              revealRequestId={revealRequestId}
              wordWrap={wordWrap}
              onQuoteSelection={(selection) => quoteReadOnlySelection(relativePath, selection)}
            />
          ) : relativePath &&
            absolutePath &&
            (isDocument || file.readError?.failure === "binary_file") ? (
            <WorkspaceDocumentPreview
              key={`${environmentId}:${threadRef.threadId}:${absolutePath}`}
              environmentId={environmentId}
              threadRef={threadRef}
              draft={draft}
              document={isDocument}
              // The panel's toggle already chose source over its own browser preview.
              sourceOnly={isHtml}
              absolutePath={absolutePath}
              workspaceRoot={cwd}
              name={relativePath.split(/[\\/]/).at(-1) || relativePath}
              workspaceMutationId={workspaceMutationId}
              refreshRevision={fileRefreshRevision}
              actionsTarget={showsHeader ? documentActionsSlot : undefined}
            />
          ) : relativePath && file.error && file.data === null ? (
            <div
              role="alert"
              className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-auto"
            >
              <div className="my-auto flex shrink-0 flex-col gap-3 px-6 py-6 text-center text-xs leading-relaxed">
                <p className="text-destructive">
                  {file.readError ? filePreviewReadErrorMessage(file.readError, m) : file.error}
                </p>
                {attemptedPath ? (
                  <p className="text-muted-foreground">
                    <T>
                      Attempted path
                      <code className="block break-all font-mono text-foreground select-all">
                        <Var>{attemptedPath}</Var>
                      </code>
                    </T>
                  </p>
                ) : null}
                {!isHostFile ? (
                  <p className="text-muted-foreground">
                    <T>
                      Workspace folder:{" "}
                      <code className="break-all font-mono select-all">
                        <Var>{file.readError?.cwd ?? cwd}</Var>
                      </code>
                      . Check the link's path or locate the file in Files.
                    </T>
                  </p>
                ) : null}
              </div>
            </div>
          ) : relativePath && file.data === null && editorFile === null ? (
            <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
              <Spinner size="lg" />
            </div>
          ) : relativePath && (file.data || editorFile) ? (
            file.data && renderMermaid ? (
              <Suspense fallback={<FileSurfaceLoading />}>
                <MermaidFilePreview text={file.data.contents} />
              </Suspense>
            ) : file.data && isMarkdown && renderMarkdown ? (
              <RenderedMarkdownSurface
                key={relativePath}
                environmentId={environmentId}
                cwd={cwd}
                relativePath={relativePath}
                threadRef={threadRef}
                contents={file.data.contents}
                // A refresh re-mints embedded images too; their cached URLs keep the old bytes.
                workspaceMutationId={withRefreshRevision(workspaceMutationId, fileRefreshRevision)}
                readOnly={
                  file.data.truncated || file.data.readOnly === true || isHostFile || !canWriteFiles
                }
                onPendingChange={handlePendingChange}
              />
            ) : file.data && tableDelimiter && renderTable ? (
              <DelimitedTablePreview
                key={`${threadRef.threadId}:${relativePath}`}
                name={relativePath}
                text={file.data.contents}
                truncated={file.data.truncated}
                delimiter={tableDelimiter}
              />
            ) : file.data &&
              (file.data.truncated ||
                file.data.readOnly === true ||
                (isHostFile && !editingExternal) ||
                !canWriteFiles) ? (
              <SourceFilePreview
                key={`${threadRef.threadId}:${relativePath}`}
                cacheKey={projectFileCacheKey(cwd, relativePath, file.data.contents)}
                name={relativePath}
                text={file.data.contents}
                onPostRender={fileLineReveal("codeView")}
                wordWrap={wordWrap}
                onQuoteSelection={(selection) => quoteReadOnlySelection(relativePath, selection)}
              />
            ) : editorFile ? (
              <>
                {/*
                 * No key, deliberately: any key remounts the surface, which rebuilds Monaco and
                 * loses the undo stack (`tests/unit/monaco-file-surface-wired.test.ts`). Monaco
                 * owns this slot over upstream's Pierre `EditableFileSurface` because modal
                 * editing and the Neovim config need it. Monaco keeps its own inline review comments.
                 */}
                <MonacoFileSurface
                  controlRef={external.control}
                  environmentId={environmentId}
                  cwd={cwd}
                  relativePath={editorFile.relativePath}
                  contents={editorFile.contents}
                  resolvedTheme={resolvedTheme}
                  wordWrap={wordWrap}
                  // A reveal belongs to the file that was asked for. While the
                  // editor is still showing the previous one, it has nothing to
                  // reveal.
                  revealLine={editorFile.relativePath === relativePath ? revealLine : null}
                  revealRequestId={revealRequestId}
                  retention={retention}
                  models={models}
                  composerDraftTarget={composerDraftTarget}
                  threadRef={threadRef}
                  modalEditing={modalEditing}
                  onPendingChange={handlePendingChange}
                />
                {file.data === null ? (
                  <div
                    className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/40 text-muted-foreground"
                    aria-hidden="true"
                  >
                    <Spinner size="lg" />
                  </div>
                ) : null}
              </>
            ) : (
              <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
                <Spinner size="lg" />
              </div>
            )
          ) : null}
        </div>
        {showExplorer ? (
          <FileExplorerPane resizable={Boolean(previewPath)}>
            <MesuraFileTree
              key={`${environmentId}:${hostFolderPath ?? cwd}`}
              environmentId={environmentId}
              cwd={hostFolderPath ?? cwd}
              projectName={hostFolderPath ?? projectName}
              selectedPath={
                hostFolderPath === null
                  ? relativePath && projectEntryPath(relativePath)
                  : trailChildOf(hostFolderPath, breadcrumbTrail ?? hostFolderPath)
              }
              selectedPathRevealId={revealRequestId}
              onOpenFile={(path) =>
                onOpenFile(
                  hostFolderPath === null ? projectPanelPath(path) : joinPath(hostFolderPath, path),
                )
              }
              workspaceMutationId={workspaceMutationId}
              {...(previewPath
                ? {
                    onRefreshSelectedFile: () => {
                      if (!isDocument && !isPdf && !isMedia) file.refresh();
                      setFileRefreshRevision((value) => value + 1);
                    },
                  }
                : {})}
            />
          </FileExplorerPane>
        ) : null}
      </div>
    </div>
  );
}

// A draft has no thread yet, so its download is scoped to the draft's workspace instead.
function largeFileResource(
  threadRef: ScopedThreadRef,
  absolutePath: string,
  draftCwd: string | null,
): AssetResource {
  return draftCwd === null
    ? {
        _tag: "media-file",
        threadId: threadRef.threadId,
        path: absolutePath,
        disposition: "attachment",
      }
    : {
        _tag: "draft-workspace-file",
        cwd: draftCwd,
        path: absolutePath,
        disposition: "attachment",
      };
}

/** Copy and save for a file past the 1 MB preview, which the panel holds only in its viewer. */
function LargeFileActions(props: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  absolutePath: string;
  draftCwd: string | null;
  name: string;
  copyContents: RefObject<(() => Promise<string>) | null>;
}) {
  const m = useMessages();
  const gt = useGT();
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const { copyToClipboard, isCopied: hasCopied } = useCopyToClipboard<string>({
    target: namedClipboardTarget(props.name),
    onCopy: setCopiedPath,
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: gt`Could not copy file`,
        description: thrownErrorMessage(error, m) ?? error.message,
      }),
  });
  const isCopied = hasCopied && copiedPath === props.absolutePath;
  const [saving, setSaving] = useState(false);
  const refreshAssetUrl = useAssetUrlRefresh(
    props.environmentId,
    largeFileResource(props.threadRef, props.absolutePath, props.draftCwd),
  );
  const showError = (cause: unknown) => {
    toastManager.add({
      type: "error",
      title: gt`Could not read file`,
      description: thrownErrorMessage(cause, m) ?? gt`Try again.`,
    });
  };
  return (
    <>
      <FileSurfaceAction
        label={isCopied ? gt`Copied` : gt`Copy contents`}
        onPress={() => {
          const copy = props.copyContents.current;
          if (!copy) return;
          const path = props.absolutePath;
          void copy()
            .then((text) => copyToClipboard(text, path))
            .catch(showError);
        }}
      >
        {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      </FileSurfaceAction>
      <FileSurfaceAction
        label={saving ? gt`Preparing file…` : gt`Save file`}
        disabled={saving}
        onPress={() => {
          setSaving(true);
          void (async () => {
            const url = await refreshAssetUrl();
            if (!url) throw new Error(gt`Reconnect to the environment and try again.`);
            const response = await fetch(url);
            if (!response.ok) throw new Error(gt`The file could not be loaded. Try again.`);
            const downloadUrl = URL.createObjectURL(await response.blob());
            setTimeout(() => URL.revokeObjectURL(downloadUrl), 30_000);
            const anchor = document.createElement("a");
            anchor.href = downloadUrl;
            anchor.download = props.name.split(/[\\/]/).at(-1) || props.name;
            anchor.click();
          })()
            .catch(showError)
            .finally(() => setSaving(false));
        }}
      >
        <DownloadIcon className="size-3.5" />
      </FileSurfaceAction>
    </>
  );
}

export function WorkspaceLargeTextPreview(props: {
  environmentId: EnvironmentId;
  threadRef: ScopedThreadRef;
  absolutePath: string;
  /** The draft's workspace while the thread does not exist yet. */
  draftCwd: string | null;
  name: string;
  delimiter: "," | "\t" | null;
  /** Renders the file as Markdown resolving links against this workspace; null shows source. */
  markdownCwd: string | null;
  copyContents: RefObject<(() => Promise<string>) | null>;
  /** The first megabyte already read, shown until the whole file arrives. */
  preview: string;
  sizeBytes: number;
  onPostRender?: ComponentProps<typeof LargeFilePreview>["onPostRender"];
  workspaceMutationId: string | null;
  refreshRevision?: number;
  revealLine: number | null;
  revealRequestId: number;
  wordWrap: boolean;
  onQuoteSelection?: (selection: ReadOnlySourceQuoteSelection) => void;
}) {
  const m = useMessages();
  const isLocalFile = useAtomValue(clientHostEnvironmentAtom(props.environmentId));
  const resource = largeFileResource(props.threadRef, props.absolutePath, props.draftCwd);
  const gt = useGT();
  const [revision, setRevision] = useState(0);
  const showError = (cause: unknown) => {
    toastManager.add({
      type: "error",
      title: gt`Could not read file`,
      description: thrownErrorMessage(cause, m) ?? gt`Try again.`,
    });
  };
  // Each workspace mutation or manual refresh re-mints the file's URL and its embedded images' URLs.
  const assetRevision = withRefreshRevision(props.workspaceMutationId, props.refreshRevision ?? 0);
  const { assetUrl, reconnects } = useOpenAssetUrlState(
    props.environmentId,
    resource,
    assetRevision,
  );
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  const contentRevision = JSON.stringify([
    props.environmentId,
    resource,
    assetUrl._tag === "Success" ? (assetUrl.fileRevision ?? props.workspaceMutationId) : null,
    revision,
    props.refreshRevision ?? 0,
  ]);
  const [loaded, setLoaded] = useState<{
    revision: string;
    url: string;
    reconnects: number;
  } | null>(null);
  const [finishedUrl, setFinishedUrl] = useState<string | null>(null);
  if (
    assetUrl._tag === "Success" &&
    !assetUrl.waiting &&
    (loaded?.revision !== contentRevision ||
      (loaded.reconnects !== reconnects && loaded.url !== finishedUrl))
  ) {
    setLoaded({ revision: contentRevision, url: assetUrl.url, reconnects });
  }
  if (assetUrl._tag === "Failure")
    return (
      <FileSurfaceFailure
        message={gt`Unable to load file preview.`}
        onRetry={() => {
          setRevision((value) => value + 1);
          void refreshAssetUrl().catch(showError);
        }}
      />
    );
  if (assetUrl._tag !== "Success" || loaded === null) return <FileSurfaceLoading />;
  // An unchanged file keeps its URL through a reconnect, so the count is what loads it again.
  const src = `${loaded.url}${loaded.url.includes("?") ? "&" : "?"}revision=${encodeURIComponent(`${loaded.revision}:${loaded.reconnects}`)}`;
  const retry = () => {
    void refreshAssetUrl()
      .then(() => setRevision((value) => value + 1))
      .catch(showError);
  };
  return (
    <LargeFilePreview
      key={`${src}:${revision}`}
      src={src}
      onLoad={() => setFinishedUrl(loaded.url)}
      name={props.name}
      preview={props.preview}
      sizeBytes={props.sizeBytes}
      delimiter={props.delimiter}
      markdownCwd={props.markdownCwd}
      threadRef={props.threadRef}
      isLocalFile={isLocalFile}
      workspaceMutationId={assetRevision}
      copyContents={props.copyContents}
      onRetry={retry}
      onPostRender={props.onPostRender}
      revealLine={props.revealLine}
      revealRequestId={props.revealRequestId}
      wordWrap={props.wordWrap}
      {...(props.onQuoteSelection ? { onQuoteSelection: props.onQuoteSelection } : {})}
    />
  );
}
