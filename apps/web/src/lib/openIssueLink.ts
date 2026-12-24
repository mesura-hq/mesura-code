import { findProjectForChangeRequest } from "@t3tools/client-runtime/change-request-links";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveIssueLinkTarget } from "@t3tools/client-runtime/issue-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { IssueTrackerConnectionList } from "@t3tools/contracts/issue";
import { issueRepositoryUrl, type IssueReference } from "@t3tools/contracts/issues";
import { useNavigate } from "@tanstack/react-router";
import { type MouseEvent, useCallback, useEffect, useMemo, useRef } from "react";

import { readIssueListPreferences } from "../components/issue/issueListPreferences";
import {
  type LinkActivationModifiers,
  shouldOpenPullRequestExternally,
} from "./openPullRequestLink";
import { ISSUES_PANEL_REF, PULL_REQUESTS_PANEL_REF, useRightPanelStore } from "../rightPanelStore";
import { agentReplyReferenceExtensions } from "../components/pullRequest/pullRequestMarkdown.logic";
import type { MarkdownExtensions } from "../markdown/wordsHast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProjects, useProjects, useQuietThreadShellSelector } from "../state/entities";
import { useEnvironment } from "../state/environments";
import { issueReference } from "../state/issues";
import { environmentServerConfigsAtom } from "../state/server";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";

/**
 * Opens an issue link beside the thread, and says whether it did. Anything else — a host no
 * project here is on, a link that merely looks like one — is left alone for the caller to handle
 * as the ordinary link it is. Mirrors `useOpenChangeRequestLink`: a reader following a link the
 * agent wrote is reading the thread, and should still be reading it afterwards.
 */
export function useOpenIssueLink(
  threadRef?: ScopedThreadRef,
  panelRef?: ScopedThreadRef,
): (
  event: Pick<MouseEvent<HTMLElement>, "preventDefault" | "stopPropagation"> &
    LinkActivationModifiers,
  targetUrl: string,
  targetEnvironmentId?: EnvironmentId,
  trackers?: IssueTrackerConnectionList,
) => boolean {
  const navigate = useNavigate();
  return (event, targetUrl, targetEnvironmentId, trackers) => {
    // Mesura: every modifier keeps an issue link ordinary, as it does a pull request link.
    if (shouldOpenPullRequestExternally(event)) return false;
    const resolvedPanelRef = panelRef ?? threadRef;
    // A list page's panel ref is a placeholder, not an environment; the link names its own.
    const environmentId = threadRef?.environmentId ?? targetEnvironmentId;
    if (resolvedPanelRef === undefined || environmentId === undefined) return false;
    // Read at click time so config/project pushes do not re-render every mounted markdown block.
    const serverConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
    if (serverConfigs.get(environmentId)?.environment.capabilities.issues !== true) return false;
    const target = resolveIssueLinkTarget({
      url: targetUrl,
      projects: readProjects().filter((project) => project.environmentId === environmentId),
      trackers,
    });
    if (target === null) return false;
    event.preventDefault();
    event.stopPropagation();
    const surface = {
      projectId: target.ref.projectId,
      tracker: target.ref.tracker,
      ...(target.ref.host === undefined ? {} : { host: target.ref.host }),
      scope: target.ref.scope,
      key: target.ref.key,
      url: targetUrl,
    };
    // A list page's panel is the Issues page's: the pull request list's own panel shows pull
    // requests only. Opening the tab here, not only through the URL, also brings back one that
    // is already open.
    if (resolvedPanelRef === PULL_REQUESTS_PANEL_REF || resolvedPanelRef === ISSUES_PANEL_REF) {
      useRightPanelStore.getState().openIssue(ISSUES_PANEL_REF, { ...surface, environmentId });
      const selection = {
        selectedEnvironmentId: environmentId,
        selectedProjectId: target.ref.projectId,
        ...(target.ref.host === undefined ? {} : { selectedHost: target.ref.host }),
        tracker: target.ref.tracker,
        scope: target.ref.scope,
        key: target.ref.key,
      };
      // Already on the Issues page, the list keeps the filters it is showing.
      if (window.location.pathname === "/issues") {
        void navigate({
          from: "/issues",
          to: "/issues",
          search: (previous) => ({ ...previous, ...selection }),
        });
      } else {
        void navigate({ to: "/issues", search: { ...readIssueListPreferences(), ...selection } });
      }
      return true;
    }
    useRightPanelStore.getState().openIssue(resolvedPanelRef, {
      ...(resolvedPanelRef.environmentId === environmentId ? {} : { environmentId }),
      ...surface,
    });
    return true;
  };
}

