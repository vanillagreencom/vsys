# Cause judgments

Read before adding a cause, changing its rank, changing a meter or changing summary JSON.

## The approach

`causes()` in `src/model/verdict.ts` detects each problem once. Severity and `causeOrder` rank it. One cause supplies one Home card, and the first verdict-worthy cause supplies the verdict. Meters consume the same readings. `summarySnapshot()` in `src/ui/export.ts` supplies `vsys --once --summary`.

## Why

Separate detectors or rankings let a meter, card and alert disagree about the same machine. Shared judgments keep unknown readings distinct from clear ones.

## Rules

Review holds boundaries without a named check.

- Add a cause to `CauseId`, `causeOrder` and `causeEvidence` together. The type check holds both tables to the cause union.
- Classify evidence as a sustained level or a one-sample event in `causeEvidence`. The [event store](history.md) uses that classification for holds.
- Judge memory-high through `memoryHighJudgment()` for causes, events, notifications and the Resources row. The row's Working memory field shows the judged figure through `workingMemory()`. It judges working memory against 90% of `memory.high`: the figure the warden judges by, as [warden.md](warden.md) defines it. An unread `memory.stat` leaves the group unjudged. A lane scope a fresh warden status warns for, an item keyed `near-limit:SCOPE` while that lane's `near` lists `memory`, takes the warden's warning in place of a threshold: Home, the snapshot's alerts, Resources and the Timeline show it credited to the warden, the Timeline through the event's stored `source`. `notifiable()` in `src/model/alerts.ts` leaves an alert with `source` `warden` out of desktop notices, which stay with the warden's own handoff. The summary, read beside the warden's own items, leaves the warning out, so one agent near its limit is one warning there. vsys copies none of the warden's conditions for when it warns, and judges every other group itself, the agent slice included in every warden state. An unread limit keeps an alert active; measured unlimited clears it. `src/model/alerts.test.ts` and `src/model/verdict.test.ts` check the shared judgment.
- Put affected subjects in `lanes`, `groups` and `paths`, one alert per subject. Use `at` only for the card's destination; it must not create an alert.
- Give a cause or meter its cgroup consumer through `consumerOf()`: the lane when one exists, which each reader writes in its own form, and a decoded unit otherwise.
- Judge service CPU only for `.service` units directly under `system.slice` or one slice below it. Scopes and mounts are unsafe targets for the suggested restart. Respect the hour checkpoint window in `src/collect/services.ts`; no qualifying checkpoint means no hour average or cause, and an unread unit is unjudged. The average so far and its span are display readings only, null in older snapshots, and never raise a cause or alert. Carry checkpoints across collector replacement. `src/collect/services.test.ts` checks this boundary.
- Read agent lanes through `agentLanes()` and totals through `agentTotal()`. Without an agent slice, count each measured subtree once, then uncovered process sums. Uncovered unknowns or incomplete process reads keep the total unknown. `src/model/verdict.test.ts` checks totals.
- Raise integrity cards from `integrities()` in `src/model/integrity.ts` for every state except `healthy` and `checking`. Home and Storage must use one judgment; `src/model/verdict.test.ts` checks it.
- End every card with a next step. Offer no command with an unresolved value. `src/ui/attention.test.ts` checks card actions.
- Never make housekeeping the verdict or raise a card solely for a source-read failure or stored event. `src/model/verdict.test.ts` and `src/ui/attention.test.ts` check these exclusions.
- Keep cause and meter values in the summary as ids and raw numbers under `summarySchema` in `src/ui/export.ts`, `vsys.summary.v2`. A cause's `title` is the one exception. Keep a skipped scratch scan and unavailable service average at a null level. Give a suppressed CPU wait the same null level when no other stall fires. Keep the unconfirmed install note on Home and give it a null level in the summary. `src/main.test.ts` checks the schema and `src/ui/export.test.ts` checks the flyout.
- Give each `warn` or `danger` summary entry `title`, `processes` and `open`. Take the Home card title from `attention()` for the flyout (Jarvis decision 1793915537-2115019-27970). Send an empty `processes` list when the title names or counts workers. Otherwise list `{pid, name}` for the main process of each lane the cause names, skipping a lane that leads none. Keep `open` empty until vsys can open directly at a cause. `src/ui/export.test.ts` checks every cause.
- Keep CPU utilization in percent of one logical core and pressure in the recent share of time tasks stalled. They measure different quantities.
- Judge CPU shortages through `cpuShort()`. Require the one-minute load average to reach the core count. Use each lane's or group's own CPU pressure above `pressureAmber` for lane waits and desktop alerts. Use machine CPU pressure above `pressureRed` for `system-cpu`. An unread machine pressure leaves only that cause unjudged. Keep raw readings for Agents and the CPU meter. `src/model/verdict.test.ts` checks the thresholds and `src/model/alerts.test.ts` checks desktop alerts.
- Rank eligible waits by descending share in `causes()` before splitting them between cards. Use each cause's `waits` for Home and Timeline. Keep the top writer first among the disk subjects and include its wait only when disk wins for that worker. Use the longest wait as the stalls summary subject. `src/model/verdict.test.ts` checks wait ownership and `src/store/events.test.ts` checks Timeline values.
- Use `workerName()` for waits, memory caps, escapes and the disk writer's next step. For a scope with one confirmed agent, take its work and PID together. With several agents or none, use the scope's own identity. `src/ui/export.test.ts` checks Home and the flyout.
- Require each escaped agent or unconfirmed candidate to reach `pressureHoldSeconds` before raising its cause. Use the qualifying processes in `escapes` for the warning's worker name and restart command. An older launcher cannot supply that age. Use the recorded lane age for an escaped lane with no retained members. `src/model/verdict.test.ts` checks both causes.

## The canonical example

Copy `free-space` in `causes()`: one configured threshold, one subject per affected filesystem and the shared rank and evidence tables. Card totals describe their named consumer; each alert retains its own subject's numbers.

## Revisit when

A summary consumer needs words other than a card's title, or a cause's rank must depend on another cause's presence.

## Not governed

Alert holds: [history.md](history.md). Card drawing: [ui.md](ui.md).
