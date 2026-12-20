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

## Recovery and trust boundaries

Reserve external operations before dispatch. Reconcile owned resources on restart; do not blindly repeat uncertain provider attempts. Preserve completed evidence and mission identity. A safe stop and an abrupt process termination are different recovery cases.

A baseline pass is not a candidate pass. A static issue is not automatically a behavioral defect. A local candidate pass is not a remote quality gate. A report is a projection of evidence, not a new source of authority.

The standalone contract investigation path can operate without model-assisted repair. Its reviewed contracts, experiment limits and reports are separate from full-mission acceptance.
