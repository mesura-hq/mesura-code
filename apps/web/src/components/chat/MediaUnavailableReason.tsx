/**
 * Mesura: why a chat image, video or audio is unavailable, and a way to try again. The short
 * reason names the failure in the user's words; tapping it shows the machine code the client
 * failure log records, so the screen and the log can be matched.
 */
import type { ClientFailureReason } from "@t3tools/client-runtime/clientFailures/reasons";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";
import { RotateCwIcon } from "lucide-react";
import { useRef, useState, type MouseEvent as ReactMouseEvent } from "react";

import { useAssetUrlRefresh } from "../../assets/assetUrls";
import { useClientSettings } from "../../hooks/useSettings";
import {
  MEDIA_LOAD_FAILED,
  type MediaLoadSurface,
  mediaLoadFailedCause,
  reportMediaLoadFailure,
} from "../../observability/clientFailures";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironmentPresentation } from "../../state/presentation";
import { environmentSession } from "../../state/session";
import { formatShortTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";

type Translate = ReturnType<typeof useGT>;

/** Blocked by a lacking permission: only a new pairing link fixes it, so there is no retry. */
function isPermanentMediaFailure(cause: ClientFailureReason | undefined): boolean {
  return cause?.code === "missing-file-access";
}

/** Failures of the file-access gate: the session decides them, not the asset URL. */
function isFileAccessGateFailure(cause: ClientFailureReason | undefined): boolean {
  return cause?.code === "file-access" || cause?.code === "session-unresolved";
}

/** The time the failure was observed, when the cause carries it. */
function observedAtOf(cause: ClientFailureReason): string | null {
  const observedAt = cause.detail?.["observedAt"];
  return typeof observedAt === "string" ? observedAt : null;
}

/** Inside a Markdown link, the controls must not also open the link. */
function keepFromLink(event: ReactMouseEvent) {
  event.preventDefault();
  event.stopPropagation();
}

function httpStatusOf(cause: ClientFailureReason): number | null {
  const status = cause.detail?.["httpStatus"];
  return typeof status === "number" ? status : null;
}

function shortReason(cause: ClientFailureReason, gt: Translate): string {
  switch (cause.code) {
    case "missing-file-access":
      return gt`No access to host files`;
    case "file-access": {
      const phase = cause.detail?.["connectionPhase"];
      return phase === undefined || phase === "connected"
        ? gt`Session not confirmed`
        : gt`Environment not connected`;
    }
    case "session-unresolved":
      return gt`Session not confirmed`;
    case "AssetWorkspaceAssetNotFoundError":
      return gt`File not found on the host`;
    case "interrupted":
      return gt`Request interrupted`;
  }
  if (cause.code === MEDIA_LOAD_FAILED || cause.code.startsWith("http-")) {
    const status = httpStatusOf(cause);
    if (status === null) return gt`Download failed`;
    // The host sent the bytes; the browser could not decode them.
    if (status >= 200 && status < 300) return gt`File could not be displayed`;
    return gt`Download failed (HTTP ${{ status: String(status) }})`;
  }
  return gt`Could not get the file link`;
}

export interface MediaUnavailableReasonProps {
  readonly cause: ClientFailureReason | undefined;
  readonly environmentId: EnvironmentId | null;
  /** Receives the cause on screen, so a gate failure retries the session only. */
  readonly onRetry?: ((cause: ClientFailureReason | undefined) => Promise<unknown>) | undefined;
}

export function MediaUnavailableReason(props: MediaUnavailableReasonProps) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const environmentLabel =
    useEnvironmentPresentation(props.environmentId).presentation?.entry.target.label ?? null;
  const [expanded, setExpanded] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const onRetry = isPermanentMediaFailure(props.cause) ? undefined : props.onRetry;
  if (props.cause === undefined && onRetry === undefined) return null;

  // A promise chain, not try/finally: React Compiler skips components with a finally clause.
  const retry = async () => {
    if (onRetry === undefined || retrying) return;
    setRetrying(true);
    // The failure stays on screen with its reason; a new cause replaces it if there is one.
    await onRetry(props.cause).catch(() => undefined);
    setRetrying(false);
  };

  return (
    <span data-thread-find-ignore className="inline-flex max-w-full flex-col items-center gap-1">
      <span className="inline-flex max-w-full flex-wrap items-center justify-center gap-1.5">
        {props.cause === undefined ? null : (
          <Button
            type="button"
            variant="link"
            size="micro"
            aria-expanded={expanded}
            onClick={(event) => {
              keepFromLink(event);
              setExpanded((current) => !current);
            }}
          >
            {shortReason(props.cause, gt)}
          </Button>
        )}
        {onRetry === undefined ? null : (
          <Button
            type="button"
            variant="outline"
            size="micro"
            disabled={retrying}
            onClick={(event) => {
              keepFromLink(event);
              void retry();
            }}
          >
            <RotateCwIcon aria-hidden />
            {retrying ? gt`Retrying…` : gt`Retry`}
          </Button>
        )}
      </span>
      {props.cause === undefined ? null : (
        // Keyed by the reason: a new failure gets its own first-seen time.
        <FailureDetail
          key={`${props.cause.code}\n${props.cause.message}`}
          cause={props.cause}
          environmentLabel={environmentLabel}
          timestampFormat={timestampFormat}
          expanded={expanded}
        />
      )}
    </span>
  );
}

