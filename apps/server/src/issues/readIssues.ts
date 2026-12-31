import {
  IssueReadError,
  issueRepositoryUrl,
  type IssueReference,
  type IssueReferenceInput,
} from "@t3tools/contracts/issues";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as GitHubIssueCli from "./GitHubIssueCli.ts";

const decodeRepository = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ nameWithOwner: Schema.String, url: Schema.String })),
);
/** The fields of GitHub's REST issue record that tell an issue from a pull request. */
const decodeReferenceRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      number: Schema.Int,
      html_url: Schema.String,
      pull_request: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
    }),
  ),
);
const isIssueReadError = Schema.is(IssueReadError);

const resolveProjectRepository = Effect.fn("issues.resolveProjectRepository")(function* (
  projectId: IssueReferenceInput["projectId"],
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const project = yield* (
    projects
      .getShell(projectId)
      // oxlint-disable-next-line t3code/require-error-cause -- The RPC error omits the project store's database details.
      .pipe(Effect.mapError(() => new IssueReadError({ message: "Could not read this project." })))
  );
  if (Option.isNone(project))
    return yield* new IssueReadError({ message: "This project is no longer available." });
  const cwd = project.value.workspaceRoot;
  // The V2 project store keeps shells without enrichment, so the identity
  // comes from the resolver the shell stream enriches them with.
  const identity = yield* (yield* RepositoryIdentityResolver.RepositoryIdentityResolver).resolve(
    cwd,
  );
  if (identity?.provider && identity.provider !== "github") {
    return yield* new IssueReadError({
      message: "Issues are available for GitHub repositories only.",
    });
  }
  const github = yield* GitHubIssueCli.GitHubIssueCli;
  // Without a recorded identity, `gh` reads the checkout's default remote. A recorded one decides
  // the repository, and one that is incomplete or names two repositories is refused rather than
  // left to that default, which in a fork with an `upstream` remote is the fork.
  const repositoryUrl = identity ? issueRepositoryUrl(identity) : null;
  if (identity && repositoryUrl === null) {
    return yield* new IssueReadError({
      message: "This project's recorded repository is incomplete or inconsistent.",
    });
  }
  const expected =
    repositoryUrl === null
      ? null
      : new URL(repositoryUrl).pathname.replace(/^\/+|\/+$/gu, "").replace(/\.git$/u, "");
  const output = yield* github.execute({
    cwd,
    args: [
      "repo",
      "view",
      ...(repositoryUrl ? [repositoryUrl] : []),
      "--json",
      "nameWithOwner,url",
    ],
  });
  const repository = yield* decodeRepository(output.stdout).pipe(
    Effect.mapError(
      // oxlint-disable-next-line t3code/require-error-cause -- The decode failure can include the provider response body.
      () => new IssueReadError({ message: "GitHub returned an invalid repository." }),
    ),
  );
  if (expected !== null && repository.nameWithOwner.toLowerCase() !== expected.toLowerCase()) {
    return yield* new IssueReadError({
      message: `GitHub answered with ${repository.nameWithOwner} instead of this project's ${expected}.`,
    });
  }
  return { github, cwd, repository };
});

/** Truncated output is never valid JSON; report the size limit instead of a decode failure. */
const failWhenTruncated = Effect.fn("issues.failWhenTruncated")(function* (
  output: { readonly stdoutTruncated: boolean },
  message: string,
) {
  if (output.stdoutTruncated) return yield* new IssueReadError({ message });
});

function readError(error: { readonly message: string }) {
  return isIssueReadError(error) ? error : new IssueReadError({ message: error.message });
}

/**
 * Whether an issue number of the project's repository names an issue or a pull request. GitHub's
 * REST issue endpoint answers for both and marks a pull request with `pull_request`, so the
 * answer is GitHub's, never a guess from the URL a reader clicked.
 */
export const resolveIssueReference = Effect.fn("issues.resolveReference")(function* (
  input: IssueReferenceInput,
) {
  const { github, cwd, repository } = yield* resolveProjectRepository(input.projectId);
  const repositoryUrl = new URL(repository.url);
  const output = yield* github.execute({
    cwd,
    args: [
      "api",
      "--hostname",
      repositoryUrl.host,
      "--jq",
      "{number: .number, html_url: .html_url, pull_request: .pull_request}",
      `repos/${repository.nameWithOwner}/issues/${input.number}`,
    ],
    maxOutputBytes: 100_000,
  });
  yield* failWhenTruncated(output, "GitHub returned an unexpectedly large reference.");
  const record = yield* decodeReferenceRecord(output.stdout).pipe(
    Effect.mapError(
      // oxlint-disable-next-line t3code/require-error-cause -- The decode failure can include the provider response body.
      () => new IssueReadError({ message: "GitHub returned an invalid issue reference." }),
    ),
  );
  const kind: IssueReference["kind"] =
    record.pull_request === undefined || record.pull_request === null ? "issue" : "pull-request";
  const expected = `${repository.url.replace(/\/+$/u, "")}/${kind === "issue" ? "issues" : "pull"}/${input.number}`;
  if (record.number !== input.number || record.html_url.toLowerCase() !== expected.toLowerCase()) {
    return yield* new IssueReadError({
      message: `GitHub did not return #${input.number} of ${repository.nameWithOwner}.`,
    });
  }
  return {
    kind,
    number: input.number,
    url: record.html_url,
    repository: repository.nameWithOwner,
  } satisfies IssueReference;
}, Effect.mapError(readError));
