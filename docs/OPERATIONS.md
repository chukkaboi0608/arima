# arima

<img src="../assets/brand/investigator-sigil.svg" alt="ARIMA Investigator Sigil" width="96" height="96">

ARIMA — Autonomous software reliability engineer. While you sleep, it investigates.

*You sleep. I investigate.* — *Every finding challenged. Every repair proven.*

## Manual baseline restart drill

This local drill uses Node 22.24.0, Docker with the pinned offline baseline image, an approved public target checkout, the verified source snapshot and wheelhouse, and a private evidence directory. No model or remote publication is involved. Prepare a baseline-only mission and its byte-hash approval for the exact target commit. Keep both files outside the target checkout.

Clone ARIMA locally, select the exact revision under test, install the locked dependencies, and build. With a complete npm cache, use `npm ci --offline --ignore-scripts --no-audit`. If the cache is incomplete, copy an independently installed dependency tree for an identical lockfile and validate it with `npm ls --all --offline`. Stage the verified source under `.nemesis/baseline/source` and the pinned wheels under `.nemesis/baseline/wheels` in the clone.

From the clean clone, run the driver with absolute paths and a new private evidence directory:

```sh
node /absolute/path/to/arima/scripts/m1-restart-drill.mjs interrupt "$CONFIG" "$APPROVAL" "$EVIDENCE"
node /absolute/path/to/arima/scripts/m1-restart-drill.mjs recover "$CONFIG" "$APPROVAL" "$EVIDENCE"
node /absolute/path/to/arima/scripts/m1-restart-drill.mjs recover "$CONFIG" "$APPROVAL" "$EVIDENCE"
node /absolute/path/to/arima/scripts/m1-restart-drill.mjs resume "$CONFIG" "$APPROVAL" "$EVIDENCE"
```

The interrupt command uses the durable pytest intent and independent Docker inspection to identify the exact running container before sending SIGKILL to its own worker. It records the worker PID, resource IDs, and checkpoint hash in `interruption.json`. The separate recovery command reopens the same ledger and asks the production broker to reconcile the exact owned container and image. The expected evidence is unchanged mission identity and checkpoint, zero unresolved operations, absent owned Docker resources, and no additional operations on the second restart. Reconciliation alone stops at the restored preflight checkpoint. The `resume` command then continues the same mission ID and ledger from that reconciled checkpoint to `BASELINED` (`resumeFromPreflight`), runs the pinned offline baseline once more under fresh owned resources, and writes `resume.json`. It verifies that every operation recorded before the resume is byte-identical afterwards, that new operations have fresh IDs and are all resolved, that model request accounting is unchanged, that the owned pytest container and image are absent, and that a further restart is refused without changing the ledger. Keep the evidence directory for review. The drill is manual restart evidence only and never counts toward the unattended interval.

## Production mission

`arima run-mission` is the operator entry point for a full mission. It runs the production baseline (or reconciles and continues a PREFLIGHT checkpoint of the same mission), then the integrated Omega scheduled mission workflow, then writes the Morning Verdict bundle to `--report-dir`. Discovery tasks run before the single M2 repair task, which performs Scout, Blue, independent challenge and the Judge on the approved scope. Repair and Judge dispatch is accepted only in post-baseline active states and still requires the production baseline proof, the pinned approval and zero unresolved operations. The first SIGINT or SIGTERM requests a safe stop; the mission finalizes as `STOPPED`. Rerunning the same command continues the same ledger without replaying completed operations.

```sh
arima run-mission --config "$CONFIG" --approval "$APPROVAL" --ledger "$LEDGER" --mission-id "$MISSION" \
  --baseline-workspace "$ARIMA" --report-dir "$REPORT" \
  --role-root "$SONAR_ROLE" --omega "$OMEGA" --tirion "$TIRION" --model-auth-root "$MODEL_ROLE" --scratch "$SCRATCH" \
  [--red-rounds N] [--hypotheses "$GUIDED" --black-red-root "$BLACK_RED"] [--readiness "$READINESS"]
```

`--red-rounds N` (1–20, default 1) asks White Red and Black Red for up to N rounds each. Rounds per role are capped at
`floor((requestLimit - 6) / 2)` and never go below zero, so the six requests the repair path needs (Scout three, investigation, blue,
challenge) are always kept. Red rounds are skipped entirely (recorded as `redSkippedReason: repair-reserve`) when the request limit cannot
cover the six-request reserve plus one request per role. A later round runs only if the previous round of the same role produced at least
one new experiment, so a saturated or failing role stops without further model calls. Each Red hypothesis must combine at least two
interaction features and must not repeat an experiment structure already explored in the mission.

