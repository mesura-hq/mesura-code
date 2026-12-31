import { assert, it } from "@effect/vitest";
import type { DictationLiveEvent } from "@t3tools/contracts/dictation";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import * as ServerSettings from "../serverSettings.ts";
import * as LiveDictation from "./LiveDictation.ts";
import {
  hearSpokenFrame,
  type LiveStandInOptions,
  spokenFrame,
  startLiveStandIn,
} from "./liveDictation.testFixtures.ts";

const standInFor = (options: Omit<LiveStandInOptions, "hear">) =>
  Effect.acquireRelease(
    Effect.promise(() => startLiveStandIn({ hear: hearSpokenFrame, ...options })),
    (standIn) => Effect.promise(standIn.close),
  );

const servicesAt = (url: string, openAiApiKey = "sk-test") =>
  Layer.build(
    LiveDictation.layer.pipe(
      Layer.provideMerge(
        ServerSettings.layerTest({ dictation: { openAiApiKey, vocabularyHints: ["Mesura"] } }),
      ),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { T3CODE_DICTATION_LIVE_OPENAI_URL: url } }),
        ),
      ),
    ),
  );

const serviceAt = (url: string, openAiApiKey?: string) =>
  servicesAt(url, openAiApiKey).pipe(
    Effect.map((context) => Context.get(context, LiveDictation.LiveDictation)),
  );

const OPEN = { sessionId: "session-1", owner: "phone" };

/** Ten words a second with a short pause every twelve seconds. */
const speak = (session: LiveDictation.LiveSession, seconds: number) =>
  Effect.gen(function* () {
    let word = 0;
    for (let frame = 0; frame < seconds * 10; frame += 1) {
      yield* session.append(spokenFrame(frame % 120 >= 112 ? null : word++));
    }
    return Array.from({ length: word }, (_, index) => `w${index}`);
  });

// `it.live`: the service talks to a real WebSocket server on loopback.
it.live("nine minutes across dropped connections come back whole, once and in order", () =>
  Effect.gen(function* () {
    const standIn = yield* standInFor({
      dropAfterSeconds: (connection) => (connection < 3 ? 100 : undefined),
    });
    const live = yield* serviceAt(standIn.url);
    const session = yield* live.open(OPEN);
    const spoken = yield* speak(session, 9 * 60);
    const outcome = yield* live.take({
      ...OPEN,
      samples: session.receivedSamples(),
    });
    assert.strictEqual(outcome.kind, "complete");
    assert.deepStrictEqual(outcome.text.split(" "), spoken);
    assert.strictEqual(standIn.stats.connections, 4);
  }).pipe(Effect.scoped),
);

it.live("a word taught in the middle of a sentence is spelled right and loses none of it", () =>
  Effect.gen(function* () {
    const standIn = yield* standInFor({});
    const services = yield* servicesAt(standIn.url);
    const live = Context.get(services, LiveDictation.LiveDictation);
    const settings = Context.get(services, ServerSettings.ServerSettingsService);
    const session = yield* live.open(OPEN);
    const events = yield* Queue.unbounded<DictationLiveEvent>();
    yield* session
      .follow((event) => Queue.offer(events, event).pipe(Effect.asVoid))
      .pipe(Effect.forkScoped);
    const say = (word: number) => session.append(spokenFrame(word));
    const hear = Effect.fnUntraced(function* (text: string) {
      for (let event = yield* Queue.take(events); ; event = yield* Queue.take(events)) {
        if (event.type === "update" && event.provisional === text) return;
      }
    });
    yield* say(0);
    yield* say(1);
    yield* hear("w0 w1");
    yield* settings.updateSettings({ dictation: { vocabularyHints: ["W1", "W2"] } });
    yield* say(2);
    yield* hear("w0 W1 W2");
    const outcome = yield* live.take({ ...OPEN, samples: session.receivedSamples() });
    assert.deepStrictEqual(outcome, { kind: "complete", text: "w0 W1 W2" });
  }).pipe(Effect.scoped),
);

