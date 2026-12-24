import type { createReadAloudController } from "@t3tools/client-runtime/read-aloud";
import { getMessages, msg } from "gt-react";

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
  // A page video that starts pauses the reading, and the controls then belong to the video.
  let otherMediaPlays = false;
  const update = () => {
    const { status } = player.getSnapshot();
    if (status !== "paused") otherMediaPlays = false;
    const active =
      status === "loading" || status === "playing" || (status === "paused" && !otherMediaPlays);
    if (active !== controlling) {
      controlling = active;
      session.metadata = null;
      if (active)
        void getMessages().then((m) => {
          if (controlling) session.metadata = new MediaMetadata({ title: m(msg("Reading aloud")) });
        });
      session.setActionHandler("play", active ? () => void player.resume() : null);
      session.setActionHandler("pause", active ? () => player.pause() : null);
      session.setActionHandler("stop", active ? () => player.stop() : null);
    }
    session.playbackState = !active ? "none" : status === "paused" ? "paused" : "playing";
  };
  player.subscribe(update);
  // Media events do not bubble. The reading's own audio is never in the document.
  document.addEventListener(
    "play",
    ({ target }) => {
      player.pause();
      otherMediaPlays = true;
      update();
      // Browsers pause media that ends or leaves the page too, so this always hands control back.
      target?.addEventListener(
        "pause",
        () => {
          otherMediaPlays = false;
          update();
        },
        { once: true },
      );
    },
    true,
  );
}
