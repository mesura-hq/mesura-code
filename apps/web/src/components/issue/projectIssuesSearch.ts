import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { ISSUE_LIST_MAX_EXCLUDED_PROJECTS } from "@t3tools/contracts/issue";

import { readProjects } from "../../state/entities";
import { type IssueListPreferences, readIssueListPreferences } from "./issueListPreferences";

/**
 * Mesura: the Issues page for one project, by hiding every other one. The scope lives only in
 * the URL, so the filters the page saved stay as they are.
 */
export function projectIssuesSearch(
  saved: IssueListPreferences,
  projects: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }>,
  projectRef: ScopedProjectRef,
): IssueListPreferences {
  const hideProjects = projects
    .filter(
      (project) =>
        project.environmentId !== projectRef.environmentId || project.id !== projectRef.projectId,
    )
    .map((project) => [project.environmentId, project.id] as const)
    .slice(0, ISSUE_LIST_MAX_EXCLUDED_PROJECTS);
  return { ...saved, hideProjects: hideProjects.length > 0 ? hideProjects : undefined };
}

/** The search that opens the Issues page from a thread: its project's issues, else the saved list. */
export function readThreadIssuesSearch(projectRef: ScopedProjectRef | null): IssueListPreferences {
  const saved = readIssueListPreferences();
  return projectRef === null ? saved : projectIssuesSearch(saved, readProjects(), projectRef);
}
