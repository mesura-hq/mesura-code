import { useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import {
  type AssetUrlState as RuntimeAssetUrlState,
  assetUrlStateFromResult,
  blockedAssetUrlState,
  EMPTY_ASSET_URL_ATOM,
  isAssetUrlRefused,
  makeRevisionedAssetUrlFamily,
  resolveAssetUrl,
  retainShownAssetUrl,
  type ShownAssetUrl,
} from "@t3tools/client-runtime/state/assets";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AssetResource } from "@t3tools/contracts/assets";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import {
  type AssetUrlFailure,
  assetUrlStateFailures,
  useReportAssetUrlFailures,
  useSessionUnresolved,
} from "~/observability/clientFailures";
import { assetEnvironment } from "~/state/assets";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { environmentPresentations, useEnvironmentPresentation } from "~/state/presentation";
import { usePreparedConnection } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

export { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";

export type AssetUrlState = RuntimeAssetUrlState & { readonly waiting?: boolean };

const revisionedAssetUrl = makeRevisionedAssetUrlFamily(assetEnvironment.createUrl);

/** Mesura: the phase the file-access gate saw, so a blocked asset's report can name it. */
function useConnectionPhase(environmentId: EnvironmentId | null) {
  return useEnvironmentPresentation(environmentId).presentation?.connection.phase ?? null;
}

/**
 * Mesura: a gate that waits on a session lookup past its deadline fails instead of loading
 * forever, so the media can say why and retry. File access stays blocked either way.
 */
function useGatedAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): RuntimeAssetUrlState | null {
  const gate = blockedAssetUrlState(
    resource,
    useFilesystemReadAccess(environmentId, useMessages()),
    useConnectionPhase(environmentId),
  );
  const sessionUnresolved = useSessionUnresolved(environmentId);
  if (gate?._tag !== "Loading" || !sessionUnresolved) return gate;
  return {
    _tag: "Failure",
    cause: {
      code: "session-unresolved",
      // oxlint-disable-next-line t3code/no-untranslated-copy -- log text; the media shows its own translated reason
      message: "The session state stayed unresolved while connected.",
    },
  };
}

/**
 * Pass `revision` for a workspace file whose bytes can change under the same
 * path; each new revision gets a freshly minted URL.
 */
export function useAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
): AssetUrlState {
  const blocked = useGatedAssetUrlState(environmentId, resource);
  const preparedConnection = usePreparedConnection(environmentId);
  const result = useAtomValue(
    blocked !== null || environmentId === null || resource === null
      ? EMPTY_ASSET_URL_ATOM
      : revision === undefined
        ? assetEnvironment.createUrl({ environmentId, input: { resource } })
        : revisionedAssetUrl({ environmentId, input: { resource }, revision }),
  );
  const state =
    blocked ??
    assetUrlStateFromResult(
      result,
      preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null,
    );
  useReportAssetUrlFailures(
    environmentId,
    result._tag === "Failure" ? [] : assetUrlStateFailures(resource, state),
  );
  return result.waiting ? { ...state, waiting: true } : state;
}

const NO_CONNECTION_PHASE_ATOM = Atom.make<EnvironmentConnectionPhase | undefined>(undefined);

/**
 * `state` for an image shown in place: once resolved, the URL stays through a dropped
 * connection, so the loaded image stays on screen until the host refuses it.
 */
export function useShownImageAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  state: AssetUrlState,
): AssetUrlState {
  const connectionPhase = useAtomValue(
    environmentId === null || state._tag !== "Failure"
      ? NO_CONNECTION_PHASE_ATOM
      : environmentPresentations.connectionPhaseAtom(environmentId),
  );
  const key = JSON.stringify([environmentId, resource]);
  const [shown, setShown] = useState<ShownAssetUrl | null>(null);
  const next = retainShownAssetUrl(
    shown,
    key,
    state,
    isAssetUrlRefused(state, connectionPhase, state.waiting === true),
  );
  if (next !== shown) setShown(next);
  return state._tag === "Success" ? state : (next?.state ?? state);
}

export function useAssetUrlRefresh(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): () => Promise<string | null> {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const refresh = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  return async () => {
    if (environmentId === null || resource === null || httpBaseUrl === null) return null;
    const result = await refresh({ environmentId, input: { resource } });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
  };
}

export function useAssetUrls(
  environmentId: EnvironmentId,
  resources: ReadonlyArray<AssetResource>,
): ReadonlyArray<string | null> {
  const preparedConnection = usePreparedConnection(environmentId);
  const fileAccess = useFilesystemReadAccess(environmentId);
  const { canReadFiles } = fileAccess;
  const connectionPhase = useConnectionPhase(environmentId);
  const allowedResources = canReadFiles
    ? resources
    : resources.filter((resource) => !isFileResource(resource));
  const results = useAtomValue(
    assetEnvironment.createUrls({
      environmentId,
      resources: allowedResources,
    }),
  );
  const httpBaseUrl =
    preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null;
  const urls: Array<string | null> = [];
  const failures: Array<AssetUrlFailure> = [];
  let resultIndex = 0;
  for (const resource of resources) {
    if (!canReadFiles && isFileResource(resource)) {
      const blocked = blockedAssetUrlState(resource, fileAccess, connectionPhase);
      if (blocked !== null) failures.push(...assetUrlStateFailures(resource, blocked));
      urls.push(null);
      continue;
    }
    const result = results[resultIndex];
    resultIndex += 1;
    const state =
      result && AsyncResult.isSuccess(result) ? assetUrlStateFromResult(result, httpBaseUrl) : null;
    if (state?._tag === "Failure") failures.push(...assetUrlStateFailures(resource, state));
    urls.push(state?._tag === "Success" ? state.url : null);
  }
  useReportAssetUrlFailures(environmentId, failures);
  return urls;
}

function isFileResource(resource: AssetResource): boolean {
  return (
    resource._tag === "workspace-file" ||
    resource._tag === "media-file" ||
    resource._tag === "draft-workspace-file" ||
    (resource._tag === "native-app-icon" && resource.app._tag === "app-path")
  );
}
