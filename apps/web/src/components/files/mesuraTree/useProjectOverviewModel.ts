import type { OverviewModel } from "@symmetria/fm-ui/tree";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useCallback, useMemo } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";

import { useWorkspaceMutationRefresh } from "~/hooks/useWorkspaceMutationRefresh";

import { useProjectEntriesQuery } from "../projectFilesQueryState";
import { foldersForListing } from "./overviewModelFromEntries";

/**
 * `projects.listEntries`, as the model the Symmetria tree renders.
 *
 * The list refreshes when an agent writes to the workspace, keyed the way the
 * file panel keys its own refresh. `onRefresh` rides on the model's refresh so
 * the tree's Refresh button re-reads the open file too, as the T3 tree's did.
 */
export function useProjectOverviewModel(
  environmentId: EnvironmentId,
  cwd: string,
  workspaceMutationId: string | null,
  onRefresh?: () => void,
): {
  readonly model: OverviewModel;
  readonly error: string | null;
  readonly hasData: boolean;
  readonly truncated: boolean;
} {
  const entriesQuery = useProjectEntriesQuery(environmentId, cwd);
  useWorkspaceMutationRefresh({
    mutationId: workspaceMutationId,
    refresh: entriesQuery.refresh,
    resourceKey: `files:${environmentId}:${cwd}`,
  });
  const data = entriesQuery.data;
  const folders = useMemo(() => foldersForListing(cwd, data), [cwd, data]);
  const truncated = data?.truncated ?? false;
  const isPending = entriesQuery.isPending;
  const notifyRefresh = useStableCallback(() => onRefresh?.());
  const queryRefresh = entriesQuery.refresh;
  const refresh = useCallback(() => {
    queryRefresh();
    notifyRefresh();
  }, [notifyRefresh, queryRefresh]);
  const model = useMemo<OverviewModel>(
    () => ({
      folders,
      loading: data === null && isPending,
      inspected: data?.entries.length ?? 0,
      include: refresh,
      refresh,
      refreshing: data !== null && isPending,
      paused: false,
    }),
    [data, folders, isPending, refresh],
  );
  return { model, error: entriesQuery.error, hasData: data !== null, truncated };
}
