import type {
  DisabledSkills,
  DisabledSkillsProjectOverride,
  McpServerConfig,
  McpServerProjectOverrides,
  McpServers,
} from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ThreadEnvMode } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { defaultInstanceIdForDriver } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  type ProjectScopedServerSettingKey,
  type ProjectSettingsOverrides,
  resolveProjectProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  type ServerSettings,
  type WorktreeCleanupRules,
} from "@t3tools/contracts/settings";
import {
  PROJECT_FILE_BACKED_SETTINGS,
  type ProjectFileBackedSettingKey,
  type ResolvedServerSettings,
  type T3ProjectFile,
} from "@t3tools/contracts/t3ProjectFile";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  getProviderOptionDescriptors,
} from "./model.ts";
import type { RepositoryDefaults } from "./t3ProjectFile.ts";

import { readCustomModelEntries } from "./model.ts";
import { isWindowsAbsolutePath, normalizeProjectPathForComparison } from "./path.ts";
import { fallbackTextGenerationModelSelection } from "./serverSettings.ts";

export type ProjectSettingSource = "environment" | "project" | "t3.json" | "mesura";

export type ProjectSettingSources = Readonly<
  Record<ProjectScopedServerSettingKey, ProjectSettingSource>
>;

export interface ResolvedProjectSettings<Settings extends ServerSettings = ServerSettings> {
  readonly settings: Settings;
  readonly sources: ProjectSettingSources;
  readonly overrides: ProjectSettingsOverrides;
  readonly modelDefaultWarning?: string;
}

const EMPTY_OVERRIDES: ProjectSettingsOverrides = {};

const ENVIRONMENT_SOURCES: ProjectSettingSources = Object.fromEntries(
  PROJECT_SCOPED_SERVER_SETTING_KEYS.map((key) => [key, "environment"]),
) as Record<ProjectScopedServerSettingKey, ProjectSettingSource>;

export function hasProjectSettingsOverrides(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
): boolean {
  for (const entry of Object.values(settings.projectSettingsOverrides)) {
    // Forward-compatible decoding can leave a present undefined, which is not an override.
    if (Object.values(entry).some((value) => value !== undefined)) return true;
  }
  return false;
}

/** Legacy aggregate fields apply only until folded into overrides, so stale values cannot undo later resets. */
export interface LegacyProjectSettingsFields {
  readonly defaultModelSelection?: ModelSelection | null | undefined;
  readonly defaultThreadEnvMode?: ThreadEnvMode | null | undefined;
}

export function resolveProjectSettings(
  settings: ServerSettings,
  projectId: ProjectId | null,
  project?: LegacyProjectSettingsFields | null,
): ResolvedProjectSettings;
export function resolveProjectSettings(
  settings: ServerSettings,
  projectId: ProjectId | null,
  project: LegacyProjectSettingsFields | null | undefined,
  projectFile: T3ProjectFile | null,
): ResolvedProjectSettings<ResolvedServerSettings>;
/**
 * Mesura: new-thread callers pass the checkout's repository defaults and the
 * owning environment's provider catalog. The legacy t3.json inside them feeds
 * the file tier above; `.mesura.json` fields then outrank project overrides,
 * and its portable model resolves against this environment's providers.
 */
export function resolveProjectSettings(
  settings: ServerSettings,
  projectId: ProjectId | null,
  project: LegacyProjectSettingsFields | null | undefined,
  repository: RepositoryProjectSettingsInput,
): ResolvedProjectSettings<ResolvedServerSettings>;
export function resolveProjectSettings(
  settings: ServerSettings,
  projectId: ProjectId | null,
  project?: LegacyProjectSettingsFields | null,
  projectFileOrRepository?: T3ProjectFile | RepositoryProjectSettingsInput | null,
): ResolvedProjectSettings {
  const resolved = resolveProjectOverrides(settings, projectId, project);
  if (projectFileOrRepository === undefined) return resolved;
  if (!isRepositoryProjectSettingsInput(projectFileOrRepository)) {
    return applyProjectFile(resolved, projectFileOrRepository);
  }
  return applyRepositoryDefaults(
    settings,
    applyProjectFile(resolved, projectFileOrRepository.repositoryDefaults.projectFile),
    projectFileOrRepository,
  );
}

/** Mesura: the repository defaults a new thread resolves against. */
export interface RepositoryProjectSettingsInput {
  readonly repositoryDefaults: RepositoryDefaults;
  readonly providers: ReadonlyArray<ServerProvider>;
}

