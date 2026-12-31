import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { TextGenerationError } from "@t3tools/contracts/git";
import { DEFAULT_TEXT_GENERATION_REASONING_EFFORT } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { CodexSettings } from "@t3tools/contracts/settings";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  codexExecLaunchArgs,
  codexMcpListLaunchArgs,
  resolveCodexLaunchArgs,
} from "../provider/codexLaunchArgs.ts";
import { codexAppServerEnvironment, probeCodexCliVersion } from "../provider/CodexProvider.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import {
  ProjectIconSelection,
  ProjectIconSelectionUnavailable,
  type ProjectIconSelectionInput,
} from "@t3tools/provider-core/server/projectIconSelection";
import {
  makeProjectIconSelectionRequest,
  offersProjectIconSelectionModel,
  PROJECT_ICON_SELECTION_MODEL,
  PROJECT_ICON_SELECTION_TIMEOUT_MS,
} from "../project/ProjectIconSelection.ts";
import {
  normalizeCliError,
  toJsonSchemaObject,
} from "@t3tools/provider-core/server/textGenerationUtils";
import {
  codexModelFamily,
  getModelSelectionStringOptionValue,
  readCustomModelEntries,
} from "@t3tools/shared/model";
import { getCodexServiceTierOptionValue } from "../codexModelOptions.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

const CODEX_TIMEOUT_MS = 180_000;

/**
 * Codex args for a step over untrusted text. `--ignore-user-config` skips config.toml but keeps
 * auth from CODEX_HOME, and `--disable` wins over any `--enable` in launch args. codex-cli 0.156.0
 * still offers `apply_patch`, so the read-only sandbox and never-approve policy, set after launch
 * args, block writes. An unknown feature fails the run; 0.156.0 ignores `tools.view_image`.
 */
const CODEX_NO_TOOLS_ARGS: ReadonlyArray<string> = [
  "--ignore-user-config",
  "--ignore-rules",
  ...[
    "shell_tool",
    "unified_exec",
    "apps",
    "plugins",
    "remote_plugin",
    "hooks",
    "multi_agent",
    "browser_use",
    "browser_use_external",
    "computer_use",
    "image_generation",
    "memories",
    "goals",
    "skill_search",
    "tool_suggest",
    "sleep_tool",
    "view_image",
  ].flatMap((feature) => ["--disable", feature]),
  "--config",
  'web_search="disabled"',
  "--config",
  'sandbox_mode="read-only"',
  "--config",
  'approval_policy="never"',
];

const isMcpServerOverride = (value: string) => /^mcp_servers[.=]/.test(value);

/** Drop `-c mcp_servers.…` overrides, which `--ignore-user-config` does not skip. */
function withoutMcpServerOverrides(execArgs: ReadonlyArray<string>): ReadonlyArray<string> {
  const kept: Array<string> = [];
  for (let index = 0; index < execArgs.length; index++) {
    const arg = execArgs[index];
    if (arg === undefined) continue;
    const next = execArgs[index + 1];
    if ((arg === "--config" || arg === "-c") && next !== undefined) {
      if (!isMcpServerOverride(next)) kept.push(arg, next);
      index++;
      continue;
    }
    const inline = /^(?:--config|-c)=(.*)$/.exec(arg);
    if (inline?.[1] !== undefined && isMcpServerOverride(inline[1])) continue;
    kept.push(arg);
  }
  return kept;
}
/** Mesura: the shared operations plus the Codex-only project icon search. */
type CodexOperation = TextGenerationOperations.Operation | "selectProjectIcon";
const CODEX_MCP_LIST_TIMEOUT_MS = 10_000;
// Plugins/apps add MCP servers; use trailing config overrides because --disable loses to user -c flags.
// Codex also reads the legacy connectors key for apps.
const CODEX_NO_PLUGIN_ARGS = [
  "--config",
  "features.connectors=false",
  "--config",
  "features.plugins=false",
  "--config",
  "features.apps=false",
] as const;
const CodexMcpServers = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String, enabled: Schema.Boolean })),
);
const decodeCodexMcpServers = Schema.decodeEffect(CodexMcpServers);

// mcp_servers={} merges instead of replacing; disable named entries and quote dotted names.
const codexMcpServersOff = (names: ReadonlyArray<string>): string | null =>
  names.length === 0
    ? null
    : `mcp_servers={${names.map((name) => `${JSON.stringify(name)}={enabled=false}`).join(",")}}`;
