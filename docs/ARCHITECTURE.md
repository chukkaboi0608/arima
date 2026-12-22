# Architecture

[README](../README.md) · [Operations](OPERATIONS.md)

ARIMA separates orchestration, authority, execution and evidence. The following is a conceptual view, not a claim that every path has completed live acceptance.

```mermaid
flowchart LR
  O[Operator approval] --> P[Preflight]
  P --> B[Baseline]
  B --> C[Omega scheduler]
  C --> R[Red discovery]
  C --> S[Sonar Scout]
  R --> X[Docker experiments]
  X --> J[Adjudication]
  S --> J
  J -->|Eligible| T[Tirion Blue]
  T --> V[Independent Judge]
  J -->|No eligible repair| L[(Ledger)]
  V --> L
  C --> A[Adaptive G2 batches]
  A --> D{Repeated failure?}
  D -->|Yes| G[Independent G2 Judge]
  D -->|No| L
  G --> L
  C <--> L
  L --> M[Morning Verdict]
```

## Components

| Component | Responsibility | Source |
| --- | --- | --- |
| Mission authority | Validate exact scope and approval | [contracts](../src/contracts) |
| Scheduler | Durable tasks and recovery | [m4](../src/m4), [Omega adapter](../src/adapters/omega-durable.ts) |
| Discovery | Reviewed contracts and experiment planning | [investigation](../src/investigation), [m3](../src/m3) |
| Execution | Isolated target and baseline runs | [adapters](../src/adapters) |
| Repair and Judge | Candidate, challenge and quality gates | [m2](../src/m2), [behavioral repair](../src/m3/behavioral-repair.ts) |
| Evidence | Durable mission state | [ledger](../src/ledger) |
| Presentation | Offline reports and payloads | [report](../src/report) |

White Red is source-aware; Black Red is limited to public contracts and interfaces. Their hypotheses are not authority. Operator-reviewed invariants and reproducible observations determine whether a behavioral finding is eligible for repair. The Judge is separate from the repair proposal.

## Adaptive investigation

In [the integrated implementation](https://github.com/chukkaboi0608/arima/blob/17750a3433b2079e4a8a68476f6e395422453280/src/g2/omega-source.ts), Omega can schedule G2 batches after structured exploration. Each batch uses prior outcomes to guide the next proposals. The executor checks citations and artifact identity, filters duplicates and runs accepted experiments twice in isolated containers. Duplicate checks are heuristic and cannot establish semantic equivalence for arbitrary programs.

Only matching reproducible failures reach the G2 Judge. Its prompt includes the expected behavior, evidence, artifact and observations, and omits the investigator's hypothesis. G2 findings go to the report for human review. They cannot trigger Blue repairs. See [operator setup](OPERATIONS.md#adaptive-experiments-with-omega).

## When the queue empties

On resume, Omega may encounter a repair task that already finished. If polling made progress and a work source remains open, the scheduler polls again so pending G2 work can continue. Before reporting completion, the [G2 source](../src/g2/omega-source.ts) checks the stop record, started batches, accepted experiments, observations and unresolved operations. See [how to interpret the result](OPERATIONS.md#resume-and-interpret-results).

The [monitoring phase](NIGHT-WATCH.md) begins only after investigation stops and an approved watch objective remains; it preserves the original stop reason. It is implemented and test-covered; no live monitoring run has been reviewed yet.

## Recovery and trust boundaries

Reserve external operations before dispatch. Reconcile owned resources on restart; do not blindly repeat uncertain provider attempts. Preserve completed evidence and mission identity. A safe stop and an abrupt process termination are different recovery cases.

A baseline pass is not a candidate pass. A static issue is not automatically a behavioral defect. A local candidate pass is not a remote quality gate. A report is a projection of evidence, not a new source of authority.

The standalone contract investigation path can operate without model-assisted repair. Its reviewed contracts, experiment limits and reports are separate from full-mission acceptance.
