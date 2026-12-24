import type { ReadAloudState } from "@t3tools/client-runtime/read-aloud";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { controlReadAloudFromMediaSession } from "./readAloudMediaSession";

it("gives the media controls to a page video while it plays, then back to the paused reading", () => {
  let state: ReadAloudState = { id: null, status: "idle" };
  let notify = () => {};
  const become = (status: ReadAloudState["status"]) => {
    state = { id: "reply", status };
    notify();
  };
  const player = {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      notify = listener;
      return () => {};
    },
    pause: () => {
      if (state.status === "playing") become("paused");
    },
    resume: async () => become("playing"),
    stop: () => become("idle"),
  };
  const handlers = new Map<string, MediaSessionActionHandler | null>();
  using _handlers = vi
    .spyOn(navigator.mediaSession, "setActionHandler")
    .mockImplementation((action, handler) => void handlers.set(action, handler));
  controlReadAloudFromMediaSession(player);
  const video = document.createElement("video");
  document.body.append(video);
  onTestFinished(() => video.remove());

  become("playing");
  expect(navigator.mediaSession.playbackState).toBe("playing");
  video.dispatchEvent(new Event("play"));
  expect(state.status).toBe("paused");
  expect(navigator.mediaSession.playbackState).toBe("none");
  expect(handlers.get("play")).toBeNull();

  // What a browser sends when the video ends, is paused, or leaves the page.
  video.dispatchEvent(new Event("pause"));
  expect(navigator.mediaSession.playbackState).toBe("paused");
  handlers.get("play")?.({ action: "play" });
  expect(navigator.mediaSession.playbackState).toBe("playing");
  handlers.get("stop")?.({ action: "stop" });
  expect(navigator.mediaSession.playbackState).toBe("none");
});
