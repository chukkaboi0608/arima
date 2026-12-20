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