// Codex splits -c keys at the first "=" and on every dot, so only those names take a dotted flag.
const codexMcpServerOffFlags = (names: ReadonlyArray<string>) =>
  names.flatMap((name) =>
    !name.includes(".") && !name.includes("=")
      ? ["--config", `mcp_servers.${name}.enabled=false`]
      : [],
  );
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
type CodexTextGenerationSnapshot = Pick<ServerProvider, "models" | "version" | "installedVersion">;
// Codex's own snake_case feature names; Codex special-cases an ephemeral "thread_title".
const CODEX_THREAD_SOURCE = {
  generateThreadTitle: "thread_title",
  generateCommitMessage: "commit_message",
  generatePrContent: "pr_content",
  generateBranchName: "branch_name",
  generateReviewGuide: "review_guide",
  generateTranscriptionPostProcessing: "transcription_post_processing",
} as const satisfies Partial<Record<CodexOperation, string>>;
// Without it `codex exec` tags these threads "user", like a user's own chat. Codex 0.150 added it.
const codexThreadSourceArgs = (
  snapshot: CodexTextGenerationSnapshot,
  operation: CodexOperation,
) => {
  if (!(operation in CODEX_THREAD_SOURCE)) return [];
  const source = CODEX_THREAD_SOURCE[operation as keyof typeof CODEX_THREAD_SOURCE];
  const version =
    snapshot.installedVersion !== undefined ? snapshot.installedVersion : snapshot.version;
  return version != null &&
    parseSemver(version) !== null &&
    compareSemverVersions(version, "0.150.0") >= 0
    ? ["--thread-source", source]
    : [];
};
export const makeCodexTextGeneration = Effect.fn("makeCodexTextGeneration")(function* (
  codexConfig: CodexSettings,
  environment?: NodeJS.ProcessEnv,
  getSnapshot: Effect.Effect<CodexTextGenerationSnapshot> = Effect.succeed({
    models: [],
    version: null,
  }),
  resolveRuntime?: Effect.Effect<
    import("../provider/CodexManagedRuntime.ts").CodexEffectiveRuntime,
    import("@t3tools/contracts/providerSetup").ProviderSetupError,
    Scope.Scope
  >,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverConfig = yield* Effect.service(ServerConfig.ServerConfig);
  const resolvedEnvironment = environment ?? process.env;

  const readStreamAsString = <E>(
    operation: string,
    stream: Stream.Stream<Uint8Array, E>,
  ): Effect.Effect<string, TextGenerationError> =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (acc, chunk) => acc + chunk,
      ),
      Effect.mapError((cause) =>
        normalizeCliError("codex", operation, cause, "Failed to collect process output"),
      ),
    );

  const removeTempFileDir = (filePath: string): Effect.Effect<void, never> =>
    fileSystem.remove(path.dirname(filePath), { recursive: true }).pipe(Effect.ignore);

  // Background fibers may inherit closed scopes that immediately reap temp files; write unscoped.
  const writeTempFile = (
    operation: string,
    prefix: string,
    content: string,
  ): Effect.Effect<string, TextGenerationError> =>
    fileSystem
      .makeTempFile({
        prefix: `t3code-${prefix}-${process.pid}-`,
      })
      .pipe(
        // Codex cannot open a path that runs through a symlinked temp directory (Arch's /tmp),
        // so hand it the resolved path.
        Effect.flatMap((filePath) =>
          fileSystem.realPath(filePath).pipe(Effect.orElseSucceed(() => filePath)),
        ),
        Effect.tap((filePath) =>
          fileSystem
            .writeFileString(filePath, content)
            .pipe(Effect.onError(() => removeTempFileDir(filePath))),
        ),
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: `Failed to write temp file`,
              cause,
            }),
        ),
      );

  const encodeJsonForOperation = (
    operation: CodexOperation,
    value: unknown,
  ): Effect.Effect<string, TextGenerationError> =>
    encodeJsonString(value).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "Failed to encode structured output schema.",
            cause,
          }),
      ),
    );

  const materializeImageAttachments = Effect.fn("materializeImageAttachments")(function* (
    attachments: TextGenerationOperations.Request<Schema.Top>["attachments"],
  ) {
    if (!attachments || attachments.length === 0) {
      return [];
    }

    const imagePaths: string[] = [];
    for (const attachment of attachments) {
      if (attachment.type !== "image") {
        continue;
      }

      const resolvedPath = resolveAttachmentPath({
        attachmentsDir: serverConfig.attachmentsDir,
        attachment,
      });
      if (!resolvedPath || !path.isAbsolute(resolvedPath)) {
        continue;
      }
      const fileInfo = yield* fileSystem.stat(resolvedPath).pipe(Effect.orElseSucceed(() => null));
      if (!fileInfo || fileInfo.type !== "File") {
        continue;
      }
      imagePaths.push(resolvedPath);
    }
    return imagePaths;
  });

  // No override turns every MCP server off, so a run whose servers cannot be listed would leave
  // them able to act on the prompt; it fails instead.
  const listEnabledMcpServers = Effect.fn("listEnabledMcpServers")(function* (input: {
    readonly operation: CodexOperation;
    readonly binary: string;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly launchArgs: ReadonlyArray<string>;
  }) {
    const failed = (reason: string, cause?: unknown) =>
      Effect.logWarning("codex mcp list failed; text generation stops", { reason }).pipe(
        Effect.andThen(
          Effect.fail(
            new TextGenerationError({
              operation: input.operation,
              detail: "Codex could not list its MCP servers to turn them off for this request.",
              ...(cause === undefined ? {} : { cause }),
            }),
          ),
        ),
      );
    const listed = yield* Effect.gen(function* () {
      const spawnCommand = yield* resolveSpawnCommand(
        input.binary,
        [...input.launchArgs, ...CODEX_NO_PLUGIN_ARGS, "mcp", "list", "--json"],
        { env: input.env },
      );
      const child = yield* commandSpawner.spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          env: input.env,
          cwd: input.cwd,
          shell: spawnCommand.shell,
          forceKillAfter: "1 second",
        }),
      );
      const [stdout, , exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.runDrain),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stdout, exitCode };
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption(CODEX_MCP_LIST_TIMEOUT_MS),
      Effect.catch((cause) => failed("spawn", cause)),
    );
    if (Option.isNone(listed)) return yield* failed("timeout");
    if (listed.value.exitCode !== 0) return yield* failed("exit");
    const servers = yield* decodeCodexMcpServers(listed.value.stdout).pipe(
      Effect.catch((cause) => failed("decode", cause)),
    );
    return servers.filter((server) => server.enabled).map((server) => server.name);
  });

  const runCodexCommandJson = Effect.fn("runCodexJson")(function* <S extends Schema.Top>({
    operation,
    cwd,
    prompt,
    outputSchema: outputSchemaJson,
    modelSelection,
    imagePaths,
    timeoutMs,
    investigate,
    isolateTools = false,
  }: {
    readonly operation: CodexOperation;
    /** Undefined runs Codex in an empty temporary directory instead of a project. */
    readonly cwd: string | undefined;
    readonly prompt: string;
    readonly outputSchema: S;
    readonly modelSelection: ModelSelection;
    readonly imagePaths: ReadonlyArray<string>;
    readonly timeoutMs?: number;
    readonly investigate?: TextGenerationOperations.Request<S>["investigate"];
    /** Mesura: run with no tools at all; see `CODEX_NO_TOOLS_ARGS`. */
    readonly isolateTools?: boolean;
  }): Effect.fn.Return<S["Type"], TextGenerationError, S["DecodingServices"]> {
    const schemaJson = yield* encodeJsonForOperation(
      operation,
      toJsonSchemaObject(outputSchemaJson),
    );
    const schemaPath = yield* writeTempFile(operation, "codex-schema", schemaJson);
    const outputPath = yield* writeTempFile(operation, "codex-output", "").pipe(
      Effect.onError(() => removeTempFileDir(schemaPath)),
    );

    const runCodexCommand = Effect.fn("runCodexJson.runCodexCommand")(function* () {
      const workingDirectory =
        cwd ??
        (yield* fileSystem
          .makeTempDirectoryScoped({ prefix: "t3code-codex-isolated-" })
          .pipe(
            Effect.mapError((cause) =>
              normalizeCliError("codex", operation, cause, "Failed to create working directory"),
            ),
          ));
      const resolved = resolveRuntime
        ? yield* resolveRuntime.pipe(
            Effect.mapError(
              (cause) => new TextGenerationError({ operation, detail: cause.detail }),
            ),
          )
        : undefined;
      const effectiveConfig = resolved?.config ?? codexConfig;
      const effectiveEnvironment = resolved?.environment ?? resolvedEnvironment;
      const snapshot = yield* getSnapshot;
      const models = snapshot.models;
      const requestedModel = modelSelection.model;
      const listed = models.filter((candidate) => !candidate.isCustom);
      // An unlisted slug is one this account can't run, e.g. gpt-6-luna on a ChatGPT login.
      const requestedFamily = codexModelFamily(requestedModel);
      const matchedModel =
        models.find((candidate) => candidate.slug === requestedModel)?.slug ??
        // Managed snapshots omit configured custom models; send those as requested.
        readCustomModelEntries(codexConfig.customModels).find(
          (entry) => entry.slug === requestedModel,
        )?.slug ??
        listed.find((candidate) => codexModelFamily(candidate.slug) === requestedFamily)?.slug;
      const model =
        matchedModel ??
        listed.find((candidate) => candidate.isDefault)?.slug ??
        listed.find((candidate) => !candidate.isLegacy)?.slug ??
        listed[0]?.slug ??
        requestedModel;
      // The selection's options were chosen for the requested model and may not fit a fallback.
      const fellBack = matchedModel === undefined && model !== requestedModel;
      const launchArgs = resolveCodexLaunchArgs(effectiveConfig.launchArgs, effectiveEnvironment);
      const reasoningEffort =
        (fellBack
          ? undefined
          : getModelSelectionStringOptionValue(modelSelection, "reasoningEffort")) ??
        DEFAULT_TEXT_GENERATION_REASONING_EFFORT;
      const serviceTier =
        resolved || fellBack ? undefined : getCodexServiceTierOptionValue(modelSelection);
      const binary = effectiveConfig.binaryPath || "codex";
      const env = {
        ...codexAppServerEnvironment(effectiveEnvironment),
        ...(effectiveConfig.homePath
          ? {
              CODEX_HOME: expandHomePath(
                effectiveConfig.homePath,
                yield* HostProcess.HomeDirectory,
              ),
            }
          : {}),
      };
      const enabledMcpServers = isolateTools
        ? []
        : yield* listEnabledMcpServers({
            operation,
            binary,
            cwd: workingDirectory,
            env,
            launchArgs: codexMcpListLaunchArgs(launchArgs),
          });
      const mcpServersOff = codexMcpServersOff(enabledMcpServers);
      const execLaunchArgs = codexExecLaunchArgs(launchArgs);
      // A user's daybreak=true fails models without Daybreak. Strict config rejects the key
      // before Codex 0.161. Probe the executable because discovery may predate a CLI replacement.
      // Unknown versions leave the key unset.
      const strictConfig = execLaunchArgs.includes("--strict-config");
      const strictConfigVersion = strictConfig
        ? yield* probeCodexCliVersion({
            binaryPath: binary,
            cwd: workingDirectory,
            environment: env,
          })
        : null;
      const disableDaybreak =
        !strictConfig ||
        (strictConfigVersion != null &&
          parseSemver(strictConfigVersion) !== null &&
          compareSemverVersions(strictConfigVersion, "0.161.0") >= 0);
      // A launch-arg mcp_servers={...} table replaces ours and can re-enable dotted names.
      const launchArgsSetMcpTable = execLaunchArgs.some((arg) => /\bmcp_servers\s*=/.test(arg));
      const spawnCommand = yield* resolveSpawnCommand(
        binary,
        [
          "exec",
          ...(isolateTools
            ? [...withoutMcpServerOverrides(execLaunchArgs), ...CODEX_NO_TOOLS_ARGS]
            : [
                // Before launch args: a later table would replace servers their -c flags define.
                ...(mcpServersOff ? ["--config", mcpServersOff] : []),
                ...execLaunchArgs,
                // A user's MCP server could act on the text-generation prompt.
                ...CODEX_NO_PLUGIN_ARGS,
                ...(mcpServersOff && launchArgsSetMcpTable ? ["--config", mcpServersOff] : []),
                // After launch args, so a launch arg's enabled=true cannot turn a server back on.
                ...codexMcpServerOffFlags(enabledMcpServers),
              ]),
          "--ephemeral",
          ...codexThreadSourceArgs(snapshot, operation),
          "--skip-git-repo-check",
          "-s",
          "read-only",
          "--model",
          model,
          "--config",
          `model_reasoning_effort="${reasoningEffort}"`,
          // Current Codex gives hooks precedence over the historical codex_hooks alias.
          "--config",
          "features.codex_hooks=false",
          "--config",
          "features.hooks=false",
          ...(disableDaybreak ? ["--config", "daybreak=false"] : []),
          ...(serviceTier ? ["--config", `service_tier="${serviceTier}"`] : []),
          "--output-schema",
          schemaPath,
          "--output-last-message",
          outputPath,
          ...imagePaths.flatMap((imagePath) => ["--image", imagePath]),
          "-",
        ],
        { env: effectiveEnvironment },
      );
      const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env,
        cwd: workingDirectory,
        shell: spawnCommand.shell,
        stdin: {
          stream: Stream.encodeText(Stream.make(prompt)),
        },
        forceKillAfter: "1 second",
      });

      const child = yield* commandSpawner
        .spawn(command)
        .pipe(
          Effect.mapError((cause) =>
            normalizeCliError("codex", operation, cause, "Failed to spawn Codex CLI process"),
          ),
        );

      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          readStreamAsString(operation, child.stdout),
          readStreamAsString(operation, child.stderr),
          child.exitCode.pipe(
            Effect.mapError((cause) =>
              normalizeCliError("codex", operation, cause, "Failed to read Codex CLI exit code"),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );

      if (exitCode !== 0) {
        const stderrDetail = stderr.trim();
        const stdoutDetail = stdout.trim();
        const detail = stderrDetail.length > 0 ? stderrDetail : stdoutDetail;
        return yield* new TextGenerationError({
          operation,
          detail:
            detail.length > 0
              ? `Codex CLI command failed: ${detail}`
              : `Codex CLI command failed with code ${exitCode}.`,
        });
      }
    });

    const cleanup = Effect.all([removeTempFileDir(schemaPath), removeTempFileDir(outputPath)], {
      concurrency: "unbounded",
    }).pipe(Effect.asVoid);

    return yield* Effect.gen(function* () {
      yield* runCodexCommand().pipe(
        Effect.scoped,
        Effect.timeoutOption(timeoutMs ?? investigate?.timeoutMs ?? CODEX_TIMEOUT_MS),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({ operation, detail: "Codex CLI request timed out." }),
              ),
            onSome: () => Effect.void,
          }),
        ),
      );

      const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(outputSchemaJson));

      return yield* fileSystem.readFileString(outputPath).pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Failed to read Codex output file.",
              cause,
            }),
        ),
        Effect.flatMap(decodeOutput),
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.fail(
              new TextGenerationError({
                operation,
                detail: "Codex returned invalid structured output.",
                cause,
              }),
            ),
        }),
      );
    }).pipe(Effect.ensuring(cleanup));
  });

  /**
   * The shared runner. Mesura: an untrusted prompt (a thread search step) runs
   * with no tools; see `CODEX_NO_TOOLS_ARGS`.
   */
  const runCodexJson = <S extends Schema.Top>(request: TextGenerationOperations.Request<S>) =>
    materializeImageAttachments(request.attachments).pipe(
      Effect.flatMap((imagePaths) =>
        runCodexCommandJson({
          operation: request.operation,
          cwd: request.cwd,
          prompt: request.prompt,
          outputSchema: request.outputSchema,
          modelSelection: request.modelSelection,
          imagePaths,
          ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
          ...(request.investigate === undefined ? {} : { investigate: request.investigate }),
          isolateTools: request.untrustedInput === true,
        }),
      ),
    );

  /**
   * Mesura: Luna picks a project icon from local candidates. Codex-only, so it
   * stays off the provider-wide text generation contract; the driver exposes it
   * as the instance's `selectProjectIcon` capability.
   */
  const selectProjectIcon = Effect.fn("CodexTextGeneration.selectProjectIcon")(function* (
    instanceId: ProviderInstanceId,
    input: ProjectIconSelectionInput,
  ) {
    if (!offersProjectIconSelectionModel((yield* getSnapshot).models)) {
      return yield* new ProjectIconSelectionUnavailable({
        detail: `${PROJECT_ICON_SELECTION_MODEL} is not available on this Codex instance.`,
      });
    }
    const request = yield* makeProjectIconSelectionRequest(input).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation: "selectProjectIcon",
            detail: "Failed to read the candidate images.",
            cause,
          }),
      ),
    );
    return yield* runCodexCommandJson({
      operation: "selectProjectIcon",
      cwd: undefined,
      isolateTools: true,
      prompt: request.prompt,
      imagePaths: request.imagePaths,
      timeoutMs: PROJECT_ICON_SELECTION_TIMEOUT_MS,
      outputSchema: ProjectIconSelection,
      modelSelection: {
        instanceId,
        model: PROJECT_ICON_SELECTION_MODEL,
        options: [{ id: "reasoningEffort", value: "low" }],
      },
    });
  });

  return {
    ...TextGenerationOperations.fromRunner("CodexTextGeneration", runCodexJson, {
      enforcesOutputSchema: true,
    }),
    selectProjectIcon,
  };
});
