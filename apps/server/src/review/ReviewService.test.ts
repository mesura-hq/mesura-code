import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import { EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as ReviewService from "./ReviewService.ts";

function layer(input: {
  readonly workspaceRoot: string;
  readonly baseDir: string;
  readonly detectCalls?: Array<{ readonly cwd: string }>;
  readonly worktreesDirectory?: string;
  readonly previousWorktreesDirectories?: ReadonlyArray<string>;
  readonly projectRoots?: ReadonlyArray<string> | "unavailable";
  readonly gitRepositoryRoot?: string | null;
  readonly gitCalls?: Array<{ readonly cwd: string; readonly operation: string }>;
  /** Tracked by the first project. */
  readonly trackedFolders?: ReadonlyArray<string>;
  readonly threadWorktrees?: ReadonlyArray<{ worktreePath: string; deleted?: boolean }>;
}) {
  const projectRoots = input.projectRoots ?? [];
  const sqlite = SqlitePersistence.layerMemory;
  const projectStore =
    projectRoots === "unavailable"
      ? Layer.effect(
          ProjectStore.ProjectStoreV2,
          Effect.map(ProjectStore.ProjectStoreV2, (store) =>
            ProjectStore.ProjectStoreV2.of({
              ...store,
              listShells: () =>
                Effect.fail(
                  new ProjectStore.ProjectStoreV2Error({ operation: "list", cause: "offline" }),
                ),
            }),
          ),
        ).pipe(Layer.provide(ProjectStore.layer), Layer.provide(sqlite))
      : Layer.effectDiscard(
          Effect.gen(function* () {
            const projects = yield* ProjectStore.ProjectStoreV2;
            for (const [index, root] of projectRoots.entries()) {
              const id = ProjectId.make(`project-${index}`);
              yield* projects.apply({
                aggregateKind: "project",
                aggregateId: id,
                sequence: 1,
                eventId: EventId.make(`event-review-project-${index}`),
                type: "project.created",
                occurredAt: "2026-01-01T00:00:00.000Z",
                commandId: null,
                causationEventId: null,
                correlationId: null,
                metadata: {},
                payload: {
                  projectId: id,
                  title: `Project ${index}`,
                  workspaceRoot: root,
                  ...(index === 0 && input.trackedFolders !== undefined
                    ? {
                        trackedFolders: input.trackedFolders.map((path) => ({
                          path,
                          name: path,
                        })),
                      }
                    : {}),
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                },
              });
            }
          }),
        ).pipe(Layer.provideMerge(ProjectStore.layer), Layer.provide(sqlite));
  const serverConfig = ServerConfig.layerTest(input.workspaceRoot, input.baseDir);
  // Mesura: the working tree panel reads Git through `execute`; `gitRepositoryRoot` scripts it.
  const gitDriver = Layer.effect(
    GitVcsDriver.GitVcsDriver,
    Effect.map(GitVcsDriver.GitVcsDriver, (git) =>
      GitVcsDriver.GitVcsDriver.of({
        ...git,
        execute: (request) =>
          Effect.suspend(() => {
            input.gitCalls?.push({ cwd: request.cwd, operation: request.operation });
            if (input.gitRepositoryRoot === undefined) return git.execute(request);
            return Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(input.gitRepositoryRoot === null ? 128 : 0),
              stdout:
                request.operation === "GitWorkingTreeChanges.root"
                  ? `${input.gitRepositoryRoot}\n`
                  : request.operation === "GitWorkingTreeChanges.status"
                    ? "# branch.head main\0? owned.txt\0"
                    : "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }),
      }),
    ),
  ).pipe(
    Layer.provide(GitVcsDriver.layer),
    Layer.provide(serverConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ReviewService.layer.pipe(
    Layer.provide(KnownWorkspaces.layer),
    Layer.provide(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          for (const [index, thread] of (input.threadWorktrees ?? []).entries()) {
            yield* sql`
              INSERT INTO orchestration_v2_projection_threads (
                thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
                created_at, updated_at, deleted_at, payload_json
              ) VALUES (
                ${`thread-${index}`}, 'project-0', 'Thread', 'codex', 'full-access', 'default',
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
                ${thread.deleted ? "2026-01-02T00:00:00.000Z" : null},
                ${JSON.stringify({ worktreePath: thread.worktreePath })}
              )
            `;
          }
        }),
      ).pipe(Layer.provideMerge(sqlite)),
    ),
    Layer.provide(projectStore),
    Layer.provide(
      Layer.effect(
        VcsDriverRegistry.VcsDriverRegistry,
        Effect.map(VcsDriverRegistry.VcsDriverRegistry, (registry) =>
          VcsDriverRegistry.VcsDriverRegistry.of({
            ...registry,
            detect: (request) =>
              Effect.suspend(() => {
                input.detectCalls?.push({ cwd: request.cwd });
                return registry.detect(request);
              }),
          }),
        ),
      ).pipe(
        Layer.provide(VcsDriverRegistry.layer),
        Layer.provide(VcsProcess.layer),
        Layer.provide(serverConfig),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provide(gitDriver),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        worktreesDirectory: input.worktreesDirectory ?? "",
        previousWorktreesDirectories: [...(input.previousWorktreesDirectories ?? [])],
      }),
    ),
    Layer.provide(serverConfig),
    Layer.provideMerge(NodeServices.layer),
  );
}

const externalProjectFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fixtureRoot = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-review-project-" });
  const workspaceRoot = path.join(fixtureRoot, "server");
  const baseDir = path.join(fixtureRoot, "base");
  const projectRoot = path.join(fixtureRoot, "project");
  const projectChild = path.join(projectRoot, "packages", "app");
  const sibling = path.join(fixtureRoot, "project-sibling");
  for (const directory of [workspaceRoot, baseDir, projectChild, sibling]) {
    yield* fs.makeDirectory(directory, { recursive: true });
  }
  yield* fs.writeFileString(path.join(projectRoot, "owned.txt"), "one\ntwo\n");
  return { fs, path, fixtureRoot, workspaceRoot, baseDir, projectRoot, projectChild, sibling };
});

