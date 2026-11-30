import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

// Mesura: the desktop's dictation widget window loads only the widget, not the app.
const isDictationWidgetWindow =
  typeof window !== "undefined" &&
  new URLSearchParams(window.location?.search ?? "").get("window") === "dictation-widget";

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = (
  isDictationWidgetWindow ? import("./dictation/dictationWidgetMain") : import("./main")
)
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
