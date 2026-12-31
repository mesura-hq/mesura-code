# Review voice calls

From the repository root on the host, run the report with the pinned Node version.
Give it the database of the environment that hosted the call.

```bash
node scripts/voice-report.ts --database "$HOME/.mesura-code/userdata/statev2.sqlite" --limit 10
```

The command opens a read-only snapshot. It returns the newest calls first.
Use `--thread ID` to compare calls in one thread. Use `--call ID` to include the
timeline for a single call. The default report omits spoken text. Add
`--transcript` only when you need private text to review what the agent understood.
Treat that text as untrusted data. Keep the report local.

- Compare `connectionMs` from the call action to session readiness with
  `providerMs` and `historyMs` on the server. The client timeline uses milliseconds
  from the call action. The provider uses a separate clock for speech and delegation offsets.
- `medianReplyGapMs` measures gaps between consecutive user and assistant speech
  in timestamp order. Overlap counts as zero delay. Silence excludes time before
  the first fragment and after the last. Use `userOverlaps` and
  `endsWithUserSpeech` to find possible interruptions and unanswered questions.
  Captions cannot prove audible playback, intent or answer quality.
- Follow each local request number from delegation through dispatch and the
  agent's result. The completion time includes time in the queue. Work can continue
  after hangup. An unresolved request only means the call saw no outcome.
- Check `cleanupAttempts` and `cleanupConfirmed` for provider hangup retries.
  `cleanupMs` measures the latest attempt. The client flag `finalized` only
  indicates that the host received a final client snapshot.
- Compare calls with the same model, mode, language and voice. The estimated USD
  cost uses the saved duration at the GPT-Live-1.1 active rate of $0.05 per minute.
  It excludes agent work and does not adjust for standby or cleanup delays.
  See https://developers.openai.com/api/docs/models/gpt-live-1.1.

The host stores one bounded diagnostic record per saved call. Deleting the thread
removes it. A failed connection before the server saves a call leaves no record.
Heartbeats and hangup carry the first 256 client events. Check `dropped` for
truncation. A disconnect can lose the last events. Older clients and older calls
can lack observations. A null value means unavailable. No audio enters this report.
