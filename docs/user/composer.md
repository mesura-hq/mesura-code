# Messages and context

Use the composer to send prompts, attach files, reference threads or pull requests, invoke skills, and steer or queue follow-ups.

On a phone, open Mesura Code in your browser. The phone uses the same web app as a desktop browser. This fork does not ship a native Android or iOS app.

## Limits and large pastes

- **Message length**: Up to 120,000 characters.
- **Large pastes**: Pasting 32 KiB+ of text (or any paste that would exceed the message limit) turns it into a text-file attachment so it doesn't bloat the prompt. Use `Cmd+Shift+V` (Apple) or `Ctrl+Shift+V` (Windows/Linux) to paste inline instead.

## Review a draft

Ask the agent to present an editable draft with `t3_draft_review`. The draft stays
below the conversation beside pending questions. Edit its text and metadata in
place. Email, WhatsApp and Slack have channel icons. Other channels use the same
editor with custom fields.

Confirming gives the agent the exact edited version. It does not send or publish
the message. Each tab keeps its edits across reloads. If another tab confirms first, expand “Unconfirmed edits from this tab” to recover your text. A confirmed version
stays in the conversation. Reopen it to create a new revision without changing
the version the agent already received. Discarding keeps the draft available to
reopen and does not deliver its text to the agent.

## Formatting

The composer renders Markdown live as you type and reveals raw markers when your cursor enters styled text. The agent receives the exact Markdown you typed.

