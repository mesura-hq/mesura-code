# Kosmos Agent

Kosmos Agent is one conversation per environment that works as your personal assistant and as
the dispatcher of your threads. Ask it a question, or tell it what a thread should do.

## Open it

- Click the gradient dot at the top of the sidebar, press `Ctrl+Alt+J`, or run **Kosmos Agent**
  from the command palette.
- On a phone, use the **Kosmos Agent** shortcut of the installed app (see below).

The conversation runs in the project named `Kosmos` when there is exactly one, and in a scratch
project otherwise. An idle Kosmos Agent has no sidebar row: the dot is its entry. The row comes
back while it needs your attention or has subthreads.

## Send work to threads

Describe the thread and the task. Kosmos Agent finds the thread across all projects, queues your
message there, and answers with a link to each destination.

- Several requests in one message go to several threads.
- When no thread fits, Kosmos Agent starts a new one in the project that fits best. The new
  thread takes that project's default model, access mode and worktree setting, like a thread you
  start yourself. Name a model or a project to override the choice. A project with no default
  model gets Kosmos Agent's own model.
- When several threads fit equally, it asks which one you mean.
- A message waits in the queue of a busy thread. Say "steer" or "interrupt" to change that.

Delivery is not completion: Kosmos Agent reports that the message arrived, and does not wait for
the result unless you ask.

## Ask and remember

Kosmos Agent answers questions, researches, and reads your threads for context. Ask it to
remember something and it keeps a note in `KOSMOS_MEMORY.md` in its workspace.

## The phone shortcut

The installed web app carries a **Kosmos Agent** shortcut. It opens Kosmos Agent and starts a
[dictation](./voice-input.md) at once, so you can speak a request as soon as the app shows.

1. Install the web app from the browser menu (**Add to Home screen** → **Install**).
2. Touch and hold the app's icon, then tap **Kosmos Agent**. Drag that entry to the home screen
   to keep it as an icon of its own.

The browser may take a day to show the shortcut on an app installed before this feature; remove
and install the app again to get it at once. The first use asks for the microphone. Stop the
recording to send it, or switch the mode on the dictation strip to keep the text in the composer.
For a spoken conversation instead, expand the composer and tap **Start voice call**.

The same page works as a link: `/kosmos?dictate=1` on your host's address. Without `dictate=1`
it only opens Kosmos Agent.
