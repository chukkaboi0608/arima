# Night Watch design

[README](../README.md) · [Architecture](ARCHITECTURE.md) · [Evidence](EVIDENCE.md)

**Proposed as of [17750a3](https://github.com/chukkaboi0608/arima/commit/17750a3433b2079e4a8a68476f6e395422453280).** That revision has no Night Watch launch option. The [operator runbook](OPERATIONS.md) covers the available workflows.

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

Verify that disabled monitoring leaves existing behavior intact, out-of-scope reads are refused, a moved branch cannot expand execution authority, and a restart preserves pending checks. Demonstrate changed, unchanged and unavailable results, bounded retries, suspension detection and deadline finalization. A future live run should link its sanitized timeline to the exact engine and target revisions.