- Disable live styling, list continuation and nesting, and wrapping of selected text in **Settings → Chat → Rich text composer**.
- Standard Markdown triggers (`- `, `1. `, `- [ ] `, `> `, `# `, `---`, and ` ``` ` + Enter) create lists, quotes, headings, rules, and code blocks.
- In lists/quotes, `Shift+Enter` continues (or exits on an empty line), and `Tab` / `Shift+Tab` indents or outdents.
- In code blocks, `Enter` keeps indentation, `Tab` / `Shift+Tab` indents selected lines, and closing ` ``` ` + Enter (or two blank lines) exits the block.

## Attach files

Attach up to **100 files** per message:

- **Images**: Up to 10 MiB each, 80 MiB total per message. HEIC/HEIF photos are converted to JPEG, and oversized photos are resized automatically.
- **Other files (including videos)**: Up to 50 MiB each (subject to environment limits). On web and desktop, you can attach files up to 2 GiB each on this computer or over a direct LAN or Tailscale connection. Video attachments pass a file path. Only [Antigravity](./providers-antigravity.md#skills-and-attachments) sends supported videos natively to Gemini models.

Files upload to the environment's machine as soon as you attach them, and all uploads must finish before sending. Provider and model limits still apply.

- **Web and desktop**: Drag, paste, or pick files. Reloading before an upload finishes requires re-attaching.
- **Phone or tablet browser**: The attachment control offers **Photos and videos**, which opens the device's photo picker directly, and **Files** for anything else or the camera. Drag or paste images when your browser supports it.

In the desktop app, when the thread's environment runs on this computer, drag a
folder onto the composer or choose **Folder…** from the attach button to add its
path. Nothing is uploaded, so there is no size limit; the agent reads the folder
in place.

See [images and videos](#images-and-videos-in-messages) for previewing and saving media.

## Send while the agent is working

Choose your default follow-up behavior in **Settings → Chat → Follow-up behavior** (per client):

- **Queue**: Holds the message on the server for the next turn.
- **Steer**: Injects the message into the running turn (when supported by the agent).

Shortcuts while a turn is running:

- **Opposite action**: `Cmd+Enter` (macOS) or `Ctrl+Enter` (Windows/Linux) uses the non-default action. If your send shortcut already requires `Cmd/Ctrl+Enter`, add `Shift`. Holding `Cmd` or `Ctrl` while clicking the send button also uses the opposite action. On a phone, use the same follow-up setting under **Settings → General → Follow-up behavior**.
- **Steer oldest queued message**: `Cmd+Shift+Enter` (macOS) or `Ctrl+Shift+Enter` (Windows/Linux) sends the first queued message as a steer without touching your current draft. Remap `thread.steerQueuedMessage` in **Settings → Keybindings**, or add a rule in your [keybindings file](./keybindings.md#edit-the-configuration-file) to trigger it on `mod+enter` when the composer is empty:

```json
{
  "key": "mod+enter",
  "command": "thread.steerQueuedMessage",
  "when": "composerFocus && turnRunning && composerEmpty"
}
```

- **Edit most recently queued message**: `Option+Up` (macOS) or `Alt+Up` (Windows/Linux) at the start of the composer (`thread.editQueuedMessage`).

Slash commands (such as `/compact` or `/context`) wait for the current turn to finish rather than steering into it. [Goal](#goals) commands are the exception.

Sending and uploading attachments require a connection to the environment.

## Talk to an agent

On web and desktop, open a thread, or start a new one, and select the phone between
the attachment and dictation controls. On a phone browser, tap the composer first: the
collapsed composer shows the microphone for dictation instead. While a call runs, one bar above the thread switches between
**Call**, **Split**, and **Work**, mutes the microphone, and hangs up. Without a call
the thread shows no voice bar.
**Call** shows your words and the voice's spoken captions. **Split** shows the
captions and the working agent together, and **Work** shows the normal thread.
Hanging up returns to **Work**. The voice can rephrase the working agent's written
answer. On a new thread the phone starts the thread first, then the call. A new thread
that needs a project, a single model, or a new worktree keeps the phone off, and
selecting it says what to do first.
Choose the agent, effort, and access mode in the composer. Voice requests use
those selections and leave any unsent text or attachments in the composer.
Dictation and a call cannot use the microphone at the same time; the control that
cannot start explains why.

On a phone, keep Mesura Code on screen during a call. While a call runs, Mesura Code asks the
browser to keep the screen on. A call can ride out a brief signal drop, for example in a car:
the call bar shows **Reconnecting…** while it tries to recover. If you lock the screen or switch
apps, Android may silence a browser's microphone while the page is hidden. If the call is still
on when you come back after a long time away, the call bar says the microphone may have been muted.

To read an earlier call, open the thread menu and select **Voice conversations**.
Opening a saved call only reads it: it starts no audio and sends nothing to the agent.

Choose the voice, language, and conversation mode in **Settings > Devices >
Voice calls**. A change applies to your next call.

- **Discuss this repository** answers questions about your work.
- **Research a topic or client** checks project material and current sources.
- **Learn from this repository** uses recall questions and Learning App records when configured.

Choose hands-free calls to get one main point and one question at a time.
For learning mode, select a project in Settings to set its Learning App space, or
ask the agent to help you choose. Each project keeps its own space.
The OpenAI API key belongs to the environment selected in Settings, and only an
environment admin can save it. If the key is missing when you select the phone,
Mesura Code opens that setting; **Back to thread** returns without starting a call.
Voice uses separate API billing; the thread's existing provider handles the agent work.

Calls last up to 15 minutes. You can mute the microphone or end the call at any
time. Speaking over the voice interrupts its speech. Use the thread's normal
Stop action to stop the agent's task. Follow-up voice requests wait for the
current task to finish. Resolve approvals and requested input in the thread.
Select the waiting count in the call bar to remove waiting requests while the active task continues.
The call keeps at most eight waiting requests. If the queue or its text exceeds
its limit, the call removes waiting requests and asks you to start another call.
The active task continues. The call does not send more requests until you restart it.
The voice confirms when the thread accepts your request, before the agent's first
progress update. The agent then announces its first action. During longer tasks,
the call speaks brief public progress updates and can answer status questions.

Changing threads or ending the call clears voice requests that did not reach the
agent. Requests already sent appear as your spoken words, with their answers in the
thread. Voice instructions stay separate from the displayed message. The voice
paraphrases the agent's answer; use the written answer for exact code and details.

For a phone listening test, use the HTTPS web address in the foreground.
Background and locked screen calls are not supported by this prototype.

Learning mode uses repository material and can use the Learning App's `learn`
command when the environment has its CLI and credentials. Without those
credentials, the agent can discuss the repository but cannot read or save your
learning records.

## Custom models and defaults

- **Remembered defaults**: Mesura Code remembers your last provider, model, and options for new threads. A project's configured model overrides this; resetting that project setting returns to the remembered selection. Leaving reasoning level or service tier unset uses the provider's default.
- **Custom models**: Add unlisted models in **Settings → Providers → Models** (web and desktop; not supported for Antigravity, which uses its account catalog).
- **Rename a built-in model across all clients**: Add an entry in the server's `userdata/settings.json`:

```json
{
  "providerInstances": {
    "codex": {
      "driver": "codex",
      "config": { "customModels": [{ "slug": "gpt-5.5", "name": "Team GPT" }] }
    }
  }
}
```

## Quote an assistant response

- **Web and desktop**: Select text in an assistant message or an expanded proposed plan and click **Cite** in the toolbar next to the selection. Click the pencil on the chip to add or edit a comment; click the chip to jump back to the source.
- **Mobile**: Long-press an assistant response or proposed plan, select text, and tap **Cite**. Tap a quote chip to edit its comment, remove it, or jump to the source.

Quoted text and comments count toward the message length limit and are preserved across copy/paste and [stashed prompts](#prompt-stash).

## Recall a sent prompt

On web and desktop, press `ArrowUp` in an empty composer to recall earlier prompts in the thread. Older prompts load as you reach them. Press `ArrowDown` to move forward. Recall restores prompt text along with thread and machine mentions. Editing a recalled prompt turns it into a normal draft.

## Suggested next prompt

After a turn completes, the empty composer shows a predicted next message (tab complete) for providers that support it. It is on by default. Turn it off in **Settings → Threads → Suggest next prompt** (web and desktop). Each environment keeps its own setting.

- Press `Tab` or `Right Arrow` to accept or `Escape` to dismiss. On mobile, type a space in the empty composer to accept.
- Each suggestion uses one cached request against your plan's usage. Predictions never run tools.
- Open threads may need a restart to pick up a change to the setting. Codex needs CLI version 0.165+ (update in **Settings → Providers**).

## Edit an earlier prompt

On web and desktop, select **Edit from here** under a sent message to rewind the conversation to before that message and return it to the composer:

- **Revert and keep changes**: Rewinds the conversation only.
- **Revert files too**: Restores workspace files to the checkpoint before that message (including your own edits). Only available for worktree threads when no other thread or active session shares that directory.

Rewinding removes later messages from the active thread and provider history (requires provider rewind support), but cannot undo external actions or separate provider memory.

## Answering an agent's questions

On web and desktop, each pending request appears as a card in the conversation. All questions stay
visible together. Choose options and add a note below each question. The answer includes both the
selected options and your note. Choice-only questions require a listed option.

Use **Submit** once to send the whole request. If an answer is missing, Submit focuses that question
and keeps every draft editable. Failed responses keep the drafts and offer **Retry**. The normal
composer stays separate: it sends or queues a normal message, never a question answer.

Use the microphone beside a question's text field to dictate into that answer. The text lands at
the field's caret. In Send mode, the request is submitted once the text lands; otherwise use
**Submit** when the complete request is ready. Files belong to their own question; wait for uploads
to finish or retry or remove a failed upload.

## Prompt stash

On web and desktop, press `Cmd+S` (macOS) or `Ctrl+S` (Windows/Linux) to stash the current draft and its attachments (wait for uploads to finish first). Press the same shortcut in an empty composer to restore the stash (or open the stash menu if you have multiple).

- Holds up to 100 prompts in browser storage; stashes are never auto-deleted.
- Stashes with uploaded files must be restored in their original environment. Uploads expire after 24 hours; use **Attach again** or remove expired files before sending.

## Voice dictation

Mesura Code transcribes on its server with your OpenAI key. Set the key once in **Settings →
Dictation**; every device connected to that server uses it.

Press `mod+shift+d` to start or stop recording outside the terminal. You can also select the microphone beside Send. The strip above the composer shows the
elapsed time, a live waveform, and pause, restart, cancel and stop. Stop and transcribe ends the
recording; the composer stays editable the whole time.

Your words appear in the message box as you speak, where the cursor was when you started. Gray words
may still change. You can correct any word, or write elsewhere in the message, while you keep
talking: dictation never changes a word you edited. If the connection drops, the recording continues and
the text catches up later. Live text costs about three times as much as transcribing after you stop.
Turn **Live text** off in **Settings → Dictation** to transcribe only when you stop.

While live text is on and Codex is signed in on the server, a small ChatGPT model on your
subscription reads the words too:

- A red underline marks a word that was probably misheard, and a yellow one marks a name to check.
  Tap or click the word to replace it or to confirm it.
- To correct yourself aloud, say for example "perdón, quise decir el jueves". The earlier word
  changes and the phrase goes away. Undo brings both back.

With Vim keys on, `]d` and `[d` go to the next and previous marked word and Enter accepts it. `S`
puts a label on every word, to pick where a selection starts and ends.

### Teach dictation your words

Choose **Add word to dictation** in the command palette for a name or term that dictation gets wrong.
Write it as it should be spelled and, if other words sound the same, say what it is. In the message,
use the book button on a yellow word, or `zg` on any word with Vim keys. The full list is in
**Settings → Dictation → Vocabulary hints**, one per line, such as `Hyprland` or
`Nimbus: the agent that runs on the home server`. Dictation then writes the word your way every time,
capitals included.

Dictation records from the first connected microphone in **Settings → Voice → Microphone**, then
the next one, then the system default. Before transcribing, the server cuts the silence out of the
recording, so long recordings with pauses cost less and quiet stretches add no invented words. Turn
**Silence filtering** off in **Settings → Dictation** to send whole recordings. A recording with no
speech fails as "No speech detected"; **Retry** sends the whole recording.

A recording belongs to the chat you started it in. If you open another chat while you speak, the
text still goes to the first chat, and Send mode sends it there. While it records, that chat's row in
the sidebar shows a sound wave: select the wave to stop and deliver the recording in its current
mode. The wave stays, in grey, until the text arrives. A recording started in a new thread stays
there once its words appear; without live text it goes to the chat where you stop it.

The mode button cycles through three modes:

- **Copy** copies the text to the clipboard and leaves the draft alone.
- **Insert** puts the text in the draft.
- **Send** puts the text in the draft and sends the message.

While a recording or its transcription is in progress, Alt+S selects Copy, Alt+I selects Insert
and Alt+Enter selects Send. These keys only choose the mode; they do not stop the recording.

When you stop, a small marker with a moving wave appears where your caret is. Keep typing, move the
caret, record again, or open another chat: the text replaces its marker when it arrives, even in a
chat you are not looking at. If you delete a marker, its text stays in the Transcriptions list. A
failed marker offers **Retry** and **Discard**.

A message in Send mode goes out once its last marker is filled. Pressing Send while a marker is
still waiting does the same. While a message waits to send, its markers show the send arrow. Tap
the arrow, or press Alt+I while the transcription is in progress, to keep the text without
sending. Deleting a marker also keeps the message unsent. On a question card, the Submit button
reads **Submits when ready** while the answers wait; press it to keep them unsent. A message with
dictated text starts with one `[voiced]` tag.

**Transcriptions** in the command palette lists recent dictation on the server, to copy or retry.
The server keeps it for a day, and a server restart clears it.

The microphone in citation comments, diff and file comments, review guide comments, and pull
request comments and reviews dictates too. Stop the recording and the text lands at the caret, or at
the end when the field has lost focus. These fields take no marker or mode. Submitting while you
record or while the text is on its way stops the recording and waits: the comment sends once all of
its text is in. A failed upload or transcription, a cancelled recording, a new recording, a lost
transcription, or a field that is hidden or locked keeps the comment unsent, and its draft keeps
any text that arrives later. While the microphone is still starting, Submit does nothing; stop or
cancel the recording first. Once a comment is closed, cancelled or posted, text still on its way
goes only to Transcriptions, never into the next comment you open there. A post that fails keeps
the draft, so a retried transcription still lands in it.

### Dictation on a phone

On a phone, open Mesura Code in the browser and dictate the same way: the browser asks once for the
microphone, and the marker, modes and send-when-ready work as on the desktop.

Keep Mesura Code on screen while you dictate. Android stops a browser's microphone about a minute
after the screen locks or you switch to another app, and the recording goes on silent. While you
record, Mesura Code asks the browser to keep the screen on; a browser without that feature or a
battery saver can refuse. When you come back after the screen was off or the app was in the
background longer than that, a warning tells you that part of the recording may be silent.

### Dictate from another app on Hyprland

Super+Alt+M can start or stop dictation in the open chat while another app has focus.
With `socat` installed, use this command in your Hyprland key binding:

```sh
echo toggle | socat -u - "UNIX-CONNECT:$XDG_RUNTIME_DIR/mesura-code/dictation.sock" 2>/dev/null || mesura-code --dictation toggle
```

The first running Stable Linux profile listens there even between recordings. If the socket or client
is unavailable, the command falls back to the launcher. Use your Stable launcher path if
`mesura-code` is not on Hyprland's PATH.

While a recording or its transcription is in progress, Mesura Code binds Alt+S (copy), Alt+I
(insert), Alt+Enter (send), Alt+Space (pause), Alt+R (restart) and Alt+X (cancel), and releases them
when it ends.

A small widget at the bottom of the screen shows the recording while another app has focus. On
Hyprland, Mesura Code applies the window rules that keep it floating at the bottom centre of every
workspace, without focus or a frame, so your Hyprland config needs none.

## Read replies aloud

Use **Read an overview aloud** beside a completed assistant reply to hear a short spoken version
of it, in the language of the reply. The overview leaves out code, commands and file paths, says
what the reply's images and HTML pages show, and ends with the agent's question if it asked one.
Select the button again to stop. Leaving the thread stops it too. A headset, the lock screen or a
car's controls can pause and resume the reading.

It works without setup if the environment that owns the thread has an OpenAI API key, either the
one for voice calls in **Settings → Voice** or the one for dictation. OpenAI writes the overview
from the reply; a local voice on that environment reads it, and the first reading on an environment
downloads that voice (about 200 MB).

**Settings → Voice → Read aloud** changes the voice, the speed and the environment, or turns read
aloud off. Turn off **Read an overview** there to read whole replies as they are written, with code
blocks skipped by default. The rest of this section is about reading whole replies.

The paragraph and the word being read are highlighted, and the thread scrolls along until
you scroll away. ElevenLabs reports when each word is spoken. For Grok TTS, OpenRouter and local
models, the highlighted word is an estimate unless you download **Word timing** (about 200 MB) in
**Settings → Voice → Read aloud**. With it, your environment lines the reply's words up with the
audio, and reading picked up at a word starts right on it rather than at its sentence. Words not
written in the Latin alphabet are still estimated.

While a reply is read, a small player above the composer pauses, stops, and changes the speed,
and brings you back to the word being read after you scroll away. Click or tap any word in the
reply to continue reading from it. You can also select text in a reply and choose **Read from
here**.

System voices run on your device. Grok TTS, OpenRouter, and ElevenLabs send the reply text
through your selected environment and use API billing. They share the API keys saved for dictation. Choose a model and
voice, then use the preview to try it. For OpenRouter, you can choose **Sign in with OpenRouter**
instead of pasting a key: OpenRouter creates a key for your environment after you approve it. If
your environment isn't reachable over HTTPS or on this computer, OpenRouter shows a code to paste
back into T3 Code instead.

**Local model** reads replies on your selected environment, so the text never leaves it.
Download a model once from the same settings page. After a T3 Code update, the first playback
may need an internet connection to update the speech engine. It reuses your downloaded models.
The list starts filtered to your language, so clear the filter to see every model.
Kokoro (about 220 MB) is the default, with natural English voices plus Spanish, French, Hindi,
Italian, and Portuguese. Qwen3-TTS 1.7B (about 2.8 GB) sounds the most natural and reads numbers
and units best in ten languages, but needs a GPU and about 7 GB of memory; Qwen3-TTS 0.6B (about
2 GB) is close behind and lighter. Tiny models such as Kale TTS, Piper, Kitten TTS Mini, and
Pocket TTS stay fast without a GPU, while the largest need a GPU and several gigabytes of memory.
Models with recorded voices imitate speakers from LibriTTS-R audiobook recordings. A few models
are licensed for non-commercial use only, and their descriptions say so. Like dictation models,
they reuse a copy already in the Hugging Face cache, and on web or desktop you can paste the path
of a copy elsewhere and choose **Use existing**. Local models use the GPU through Metal on Apple silicon Macs and Vulkan on Windows
and Linux, and run on macOS, Windows, and Linux with glibc 2.28 or newer.

On mobile, **Background playback** allows speech to continue while the app is in the background.

## Voice input

Upstream's voice input dictates into your draft from the keyboard: press `mod+alt+shift+d` after choosing where audio goes in **Settings → Voice**. Audio stays on the device or goes only to an environment or provider you explicitly choose. See [Voice input](./voice-input.md) for setup and microphone priority.

## Queued messages

Queued messages appear at the end of the thread. From a queued message you can:

- **Send now**: Injects it immediately into a running turn (or moves a slash command to the front of the queue).
- **Edit**: Opens the message and its attachments in the composer without losing your existing draft.
- **Remove**: Cancels the queued message.

If you stop the agent or the server restarts, queued messages pause in order. Click **Resume** in an empty composer (or send a new message) to continue. When the provider supports native continuation, **Resume** continues without sending a new prompt.

## Commands and skills

Type `/` for commands or `$` for skills from the selected environment and provider, including in the browser on a phone.

Type `:skill-name` to use the same skill picker as a text expander on web, desktop, or mobile. Choosing a local skill inserts its instructions into your draft, without the YAML metadata. Edit or remove the text before sending; the skill file stays available for reuse. Unreadable or truncated files leave your draft unchanged. Remote-only skills still use `$` invocation.

- Skills also appear in the `/` menu unless you disable **Settings → Chat → Show skills in slash menu** (under Advanced).
- Provider commands must start the message. `/model` and `$` skills work on any line.
- `/fork` opens a new thread with the conversation through the last completed agent reply.
- `/compact` reduces context usage when supported by the provider.
- `/clear` starts a fresh provider session in the same thread (earlier messages and diffs stay visible above a **New session** divider).
- After adding or changing skills, plugins, or MCP servers, run **Restart agent session** from the command palette so your next message picks up the new config.
- Turn on **Settings → Appearance → Thread details → Context window** to view reported context usage. For automatic idle compaction on Claude, see [compact long conversations](./providers-claude.md#compact-long-conversations).

## Goals

With Codex, Claude, and OpenCode 2.2.5+, send `/goal <criteria>` (for example, `/goal all tests in packages/api pass`) so the agent keeps working across turns until the goal is met.

- `/goal` shows the current goal; `/goal clear` removes it.
- Codex and OpenCode support `/goal pause` and `/goal resume` (stopping pauses the goal).
- On Claude, stopping ends the current turn but keeps the goal active for your next message.
- Sending a new goal or `/goal resume` while working interrupts the current turn unless queued; `/goal clear` and `/goal pause` interrupt only when the agent is actively working on the goal.

## Context in your message

Attached context—files, terminal excerpts, diff/file review comments, preview annotations, pull requests, and threads—appears as inline chips at your cursor. Click a chip to inspect or open its source; copy/paste and [Prompt stash](#prompt-stash) preserve chips across drafts.

- **Pull requests (`#`)**: On web and desktop, type `#` to browse recent PRs in the current repository (linked PRs appear first), type digits to match by number, or type a word to search by text.
- **Threads (`@`)**: Type `@` and part of a thread title to reference a thread on the same server (or on a linked machine when Linked environments is enabled). You can also drag threads from the sidebar onto the composer, or paste a copied thread link. The prompt carries only a reference—the agent reads the thread on demand. Dropping a thread from an unlinked environment attaches a snapshot transcript file instead.
- **Projects (`@`)**: Type `@` and part of a project name to insert its folder path. Projects on the thread's machine appear with their full paths, even outside the current workspace. This references the project folder without changing the thread's workspace; the agent's file access permissions still apply.
- **Models (`@`)**: Type `@` and part of a model or provider name (e.g. `@opus` or `@opus:opencode`) to reference a model in your prompt (such as for delegation) without changing the thread's model.
- **Filter the `@` menu**: Put a letter before `@` to list one kind only: `f@` files, `t@` threads, `m@` models, `p@` projects, `e@` machines (for example `t@release`). With nothing typed after it, the menu lists the most recent threads, or every project, model or machine. The filter row at the bottom of the `@` menu switches kind with a click or tap.
- **Images vs. files**: Images keep a thumbnail shelf above the composer plus optional inline chips; files live only as inline chips (deleting the last chip removes the file).
- **On a phone**: Tap a chip to inspect its content. File references open the current file; attached files show the copy that was attached to the message.

## Attached files

Select any file chip in a draft or sent message to preview it (syntax-highlighted code/JSON, rendered/raw Markdown/HTML/CSV/TSV, audio playback, and ZIP folder browsing). Select **Load anyway** when a remote attachment exceeds the preview download limit.

Files open in the file viewer with the same controls as a workspace file: the view toggle, **Copy contents** for text, and **Save file**. The browser on a phone uses the same viewer. Save a file that the viewer cannot preview, then open it in another app on your device.

When a preview asks for a file password, enter it and select **Unlock**. Mesura Code uses the password on your device. Web and desktop can unlock supported PDF, ZIP, Office, and OpenDocument files. Ebooks protected by DRM need a compatible reader.

## Images and videos in messages

Select an image or video attachment or link to preview it.

- **With a mouse**: Right-click media to save it or copy its path/URL.
- **Desktop**: Right-click media or any file link and choose **Copy file** to paste the file itself into Finder, Explorer, or another app. A file on a remote environment is downloaded first. On Linux with Wayland, return to Mesura Code if you switched away during the download; the copy finishes then.
- **On a phone**: Touch and hold the media to open the same menu when your browser supports it. The save action downloads to your device.

File links point to the file on the environment's machine, so moving or deleting the original breaks the preview—save a copy if you need to keep it.

## Files outside the workspace

Following an agent's file link to a file outside the workspace opens it read-only. External HTML files cannot load neighboring scripts, styles, or images.

## HTML and PDF files in the file viewer

HTML and PDF files open rendered, including in the browser on a phone (HTML previews are sandboxed from your Mesura Code session; line-specific HTML links open source view). The file viewer recognizes images, HTML, and PDF files by their filename extension, including filenames or folders containing `#` or `?`.
