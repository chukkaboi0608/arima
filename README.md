# arima
ARIMA — Autonomous software reliability engineer. While you sleep, it investigates.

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