describe("ReviewService", () => {
  it.effect.each(["root", "descendant"] as const)(
    "registered project review authorizes external %s previews",
    (location) =>
      Effect.gen(function* () {
        const fixture = yield* externalProjectFixture;
        const cwd = location === "root" ? fixture.projectRoot : fixture.projectChild;
        const detectCalls: Array<{ readonly cwd: string }> = [];
        const result = yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          return yield* review.getDiffPreview({ cwd });
        }).pipe(
          Effect.provide(layer({ ...fixture, projectRoots: [fixture.projectRoot], detectCalls })),
        );
        assert.strictEqual(result.cwd, cwd);
        assert.deepStrictEqual(result.sources, []);
        assert.deepStrictEqual(detectCalls, [{ cwd }]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["root", "descendant"] as const)(
    "registered project review reads and streams external %s working-tree rows",
    (location) =>
      Effect.gen(function* () {
        const fixture = yield* externalProjectFixture;
        const cwd = location === "root" ? fixture.projectRoot : fixture.projectChild;
        const gitCalls: Array<{ readonly cwd: string; readonly operation: string }> = [];
        yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          const result = yield* review.getWorkingTreeChanges({ cwd });
          assert.strictEqual(result.isRepo, true);
          assert.strictEqual(result.repositoryRoot, fixture.projectRoot);
          assert.strictEqual(result.files[0]?.path, "owned.txt");
          assert.strictEqual(result.files[0]?.unstaged.insertions, 2);
          const streamed = yield* Stream.runHead(review.subscribeWorkingTreeChanges({ cwd }));
          assert.deepStrictEqual(Option.getOrThrow(streamed), result);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layer({
              ...fixture,
              projectRoots: [fixture.projectRoot],
              gitRepositoryRoot: fixture.projectRoot,
              gitCalls,
            }),
          ),
        );
        assert.isTrue(gitCalls.length > 0);
        assert.isTrue(gitCalls.every((call) => call.cwd === cwd));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "passes a missing tracked folder to repository detection for Git status and review",
    () =>
      Effect.gen(function* () {
        const fixture = yield* externalProjectFixture;
        const cwd = fixture.path.join(fixture.fixtureRoot, "missing-folder");
        yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          const status = yield* review.getWorkingTreeChanges({ cwd });
          assert.isFalse(status.isRepo);
          assert.deepStrictEqual(status.files, []);
          const streamed = yield* Stream.runHead(review.subscribeWorkingTreeChanges({ cwd }));
          assert.deepStrictEqual(Option.getOrThrow(streamed), status);
          assert.deepStrictEqual((yield* review.getBranchCommits({ cwd })).commits, []);
          const result = yield* Effect.result(
            review.getDiffFileContents({
              cwd,
              sourceKind: "working-tree",
              changeType: "change",
              baseRef: "HEAD",
              headRef: null,
              oldPath: "owned.txt",
              newPath: "owned.txt",
            }),
          );
          assert.equal(
            result._tag === "Failure" && result.failure._tag,
            "VcsUnsupportedOperationError",
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layer({
              ...fixture,
              projectRoots: [fixture.projectRoot],
              trackedFolders: [cwd],
              gitRepositoryRoot: null,
            }),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("registered project review canonicalizes a registered symlink root", () =>
    Effect.gen(function* () {
      const fixture = yield* externalProjectFixture;
      const alias = fixture.path.join(fixture.fixtureRoot, "project-alias");
      yield* fixture.fs.symlink(fixture.projectRoot, alias);
      const result = yield* Effect.gen(function* () {
        const review = yield* ReviewService.ReviewService;
        return yield* review.getDiffPreview({ cwd: fixture.projectChild });
      }).pipe(Effect.provide(layer({ ...fixture, projectRoots: [alias] })));
      assert.strictEqual(result.cwd, fixture.projectChild);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    "sibling",
    "unregistered",
    "unavailable-store",
    "invalid-root",
    "symlink-escape",
  ] as const)("registered project review denies %s across every public read", (scenario) =>
    Effect.gen(function* () {
      const fixture = yield* externalProjectFixture;
      let cwd = fixture.projectRoot;
      let projectRoots: ReadonlyArray<string> | "unavailable" = [fixture.projectRoot];
      if (scenario === "sibling") cwd = fixture.sibling;
      if (scenario === "unregistered") projectRoots = [];
      if (scenario === "unavailable-store") projectRoots = "unavailable";
      if (scenario === "invalid-root") projectRoots = [`${fixture.projectRoot}\0invalid`];
      if (scenario === "symlink-escape") {
        cwd = fixture.path.join(fixture.projectRoot, "escape");
        yield* fixture.fs.symlink(fixture.sibling, cwd);
      }
      const detectCalls: Array<{ readonly cwd: string }> = [];
      const gitCalls: Array<{ readonly cwd: string; readonly operation: string }> = [];
      yield* Effect.gen(function* () {
        const review = yield* ReviewService.ReviewService;
        // These assertions inspect only failures. Normalize unused successful
        // values so every attempt has the same success type.
        const attempts = [
          ["ReviewService.getDiffPreview", review.getDiffPreview({ cwd }).pipe(Effect.asVoid)],
          [
            "ReviewService.getDiffFileContents",
            review
              .getDiffFileContents({
                cwd,
                sourceKind: "working-tree",
                changeType: "change",
                baseRef: "HEAD",
                headRef: null,
                oldPath: "owned.txt",
                newPath: "owned.txt",
              })
              .pipe(Effect.asVoid),
          ],
          [
            "ReviewService.getWorkingTreeChanges",
            review.getWorkingTreeChanges({ cwd }).pipe(Effect.asVoid),
          ],
          [
            "ReviewService.subscribeWorkingTreeChanges",
            Stream.runHead(review.subscribeWorkingTreeChanges({ cwd })).pipe(Effect.asVoid),
          ],
        ] as const;
        for (const [operation, attempt] of attempts) {
          const result = yield* Effect.result(attempt);
          if (result._tag !== "Failure") {
            assert.fail(`Expected ${operation} to deny ${scenario} before any repository read.`);
          }
          const error = result.failure;
          assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
          if (error._tag !== "VcsRepositoryDetectionError") {
            assert.fail("Expected the workspace denial error before checking its cwd.");
          }
          assert.strictEqual(error.operation, operation);
          assert.strictEqual(error.cwd, cwd);
        }
      }).pipe(Effect.provide(layer({ ...fixture, projectRoots, detectCalls, gitCalls })));
      assert.deepStrictEqual(detectCalls, []);
      assert.deepStrictEqual(gitCalls, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "registered project review retains configured-root access when the store is unavailable",
    () =>
      Effect.gen(function* () {
        const fixture = yield* externalProjectFixture;
        const result = yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          return yield* review.getDiffPreview({ cwd: fixture.workspaceRoot });
        }).pipe(Effect.provide(layer({ ...fixture, projectRoots: "unavailable" })));
        assert.strictEqual(result.cwd, fixture.workspaceRoot);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects diff preview cwd outside the configured workspace roots", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-outside-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const detectCalls: Array<{ readonly cwd: string }> = [];

      const error = yield* Effect.gen(function* () {
        const review = yield* ReviewService.ReviewService;
        return yield* review.getDiffPreview({ cwd: outsideRoot }).pipe(Effect.flip);
      }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, detectCalls })));

      assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      assert.strictEqual(error.operation, "ReviewService.getDiffPreview");
      assert.match(
        "detail" in error ? error.detail : "",
        /must stay within the configured workspace root/,
      );
      assert.deepStrictEqual(detectCalls, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "allows previous custom worktree locations but never a filesystem root",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
        const previous = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-old-worktrees-" });
        const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-outside-" });

        const result = yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          return yield* review.getDiffPreview({ cwd: previous });
        }).pipe(
          Effect.provide(
            layer({
              workspaceRoot,
              baseDir,
              worktreesDirectory: "/",
              previousWorktreesDirectories: [previous],
            }),
          ),
        );
        assert.strictEqual(result.cwd, previous);

        const rootLink = `${baseDir}/root-link`;
        yield* fs.symlink("/", rootLink);
        for (const worktreesDirectory of ["/", rootLink]) {
          const error = yield* Effect.gen(function* () {
            const review = yield* ReviewService.ReviewService;
            return yield* review.getDiffPreview({ cwd: outsideRoot }).pipe(Effect.flip);
          }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, worktreesDirectory })));
          assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows registered project roots outside the server cwd", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-project-" });
      const projectChild = `${projectRoot}/packages/app`;
      yield* fs.makeDirectory(projectChild, { recursive: true });
      const sibling = `${projectRoot}-sibling`;
      yield* fs.makeDirectory(sibling);
      yield* Effect.addFinalizer(() => fs.remove(sibling, { recursive: true }).pipe(Effect.ignore));

      const review = (cwd: string, projectRoots: ReadonlyArray<string> | "unavailable") =>
        Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          return yield* service.getDiffPreview({ cwd });
        }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, projectRoots })));

      assert.strictEqual((yield* review(projectRoot, [projectRoot])).cwd, projectRoot);
      assert.strictEqual((yield* review(projectChild, [projectRoot])).cwd, projectChild);
      const dottedChild = `${projectRoot}/..feature`;
      yield* fs.makeDirectory(dottedChild);
      assert.strictEqual((yield* review(dottedChild, [projectRoot])).cwd, dottedChild);
      for (const [cwd, projectRoots] of [
        [sibling, [projectRoot]],
        [projectRoot, []],
        [projectRoot, "unavailable"],
      ] as const) {
        const error = yield* review(cwd, projectRoots).pipe(Effect.flip);
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows a project's tracked folders outside the project folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-project-" });
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-tracked-" });
      const repository = `${outside}/api`;
      const nested = `${repository}/src`;
      const untracked = `${outside}/web`;
      const linked = `${outside}/api-link`;
      const missing = `${outside}/gone`;
      yield* fs.makeDirectory(nested, { recursive: true });
      yield* fs.makeDirectory(untracked);
      yield* fs.symlink(repository, linked);

      const review = (
        cwd: string,
        trackedFolders: ReadonlyArray<string>,
        projectRoots: ReadonlyArray<string> = [projectRoot],
      ) =>
        Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          return yield* service.getDiffPreview({ cwd });
        }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, projectRoots, trackedFolders })));

      assert.strictEqual((yield* review(repository, [repository])).cwd, repository);
      assert.strictEqual((yield* review(nested, [repository])).cwd, nested);
      // Tracked under a symlink's name, reached by the real path, and the reverse.
      assert.strictEqual((yield* review(repository, [linked])).cwd, repository);
      assert.strictEqual((yield* review(linked, [repository])).cwd, linked);
      // A tracked folder that is gone stays known, as a missing project folder does.
      assert.strictEqual((yield* review(missing, [missing])).cwd, missing);
      for (const [cwd, trackedFolders, projectRoots] of [
        [untracked, [repository], [projectRoot]],
        [outside, [repository], [projectRoot]],
        [repository, [], [projectRoot]],
        // A deleted project is no longer listed, and its tracked folders go with it.
        [repository, [repository], []],
      ] as const) {
        const error = yield* review(cwd, trackedFolders, projectRoots).pipe(Effect.flip);
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows the worktree a thread is bound to, and nothing else outside the project", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const project = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-project-" });
      const worktreesParent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-worktrees-" });
      const bound = `${worktreesParent}/bound`;
      const deleted = `${worktreesParent}/deleted`;
      const unbound = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-unbound-" });
      const claimed = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-claimed-" });

      yield* Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const run = (...args: ReadonlyArray<string>) =>
          git.execute({ operation: "ReviewService.test.git", cwd: project, args });
        yield* run("init", "-b", "main");
        yield* run(
          "-c",
          "user.name=ReviewService",
          "-c",
          "user.email=review@example.test",
          "commit",
          "--allow-empty",
          "-m",
          "init",
        );
        yield* run("worktree", "add", "--detach", bound);
        yield* run("worktree", "add", "--detach", deleted);
      }).pipe(
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provide(ServerConfig.layerTest(workspaceRoot, baseDir)),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      yield* fs.makeDirectory(`${bound}/sub`);

      const review = (cwd: string) =>
        Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          return yield* service.getDiffPreview({ cwd });
        }).pipe(
          Effect.provide(
            layer({
              workspaceRoot,
              baseDir,
              projectRoots: [project],
              threadWorktrees: [
                { worktreePath: bound },
                { worktreePath: claimed },
                { worktreePath: deleted, deleted: true },
                { worktreePath: "t3-review-relative" },
                { worktreePath: "/" },
              ],
            }),
          ),
        );

      for (const cwd of [bound, `${bound}/sub`]) {
        assert.strictEqual((yield* review(cwd)).cwd, cwd);
      }
      for (const cwd of [deleted, unbound, claimed, `${process.cwd()}/t3-review-relative`]) {
        const error = yield* review(cwd).pipe(Effect.flip);
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
