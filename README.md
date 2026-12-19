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
```

The interrupt command uses the durable pytest intent and independent Docker inspection to identify the exact running container before sending SIGKILL to its own worker. It records the worker PID, resource IDs, and checkpoint hash in `interruption.json`. The separate recovery command reopens the same ledger and asks the production broker to reconcile the exact owned container and image. The expected evidence is unchanged mission identity and checkpoint, zero unresolved operations, absent owned Docker resources, and no additional operations on the second restart. The broker stops at the restored preflight checkpoint after reconciliation. Keep the evidence directory for review.