// Mesura: agent issue references. A GitHub `/issues/N` link or a `#N` autolink is classified by
// the server's bounded `issues.resolve-reference` read on click, so a pull request behind the
// number opens the pull-request surface and an issue opens upstream's issue tab.

/**
 * The repository and number behind a GitHub issue URL, or null for anything else. GitHub serves
 * pull requests under `/issues/` too, so this names a number, not a kind: only the server's
 * classification can say which surface opens it.
 */
type ChangeRequestLink = NonNullable<
  ReturnType<typeof sourceControlClients.parseChangeRequestUrl>
>["link"];

export function parseIssueUrl(targetUrl: string): ChangeRequestLink | null {
  const candidate = pullRequestCandidateUrlFromReferenceAutolink(targetUrl);
  return candidate === null
    ? null
    : (sourceControlClients.parseChangeRequestUrl(candidate)?.link ?? null);
}

/** GitHub serves pull requests under `/issues/` too: read such a link as a pull request URL. */
function pullRequestCandidateUrlFromReferenceAutolink(targetUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(targetUrl);
  } catch {
    return null;
  }
  const hostname = url.hostname.toLowerCase();
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    !(hostname === "github.com" || hostname.split(".").includes("github"))
  ) {
    return null;
  }
  const match = /^\/([^/]+\/[^/]+)\/issues\/(\d+)(?:\/|$)/u.exec(url.pathname);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  url.pathname = `/${match[1]}/pull/${match[2]}`;
  return url.toString();
}

/**
 * The project of the given environment whose recorded GitHub repository is exactly the link's.
 * Another environment holding the same repository, or another repository on the same host, is
 * never borrowed: the read runs on the thread's own server with that project's repository.
 */
export function findProjectForIssueLink(
  projects: ReadonlyArray<EnvironmentProject>,
  environmentId: EnvironmentId,
  link: ChangeRequestLink,
): EnvironmentProject | undefined {
  return findProjectForChangeRequest(
    projects.filter(
      (project) =>
        project.environmentId === environmentId &&
        project.repositoryIdentity?.provider === "github",
    ),
    link,
  );
}

/** Only a plain primary activation is followed in the app; any modifier keeps the link a link. */
export function shouldInterceptIssueLinkClick(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "button">,
): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/** Whether GitHub's answer names the clicked number of the clicked repository, as an issue or a PR. */
function answersLink(reference: IssueReference, link: ChangeRequestLink): boolean {
  const answered =
    reference.kind === "issue"
      ? parseIssueUrl(reference.url)
      : (sourceControlClients.parseChangeRequestUrl(reference.url)?.link ?? null);
  return (
    answered !== null &&
    reference.number === link.number &&
    answered.number === link.number &&
    answered.host === link.host &&
    answered.repository === link.repository
  );
}

/**
 * The newest activation per thread, shared by every message of that thread: a click in one
 * message makes a slower answer for a click in another one stale. The owner is the message that
 * started it, so a message leaving the screen drops only an activation it still owns.
 */
const latestActivationByThread = new Map<string, { token: number; owner: object }>();
let nextActivationToken = 0;

/**
 * Follows an issue reference in a thread's messages into the Issues surface beside the thread,
 * or the pull-request surface when GitHub says the number is a pull request. The classification
 * is read once per click; nothing is read, opened or saved while a message renders.
 */
