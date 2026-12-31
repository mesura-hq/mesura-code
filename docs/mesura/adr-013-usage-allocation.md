# ADR-013 — Usage by project, and how a subscription's fee splits

**Status:** Proposed, 2026-12-23.

## Decision

Usage gains a **Projects** view: one calendar month, each top-level thread's use, its project and
client, and each subscription's fee split two ways. The server reports facts (who used what, hour by
hour, and the weekly readings). `packages/shared/src/usageAllocation.ts` does all the arithmetic, so
the client can add several machines before it divides.

## Two splits, never one

- **By use:** fee × the project's part of that subscription's API-equivalent cost. It always shares
  the whole fee. The denominator is all use of the account, personal and unassigned use included:
  leaving those out would charge clients for them.
- **By capacity:** per weekly cycle, the fee of its days × the percentage used at its last reading ×
  the project's part of that cycle. What was not used is idle, and days without a reading are a
  third figure. Time without a reading is not idle time: nobody knows.

API-equivalent dollars are weights. The fee is typed by the user per subscription and month, never
derived from a plan's name. Two sign-ins never share a denominator.

An account with several weekly limits (Antigravity meters Gemini apart from Claude and GPT) has no
split by capacity: one fee has no defined part in each meter.

## What a maintainer would get wrong

- **The totals must equal Usage.** `UsageService.readGrouped` is Usage's own scan with a different
  bucket name, so deduplication, prices and aliases are the same code. Do not write a second reader.
- **A month is stored once it is over** (`mesura_usage_months`). Usage history is pruned after 92
  days by default and Claude deletes transcripts after 30, so a month nobody opened would be lost.
  A month whose history began to be pruned is neither stored nor replaced: its total would be
  partial. An unlimited retention is treated as 92 days here, because it says nothing about what an
  earlier limit deleted, and a rescan with fewer tokens never replaces a stored month. Stored months
  also keep the prices of the day they were stored.
- **Readings are history only from the day this shipped.** Providers publish the current percentage
  and nothing else. One reading covers its cycle back to the previous reset.
- **Rows carry an hour, not a cycle.** Cycles come from readings, and another machine can hold the
  reading that this one missed. A reset inside an hour, or a zone offset by half an hour, can put up
  to an hour of use on the other side of a boundary.
- **The highest reading of a cycle counts, not the last.** Sessions running at once deliver older
  percentages late.
- **Rows also carry the provider's session.** A transcript copied to another machine is the same
  session there, and each of its hours counts once, on the machine where it is most complete.
- **Of two servers reading one folder, the one that knows most threads counts it.** Usage takes the
  newest scan instead. The totals differ only by what happened between both reads, and the newest
  can be a dev server that knows no thread at all.
- **Subagents, delegated tasks and native subagents count in the top-level thread.** A fork is its
  own thread. A session no thread knows (a factory's `claude -p` or `codex exec`) goes to the only
  thread of its worktree, else to the project, else to its folder as unassigned.
- **Decisions are records with a date, copied to every connected environment; the newest wins.**
  There is no home server for them: the phone and the desktop open different ones. A removal is a
  record too, or an environment that was offline would bring the old one back.
- **A project is its title.** The same repository has another project id on each machine.

## Upstream cost

About 25 lines in `usage/UsageService.ts` and 40 in `UsagePage.tsx`, both of which upstream edits
often. The alternative, a second scan beside them, would drift from Usage's total.
