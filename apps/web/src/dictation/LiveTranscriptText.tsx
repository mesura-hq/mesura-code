import { msg, type Msg, useGT, useMessages } from "gt-react";
import { MicIcon } from "lucide-react";
import { memo, type ReactNode } from "react";

import { type LiveTranscript, useLiveTranscriptStore } from "./liveTranscriptStore";

/** What stands in for the words when there are none, or `null` when the words say enough. */
export function liveTranscriptNotice(transcript: LiveTranscript): string | Msg | null {
  const interruption = liveTranscriptInterruption(transcript);
  if (interruption) return interruption;
  if (transcript.confirmed.length + transcript.provisional.length > 0) return null;
  return transcript.phase === "connecting" ? msg("Connecting…") : msg("Listening…");
}

function liveTranscriptInterruption(transcript: LiveTranscript): string | Msg | null {
  if (transcript.phase === "unavailable") {
    const { reason } = transcript;
    return reason
      ? msg`No live text: ${{ reason }} The recording continues and is transcribed when you stop.`
      : msg("No live text. The recording continues and is transcribed when you stop.");
  }
  return transcript.phase === "reconnecting"
    ? msg("Reconnecting. The audio is kept and the text will catch up.")
    : null;
}

/** Confirmed words in the text colour, then provisional ones muted. */
function LiveTranscriptWords({ transcript }: { readonly transcript: LiveTranscript }) {
  const { confirmed, provisional } = transcript;
  return (
    <>
      <span data-dictation-confirmed>{confirmed}</span>
      {confirmed && provisional ? " " : null}
      <span data-dictation-provisional className="text-muted-foreground italic">
        {provisional}
      </span>
    </>
  );
}

/**
 * Where the recording's next word lands in a text box: the box's placeholder before the first
 * word, then a mark of its own: the user's caret is elsewhere.
 */
export function LiveTranscriptInline() {
  const transcript = useLiveTranscriptStore((state) => state.transcript);
  const gt = useGT();
  const m = useMessages();
  if (!transcript) return null;
  const notice = liveTranscriptInterruption(transcript) ? null : liveTranscriptNotice(transcript);
  return (
    <span role="group" aria-label={gt`Live transcript`} data-dictation-live={transcript.phase}>
      {notice ? (
        <span className="text-placeholder">{m(notice)}</span>
      ) : (
        <span
          aria-hidden
          data-dictation-end
          className="ml-0.5 inline-flex h-[1.2em] items-center gap-0.5 align-text-bottom text-primary"
        >
          <span className="h-full w-0.5 rounded-full bg-primary" />
          <MicIcon className="size-3" />
        </span>
      )}
    </span>
  );
}

/**
 * The phone's collapsed composer row while its draft takes dictation: the draft, then the words,
 * growing up to six lines. The reversed column keeps the newest line in view.
 */
export function CollapsedDictatedPrompt(props: {
  readonly recording: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span className="flex max-h-[6lh] flex-col-reverse overflow-hidden whitespace-pre-wrap wrap-break-word">
      <span className="block text-foreground">
        {props.children}
        {props.recording ? (
          <>
            {props.children ? " " : null}
            <LiveTranscriptInline />
          </>
        ) : null}
      </span>
    </span>
  );
}

/**
 * The strip's own copy: interruptions always, and the words when no composer on screen shows them.
 * The reversed column keeps the newest line in view without measuring or scrolling.
 */
export const LiveTranscriptText = memo(function LiveTranscriptText() {
  const transcript = useLiveTranscriptStore((state) => state.transcript);
  const shownInDraft = useLiveTranscriptStore((state) => state.draftKey !== null);
  const gt = useGT();
  const m = useMessages();
  if (!transcript) return null;
  const notice = shownInDraft
    ? liveTranscriptInterruption(transcript)
    : liveTranscriptNotice(transcript);
  const showsWords = !shownInDraft && Boolean(transcript.confirmed || transcript.provisional);
  if (!notice && !showsWords) return null;
  return (
    <div
      role="group"
      aria-label={gt`Live transcript`}
      data-dictation-strip-text={transcript.phase}
      className="flex max-h-36 flex-col-reverse overflow-y-auto overscroll-contain px-2 pt-1 pb-1.5 text-sm/6 @lg:max-h-48"
    >
      {notice ? <p className="text-xs/5 text-secondary-label">{m(notice)}</p> : null}
      {showsWords ? (
        <p className="wrap-break-word whitespace-pre-wrap">
          <LiveTranscriptWords transcript={transcript} />
        </p>
      ) : null}
    </div>
  );
});
