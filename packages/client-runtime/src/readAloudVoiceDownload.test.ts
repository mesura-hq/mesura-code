import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
} from "@t3tools/contracts/readAloud";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import type * as HttpClient from "effect/http/HttpClient";

import { PrimaryConnectionTarget } from "./connection/model.ts";
import { createEnvironmentReadAloud } from "./readAloud.ts";
import * as RpcHttp from "./rpc/http.ts";

const environmentId = EnvironmentId.make("environment");
const target = new PrimaryConnectionTarget({
  environmentId,
  label: "Speech",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

it.effect("downloads a missing local voice once, and says so, before the first reading", () => {
  const paths: string[] = [];
  const downloads = () => paths.filter((path) => path.endsWith("/download"));
  const catalog = () => ({
    ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
    defaultModel: "kokoro",
    models: [
      {
        id: "kokoro",
        name: "Kokoro",
        voices: [],
        install: { state: downloads().length ? "installed" : "downloadable", size: 7 },
      },
    ],
  });
  const http = RpcHttp.layerRemoteHttpClient((request) => {
    const path = new URL(request instanceof Request ? request.url : request).pathname;
    paths.push(path);
    return Promise.resolve(
      Response.json(path.endsWith("/stream") ? { token: "token" } : catalog()),
    );
  });
  return Effect.gen(function* () {
    const run = yield* FiberSet.makeRuntimePromise<HttpClient.HttpClient>();
    const announced: Array<{ readonly name: string; readonly bytes: number }> = [];
    const environment = createEnvironmentReadAloud({
      connection: () => ({
        environmentId,
        label: target.label,
        httpBaseUrl: target.httpBaseUrl,
        socketUrl: target.wsBaseUrl,
        httpAuthorization: null,
        target,
      }),
      run: (effect, signal) => run(effect, signal && { signal }),
      onVoiceDownload: (voice) => announced.push(voice),
    });
    const settings = { ...DEFAULT_READ_ALOUD_SETTINGS, environmentId };
    const signal = yield* Effect.abortSignal;
    yield* Effect.promise(() => environment.start("First.", settings, signal, undefined));
    yield* Effect.promise(() => environment.start("Second.", settings, signal, undefined));
    expect(announced).toEqual([{ name: "Kokoro", bytes: 7 }]);
    expect(downloads()).toHaveLength(1);
  }).pipe(Effect.provide(http));
});
