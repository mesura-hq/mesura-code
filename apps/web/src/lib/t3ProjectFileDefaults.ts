import { useEffect, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import {
  T3_PROJECT_FILE_NAME,
  MESURA_PROJECT_FILE_NAME,
  type T3ProjectFile,
} from "@t3tools/contracts/t3ProjectFile";
import {
  parseT3ProjectFile,
  parseMesuraProjectFile,
  resolveRepositoryDefaults,
} from "@t3tools/shared/t3ProjectFile";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { useEnvironment } from "~/state/environments";

function toT3ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  result: ProjectReadFileResult | null,
): T3ProjectFile | null {
  const data = resolveProjectFileQueryData(
    environmentId,
    workspaceRoot,
    T3_PROJECT_FILE_NAME,
    result,
  );
  if (data === null || data.exists === false || data.truncated) return null;
  return parseT3ProjectFile(data.contents);
}

// Matches the destination read bound used when a draft changes project or machine.
const REFRESH_WAIT_MS = 5_000;

export async function readT3ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<T3ProjectFile | null> {
  const query = getProjectFileQueryAtom(environmentId, workspaceRoot, T3_PROJECT_FILE_NAME);
  const current = appAtomRegistry.get(query);
  // A refresh that fails, or stalls on a reconnecting host, keeps the last file read.
  const lastRead = Option.getOrNull(AsyncResult.value(current));
  const refreshWait = AbortSignal.timeout(REFRESH_WAIT_MS);
  const result = await executeAtomQuery(appAtomRegistry, query, {
    // This read settles on a cached failure and unmounts before revalidate-on-mount can retry it.
    refresh: AsyncResult.isFailure(current) && !current.waiting,
    reportDefect: false,
    reportFailure: false,
    signal:
      lastRead === null ? signal : AbortSignal.any(signal ? [signal, refreshWait] : [refreshWait]),
  });
  return toT3ProjectFile(
    environmentId,
    workspaceRoot,
    result._tag === "Success" ? result.value : lastRead,
  );
}

/** The project's settled t3.json, or `undefined` while none has loaded or a refresh is in flight. */
export function peekT3ProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): T3ProjectFile | null | undefined {
  const result = appAtomRegistry.get(
    getProjectFileQueryAtom(environmentId, workspaceRoot, T3_PROJECT_FILE_NAME),
  );
  return AsyncResult.isSuccess(result) && !result.waiting
    ? toT3ProjectFile(environmentId, workspaceRoot, result.value)
    : undefined;
}

// One checkout read is shared by creation, project retargeting, and the mounted draft.
// A different draft request replaces the entry, so external edits affect new threads.
const checkoutReads = new Map<
  string,
  {
    requestKey: string;
    pending: boolean;
    promise: Promise<ReturnType<typeof resolveRepositoryDefaults>>;
  }
>();
export async function readRepositoryDefaults(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  requestKey?: string,
  refresh = false,
) {
  const presentationAtom = environmentPresentations.presentationAtom(environmentId);
  const connected = () => appAtomRegistry.get(presentationAtom)?.connection.phase === "connected";
  const key = JSON.stringify([environmentId, workspaceRoot]);
  if (!connected()) {
    checkoutReads.delete(key);
    console.warn("Repository defaults deferred while the owning environment is disconnected.");
    return resolveRepositoryDefaults(null, null);
  }
  const cached = checkoutReads.get(key);
  if (requestKey !== undefined && cached?.requestKey === requestKey && (!refresh || cached.pending))
    return cached.promise;
  const controller = new AbortController();
  const unsubscribe = appAtomRegistry.subscribe(presentationAtom, () => {
    if (!connected()) controller.abort();
  });
  const promise = loadRepositoryDefaults(environmentId, workspaceRoot, controller.signal).finally(
    unsubscribe,
  );
  if (requestKey !== undefined) {
    const entry = { requestKey, promise, pending: true };
    checkoutReads.set(key, entry);
    void promise.then(() => {
      entry.pending = false;
      if (controller.signal.aborted && checkoutReads.get(key) === entry) checkoutReads.delete(key);
    });
  }
  return promise;
}

function projectFileContents(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  relativePath: string,
  result: ProjectReadFileResult | null,
): string | null {
  const data = resolveProjectFileQueryData(environmentId, workspaceRoot, relativePath, result);
  return data && !data.truncated ? data.contents : null;
}

async function loadRepositoryDefaults(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  signal: AbortSignal,
) {
  const read = async (relativePath: string) => {
    const result = await executeAtomQuery(
      appAtomRegistry,
      getProjectFileQueryAtom(environmentId, workspaceRoot, relativePath),
      { refresh: true, signal, reportDefect: false, reportFailure: false },
    );
    return projectFileContents(
      environmentId,
      workspaceRoot,
      relativePath,
      result._tag === "Success" ? result.value : null,
    );
  };
  const [mesura, legacy] = await Promise.all([
    read(MESURA_PROJECT_FILE_NAME),
    read(T3_PROJECT_FILE_NAME),
  ]);
  return resolveRepositoryDefaults(
    mesura === null ? null : parseMesuraProjectFile(mesura),
    legacy === null ? null : parseT3ProjectFile(legacy),
  );
}

/**
 * Mesura: the repository defaults for a draft moving to this checkout. Like upstream's t3.json
 * read for the same move, it reuses a finished read and waits for a project still connecting.
 */
export async function readMovingDraftRepositoryDefaults(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  signal: AbortSignal,
) {
  const mesuraAtom = getProjectFileQueryAtom(
    environmentId,
    workspaceRoot,
    MESURA_PROJECT_FILE_NAME,
  );
  const cachedMesura = appAtomRegistry.get(mesuraAtom);
  const cachedLegacy = peekT3ProjectFile(environmentId, workspaceRoot);
  const [mesuraResult, legacy] = await Promise.all([
    AsyncResult.isSuccess(cachedMesura)
      ? cachedMesura.value
      : executeAtomQuery(appAtomRegistry, mesuraAtom, {
          reportDefect: false,
          reportFailure: false,
          signal,
        }).then((result) => (result._tag === "Success" ? result.value : null)),
    cachedLegacy === undefined
      ? readT3ProjectFile(environmentId, workspaceRoot, signal)
      : cachedLegacy,
  ]);
  const mesura = projectFileContents(
    environmentId,
    workspaceRoot,
    MESURA_PROJECT_FILE_NAME,
    mesuraResult,
  );
  return resolveRepositoryDefaults(mesura === null ? null : parseMesuraProjectFile(mesura), legacy);
}

/** Draft-only reader. Identity changes hide stale results while the owning checkout loads. */
export function useRepositoryDefaults(
  environmentId: EnvironmentId,
  cwd: string | null,
  draftId: string | null,
) {
  const connected = useEnvironment(environmentId)?.connection.phase === "connected";
  const key =
    cwd === null || draftId === null
      ? null
      : JSON.stringify([environmentId, cwd, draftId, connected]);
  const [result, setResult] = useState<{
    key: string;
    defaults: Awaited<ReturnType<typeof readRepositoryDefaults>>;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: async read of the repository defaults per key, with stale results cancelled
  useEffect(() => {
    if (key === null || cwd === null) return;
    let cancelled = false;
    void readRepositoryDefaults(environmentId, cwd, draftId ?? undefined).then((defaults) => {
      if (!cancelled) setResult({ key, defaults });
    });
    return () => {
      cancelled = true;
    };
  }, [key, environmentId, cwd, draftId]);
  return {
    defaults: key !== null && result?.key === key ? result.defaults : undefined,
    isPending: connected && key !== null && result?.key !== key,
  };
}