function isRepositoryProjectSettingsInput(
  value: T3ProjectFile | RepositoryProjectSettingsInput | null,
): value is RepositoryProjectSettingsInput {
  return value !== null && Object.hasOwn(value, "repositoryDefaults");
}

function applyRepositoryDefaults(
  settings: ServerSettings,
  resolved: ResolvedProjectSettings,
  { repositoryDefaults, providers }: RepositoryProjectSettingsInput,
): ResolvedProjectSettings {
  const effective = { ...resolved.settings };
  const sources = { ...resolved.sources };
  // A legacy t3.json value already arrived through the file tier, under
  // upstream's priority. Only `.mesura.json` outranks a project override.
  const workspace = repositoryDefaults.defaultThreadEnvMode;
  if (workspace.value !== undefined && workspace.source === "mesura") {
    effective.defaultThreadEnvMode = workspace.value;
    sources.defaultThreadEnvMode = "mesura";
  }
  const portable = repositoryDefaults.defaultModelSelection.value;
  if (portable !== undefined) {
    const usableProviders = providers.filter(
      (provider) =>
        provider.enabled &&
        provider.installed &&
        provider.auth.status !== "unauthenticated" &&
        provider.availability !== "unavailable",
    );
    const provider = usableProviders.find(
      (candidate) =>
        candidate.driver === portable.provider &&
        candidate.instanceId === defaultInstanceIdForDriver(portable.provider),
    );
    const model = provider?.models.find(
      (candidate) => candidate.slug === portable.model && !candidate.isLegacy,
    );
    if (provider && model) {
      const supportedOptions = portable.options?.filter((selection) => {
        const descriptor = model.capabilities?.optionDescriptors?.find(
          (option) => option.id === selection.id,
        );
        return descriptor?.type === "boolean"
          ? typeof selection.value === "boolean"
          : descriptor?.options.some((option) => option.id === selection.value) === true;
      });
      const options = buildExplicitProviderOptionSelectionsFromDescriptors(
        getProviderOptionDescriptors({
          caps: model.capabilities ?? {},
          selections: supportedOptions,
        }),
        supportedOptions,
      );
      effective.defaultModelSelection = {
        instanceId: provider.instanceId,
        model: model.slug,
        ...(options ? { options } : {}),
      };
      sources.defaultModelSelection = "mesura";
    } else {
      const isUsable = (selection: ModelSelection | null): selection is ModelSelection =>
        selection !== null &&
        usableProviders.some(
          (candidate) =>
            candidate.instanceId === selection.instanceId &&
            candidate.models.some((model) => model.slug === selection.model && !model.isLegacy),
        );
      // Validate every fallback against this environment's catalog. A stale local
      // default must not turn a rejected portable model into another unavailable pick.
      if (!isUsable(effective.defaultModelSelection)) {
        effective.defaultModelSelection = isUsable(settings.defaultModelSelection)
          ? settings.defaultModelSelection
          : null;
        sources.defaultModelSelection = "environment";
        if (effective.defaultModelSelection === null) {
          const candidates = usableProviders.flatMap((candidate) =>
            candidate.models
              .filter(
                (model) =>
                  !model.isLegacy &&
                  (candidate.driver !== portable.provider || model.slug !== portable.model),
              )
              .map((model) => ({ provider: candidate, model })),
          );
          const fallback =
            candidates.find((candidate) => candidate.model.isDefault) ?? candidates[0];
          if (fallback) {
            effective.defaultModelSelection = {
              instanceId: fallback.provider.instanceId,
              model: fallback.model.slug,
            };
          }
        }
      }
      return {
        ...resolved,
        settings: effective,
        sources,
        modelDefaultWarning: `Repository model ${portable.provider}/${portable.model} has no available supporting default instance; using the new-thread fallback.`,
      };
    }
  }
  return { ...resolved, settings: effective, sources };
}

function applyProjectFile(
  resolved: ResolvedProjectSettings,
  projectFile: T3ProjectFile | null,
): ResolvedProjectSettings {
  let effective: Record<string, unknown> | null = null;
  let sources: Record<ProjectScopedServerSettingKey, ProjectSettingSource> | null = null;
  for (const key of Object.keys(PROJECT_FILE_BACKED_SETTINGS) as ProjectFileBackedSettingKey[]) {
    if (resolved.settings[key] !== null) continue;
    const { value, source } = resolveProjectFileBackedSetting(key, null, projectFile);
    effective ??= { ...resolved.settings };
    sources ??= { ...resolved.sources };
    effective[key] = value;
    sources[key] = source;
  }
  return effective === null || sources === null
    ? resolved
    : { ...resolved, settings: effective as ServerSettings, sources };
}

