import type { createReadAloudController } from "@t3tools/client-runtime/read-aloud";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";

type ReadAloudPlayer = Pick<
  ReturnType<typeof createReadAloudController>,
  "getSnapshot" | "subscribe" | "pause" | "resume" | "stop"
>;

/**
 * Mesura: lets the lock screen, a headset and a car's controls pause, resume and stop a reading.
 * Without these handlers the browser pauses the audio itself and the player still says it plays.
 */
export function controlReadAloudFromMediaSession(player: ReadAloudPlayer) {
  if (!("mediaSession" in navigator)) return;
  const session = navigator.mediaSession;
  let controlling = false;
  player.subscribe(() => {
    const { status } = player.getSnapshot();
    const active = status === "loading" || status === "playing" || status === "paused";
    if (active !== controlling) {
      controlling = active;
      session.metadata = active ? new MediaMetadata({ title: m(msg("Reading aloud")) }) : null;
      session.setActionHandler("play", active ? () => void player.resume() : null);
      session.setActionHandler("pause", active ? () => player.pause() : null);
      session.setActionHandler("stop", active ? () => player.stop() : null);
    }
    session.playbackState = !active ? "none" : status === "paused" ? "paused" : "playing";
  });
}
