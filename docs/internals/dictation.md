# Dictation

Mesura Code owns dictation end to end. A client records audio, the server transcribes it, and the
client that holds the draft places the text. Web and desktop use the same path, and a phone uses it
through the web app in its browser; this fork has no native mobile client (ADR-008).

## The server job

Transcription runs only on the server, in [`DictationJobs`](../../apps/server/src/dictation/DictationJobs.ts).
A client uploads the recording through the existing signed `file` upload, then starts a job that
names the upload, the recording length, the mode and the target. The server calls OpenAI with the
key from server settings and pushes every job's state and text to subscribed clients.

The server owns transcription for two reasons:

- A phone browser has no reliable transcription engine, and every device must give the same
  quality in Spanish and English.
- The OpenAI key is set once per host, in Settings, and every client of that host uses it. The
  key stays in the secret store and never reaches a client.

Jobs live in memory for 24 hours. A server restart forgets them, including text not yet
delivered. Every published job state and every snapshot carries the server run's `epoch` and a
rising `revision`, and the start response carries the job's. A client can then tell a list that
is only older than its job (a snapshot can overtake the start response) from one that lost it (a
new epoch, or a snapshot revision at or past the job's), and release the mode keys, which
otherwise hold `Alt+S` from the Hosts peek. Only a snapshot proves a job absent: pending upserts
coalesce per job, so an upsert's revision does not mean every earlier change arrived. The engine
choice in [`openAiTranscription.ts`](../../apps/server/src/dictation/openAiTranscription.ts)
sends recordings up to 420 s to `gpt-4o-transcribe`, which stops at 2,048 output tokens (about nine
minutes of fast speech), and longer ones to `gpt-transcribe`. Do not go back to `whisper-1` for the
long ones. On synthetic nine-minute recordings it failed in two ways:

- It fixes the language in the first 30 seconds. Spanish after an English opening came back
  translated into English, with or without a prompt.
- The English prompt it was sent made it loop on pauses and drop sentences.

## Live text

While a client records, it also streams the audio to `/ws/dictation-live`, and
[`LiveDictation`](../../apps/server/src/dictation/LiveDictation.ts) relays it to
`gpt-live-transcribe`. It is separate from upstream's `/ws/voice` (local engines) and from voice
calls. The `MediaRecorder` recording is still made and uploaded, so live text is only ever a faster
way to the same job: `dictation.start` names the live session and its sample count, and the job uses
the live text when it covers every sample. Otherwise it transcribes the upload.

Two rules keep text from repeating or going missing across a dropped connection:

- **OpenAI side.** [`liveTranscript.ts`](../../apps/server/src/dictation/liveTranscript.ts) cuts the
  audio at pauses and commits each segment itself, because the model has no turn detection. A segment
  keeps its audio until its text is confirmed, and a new connection resends only those. Confirmed
  text never changes again; that is what the client shows as confirmed.
- **Client side.** The client keeps each frame until the server acknowledges it, and the session
  outlives the socket by ten minutes. A client that never returns leaves the confirmed text in
  Transcriptions.

Live capture and the recorder are two readers of one microphone, and on an Android phone live capture
loses about 0.4% of the audio. The client offers the live text to the job when that loss is in crumbs,
which cost no words in tests up to 2%, and refuses it when a whole stretch is missing
([`liveCaptureGaps.ts`](../../apps/web/src/dictation/liveCaptureGaps.ts)). Do not go back to
comparing lengths: a long phone recording then always waits for a second, paid transcription. Do not
compare sample counts alone either: both ends then agree on audio that starts late. Each refusal is a
`dictation` [client failure](client-failures.md) with the measured gaps.

### The words are draft text

The words go into the draft as text while they arrive, in a place of their own
([`liveWords.ts`](../../apps/web/src/dictation/liveWords.ts)), so the user can edit them, or write
elsewhere, without stopping. Four rules hold it together:

- **The user's edit wins.** Each word remembers what was heard. Later text, the job's final text
  included, is compared word by word with what was heard before, and never rewrites a word the user
  changed or deleted.
- **The place is not the caret.** New words land at the place's end. One space on each side keeps
  what the user types there outside it.
- **Words wait while the user aims.** With a selection, jump labels or a half-typed Vim command on
  screen, arriving words would move the target, so they are held and land together afterwards.
- **Undo steps over them.** Their transactions stay out of the editor's history. Vim's `u` therefore
  uses that history, not `composerUndo.ts`, in a draft that got dictated words.

A provisional word is in the draft, so Send while recording stops the recording first, and an armed
draft does not send while another recording writes into it.

One set of rules changes the draft, whether an editor shows it or not. Without an editor
([`storedDraft.ts`](../../apps/web/src/dictation/storedDraft.ts)) the stored text is read as a plain
document, the words are found in it again, and the same transactions run on it. A reloaded page starts
from the place the job's record noted (`wordsInDraft`), together with the text it describes: without
that text nothing tells a word the user typed from the same word dictated. Do
not add a second, text-only way to finish a draft: one that only appended the missing end lost every
change inside the transcript.

The strip shows the words only when no composer on screen would take them: another thread is open, or
a question card has focus. An answer is not a composer draft, so question cards get the final text only.

### Doubtful words and spoken corrections

[`dictationReview.ts`](../../apps/server/src/dictation/dictationReview.ts) asks a small model about new
words at each pause: which were probably misheard, which are names, and whether the user corrected
something aloud ("perdón, quise decir…"). `gpt-live-transcribe` returns no confidence, so there is
nothing cheaper to read it from. It runs through `codex app-server` on the ChatGPT subscription, one
thread per recording: every request carries the user's global Codex instructions, which only an open
thread reads from the cache. Without a Codex sign-in there are no marks, and dictation works as before.

- The model gets only what was heard, never what the user typed among the words.
- A mark never changes text by itself. A spoken correction does, and undo brings the words back.
  Because it deletes text on a model's word, the client checks it first: the phrase must open with a
  correction, hold no other sentence, be exactly as dictated and be finished, and the user must not
  have changed the word by hand. Anything else leaves the text alone.
- It runs only on a ChatGPT sign-in with OpenAI's own endpoint. An API key or another endpoint would be
  charged for, or shown, what the user says.
- The model's answer is matched by words, not characters: it drops commas often.

### The user's own words

`dictation.vocabularyHints` holds one word per line, or `word: what it is`
([`dictationVocabulary.ts`](../../packages/shared/src/dictationVocabulary.ts)). The words go to the
live transcription as keywords and the meanings as context; an uploaded recording gets only the words.
The server then writes a taught word its way wherever only capitals, accents or spaces differ. Spaces
count only where the word has parts ("Arch Linux" is "ArchLinux", "vi gilia" is not "Vigilia"), and
words with signs ("C++", ".NET") are left out, because without the signs they are other words.

OpenAI bills each segment rounded up to a whole second, so shorter segments cost more. To run it
without a key, use the stand-in in
[`live-dictation-stand-in.ts`](../../apps/server/scripts/live-dictation-stand-in.ts).

## The marker token

When a recording stops, the client drops a marker into the draft: after the live words, or at the
caret when the draft has none. The marker is an
ordinary context link, `[Transcribing](t3-context://v1/dictation/<jobId>)`, defined in
[`dictationSlots.ts`](../../packages/shared/src/dictationSlots.ts). It is text in the prompt, not an
editor node, so a draft that is not mounted can still be filled: another thread, a reloaded tab, or
another device.

Two traps follow from that choice:

- The link never has a context record. Code that walks context links must skip the `dictation`
  kind, or it reports a missing record or sends the link to a provider. The send state refuses a
  prompt that still holds a marker.
- The web editor draws the marker as the stepped wave.

## The thread a recording belongs to

A recording belongs to the server thread whose composer, or question card, holds dictation when
the recording starts (`bindRecordingThread` in
[`dictationController.ts`](../../apps/web/src/dictation/dictationController.ts)). A composer of
another thread that mounts during the recording never takes the marker, so every stop path (the
strip, the toggle key, the desktop command line, the sidebar's wave) places it in the starting
thread: at its caret when that thread is on screen, else at the end of its draft. Composers of the
starting thread still trade it among themselves, so a question card of that thread can take it.

A recording started in a new-thread draft has no thread and follows the composer that holds
dictation when it stops. Sending the draft turns it into a server thread while the recording
runs, and a marker pinned to the draft would land in a draft nobody shows.

The session carries the thread, so the sidebar row can show the recording
([`threadDictationActivity.ts`](../../apps/web/src/dictation/threadDictationActivity.ts)).

## Filling is idempotent by job id

A completed job replaces the marker whose id is its job id. A filled marker is gone, so a second
fill for the same job finds nothing and reports `missing`. Every tab and every device can
therefore fill wherever its own copy of the draft still holds the marker, with no coordination.

The one-off effects of a job happen once per client, through the delivery ledger in
[`session.ts`](../../packages/client-runtime/src/dictation/session.ts). These effects are the
clipboard copy in save mode, the send, and the notice for a deleted marker. A job whose marker the
user deleted keeps its text in the Transcriptions list.

## Send when ready

A draft is armed in two ways: a recording stops in send mode, or the user presses Send while a
marker is pending. An armed draft stays editable. After every fill or discard, the client checks
the draft: with no marker left, it sends. The marker count in the text decides, not the job list. A
failed marker keeps the draft armed and unsent until a retry fills it or the user discards it.

A marker the user deletes by hand disarms the draft instead of sending it, because the text around
the marker was written to wait for that transcript. The armed state records the marker ids seen at
the last check, and the controller notes each marker it takes out itself (a fill, a Discard, a
switch to save). A marker that vanished without such a note was deleted by hand. A send that waits
on its uploads reads the armed state again just before it consumes the draft: a disarm during the
uploads can leave the text exactly as the send saw it, so comparing the text does not catch it.

The armed state has no banner. Every marker in an armed draft draws the send glyph as a button,
and pressing it disarms the draft. Selecting insert (Alt+I) for the last job does the same; Escape
is not used, because Vim mode takes it in the composer. A question card shows its armed state on
its Submit button, which cancels it. Whatever disarms a draft or answer, the controller turns the
send-mode jobs whose markers still wait there to insert, so the job record, the glyph and the mode
keys agree.

The armed state is per tab and per device. A cancel in one tab does not reach another tab that
armed the same draft, and a device cannot cancel a send another device armed.

A sent message gets one `[voiced] ` prefix when any part of it was dictated, never one per
insertion. Mid-sentence insertions would otherwise scatter tags through the message.

A draft for a thread that is not on screen sends through the directed submission path in
[`directedComposerSubmission.ts`](../../apps/web/src/dictation/directedComposerSubmission.ts). That
path refuses to send while a button approval is pending, because free text cannot answer one.

## The desktop widget

When another app has focus, a small Electron window titled `mesura-dictation-overlay` shows the
recording, its latest words and its transcription. The main window's renderer publishes the state,
so the widget opens no server connection of its own. The window shows only after its page
acknowledges a render, and `DesktopIpc` answers only the main window, so the widget's two channels
are registered with a guard of their own. When upstream added that rule (#34094), the widget silently
stopped appearing: a widget that never shows usually means a refused acknowledgement. Under Hyprland, the desktop applies named runtime rules
for that title through one `hyprctl` batch before the window first maps (`hyprlandWidgetRules.ts`):
a base rule (float, pin, no focus, no frame, a fixed `size`, and a `move` to the bottom centre)
and, per monitor, a placement rule selected by `match:workspace m[<monitor>]` whose `move` adds
that monitor's reserved bottom edge, because `monitor_h` is the whole monitor. The monitors are
read once per process; one connected later gets the base rule's plain margin. A named rule is
replaced when the next app process sets it again, where anonymous runtime rules would stack until
Hyprland reloads. The `move` uses the widget's own size, because Hyprland 0.56.2 evaluates
`window_w`/`window_h` from the client's requested geometry on first map. Elsewhere the widget
places itself with `dictationWidgetBounds`.

While a recording or its transcription exists, the desktop binds Alt+S, Alt+I, Alt+Enter,
Alt+Space, Alt+R and Alt+X through `hyprctl`. Every session start unbinds before it binds, so binds
that leaked after a crash cannot stack.

The global toggle uses the same listener implementation on a separate, app-lifetime socket.
Packaged Stable profiles use a Linux abstract socket to claim exclusive ownership before opening
`$XDG_RUNTIME_DIR/mesura-code/dictation.sock`. The PID-specific session path also identifies the
owner of the temporary compositor binds, so it must stay unique per instance.

Each session bind writes its `--dictation …` words as one line to the session's command socket,
`$XDG_RUNTIME_DIR/mesura-dictation-<pid>.sock` (mode 0600, in userData when the variable is
unset). The client is `socat`, else `python3`. The session resolves the client to an absolute
path when it installs the binds: Hyprland runs binds with its own PATH, and the app's PATH has
been extended from the login shell. A socket path that socat's address grammar would split
(a `,`, `:`, quote or space) goes through `python3`. The socket exists only during the session,
and the binds point at it only while it listens; teardown waits for a start still running.

Every socket bind ends in `|| <launcher> --dictation …`, so a client that fails relaunches the
app with the same words, and the single-instance lock hands them to the running instance. With
neither client, or when the socket cannot listen, that relaunch is the whole bind. It costs a
full Electron start per key press (250-340 ms measured headless), which the developer saw as a
mode change that lagged by about a second. Both paths end in
[`forwardDictationCommand`](../../apps/desktop/src/dictation/dictationCommandForwarding.ts).

Hyprlang reads a `#` as the start of a comment, even inside shell quotes, so every value sent
through `hyprctl keyword` writes a literal hash as `##`. That includes the binds put back at
session end, because `hyprctl -j binds` reports them unescaped.

## Why the Symmetria Shell link was removed

Desktop dictation used to be a protocol between two processes. Shell recorded and transcribed, and
a broker in Electron main reserved a composer target and applied the transcript. The link existed
only on the laptop, so the phone had no dictation. Its timeouts turned any delay into a silent
clipboard fallback, which lost automatic sends. Mesura now records itself, so the broker, its two
sockets, the renderer bridge and the persisted command ledger are gone.
[`symmetria-dictation-integration.test.ts`](../../tests/unit/symmetria-dictation-integration.test.ts)
fails if any of them returns. The Symmetria thread feed is a separate socket and stays.

Shell still records for other apps. When Mesura does not answer on the old socket, Shell copies the
transcript to the clipboard.
