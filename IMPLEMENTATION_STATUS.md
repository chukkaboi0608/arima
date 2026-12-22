# Implementation status

This file is the running record AGENTS.md requires: requirement, changed files, commands run, observed
results, blockers, next task. First entry below; later work should append, not rewrite.

## Night Watch (opt-in post-investigation read-only monitoring)

**Status:** implemented, tested, mutation-covered, verified, ready to land on `main`.

**Scope note:** Night Watch is not one of the PRD's pre-numbered N/R/F or H0x requirements — no
`docs/*.md` file mentions it (checked: `grep -rn "night-watch" docs/*.md` returns nothing). It was
authorized directly by the human during this session as an opt-in Omega phase. The functional
requirements below are transcribed from that authorization, not from a requirement ID in `docs/`.

### Requirement (as authorized)
After a mission's investigation/exploration/adaptive work exhausts cleanly, an opt-in, read-only
"Night Watch" phase may poll upstream (GitHub) and Sonar (restricted to the `m1-baseline` branch)
on a durable, crash-safe schedule, strictly observing — never acting. It must: refuse to start
without an explicit stop reason and a baseline/config match; never replay a completed poll slot
after a restart; detect and record a poll an earlier crash silently skipped ("orphan intent"),
exactly once; dedupe unchanged observations; stop within a bounded number of consecutive read
failures; stop before exceeding a resource ceiling or while an operation is unresolved; surface
whatever it leaves unmet as `mission.finalized` obligations rather than silently completing; and
leave existing (non-Night-Watch) scheduling behavior byte-for-byte unchanged when the config omits
it.

### Changed files
- `src/m4/night-watch.ts` (new) — the controller: `runNightWatch`, `hasNightWatchStarted`.
- `src/adapters/omega.ts` — optional `nightWatch` callback on `ScheduledMissionOptions`, invoked only
  after a clean investigation exhaustion; its obligations merge into `finalizeSafely`'s
  `unmetObligations` via a new `extraObligations` parameter. Behavior-preserving when absent.
- `src/cli/run-mission.ts` — an early resume short-circuit: if Night Watch has already started for a
  mission, skip straight to a lean scheduled-workflow call wired to `runNightWatch`; otherwise the
  normal first-pass call also gets the callback when the config enables it.
- `src/report/night-watch.ts` (new), `src/report/morning-verdict.ts`, `src/report/edition.ts` —
  project Night Watch evidence into the Morning Verdict report (recovery/obligation accuracy).
- `tests/night-watch.test.ts` (new, 12 tests) — controller and Omega-level regression coverage.
- `scripts/mutation-check.mjs` — new `night-watch` suite (2 mutants) proving the two real defects
  found below would be caught by the regression suite if reintroduced.

### Defects found and fixed during implementation
1. **TDZ crash**: `stop` was called before its `const stop = async (...) => {...}` declaration on
   the "Sonar configured but unapproved" path — a real `ReferenceError` at runtime, also a `tsc`
   error. Fixed by hoisting it to a function declaration. Regression test: "an unapproved Sonar
   objective stops before any network call even though GitHub is valid (TDZ regression)".
2. **Restart replayed completed slots**: the orphan/cursor-restore logic compared `.seq` on
   `.map(json)`-parsed payloads, which never carry a `seq` (that's an `Event`-record field, discarded
   by the map), so the comparison was always `0 > 0` and never fired — every restart silently reset
   the cursor to the mission's original `night-watch.start` slot, replaying already-completed polls.
   Found by code reading while designing the restart test, before any test was written against it.
   Fixed by restoring the cursor from the highest-`seq` raw pulse/missed event and comparing raw
   event `seq` for orphan detection. Regression tests: "restart restores the cursor from the latest
   pulse checkpoint..." and "an orphaned intent from a crash is recorded as missed exactly once...".
   Both defects are additionally covered by the `night-watch` mutation suite
   (`cursor-restore-skipped`, `orphan-intent-not-detected`) — reverting either fix is a killed mutant.
3. **Stale test deadline** (test-only, not an app defect): the two Omega-level tests called
   `runScheduledMissionWorkflow` without an injected clock, so real wall-clock time was used; the
   fixed `deadlineUtc` literal went stale the moment the session crossed UTC midnight, finalizing
   both missions `PARTIAL` via `finalization-reserve` for a reason unrelated to Night Watch. Found
   with a standalone diagnostic script against the built `dist` output before changing anything. Fixed
   by injecting a deterministic `clock` matching the pattern already used in
   `tests/omega-scheduler-integration.test.ts`.

