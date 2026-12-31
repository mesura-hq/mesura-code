import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import * as ServerSettings from "../serverSettings.ts";
import { callerModelAllowedInProject, selectionWithinCallerMode } from "./kosmosLaunch.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const effort = { id: "effort", value: "high" };
const nativeMode = { id: "permission_mode", value: "bypass" };
const syntheticMode = { id: "_t3/session-mode", value: "yolo" };
const select = (id: string, role?: "mode"): ProviderOptionDescriptor => ({
  id,
  label: id,
  type: "select",
  ...(role === undefined ? {} : { role }),
  options: [{ id: "high", label: "High" }],
});

it("a caller below full access keeps only the options the catalog shows not to be a mode", () => {
  const saved = {
    instanceId: claude,
    model: "claude-default",
    options: [syntheticMode, nativeMode, effort],
  };
  const catalog = [select(effort.id), select(nativeMode.id, "mode")];

  expect(selectionWithinCallerMode(saved, "full-access", catalog)).toEqual(saved);
  expect(selectionWithinCallerMode(saved, "approval-required", catalog)).toEqual({
    ...saved,
    options: [effort],
  });
  // Before provider discovery completes, no saved option can be shown to be harmless.
  expect(selectionWithinCallerMode(saved, "auto", [])).toEqual({ ...saved, options: [] });
});

it.effect("the caller's own model is offered only where the project allows its provider", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:target");
    const caller = { modelSelection: { instanceId: claude, model: "claude-default" } };
    const settings = (enabled: boolean) =>
      ServerSettings.layerTest({
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [claude]: { enabled } } },
        },
      });

    expect(
      yield* callerModelAllowedInProject(caller, projectId).pipe(Effect.provide(settings(true))),
    ).toEqual(caller.modelSelection);
    expect(
      yield* callerModelAllowedInProject(caller, projectId).pipe(Effect.provide(settings(false))),
    ).toBeUndefined();
    expect(
      yield* callerModelAllowedInProject(undefined, projectId).pipe(Effect.provide(settings(true))),
    ).toBeUndefined();
  }),
);
