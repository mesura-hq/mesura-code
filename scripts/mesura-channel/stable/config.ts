// oxlint-disable effecttsgo/node-builtin-import -- Host paths for Vigilia stable preparation stay separate from Dev/Lab channels.
import * as NodePath from "node:path";

import {
  CHANNEL_BUILD_MEMORY,
  CHANNEL_BUILD_WORKLOAD,
  CHANNEL_SOURCE_REPOSITORY,
  VIGILIA_STABLE_HOME,
} from "../config.ts";

export const STABLE_DEPLOY_WORKTREE = "/opt/dev/deploy/mesura-code-stable-prepare";
export const STABLE_BUILD_LOCK = "/tmp/mesura-stable-prepare.lock";
export const STABLE_BUILD_WORKLOAD_NAME = "mesura-stable-prepare";
export const STABLE_BUILD_MEMORY = CHANNEL_BUILD_MEMORY;
export const STABLE_BUILD_WORKLOAD = CHANNEL_BUILD_WORKLOAD;
export const STABLE_SOURCE_REPOSITORY = CHANNEL_SOURCE_REPOSITORY;
export const STABLE_TRUSTED_SOURCE_REPOSITORY = "https://github.com/mesura-hq/mesura-code";

export const STABLE_UPDATE_ROLE_VIGILIA = "vigilia" as const;

export function vigiliaStableServiceEnvironment(
  sourceRepo = STABLE_SOURCE_REPOSITORY,
  options?: {
    readonly trustedSource?: string;
    readonly laptopEnvironmentId?: string;
  },
) {
  const trustedSource = options?.trustedSource ?? STABLE_TRUSTED_SOURCE_REPOSITORY;
  return {
    MESURA_STABLE_UPDATE_ROLE: STABLE_UPDATE_ROLE_VIGILIA,
    MESURA_STABLE_UPDATE_SOURCE_REPO: sourceRepo,
    MESURA_STABLE_UPDATE_TRUSTED_SOURCE: trustedSource,
    ...(options?.laptopEnvironmentId === undefined || options.laptopEnvironmentId.trim() === ""
      ? {}
      : { MESURA_STABLE_UPDATE_LAPTOP_ENVIRONMENT_ID: options.laptopEnvironmentId.trim() }),
  } as const;
}

export function vigiliaStablePreparationPaths(deployHome: string) {
  const stableHome = NodePath.join(deployHome, VIGILIA_STABLE_HOME);
  const stateRoot = NodePath.join(stableHome, "stable-updates", "prepared");
  const revisionsDir = NodePath.join(stateRoot, "revisions");
  return {
    stableHome,
    stateRoot,
    revisionsDir,
    revisionRoot: (revision: string) => NodePath.join(revisionsDir, revision),
    vigiliaPackageDir: (revision: string) => NodePath.join(revisionsDir, revision, "vigilia"),
    desktopPackageDir: (revision: string) => NodePath.join(revisionsDir, revision, "desktop"),
    buildLog: NodePath.join(stateRoot, "prepare.log"),
    indexFile: NodePath.join(stateRoot, "index.json"),
    vigiliaEnvFile: NodePath.join(stableHome, "stable-updates", "vigilia.env"),
  };
}
