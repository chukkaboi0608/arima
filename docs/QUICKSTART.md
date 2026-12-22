# Developer quick start

[Back to ARIMA](../README.md) · [Operator runbook](OPERATIONS.md)

Prefer a guided setup? Copy the [local demo prompt](../README.md#try-arima-with-a-coding-agent) into a coding agent with terminal access.

## 1. Install and verify locally

Use a Linux shell (WSL with Docker integration is an option on Windows), Git, Python 3, Node.js 22.24.0 and npm. Docker is needed for isolated target execution.

```sh
git clone https://github.com/chukkaboi0608/arima.git
cd arima
python3 --version
node --version
npm --version
npm ci
npm run typecheck
npm run build
node dist/src/cli/index.js --help
node --test dist/tests/g2-python-failure.test.js
npm test
```

The expected Node version is v22.24.0. The build produces dist/src/cli/index.js. A successful test suite verifies the implementation, not an unattended investigation or a verified target repair.

For Docker-backed work, check that the daemon is reachable:

```sh
docker version
docker info
```

## 2. Choose a workflow

For the optional adaptive stage on main, see [G2 setup and budgeting](OPERATIONS.md#adaptive-experiments-with-omega).

| Command | Purpose | Required preparation |
| --- | --- | --- |
| preflight | Validate mission inputs | Configuration and matching approval |
| investigate | Execute reviewed behavioral contracts | Supported profile, pinned target artifacts, reviewed contracts, private operator root |
| `g2 investigate` | Run standalone model-proposed experiments | Approved execution profile and isolated target environment |
| run-mission | Baseline, discovery, repair evaluation and reporting | Approved mission, staged baseline, configured role tools and resource limits |
| report edition | Render existing evidence | Mission ledger and ID |

Use the built CLI directly; a global npm installation is unnecessary.

## 3. Prepare an investigation

Before running a target, establish its exact commit, supported profile, staged source and dependencies, verified execution image, reviewed contracts and private evidence location. Do not treat arbitrary repository URLs or unreviewed model-generated assertions as approved contracts.

The investigation command accepts the following inputs. This is a command template, not a ready-to-run fixture. Set every variable to the actual operator-prepared value before execution.

```sh
node dist/src/cli/index.js investigate \
  --profile "$PROFILE" --workspace "$WORKSPACE" \
  --ledger "$LEDGER" --mission-id "$MISSION" \
  --reviewed-contracts "$CONTRACTS" --operator-root "$OPERATOR_ROOT" \
  --seed "$SEED" --max-experiments "$MAX_EXPERIMENTS" \
  --max-containers "$MAX_CONTAINERS" --report-dir "$REPORT"
```

Keep the operator files and evidence private. Use explicit bounded experiment and container budgets. A contract violation is a lead, not automatically a confirmed defect. Inspect ambiguous outcomes and unexplored contracts as well as successful checks.

## 4. Prepare a full mission

Use absolute paths. The configuration and approval must refer to the same reviewed scope. Do not edit an existing approval to make a failed validation pass.

```sh
node dist/src/cli/index.js preflight --config "$CONFIG" --approval "$APPROVAL"
```

Before launching a full mission, prepare the pinned baseline source and wheelhouse, private ledger, role-specific authentication roots, Omega and Tirion executables, scratch directory and report destination. See [production mission](OPERATIONS.md#production-mission) for the full invocation and request-reserve rules.

Do not commit credentials, raw private receipts, operator approval files or private mission ledgers. A preflight pass is not proof that every external service is available.

## 5. Render and inspect evidence

For an existing mission ledger:

```sh
node dist/src/cli/index.js report edition \
  --ledger "$LEDGER" --mission-id "$MISSION" --out "$EDITION"

node dist/src/cli/index.js report edition verify \
  --ledger "$LEDGER" --mission-id "$MISSION" --dir "$EDITION"
```

Open investigator-verdict.html in the edition directory. The edition also includes offline channel payloads and a manifest. Rendering does not send notifications or publish a report.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Build fails | Exact Node version, locked dependencies and compiler output |
| Docker unavailable | Daemon status and WSL integration |
| Preflight rejects inputs | Configuration, approval and pinned target identity |
| Model service unavailable | Role-specific credentials, provider status and remaining budget; do not blindly replay uncertain requests |
| Report verification fails | Ledger cutoff, renderer compatibility and original artwork inputs |

## Validation status

The installation commands and CLI flags are derived from the repository's package configuration, CLI and operator runbook. This guide has not yet been executed end to end on a fresh machine. A self-contained public target fixture and fully validated target provisioning walkthrough remain outstanding.