`--hypotheses` is an optional operator-guided investigation file (`schemaVersion`, approved `invariants`, `hypotheses` whose session IDs start with `operator-`); it does not replace autonomous discovery. `--readiness` supplies the operator-verified launch prerequisites and makes the overnight readiness gate mandatory.

## Adaptive experiments with Omega

These options describe [run-mission at 17750a3](https://github.com/chukkaboi0608/arima/blob/17750a3433b2079e4a8a68476f6e395422453280/src/cli/run-mission.ts). Build from that revision or a compatible version of main.

Use `investigate` for reviewed contracts and `g2 investigate` for a standalone model-proposed experiment run. To schedule adaptive batches alongside structured exploration, extend the production `run-mission` command above. Standalone runs have separate evidence and do not extend a mission's unattended interval.

### Before launch

1. Match the execution profile's source commit to the mission baseline. A property approval and a G2 execution approval cover different operations. If the property catalogue digest changes, obtain a matching approval before starting a new run.
2. To narrow structured exploration, pass a comma-separated subset such as `--explore-properties P-N4` when approved. P-N4 checks immediate execution of an unqueued nested trigger. P-N6 explores queue handling after an exception and cannot establish a confirmed defect.
3. Supply all seven G2 options together. The following Bash array is an argument fragment for the existing mission command. Use absolute paths for the six file or directory arguments.

```bash
g2_args=(
  --g2-profile "$G2_PROFILE"
  --g2-approval "$G2_APPROVAL"
  --g2-operator-root "$G2_OPERATOR_ROOT"
  --g2-repo "$G2_REPO"
  --g2-tirion-installation "$G2_TIRION_INSTALLATION"
  --g2-auth-source "$G2_AUTH_SOURCE"
  --g2-limits "$G2_LIMITS"
)
```

Append `"${g2_args[@]}"` to the command. Set `G2_AUTH_SOURCE` to the configured Tirion source label. Keep credentials out of the argument list. The private limits JSON must contain exactly these keys.

| Keys | Meaning |
| --- | --- |
| `maxBatches`, `maxExperimentsPerBatch` | Bound the number of batches and proposals per batch |
| `maxContainers`, `maxDockerMs` | Limit G2 container reservations and accumulated Docker time |
| `requestsPerCall`, `batchEstimateMs` | Set the per-call request allowance and estimated batch duration in milliseconds |
| `focus`, `contextPaths` | Provide an investigation goal and an array of repository-relative source paths for context |

### Check the budget

The [approval loader](https://github.com/chukkaboi0608/arima/blob/17750a3433b2079e4a8a68476f6e395422453280/src/g2/approval.ts) accepts at most 2,048 G2 containers. The signed scope and configured limits can be smaller. Include environment setup and recovery in the estimate. Four batches of two experiments run twice require up to 16 experiment containers before setup.

The [adaptive scheduler](https://github.com/chukkaboi0608/arima/blob/17750a3433b2079e4a8a68476f6e395422453280/src/g2/omega-source.ts) checks `requestsPerCall × (1 + maxExperimentsPerBatch)` against the approval's per-batch `maxRequests`. With two requests per call and two experiments, allow six requests per batch for the investigator and up to two Judge calls. Four batches can therefore require 24 requests. Budget other roles separately within the mission's total request limit. Check shared provider quotas before launch. A per-batch approval alone cannot enforce a daily quota.

### Python observation contract

The Python launcher executes the artifact as a script. Call every case explicitly. Catch failures per case, print one numbered TAP result per case to standard output, then print the plan. Exit with status 0 if every case passes and 1 if any fails. Put a deterministic, indented `error:` line of at most 300 characters immediately below each failure.

Example output from a controlled failing case (exit 1):

```text
TAP version 13
not ok 1 - example_transition
  error: AssertionError: expected ready, observed idle
1..1
```

A TAP header in the script cannot establish that a test ran. Check both executions. Matching failures with valid nonzero exits can reach the independent Judge. Empty output or a failure paired with exit 0 is an infrastructure outcome. See the [controlled Python tests](../tests/g2-python-failure.test.ts).

### Resume and interpret results

Resume with the same ledger, mission identity, property selection and G2 configuration. Reconcile interrupted work before continuing. An interrupted experiment stays recorded and uncertain calls are never replayed. Check the G2 section of the report for rejected proposals, duplicates, completed experiments and the recorded stop reason. Three consecutive batches without a novel accepted experiment end adaptive exploration. A recovery drill demonstrates restart behavior and cannot establish uninterrupted overnight execution.

Read the scheduler stop reason, G2 stop reason and terminal state separately. For example, `queue-empty` can coexist with `batch-limit` and a `PARTIAL` result. Check the finalization record's `unmetObligations` if the report omits the explanation. An entry such as `observation-incomplete:exp-example` identifies the experiment to inspect.

To verify recovery, match the interruption to the resumed mission and show which pending work continued. A clean resource inventory alone proves cleanup. If no interruption occurred, record recovery as untested.

## Morning Verdict — Investigator Edition

`arima report edition` renders an additional, offline edition of the Morning Verdict from the same ledger snapshot as the standard
bundle. The standard four-file bundle and `arima report verify` are unchanged.

```sh
arima report edition --ledger "$LEDGER" --mission-id "$MISSION" --out "$EDITION" --generated-at 2026-12-20T07:00:00Z \
  [--repository OWNER/NAME] [--codename "OPERATION NAME"] [--artwork ABS.png --artwork-alt TEXT --artwork-provenance TEXT]
arima report edition verify --ledger "$LEDGER" --mission-id "$MISSION" --dir "$EDITION" [--artwork ... as above]
```

- **Output:**
  - `investigator-verdict.html`: a self-contained report with no scripts or external requests, honouring reduced motion;
  - `channels/`: Discord, Google Chat, email (text and HTML) and generic-webhook payloads;
  - `edition-manifest.json`, which records the event cutoff, the presentation digest and per-file sha256, plus `offline: true`,
    `published: false` and `notificationsSent: 0`.
- **Verification:** `verify` re-renders the edition from the ledger and compares every file byte for byte. If the ledger has advanced past
  the recorded cutoff, verification fails.
- **Outcomes:** the headline is derived from evidence only. A repair is reported as verified only with exact-head gate evidence and a
  completed mission; simulated runs are labelled as such, and a metric without evidence is shown as unknown, not evaluated or not
  applicable, never as zero.
- **Artwork:** the banner slot accepts only an operator-supplied PNG, JPEG or WebP. The file type is checked against its magic bytes,
  the file is limited to 2 MiB, and alt text and provenance are required. Without an approved asset the banner stays text-only with
  "Banner artwork pending an operator-approved asset". ARIMA never generates or substitutes artwork, and this command never marks an
  asset for public distribution. When the banner holds artwork, `verify` must be given the same asset again; otherwise it fails closed.
- **Notifications:** the edition command sends nothing. The notification dispatcher in `src/report/notify.ts` is not wired into any
  command. It is disabled by default, and dispatch requires an explicit operator configuration. Each delivery is reserved in the ledger
  operation journal before sending. An uncertain delivery is recorded and never blindly retried. Destinations are validated: HTTPS only,
  no credentials in the URL, no IP-literal, `localhost`, `.local` or `.internal` hosts, and Discord and Google Chat are restricted to
  their official webhook hosts and paths. The HTTPS transport in `src/report/pinned-transport.ts` also resolves every hostname before
  reserving a delivery and refuses it if any address is not globally routable (private, loopback, link-local, CGNAT, metadata,
  documentation, multicast, mapped or translation ranges). At send time it resolves the hostname again and connects only to the vetted
  address, while TLS still verifies the certificate for the hostname. It never follows redirects.

Palette: background `#F5F6F8`, surface `#FFFFFF`, border `#DDE1E6`, text `#181B20`, accent `#A71930`, success `#16784C`,
warning `#A66B14`, muted `#626B78`. The sigil above is generated from `investigatorSigil()`, and a test keeps the committed SVG
identical to the code.

## Development verification

Enable the pre-push gate once per clone:

```sh
git config core.hooksPath .githooks
```

`scripts/verify.sh` then runs before every push. It checks, in order:
1. its own self-test;
2. that tracked files have no uncommitted changes;
3. strict type checking;
4. a fresh build;
5. the full test suite;
6. whitespace in the commits being pushed;
7. secret scanning (gitleaks) of the commits being pushed.

Each check's own exit status decides. Output is shown only after the status is captured, so filtering output cannot hide a failure. Any failed check blocks the push. `bash scripts/verify.sh --self-test` proves the runner cannot be masked.