### Provenance (Tirion dev-ledger, `/home/bharathchukka/.local/share/arima/tirion/dev-role/dev-ledger.jsonl`)
All runtime/test authorship below is Tirion (`gpt-6-luna`, ChatGPT-OAuth, `scripts/tirion-dev.mjs`,
isolated worktree `.nemesis/night-watch-release`), orchestrated by Claude (Sonnet 5.5) under direct,
explicit human authorization in this session. Two listed commits are Claude-direct exceptions, noted
as such — both are deterministic test-infrastructure/tooling, not product or test *behavior*, and
both followed repeated Tirion transcription failures that were purely mechanical (file navigation),
not any gap in the fully-specified change.

| Commit | Session | Requests | Outcome | What |
|---|---|---|---|---|
| `73063d7` | sess_b2fcde262f1f9342 (night-watch-core) | 12 | incomplete | WIP: scope + ledger scaffold |
| `86f673d` | — (pre-existing, folded in from report-check clone) | — | — | Report recovery/partial-obligation accuracy |
| `70dfeaa` | sess_cc60aff81edb45b7 (night-watch-integration) | 8 | incomplete | WIP: read-only controller |
| `a000b05` | — (pre-existing) | — | — | Keep optional report facts absent from legacy snapshots |
| `dbbc2d2` | sess_7877541799087573 (night-watch-controller) | 4 | success | Controller poller fixes |
| — | sess_7ec8e9a8928e2120 (night-watch-controller-review) | 4 | success | Review pass (output committed as part of `dbbc2d2`) |
| `38000c3` | sess_cbd09c578865f9cf + sess_a3fab0d73abfd20f (fix2/fix3) | 3+3 | incomplete, then success | TDZ crash + lane-index typing fix |
| `a7a5961` | sess_95fa645872f09b80 (night-watch-omega-wiring) | 3 | success | Omega `nightWatch` callback wiring |
| `3e7c26c` | sess_186e544ff2ca5c0d (night-watch-run-mission-wiring) | 3 | success | `run-mission.ts` resume short-circuit |
| `be36258` | — (pre-existing WIP, no matching ledger entry — committed with an honest "provenance unverified" note) | — | — | Project Night Watch evidence into Morning Verdict |
| `6c17a7a` | sess_c0f14f593f264fdf (night-watch-report-fix) | 2 | incomplete (fix applied correctly; session ended before confirming) | Fix literal `\n` import corruption |
| `9d59c9b` | sess_0bab38e938dd67c2 (night-watch-report-fix2) | 2 | incomplete | `findLast` → lib-compatible lookup |
| `7dcdf7d` | sess_4fa75c082b102fe1 (night-watch-controller-cursor-fix) | 3 | success | Fix restart-replay cursor bug |
| `c3720d5` | sess_5a82e816f0bdf2b0 (night-watch-tests) | 2 | success | 12-test regression suite (Claude-designed, Tirion-transcribed verbatim) |
| `519120a` | sess_79b0a55ddfeb3ba5 (failed, 0 changes) + sess_6b91d675d107d396 (fix2) | 2+3 | incomplete, then success | Mark test mission `BASELINED` for Omega-level tests |
| `6acd297` | Claude-direct (infrastructure exception) | 0 | — | Inject deterministic clock into Omega-level tests — after sess_b73b03c9ed854f5d (night-watch-tests-fix3, 4 requests, incomplete: burned its turn on read-only navigation, 0 changes applied) |
| `ae92684` | Claude-direct (infrastructure exception) | 0 | — | Add `night-watch` mutation suite to `scripts/mutation-check.mjs` |

