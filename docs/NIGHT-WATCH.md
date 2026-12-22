# Night Watch design

[README](../README.md) · [Architecture](ARCHITECTURE.md) · [Evidence](EVIDENCE.md)

**Implemented as of [8d8e28e](https://github.com/chukkaboi0608/arima/commit/8d8e28e3f352a61c5d269129e40b0c6fcc33ee5d)** (`src/m4/night-watch.ts`, wired into `src/adapters/omega.ts` and `src/cli/run-mission.ts`, reported via `src/report/night-watch.ts`). Enable it with `nightWatch: { upstreamBranch?, sonarBranch?, intervalMinutes? }` in the mission's `--config` JSON. Regression- and mutation-tested (`tests/night-watch.test.ts`, the `night-watch` suite in `scripts/mutation-check.mjs`); **no live monitoring run has been started or reviewed yet** — see the bounded-acceptance and seven-hour approval packages prepared for operator review. The [operator runbook](OPERATIONS.md) covers the available workflows.

## What happens after investigation ends?

A repository can change while a reviewer is away. Night Watch would let an operator ask Omega to keep checking a specific branch or a pending analysis after the investigation has recorded why it stopped. The morning report should answer whether the evidence still applies to the revision the team is about to review.

For example, if the approved commit is A and the observed branch moves to B, the report should identify both revisions and recommend reviewing B. The existing results still describe A. A new investigation of B needs its own approval.

## Scope and decisions

| Approved observation | If the result changes | Boundary |
| --- | --- | --- |
| Head of a named upstream branch | Record the previous and current commit once per transition | No checkout, execution or change of target |
| SonarQube analysis for the approved revision | Record the analysis ID and its gate result | Enable only for a verified project and revision pairing. An engine scan cannot stand in for a target scan. |
| Resource health and unresolved operations | Record an unsafe condition and apply the mission stop policy | Local health checks alone do not justify keeping a mission open |

The operator would approve the specific read endpoints, scope, cadence and deadline. No monitoring objective means immediate finalization. An unavailable service must be recorded as unavailable, never as an unchanged result.

## Scheduling and recovery

The proposed schedule checks every 15 minutes within a seven-hour deadline, reserving the final 15 minutes for reporting. This is a planning example. No duration is guaranteed.

1. Record the investigation stop reason and an initial observation for each approved objective.
2. Persist the next check time and observation identity in the mission ledger. Omega dispatches due checks. Record each check even when nothing changes, but surface each change only once.
3. On restart, reconcile outstanding operations and mark missed checks. Never invent observations for the gap or replay a completed action.
4. Finalize when the objectives expire, a safety limit is reached or the reporting reserve begins. Keep outstanding investigation obligations visible.

## Reading a future watch report

Show the start and end times, actual checks, changed evidence and next operator action. Break down elapsed time into investigation, monitoring, scheduled waiting, gaps and finalization. Report human interventions separately. A heartbeat shows liveness. A timestamped observation shows what the agent checked.

Preserve the existing `unattendedInterval` and historical reports. A scheduled wait belongs to the service timeline only while an approved objective remains open. Exclude host suspension and unexplained gaps from continuous operation. Keep interrupted recovery drills separate from uninterrupted runs.

## Acceptance before use

`tests/night-watch.test.ts` already demonstrates, against stubbed reads: disabled monitoring leaves existing behavior intact; out-of-scope and missing-stop-reason configurations are refused before any network call; a restart restores the cursor from its last durable checkpoint rather than replaying a completed check, and an orphaned intent from a crash is recorded exactly once; bounded consecutive read failures stop the watch; and a resource ceiling or unresolved operation stops it before any network call. The `night-watch` mutation suite confirms the restart and orphan-intent fixes are load-bearing, not incidental.

What remains, and is not claimed here: a moved branch expanding execution authority has no code path to do so (Night Watch never checks out or executes anything), but this has not been exercised against a real moving upstream branch. No live run has produced a changed/unchanged/unavailable result against the real GitHub or Sonar APIs, and no live run's sanitized timeline has been linked to the exact engine and target revisions yet. See the bounded acceptance proposal for the specific live tests that would establish this.
