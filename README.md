<div align="center">
<img src="https://raw.githubusercontent.com/chukkaboi0608/arima/611925c0fc617ce29c2e1bd25902506f9af777cc/assets/brand/arima-banner.png" width="100%" alt="ARIMA — The White Reaper. You sleep. I investigate. Tokyo Ghoul inspired manga banner.">

# A R I M A

### You sleep. I investigate.

**Autonomous software reliability engineering.**

*Investigate behavior. Reproduce failures. Review the evidence.*

[![CI](https://github.com/chukkaboi0608/arima/actions/workflows/arima.yml/badge.svg?branch=main)](https://github.com/chukkaboi0608/arima/actions/workflows/arima.yml)
![Node](https://img.shields.io/badge/Node.js-22.24.0-339933)
![License](https://img.shields.io/badge/license-MIT-blue)

[Setup prompt](#try-arima-with-a-coding-agent) · [Quick start](#quick-start) · [Supported targets](#supported-targets--current-scope) · [Architecture](#architecture) · [Morning Verdict](#morning-verdict) · [Operator guide](docs/OPERATIONS.md)
</div>

---

## Try ARIMA with a coding agent

Copy this prompt into a coding agent with terminal access. It builds ARIMA and runs three local tests that show how ARIMA handles passing, failing and incomplete Python observations. No Docker daemon, API keys or live model calls are needed for these tests.

```text
Set up https://github.com/chukkaboi0608/arima.git for a local demo.
Use Linux or WSL. Check for Git, Node.js 22.24.0, npm and python3.
If a prerequisite is missing, give me the exact setup steps and stop.

Use a clean ARIMA checkout or clone the repo into a new directory.
Preserve existing work. From the repository root, run in order:

git rev-parse HEAD
npm ci
npm run build
node dist/src/cli/index.js --version
node dist/src/cli/index.js --help
node --test dist/tests/g2-python-failure.test.js

Stop at the first error and explain the fix. Otherwise report the commit,
CLI version and test results. Explain why a failing assertion with exit 0
is treated as an infrastructure problem. Do not create approvals, request
secrets, start a live mission or push changes.
```

**Expected result:** three passing tests. The [test suite](tests/g2-python-failure.test.ts) executes real Python snippets with a simulated Docker adapter and Judge. For manual setup, follow the [quick start](#quick-start). For a live mission, read the [operator guide](docs/OPERATIONS.md#production-mission).

---

## What if every test passes, but your software is still wrong?

Static analysis and existing tests are essential. Neither can guarantee that unexplored behavior is correct.

ARIMA is an autonomous investigator designed to discover behavioral defects, challenge potential findings and evaluate repairs against independent evidence. It works within operator-approved scope and returns a verdict for human review rather than merging changes automatically.

| Discover | Challenge | Repair | Prove |
| --- | --- | --- | --- |
| Generate behavioral experiments | Corroborate findings against approved invariants | Propose bounded candidate fixes | Independently verify and report |

## Why ARIMA?

ARIMA takes its name from **Kishou Arima (有馬 貴将)**, the legendary investigator known as the *White Reaper* in Sui Ishida's manga, **Tokyo Ghoul**.

His precision, analytical discipline and relentless pursuit inspired the project's identity.

While you sleep, ARIMA investigates the hidden behaviors of your software — challenging assumptions, uncovering defects and demanding evidence before accepting a repair.

**You sleep. I investigate.**

*An independent, fan-inspired open-source project. Not affiliated with Tokyo Ghoul, Sui Ishida or its rights holders.*

## Quick start

### 1. Install prerequisites

- Git and Python 3 (available as `python3` for the tests)
- Node.js **22.24.0** and npm
- Docker for target execution (not required merely to print CLI help)

### 2. Clone and build

```bash
git clone https://github.com/chukkaboi0608/arima.git
cd arima
npm ci
npm run build
node dist/src/cli/index.js --version
node dist/src/cli/index.js --help
```

### 3. Verify the implementation

```bash
npm test
```

This runs the development test suite, not a live overnight mission.

### 4. Choose your workflow

| Workflow | Entry point | Requirements |
| --- | --- | --- |
| Configuration validation | `preflight` | Mission configuration and matching approval |
| Behavioral exploration | `investigate` | Supported target profile, staged artifacts, reviewed contracts |
| Model-proposed experiments | `g2 investigate` | Pinned execution profile, matching approval and a sandboxed target |
| Full mission | `run-mission` | Approved scope, baseline, private ledger and configured role tools |
| Evidence rendering | `report edition` | Existing mission ledger |

ARIMA is currently an operator-configured research prototype. It does not yet offer a zero-configuration investigation of arbitrary repositories. See the [operator runbook](docs/OPERATIONS.md) for production commands, prerequisites, recovery and reporting. Start with the [developer onboarding guide](docs/QUICKSTART.md) for command templates, prerequisites and troubleshooting. For adaptive batches, use the [Omega setup guide](docs/OPERATIONS.md#adaptive-experiments-with-omega) with the linked revision of `main`.

## Supported targets & current scope

ARIMA is designed around a repository-independent investigation engine, with target-specific execution adapters and operator-approved behavioral contracts.

| Target | Validated capabilities |
| --- | --- |
| PyTransitions | Behavioral exploration, controlled seeded-defect reproduction and local repair verification |
| python-semver | Generic behavioral investigation, adaptive exploration and live crash recovery |

**Example investigation.** If a callback starts a second transition, does it run immediately or wait in a queue? ARIMA can check that question against an approved property. With adaptive G2 enabled, Omega also schedules new experiments informed by earlier results. The [Morning Verdict](#morning-verdict) records what ran and why investigation stopped.

### Onboarding a new repository

New targets currently require a reproducible build and execution environment, a compatible target adapter, defined interfaces for exploration and operator-approved behavioral contracts. Once configured, ARIMA can investigate within its approved scope and resource budget.

### Capability maturity

- **Validated:** Behavioral exploration on the targets above, including bounded live recovery and controlled seeded-defect experiments.
- **Integrated on main.** Omega can schedule adaptive G2 batches. Confirmed G2 findings go to human review. Only eligible repair paths can invoke Blue. A qualifying overnight run remains unverified here.
- **Implemented, unverified live.** [Night Watch](docs/NIGHT-WATCH.md) monitors approved sources after investigation ends and reports scheduled waits separately from active work. Regression- and mutation-tested; no live monitoring run has been reviewed yet.
- **Roadmap:** Zero-configuration onboarding of arbitrary repositories, broader language and environment support, and automated contract discovery and preparation with operator approval.

Defect discovery is not guaranteed. Unexplored behavior is not certified as correct. A planted-defect benchmark does not establish discovery of a naturally occurring upstream bug.

ARIMA prioritizes verifiable findings over speculative claims. When evidence is insufficient, it reports uncertainty rather than declaring success.

See the [configuration guide](docs/CONFIGURATION.md) and [evidence guide](docs/EVIDENCE.md) for prerequisites and acceptance boundaries.

## Architecture

```mermaid
flowchart TD
    A["Pinned target + approved scope"] --> B["Baseline verification"]
    B --> C["Commander / Omega"]
    C --> D["White Red: source-aware"]
    C --> E["Black Red: interface-aware"]
    C --> F["Scout: SonarQube"]
    D --> G["Isolated behavioral experiments"]
    E --> G
    G --> H{"Eligible repair evidence?"}
    F --> H
    H -->|Yes| I["Blue: Tirion candidate"]
    I --> J["Judge: independent verification"]
    J --> K["Morning Verdict"]
    H -->|No| K
    C <--> L[("Durable ledger")]
    J --> L
```

Conceptual full-mission flow. Contract exploration can also run separately. Repair depends on evidence, approval and resource availability.

[Read the architecture and trust boundaries](docs/ARCHITECTURE.md).

## Reliability by design

- **Approved scope:** pinned source and operator-reviewed invariants.
- **Reproducibility:** isolated Docker experiments and repeatable evidence.
- **Recovery:** durable task attempts, resource reservations and reconciliation.
- **Independent verification:** candidate regression checks, challenge experiments and quality gates.
- **Honest outcomes:** ambiguous, rejected, partial and failed work remains visible.

## Morning Verdict

The Investigator Edition produces a self-contained HTML report and offline payloads for Discord, Google Chat, email and generic webhooks.

Reports describe the observed findings, coverage, limitations and next human action. Rendering does not send notifications. Report integrity and reproduction can be checked against the mission ledger.

[Generate and verify a report](docs/OPERATIONS.md#morning-verdict--investigator-edition)

## Built for Night Shift

| Integration | Role |
| --- | --- |
| Tirion | Model-assisted investigation and repair |
| Omega | Durable scheduled mission execution |
| SonarQube | Static-analysis evidence and quality gates |

[Integration details and evidence boundaries](docs/INTEGRATIONS.md).

## Evidence and benchmarks

[SD-001](benchmarks/sd-001/README.md) demonstrates detection of a deliberately seeded behavioral defect that the existing upstream test suite misses. The published fixture reverses the seed deterministically. A separate operator-reported run used Tirion and a driver-created draft PR. The [evidence guide](docs/EVIDENCE.md#separate-live-runs) explains what each run demonstrated.

[Review the integrated PyTransitions results](docs/EVIDENCE.md#integrated-pytransitions-runs) to see why a completed run can still leave recovery untested.


## Documentation

| Guide | Contents |
| --- | --- |
| [Developer quick start](docs/QUICKSTART.md) | Installation, workflow selection, investigation inputs and troubleshooting |
| [Configuration and authentication](docs/CONFIGURATION.md) | Mission schema, approval, role credentials and target preparation |
| [Architecture](docs/ARCHITECTURE.md) | Components, execution flow and trust boundaries |
| [Sponsor integrations](docs/INTEGRATIONS.md) | Tirion, Omega and SonarQube |
| [Evidence and benchmarks](docs/EVIDENCE.md) | Public results and acceptance boundaries |
| [Night Watch design](docs/NIGHT-WATCH.md) | Implemented monitoring scope, recovery and time accounting; live status unverified |
| [Operator runbook](docs/OPERATIONS.md) | Production missions, recovery drills, reports and transport restrictions |
| [Development verification](docs/OPERATIONS.md#development-verification) | Type checking, tests and pre-push checks |

## Development

```bash
npm run typecheck
npm test
git config core.hooksPath .githooks
```

## License

MIT.