it.live("a client that reconnects gets the confirmed text and where its audio stopped", () =>
  Effect.gen(function* () {
    const standIn = yield* standInFor({});
    const live = yield* serviceAt(standIn.url);
    const session = yield* live.open(OPEN);
    const events = yield* Queue.unbounded<DictationLiveEvent>();
    const follow = yield* Effect.gen(function* () {
      yield* session
        .follow((event) => Queue.offer(events, event).pipe(Effect.asVoid))
        .pipe(Effect.forkScoped);
      yield* speak(session, 13);
      let confirmed: ReadonlyArray<string> = [];
      while (confirmed.length === 0) {
        const event = yield* Queue.take(events);
        if (event.type === "update") confirmed = event.confirmed;
      }
      return confirmed;
    }).pipe(Effect.scoped);
    const again = yield* Queue.unbounded<DictationLiveEvent>();
    const resumed = yield* live.open(OPEN);
    yield* resumed
      .follow((event) => Queue.offer(again, event).pipe(Effect.asVoid))
      .pipe(Effect.forkScoped);
    const ready = yield* Queue.take(again);
    assert.deepStrictEqual(ready, {
      type: "ready",
      receivedSamples: 13 * 24_000,
      confirmed: [...follow],
    });
    const stranger = yield* live.open({ ...OPEN, owner: "another" }).pipe(Effect.flip);
    assert.include(stranger.reason, "another device");
  }).pipe(Effect.scoped),
);

it.live("audio that never arrived makes the live text incomplete, not wrong", () =>
  Effect.gen(function* () {
    const standIn = yield* standInFor({});
    const live = yield* serviceAt(standIn.url, "");
    const session = yield* live.open(OPEN);
    yield* speak(session, 13);
    // No key: live text ends at once and the job falls back to the uploaded recording.
    const outcome = yield* live.take({ ...OPEN, samples: 13 * 24_000 });
    assert.strictEqual(outcome.kind, "incomplete");
    assert.deepStrictEqual(yield* live.take({ ...OPEN, sessionId: "unknown", samples: 1 }), {
      kind: "incomplete",
      text: "",
    });
  }).pipe(Effect.scoped),
);

it.live(
  "a reconnected client's old socket adds nothing, and only the owner may take or cancel",
  () =>
    Effect.gen(function* () {
      const standIn = yield* standInFor({});
      const live = yield* serviceAt(standIn.url);
      const dropped = yield* live.open(OPEN);
      yield* speak(dropped, 2);
      const current = yield* live.open(OPEN);
      yield* speak(dropped, 1);
      assert.strictEqual(current.receivedSamples(), 2 * 24_000);

      const samples = 2 * 24_000;
      yield* live.cancel({ ...OPEN, owner: "another" });
      const stranger = yield* live.take({ ...OPEN, owner: "another", samples });
      assert.deepStrictEqual(stranger, { kind: "incomplete", text: "" });
      const [first, second] = yield* Effect.all(
        [live.take({ ...OPEN, samples }), live.take({ ...OPEN, samples })],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(first.kind, "complete");
      assert.deepStrictEqual(second, { kind: "incomplete", text: "" });
    }).pipe(Effect.scoped),
);

it.live("a cancelled session starts over empty", () =>
  Effect.gen(function* () {
    const standIn = yield* standInFor({});
    const live = yield* serviceAt(standIn.url);
    yield* speak(yield* live.open(OPEN), 2);
    yield* live.cancel(OPEN);
    yield* live.cancel(OPEN);
    assert.strictEqual((yield* live.open(OPEN)).receivedSamples(), 0);
  }).pipe(Effect.scoped),
);

it.live("a client whose access ended stops being transcribed, and its live text is not used", () =>
  Effect.gen(function* () {
    const standIn = yield* standInFor({});
    const live = yield* serviceAt(standIn.url);
    // Built before the recording starts, as the route does.
    const stopAll = live.stopAll(OPEN.owner);
    const session = yield* live.open(OPEN);
    yield* speak(session, 2);
    yield* stopAll;
    yield* speak(session, 1);
    assert.strictEqual(session.receivedSamples(), 2 * 24_000);
    const outcome = yield* live.take({ ...OPEN, samples: 2 * 24_000 });
    assert.strictEqual(outcome.kind, "incomplete");
  }).pipe(Effect.scoped),
);
