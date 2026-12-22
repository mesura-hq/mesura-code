import { msg, type Msg, useGT, useMessages } from "gt-react";
import { memo } from "react";

import { type LiveTranscript, useLiveTranscriptStore } from "./liveTranscriptStore";

/** What stands in for the words when there are none, or `null` when the words say enough. */
export function liveTranscriptNotice(transcript: LiveTranscript): string | Msg | null {
  if (transcript.phase === "unavailable") {
    const { reason } = transcript;
    return reason
      ? msg`No live text: ${{ reason }} The recording continues and is transcribed when you stop.`
      : msg("No live text. The recording continues and is transcribed when you stop.");
  }
  if (transcript.phase === "reconnecting") {
    return msg("Reconnecting. The audio is kept and the text will catch up.");
  }
  if (transcript.confirmed.length + transcript.provisional.length > 0) return null;
  return transcript.phase === "connecting" ? msg("Connecting…") : msg("Listening…");
}

/**
 * The recording's words above the strip's controls: confirmed ones in the text colour, provisional
 * ones muted. The reversed column keeps the newest line in view without measuring or scrolling.
 */
export const LiveTranscriptText = memo(function LiveTranscriptText() {
  const transcript = useLiveTranscriptStore((state) => state.transcript);
  const gt = useGT();
  const m = useMessages();
  if (!transcript) return null;
  const { confirmed, provisional } = transcript;
  const notice = liveTranscriptNotice(transcript);
  return (
    <div
      role="group"
      aria-label={gt`Live transcript`}
      data-dictation-live={transcript.phase}
      className="flex max-h-36 flex-col-reverse overflow-y-auto overscroll-contain px-2 pt-1 pb-1.5 text-sm/6 @lg:max-h-48"
    >
      {notice ? <p className="text-xs/5 text-secondary-label">{m(notice)}</p> : null}
      {confirmed || provisional ? (
        <p className="wrap-break-word whitespace-pre-wrap">
          <span data-dictation-confirmed>{confirmed}</span>
          {confirmed && provisional ? " " : null}
          <span data-dictation-provisional className="text-muted-foreground italic">
            {provisional}
          </span>
        </p>
      ) : null}
    </div>
  );
});
