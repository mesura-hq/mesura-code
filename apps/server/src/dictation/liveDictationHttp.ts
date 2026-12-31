import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  DICTATION_LIVE_MAX_FRAME_BYTES,
  DICTATION_LIVE_PATH,
  DictationLiveCommand,
  type DictationLiveEvent,
} from "@t3tools/contracts/dictation";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { DictationReviewError, openDictationReviewer } from "./dictationReview.ts";
import { LiveDictation, type LiveSession } from "./LiveDictation.ts";

/** Each reviewer is a Codex process; one recording asks one question at a time. */
const MAX_REVIEWERS = 4;
const MAX_WAITING_REVIEWS = 3;

const decodeCommand = Schema.decodeUnknownEffect(Schema.fromJsonString(DictationLiveCommand));

/** One client socket: PCM and commands in arrival order, and the session's changes back. */
export const runLiveDictationSocket = Effect.fn("LiveDictation.runSocket")(function* (
  socket: Socket.Socket,
  live: LiveDictation["Service"],
  owner: string,
  reviewerSlots: Semaphore.Semaphore,
) {
  const writer = yield* socket.writer;
  const reader = yield* socket.reader;
  const send = (event: DictationLiveEvent) => writer.write(JSON.stringify(event));
  let session: LiveSession | undefined;
  let waitingReviews = 0;
  const openReviewer = Effect.gen(function* () {
    const isFree = yield* Effect.acquireRelease(
      Semaphore.takeIfAvailable(reviewerSlots, 1),
      (isTaken) => (isTaken ? Semaphore.release(reviewerSlots, 1) : Effect.void),
    );
    if (!isFree) {
      // A later question tries again, when another recording may be over.
      reviewer = undefined;
      return yield* new DictationReviewError({ reason: "Too many recordings at once." });
    }
    return yield* openDictationReviewer();
  });
  let reviewer: typeof openReviewer | undefined;
  const receive = Effect.fnUntraced(function* (frame: string | Uint8Array) {
    if (typeof frame !== "string") {
      const isPcm16 = frame.byteLength > 0 && frame.byteLength % 2 === 0;
      if (session && isPcm16 && frame.byteLength <= DICTATION_LIVE_MAX_FRAME_BYTES) {
        yield* session.append(frame);
      }
      return;
    }
    const command = yield* decodeCommand(frame);
    if (command.type === "start") {
      if (session) return;
      const opened = yield* live
        .open({ sessionId: command.sessionId, owner })
        .pipe(Effect.tapError(({ reason }) => send({ type: "unavailable", reason })));
      session = opened;
      yield* opened.follow(send).pipe(Effect.ignore, Effect.forkScoped);
    } else if (command.type === "review") {
      const { id, before, text } = command;
      if (waitingReviews >= MAX_WAITING_REVIEWS) {
        yield* send({ type: "review", id, review: null });
        return;
      }
      waitingReviews += 1;
      reviewer ??= yield* Effect.cached(openReviewer);
      yield* reviewer.pipe(
        Effect.flatMap(({ review }) => (text === "" ? Effect.succeed(null) : review(before, text))),
        Effect.catchCause((cause) =>
          Effect.logWarning("dictation review failed", { cause }).pipe(Effect.as(null)),
        ),
        Effect.flatMap((review) => send({ type: "review", id, review })),
        Effect.ignore,
        Effect.ensuring(Effect.sync(() => void (waitingReviews -= 1))),
        Effect.forkScoped,
      );
    } else if (command.type === "finish") yield* session?.finish(command.samples) ?? Effect.void;
    else {
      yield* live.cancel({ sessionId: command.sessionId, owner });
      yield* send({ type: "finished" });
    }
  });
  yield* Effect.forever(
    reader.pull.pipe(
      Effect.flatMap((frames) => Effect.forEach(frames, receive, { discard: true })),
    ),
  ).pipe(Effect.ignore);
});

export const liveDictationRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const live = yield* LiveDictation;
    const sessions = yield* SessionStore.SessionStore;
    const reviewerSlots = yield* Semaphore.make(MAX_REVIEWERS);
    return HttpRouter.add(
      "GET",
      DICTATION_LIVE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth
          .authenticateWebSocketUpgrade(request, "media")
          .pipe(Effect.result);
        if (session._tag === "Failure") return HttpServerResponse.empty({ status: 401 });
        if (!session.success.scopes.includes(AuthOrchestrationOperateScope)) {
          return HttpServerResponse.empty({ status: 403 });
        }
        const socket = yield* request.upgrade;
        // A revoked or expired client stops spending the server's OpenAI key at once.
        yield* Effect.raceFirst(
          runLiveDictationSocket(socket, live, session.success.sessionId, reviewerSlots).pipe(
            Effect.scoped,
          ),
          sessions
            .awaitInvalidation(session.success.sessionId, session.success.proofKeyThumbprint)
            .pipe(Effect.andThen(live.stopAll(session.success.sessionId))),
        ).pipe(Effect.ignoreCause);
        return HttpServerResponse.empty();
      }),
    );
  }),
);
