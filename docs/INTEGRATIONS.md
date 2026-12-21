# Sponsor integrations

[README](../README.md) · [Configuration](CONFIGURATION.md)

## Tirion

Tirion provides model-assisted stages, including investigation and candidate generation. ARIMA binds role configuration and records provider usage before accepting stage results. See [launcher contract](../src/local/production-tirion.md), [Tirion adapter](../src/adapters/tirion.ts) and [request accounting](../src/local/tirion-request-budget.md).

Logical model steps and transport attempts are different. The retained offline retry experiment demonstrates why both must be accounted for. Unknown usage remains reserved.

## Omega

The locked dependency is @future-agi/omega-core 1.4.0. Omega coordinates durable scheduled execution through [the adapter](../src/adapters/omega-durable.ts) and [scheduler](../src/m4/scheduler.ts). Recovery must preserve task identity and reconcile external effects rather than replay them blindly.

## SonarQube

Scout reads assigned static-analysis evidence through the protected hosted MCP route. The [worker](../src/adapters/sonar-worker.ts), [receipt validation](../src/adapters/sonar-receipt.ts) and [submission gate](../src/adapters/submission-gate.ts) separate analysis evidence from candidate acceptance.

A baseline scan or a green project badge is not proof of an exact candidate quality gate. The offline fixture has no remote gate. The [separate live benchmark](EVIDENCE.md#separate-live-runs) used a driver-created draft PR.

## Evidence policy

Source integration, deterministic tests, live tool receipts and completed end-to-end acceptance are distinct. See [Evidence](EVIDENCE.md). Do not infer live acceptance from the existence of an adapter.