export function useOpenIssueReference(
  threadRef: ScopedThreadRef | undefined,
  handlers: {
    /** Opens a canonical pull-request URL in the app and says whether it did. */
    readonly openChangeRequest: (url: string) => boolean;
    /** Follows the original URL as the ordinary link it is. */
    readonly openFallback: (url: string) => Promise<void>;
  },
) {
  const projects = useProjects();
  const environment = useEnvironment(threadRef?.environmentId ?? null);
  const resolve = useAtomQueryRunner(issueReference, {
    reportFailure: false,
    reportDefect: false,
  });
  const owner = useRef({});
  const threadKey = threadRef === undefined ? null : scopedThreadKey(threadRef);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cleanup only: an unmounting message drops the activation it still owns
  useEffect(
    () => () => {
      if (threadKey !== null && latestActivationByThread.get(threadKey)?.owner === owner.current) {
        latestActivationByThread.delete(threadKey);
      }
    },
    [threadKey],
  );
  // A stale capability from before a disconnect is not a yes: only a connected server that
  // advertises the resolver is sent the read.
  const capabilities = environment?.serverConfig?.environment.capabilities;
  const canResolve =
    environment?.connection.phase === "connected" &&
    capabilities?.issues === true &&
    capabilities.issueReferences === true;

  const targetOf = useCallback(
    (href: string) => {
      if (threadRef === undefined || !canResolve) return null;
      const link = parseIssueUrl(href);
      if (link === null) return null;
      const project = findProjectForIssueLink(projects, threadRef.environmentId, link);
      return project === undefined ? null : { link, project };
    },
    [canResolve, projects, threadRef],
  );

  const { openChangeRequest, openFallback } = handlers;
  const open = useCallback(
    (
      event: Pick<
        MouseEvent,
        "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "button" | "preventDefault"
      > &
        Pick<MouseEvent, "stopPropagation">,
      href: string,
    ): boolean => {
      if (threadRef === undefined || threadKey === null || !shouldInterceptIssueLinkClick(event))
        return false;
      const target = targetOf(href);
      if (target === null) return false;
      event.preventDefault();
      event.stopPropagation();
      const token = (nextActivationToken += 1);
      latestActivationByThread.set(threadKey, { token, owner: owner.current });
      // Any panel choice the reader makes while GitHub answers — a file, a pull request, closing
      // the panel — is newer than this click; automatic panel updates do not count.
      const panelRevision = useRightPanelStore.getState().getUserActionRevision(threadRef);
      const { link, project } = target;
      void resolve({
        environmentId: threadRef.environmentId,
        input: { projectId: project.id, number: link.number },
      })
        .then(async (result) => {
          if (latestActivationByThread.get(threadKey)?.token !== token) return;
          latestActivationByThread.delete(threadKey);
          if (
            isAtomCommandInterrupted(result) ||
            useRightPanelStore.getState().getUserActionRevision(threadRef) !== panelRevision
          )
            return;
          if (result._tag === "Success" && answersLink(result.value, link)) {
            if (result.value.kind === "issue") {
              // Mesura: the answer opens upstream's issue tab, keyed the way its own links are.
              const issue = resolveIssueLinkTarget({
                url: result.value.url,
                projects: projects.filter(
                  (candidate) => candidate.environmentId === threadRef.environmentId,
                ),
                preferredProjectId: project.id,
              });
              if (issue !== null) {
                useRightPanelStore.getState().openIssue(threadRef, {
                  projectId: issue.ref.projectId,
                  tracker: issue.ref.tracker,
                  ...(issue.ref.host === undefined ? {} : { host: issue.ref.host }),
                  scope: issue.ref.scope,
                  key: issue.ref.key,
                  url: result.value.url,
                });
                return;
              }
              // A project whose identity names no tracker scope cannot key an issue tab; the
              // reader follows the link instead of a pull request surface for an issue.
            } else if (openChangeRequest(result.value.url)) return;
          }
          // Unreadable, or an answer about something else: the reader still gets where the
          // link points, never a different repository's or number's surface.
          await openFallback(href);
        })
        .catch((error: unknown) => {
          console.error("[issue-reference] failed to open link", error);
        });
      return true;
    },
    [openChangeRequest, openFallback, projects, resolve, targetOf, threadKey, threadRef],
  );

  return useMemo(() => ({ targetOf, open }), [open, targetOf]);
}

/** One extension object per repository: chat Markdown caches its renderers by identity. */
const issueReferenceExtensions = new Map<string, MarkdownExtensions>();

const selectShellProjectId = (shell: EnvironmentThreadShell | null) => shell?.projectId ?? null;

/**
 * Markdown extensions that link `#123` in agent prose to the thread project's repository (never
 * one read from a title or working directory), or none when it is unknown. `enabled: false`
 * returns none for a streaming message: any extension turns off incremental parsing.
 */
export function useIssueReferenceAutolinks(
  threadRef: ScopedThreadRef | null | undefined,
  enabled: boolean,
): MarkdownExtensions | undefined {
  const projectId = useQuietThreadShellSelector(threadRef ?? null, selectShellProjectId);
  const projects = useProjects();
  const project =
    projectId === null || threadRef == null
      ? undefined
      : projects.find(
          (candidate) =>
            candidate.environmentId === threadRef.environmentId && candidate.id === projectId,
        );
  const repositoryUrl =
    project?.repositoryIdentity?.provider === "github"
      ? issueRepositoryUrl(project.repositoryIdentity)
      : null;
  if (repositoryUrl === null || !enabled) return undefined;
  let extensions = issueReferenceExtensions.get(repositoryUrl);
  if (extensions === undefined) {
    extensions = agentReplyReferenceExtensions(repositoryUrl);
    issueReferenceExtensions.set(repositoryUrl, extensions);
  }
  return extensions;
}