export function resolveProjectFileBackedSetting<K extends ProjectFileBackedSettingKey>(
  key: K,
  setting: ServerSettings[K],
  projectFile: T3ProjectFile | null,
): { value: ResolvedServerSettings[K]; source: ProjectSettingSource } {
  if (setting !== null) {
    return { value: setting as ResolvedServerSettings[K], source: "environment" };
  }
  const { field, builtIn } = PROJECT_FILE_BACKED_SETTINGS[key];
  const fromFile = projectFile?.[field] as ResolvedServerSettings[K] | undefined;
  return fromFile === undefined
    ? { value: builtIn as ResolvedServerSettings[K], source: "environment" }
    : { value: fromFile, source: "t3.json" };
}

function resolveProjectOverrides(
  settings: ServerSettings,
  projectId: ProjectId | null,
  project?: LegacyProjectSettingsFields | null,
): ResolvedProjectSettings {
  const stored = projectId === null ? undefined : settings.projectSettingsOverrides[projectId];
  const overrides: ProjectSettingsOverrides =
    project == null || settings.projectSettingsFolded
      ? (stored ?? EMPTY_OVERRIDES)
      : {
          ...(project.defaultModelSelection != null
            ? { defaultModelSelection: project.defaultModelSelection }
            : {}),
          ...(project.defaultThreadEnvMode != null
            ? { defaultThreadEnvMode: project.defaultThreadEnvMode }
            : {}),
          ...stored,
        };
  if (Object.keys(overrides).length === 0) {
    return { settings, sources: ENVIRONMENT_SOURCES, overrides: EMPTY_OVERRIDES };
  }
  const sources: Record<ProjectScopedServerSettingKey, ProjectSettingSource> = {
    ...ENVIRONMENT_SOURCES,
  };
  const effective: Record<string, unknown> = { ...settings };
  for (const key of PROJECT_SCOPED_SERVER_SETTING_KEYS) {
    if (!Object.hasOwn(overrides, key)) continue;
    const value = overrides[key];
    // Forward-compatible decoding can leave a present undefined, which is not an override.
    if (value === undefined) continue;
    // Sparse per-name overrides: the project adds to and switches the
    // environment's entries instead of replacing the whole value, so a server
    // or skill added to the environment later still reaches the project.
    if (key === "mcpServers") {
      effective[key] = mergeProjectMcpServers(settings.mcpServers, overrides.mcpServers);
      sources[key] = "project";
      continue;
    }
    if (key === "disabledSkills") {
      effective[key] = mergeProjectDisabledSkills(
        settings.disabledSkills,
        overrides.disabledSkills,
      );
      sources[key] = "project";
      continue;
    }
    if (
      (key === "textGenerationModelSelection" ||
        key === "sourceControlWriterModelSelection" ||
        key === "reviewGuideModelSelection" ||
        key === "defaultModelSelection") &&
      value !== undefined &&
      value !== null &&
      !(
        key === "textGenerationModelSelection" || key === "sourceControlWriterModelSelection"
          ? resolveTextGenerationSelectionEnabled
          : resolveProjectProviderInstanceEnabled
      )(settings, projectId, (value as ModelSelection).instanceId)
    ) {
      continue;
    }
    // Clients resolve a hidden model to the catalog's first visible one, so a
    // hidden project default would silently pick a model nobody chose.
    // Custom models stay visible even when listed as hidden, as in the clients.
    if (key === "defaultModelSelection" && value !== null) {
      const { instanceId, model } = value as ModelSelection;
      const config = settings.providerInstances[instanceId]?.config as
        | { customModels?: unknown }
        | undefined;
      if (
        settings.providerModelPreferences?.[instanceId]?.hiddenModels?.includes(model) &&
        !readCustomModelEntries(config?.customModels).some((entry) => entry.slug === model)
      ) {
        continue;
      }
    }
    effective[key] = value;
    sources[key] = "project";
  }
  const textGeneration = effective.textGenerationModelSelection as ModelSelection;
  if (!resolveTextGenerationSelectionEnabled(settings, projectId, textGeneration.instanceId)) {
    const fallback = fallbackTextGenerationModelSelection(
      settings.providerInstances,
      (instanceId) => resolveProjectProviderInstanceEnabled(settings, projectId, instanceId),
      { defaultModelSelection: effective.defaultModelSelection as ModelSelection | null },
    );
    if (fallback !== null) effective.textGenerationModelSelection = fallback;
  }
  return { settings: effective as ServerSettings, sources, overrides };
}