/** Mounted with its failure, so a cause without its own time shows when it was first seen. */
function FailureDetail(props: {
  readonly cause: ClientFailureReason;
  readonly environmentLabel: string | null;
  readonly timestampFormat: TimestampFormat;
  readonly expanded: boolean;
}) {
  const [seenAt] = useState(() => new Date().toISOString());
  if (!props.expanded) return null;
  return (
    <span className="max-w-full text-2xs wrap-anywhere">
      {[
        props.cause.code,
        props.environmentLabel,
        formatShortTimestamp(observedAtOf(props.cause) ?? seenAt, props.timestampFormat),
      ]
        .filter(Boolean)
        .join(" · ")}
    </span>
  );
}

/**
 * Asks for the environment's session state and a fresh asset URL. A file-access gate failure asks
 * for the session only: the gated read mints the URL itself once the session grants file access.
 */
export function useAssetMediaRetry(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): (cause: ClientFailureReason | undefined) => Promise<void> {
  const refreshAssetUrl = useAssetUrlRefresh(environmentId, resource);
  return async (cause) => {
    const refreshSession =
      environmentId === null
        ? null
        : executeAtomQuery(appAtomRegistry, environmentSession.sessionStateAtom(environmentId), {
            refresh: true,
            reportFailure: false,
          });
    // Concurrent otherwise: a URL request that never settles must not hold the session check back.
    await Promise.all([refreshSession, isFileAccessGateFailure(cause) ? null : refreshAssetUrl()]);
  };
}

/**
 * A media element that failed after its URL was issued: probes that URL's status once per failed
 * source, reports it, and gives the reason for that source. A retry clears it.
 */
export function useMediaLoadFailure(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  surface: MediaLoadSurface,
) {
  const [failure, setFailure] = useState<{
    readonly src: string;
    readonly cause: ClientFailureReason;
  } | null>(null);
  // A ref, not the state: two error events before a render must still probe once.
  const probedSrc = useRef<string | null>(null);
  return {
    causeFor: (src: string | null | undefined) =>
      src != null && failure?.src === src ? failure.cause : undefined,
    clear: () => {
      probedSrc.current = null;
      setFailure(null);
    },
    onLoadError: (src: string) => {
      if (environmentId === null || resource === null || probedSrc.current === src) return;
      probedSrc.current = src;
      const observedAt = new Date().toISOString();
      setFailure({ src, cause: mediaLoadFailedCause(observedAt) });
      void reportMediaLoadFailure({ environmentId, resource, surface, url: src, observedAt }).then(
        (cause) => setFailure((current) => (current?.src === src ? { src, cause } : current)),
      );
    },
  };
}