Tirion requests spent on Night Watch today: 58 (12+8+4+4+3+3+3+3+2+2+3+2+2+3+4), against a
human-authorized cumulative daily ceiling that started at 100 (prior, unrelated G2 work) and was
raised in four authorized steps to 120 → 136 → 148 → 168 over the course of this session. 158/168
used; 10 remain. (The dev-ledger enforces only the provider's own 750/day cap; this cumulative
ceiling is a human-authorized number tracked manually per AGENTS.md's request-budget discipline.)

### Commands run and results
- `npx tsc --noEmit -p tsconfig.json` — clean, after every change.
- `npm run build` — clean.
- `node --test dist/tests/night-watch.test.js` — 12/12 pass.
- `npm test` (full suite, build + `node --test dist/tests/*.test.js`) — **851/851 pass**, zero
  regressions against the pre-existing 839.
- `bash scripts/verify.sh` (the pre-push gate: self-test, tracked-tree-clean, typecheck, fresh build,
  tests, whitespace, gitleaks secret scan over `origin/main..HEAD`) — **VERIFY: OK**.
- `node scripts/mutation-check.mjs night-watch` — 2/2 mutants killed.
- `node scripts/mutation-check.mjs report-accuracy` — 2/2 mutants killed (confirms the Morning
  Verdict recovery-accuracy fix this branch also carries is still solid).
- `node scripts/mutation-check.mjs g2-omega` — 33/33 mutants killed (confirms the `omega.ts` wiring
  did not weaken any existing G2 regression protection).

### Branch/push note
`tirion/night-watch` (this worktree) is a clean 16-commit fast-forward descendant of `origin/main`
(`17750a3`) — verified via `git merge-base --is-ancestor origin/main HEAD`. Before pushing, this
session also checked the repository's other local branches (`main`, `local/m1-sonar`) for divergence
risk: `local/m1-sonar` is fully contained in `origin/main` already (stale, safe to ignore); local
`main` is a separate, older, unrelated line (diverged at the initial commit) that this change does
not touch. Pushing this branch to `origin/main` is a plain fast-forward, not a merge or force-push.

### Not done this session (explicitly out of scope / lower priority per the human's own ordering)
- Independent verification against the PRD's own N/R/F/H0x requirement IDs — none apply to Night
  Watch directly (see scope note above); not re-checked against the full matrix for regressions
  given the change's size and the mutation/regression evidence already gathered.

### Next task (superseded — see "Acceptance and submission-prep" below)
Push `tirion/night-watch` to `origin/main` (fast-forward). Nothing else blocks it.

## Night Watch acceptance & submission-prep (2026-12-22, follow-up session)

**Status:** paper preparation complete; nothing live has been run.

### Commit verified
Pushed Night Watch to `origin/main` as `8d8e28e3f352a61c5d269129e40b0c6fcc33ee5d`. CI run 50968613636
(`tests` job 157348232265, `sonar` job 157349792007) succeeded. Independently re-queried the Sonar
quality-gate API directly (not just trusting CI) for analysis `16057c2b-8d9d-4f7a-b8bd-83ea28f6886c`,
revision `8d8e28e3f3...`: gate **OK**, all 6 new-code conditions OK. No gate failure; nothing to
diagnose.

While preparing this, found `origin/main` had moved (a parallel `docs/night-watch-and-g2-evidence`
push, docs-only, no file overlap with this work) — merged it with a plain `git merge` (ort strategy,
zero conflicts), re-verified, then pushed as a fast-forward.

### Bounded acceptance proposal and seven-hour mission package
Written to `.nemesis/approvals/night-watch-bounded-acceptance-proposal-2026-12-22.md` and
`.nemesis/approvals/night-watch-seven-hour-mission-package-2026-12-22.md` (private, gitignored, 0600,
not signed, nothing live started). Grounded in live, read-only queries made while preparing them:
upstream `pytransitions/transitions` `master` HEAD is `bd42b38f3627e6bca7274fb4d9af2e105f75da7c`
(= `upstreamBaselineSha`, unchanged since pinning); the scanner fork's Sonar branch `m1-baseline` has
an analysis at `a4f4d815ea3cc7715e73e15a26852c22a179794e` (= `scannerBaselineSha`), gate OK — so the
Sonar objective was kept in the proposal rather than dropped. Reference mission: `live-accept-b1`
(COMPLETED, same baseline pin; already terminal, so the proposal defines a new mission rather than
reopening it). Full pass/fail criteria for all 5 required tests (transition, ≥2 checks, accurate
report, deadline stop, interrupt/resume no-replay) are in the bounded-acceptance file.

### Documentation correction
`docs/NIGHT-WATCH.md`, `README.md`, `docs/ARCHITECTURE.md` and `docs/EVIDENCE.md` called Night Watch
"planned"/"proposed"; corrected to describe it as implemented and test-covered, explicit that no live
run has been reviewed yet. Checked for stale command/flag references (none existed; Night Watch has
no CLI flag, only a `nightWatch` config object, already documented correctly). Done on branch
`docs/night-watch-shipped`, `scripts/verify.sh` passed, fast-forward-merged to `origin/main` as
`a3a31c1831ea4ac43e2785daa89ab8da177785b8`, no `Co-Authored-By` trailer per standing instruction.

### Blockers
None found for the submission deadline. The bounded acceptance run and the 7-hour mission itself
still require the operator's explicit approval and signature — neither is authorized by this
preparation work.

### Next task
Operator reviews and (if accepted) signs `night-watch-bounded-acceptance-proposal-2026-12-22.md`,
runs it, reviews its logs, then does the same for the seven-hour package.