/**
 * The environment's servers with a project's entries applied by name: an
 * entry with a transport adds or replaces a server, one without only switches
 * the inherited server. A switch for a server the environment no longer has
 * is dropped.
 */
function mergeProjectMcpServers(
  environment: McpServers,
  project: McpServerProjectOverrides | undefined,
): McpServers {
  if (project === undefined) return environment;
  const merged: Record<string, McpServerConfig> = { ...environment };
  for (const [name, entry] of Object.entries(project)) {
    if (entry.transport !== undefined) {
      merged[name] = { enabled: entry.enabled, transport: entry.transport };
      continue;
    }
    const inherited = Object.hasOwn(environment, name) ? environment[name] : undefined;
    if (inherited !== undefined) merged[name] = { ...inherited, enabled: entry.enabled };
  }
  return merged as McpServers;
}

/**
 * The environment's disabled skills with a project's per-name switches
 * applied. Names match ignoring case, as agents and the composer match them.
 */
export function mergeProjectDisabledSkills(
  environment: DisabledSkills,
  project: DisabledSkillsProjectOverride | undefined,
): DisabledSkills {
  if (project === undefined) return environment;
  const disabled = new Map(environment.map((name) => [name.toLowerCase(), name]));
  for (const [name, off] of Object.entries(project)) {
    if (off) disabled.set(name.toLowerCase(), disabled.get(name.toLowerCase()) ?? name);
    else disabled.delete(name.toLowerCase());
  }
  return [...disabled.values()].sort();
}

/** New name-only projects use their checkout until the first thread, even when the default is worktree. */
export function resolveNewThreadEnvMode(input: {
  readonly projectSettings: ResolvedProjectSettings<ResolvedServerSettings>;
  readonly workspaceRoot: string | null;
  readonly newProjectsRoot: string | null | undefined;
  readonly projectHasThreads: boolean;
}): ThreadEnvMode {
  const configured = input.projectSettings.settings.defaultThreadEnvMode;
  if (
    configured === "local" ||
    input.projectHasThreads ||
    input.projectSettings.sources.defaultThreadEnvMode !== "environment" ||
    input.workspaceRoot === null ||
    input.newProjectsRoot == null
  ) {
    return configured;
  }
  const root = normalizeProjectPathForComparison(input.newProjectsRoot);
  const folder = normalizeProjectPathForComparison(input.workspaceRoot);
  const separator = isWindowsAbsolutePath(root) ? "\\" : "/";
  const prefix = root.endsWith(separator) ? root : `${root}${separator}`;
  const isNewProjectFolder =
    folder.startsWith(prefix) &&
    folder.length > prefix.length &&
    !folder.slice(prefix.length).includes(separator);
  return isNewProjectFolder ? "local" : configured;
}

/** Worktree mode needs a repository: the project folder, or a folder the project tracks. */
export function resolveSendEnvMode(input: {
  readonly requestedEnvMode: ThreadEnvMode;
  readonly isGitRepo: boolean;
  readonly tracksGitRepositories?: boolean;
}): ThreadEnvMode {
  return input.isGitRepo || input.tracksGitRepositories === true ? input.requestedEnvMode : "local";
}

export function clearProjectSettingsOverrides(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectId: ProjectId,
  keys: readonly ProjectScopedServerSettingKey[],
): ProjectSettingsOverrides | null {
  const current = settings.projectSettingsOverrides[projectId];
  if (current === undefined) return null;
  const next = { ...current };
  for (const key of keys) delete next[key];
  return Object.keys(next).length === 0 ? null : next;
}

export function resolveWorktreeCleanup(
  settings: ServerSettings,
  projectId: ProjectId | null,
): WorktreeCleanupRules {
  const policy = resolveProjectSettings(settings, projectId).settings.worktreeCleanup;
  if (policy?.mode === "custom") return policy.rules;
  if (policy?.mode === "off")
    return {
      worktreeKeepWhen: settings.storageCleanup.worktreeKeepWhen,
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
    };
  const {
    worktreeKeepWhen,
    worktreeAfterDays,
    worktreeSettledAfterDays,
    worktreeOnMerge,
    worktreeOnDelete,
    worktreeUnchanged,
  } = settings.storageCleanup;
  return {
    worktreeKeepWhen,
    worktreeAfterDays,
    worktreeSettledAfterDays,
    worktreeOnMerge,
    worktreeOnDelete,
    worktreeUnchanged,
  };
}
