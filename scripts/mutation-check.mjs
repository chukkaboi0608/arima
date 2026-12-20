#!/usr/bin/env node
// Mutation check: proves that the named tests detect specific, deliberate defects.
//
//   node scripts/mutation-check.mjs [suite]     (default suite: contract-validator)
//
// For each mutant: a detached worktree of HEAD, exactly one textual replacement (it must match exactly once), a build,
// then the mutant's tests. A mutant must make the tests FAIL ("killed"). A surviving mutant, or a replacement that does
// not match, fails the check. Commit first: the check runs against HEAD, never against uncommitted changes.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SUITES = {
  'contract-validator': [
    { id: 'consistency-ignores-step', file: 'src/investigation/contracts.ts',
      from: 'const group = root(assertion.step);', to: 'const group = 0;',
      tests: ['investigation-contracts'] },
    { id: 'consistency-groups-by-inputs-not-plan', file: 'src/investigation/contracts.ts',
      from: 'const key = JSON.stringify(sorted(plan));', to: 'const key = JSON.stringify(sorted(example.inputs));',
      tests: ['investigation-contracts'] },
    { id: 'no-value-raises-conflict', file: 'src/investigation/contracts.ts',
      from: 'if (valueSteps.has(root(step))) conflicts.add', to: 'if (false) conflicts.add',
      tests: ['investigation-contracts'] },
    { id: 'no-raises-suffix-conflict', file: 'src/investigation/contracts.ts',
      from: '.some(b => !a.endsWith(b) && !b.endsWith(a))', to: '.some(() => false)',
      tests: ['investigation-contracts'] },
    { id: 'invocation-error-not-unsupported', file: 'src/investigation/contracts.ts',
      from: "const invocationFailed = (r: StepRecord | undefined): boolean => r?.kind === 'invocation-error';",
      to: 'const invocationFailed = (_r: StepRecord | undefined): boolean => false;',
      tests: ['investigation-contracts'] },
    { id: 'no-static-resolution-check', file: 'src/local/python-invocation-runner.ts',
      from: '        inspect.getattr_static(obj, name)\n', to: '        pass\n',
      tests: ['python-invocation-runner'] },
    { id: 'non-callable-is-called', file: 'src/local/python-invocation-runner.ts',
      from: '    if not callable(fn):\n', to: '    if False:\n',
      tests: ['python-invocation-runner'] },
    { id: 'dependency-not-distinguished', file: 'src/local/python-invocation-runner.ts',
      from: '            if invocation_failed:\n', to: '            if False:\n',
      tests: ['python-invocation-runner'] },
  ],
  'contract-report': [
    { id: 'stop-derivation-ignores-reservations', file: 'src/report/investigation-sections.ts',
      from: ": configured.maxContainers - this.dispatches < 2 ? 'container-budget-exhausted'",
      to: ": configured.maxContainers - this.containers < 0 ? 'container-budget-exhausted'", tests: ['report-contract-exploration'] },
    { id: 'unsupported-label-echoed', file: 'src/report/investigation-sections.ts',
      from: "this.stopped === 'max-experiments' || this.stopped === 'container-budget-exhausted' ? 'stopped' : this.stopped;",
      to: "this.stopped;", tests: ['report-contract-exploration'] },
    { id: 'outcome-not-counted', file: 'src/report/investigation-sections.ts',
      from: "      if (outcome !== null) bump(this.outcomeCounts, outcome);", to: "", tests: ['report-contract-exploration'] },
    { id: 'never-run-not-listed', file: 'src/report/investigation-sections.ts',
      from: "const contractIds = new Set(this.contracts.keys()); approved.ids.forEach(id => contractIds.add(id));",
      to: "const contractIds = new Set(this.contracts.keys());", tests: ['report-contract-exploration'] },
    { id: 'idle-start-not-a-limitation', file: 'src/report/investigation-sections.ts',
      from: "      if (starts[k]!.progressEvents === 0) limitations.push(", to: "      if (false as boolean) limitations.push(",
      tests: ['report-contract-exploration'] },
    { id: 'contract-tasks-count-as-discovery', file: 'src/report/morning-verdict.ts',
      from: "&& !/^contract-[0-9a-f]{32}$/u.test(taskId)) recorded = true;", to: ") recorded = true;",
      tests: ['report-contract-exploration'] },
    { id: 'reviewed-file-not-bound', file: 'src/report/investigation-sections.ts',
      from: "if (digest !== configured.reviewedContractsSha256 || !profile)", to: "if (!profile)",
      tests: ['report-contract-exploration'] },
  ],
  'selection-policy': [
    { id: "round-robin-disabled", file: "src/investigation/contract-exploration.ts",
      from: "        if (selectionPolicy === 2) {\n          const candidates",
      to: "        if (false as boolean) {\n          const candidates", tests: ["investigation-selection-policy"] },
    { id: "round-robin-ignores-fairness", file: "src/investigation/contract-exploration.ts",
      from: "filter(item => item.contractId === a.id && item.parent === null).length -",
      to: "filter(item => item.contractId === a.id && item.parent === null).length * 0 -", tests: ["investigation-selection-policy"] },
    { id: "ambiguous-counted-novel-live", file: "src/investigation/memory.ts",
      from: "    const novel = this.#policy.version === 2\n      ? (outcome === 'held' || outcome === 'violated') && !this.#seen.has(behaviourKey)",
      to: "    const novel = this.#policy.version === 2\n      ? outcome !== 'infra' && !this.#seen.has(behaviourKey)", tests: ["investigation-selection-policy"] },
    { id: "ambiguity-allowance-unbounded", file: "src/investigation/memory.ts",
      from: "ambiguityCount < (this.#policy.maxAmbiguityLeads ?? 2);",
      to: "ambiguityCount < 1000;", tests: ["investigation-selection-policy"] },
    { id: "ambiguous-parent-allowed", file: "src/investigation/contract-exploration.ts",
      from: "      return outcome === 'held' || outcome === 'violated';\n    }) : executed;",
      to: "      return outcome !== 'infra';\n    }) : executed;", tests: ["investigation-selection-policy"] },
    { id: "diagnostic-variants-unbounded", file: "src/investigation/contract-exploration.ts",
      from: "(selectionPolicy === 2 && lead.reason === 'resolve-ambiguity' ? 1 : VARIANTS_PER_LEAD)",
      to: "VARIANTS_PER_LEAD", tests: ["investigation-selection-policy"] },
    { id: "class-includes-values", file: "src/investigation/contract-exploration.ts",
      from: "  const memoryKey = (result: Result): string => selectionPolicy === 2 ? result.behaviourClass! : result.behaviourKey;",
      to: "  const memoryKey = (result: Result): string => result.behaviourKey;", tests: ["investigation-selection-policy"] },
    { id: "input-novelty-disabled", file: "src/investigation/contract-exploration.ts",
      from: "      if (kinds.length > 0) {\n        const rotate",
      to: "      if (false as boolean) {\n        const rotate", tests: ["investigation-selection-policy"] },
    { id: "new-mission-unbound", file: "src/cli/run-investigation.ts",
      from: "      const config = configV2;\n      const configSha256 = digestV2;",
      to: "      const config = configV1;\n      const configSha256 = digestV1;", tests: ["cli-run-investigation"] },
    { id: "legacy-mission-migrated", file: "src/cli/run-investigation.ts",
      from: "      else if (mission.configSha256 === digestV1) selectionPolicy = 1;",
      to: "      else if (mission.configSha256 === digestV1) selectionPolicy = 2;", tests: ["cli-run-investigation"] },
  ],
  'repair-recovery': [
    { id: "frozen-candidate-not-reused", file: "src/m3/behavioral-repair.ts",
      from: "        frozen = v; frozenSeq = event.seq;",
      to: "        frozenSeq = event.seq;", tests: ["behavioral-repair-durable"] },
    { id: "unresolved-intent-redispatched", file: "src/m3/behavioral-repair.ts",
      from: "    } else if (intent) {",
      to: "    } else if (false as boolean) {", tests: ["behavioral-repair-durable"] },
    { id: "unknown-reservation-left-open", file: "src/m3/behavioral-repair.ts",
      from: "        store.settleInferenceAttempt(missionId, opId, 'unknown');\n      }\n      evidenceProblem = 'blue-outcome-unknown';",
      to: "      }\n      evidenceProblem = 'blue-outcome-unknown';", tests: ["behavioral-repair-durable"] },
    { id: "frozen-tree-not-checked", file: "src/m3/behavioral-repair.ts",
      from: "        if (candidate.tree !== frozen.candidateTree) throw new Error('candidate tree');\n",
      to: "", tests: ["behavioral-repair-durable"] },
    { id: "frozen-edits-digest-not-checked", file: "src/m3/behavioral-repair.ts",
      from: "        if (repairEditsDigest(edits) !== frozen.editsDigest) throw new Error('edits digest');\n",
      to: "", tests: ["behavioral-repair-durable"] },
    { id: "reserve-after-abort", file: "src/m3/behavioral-repair.ts",
      from: "      signal.throwIfAborted(); // nothing is reserved or recorded once the mission is stopping\n",
      to: "", tests: ["behavioral-repair-durable"] },
    { id: "invoke-failure-not-settled", file: "src/m3/behavioral-repair.ts",
      from: "      catch (error) { store.settleInferenceAttempt(missionId, opId, 'unknown'); throw error; }",
      to: "      catch (error) { throw error; }", tests: ["behavioral-repair-durable"] },
    { id: "provider-problems-ignored", file: "src/m3/behavioral-repair.ts",
      from: "      if (receipt.outcome !== 'completed' || receipt.problems.length > 0 ||",
      to: "      if (receipt.outcome !== 'completed' ||", tests: ["behavioral-repair-durable"] },
    { id: "durable-attempt-not-resumable", file: "src/m3/repair-tasks.ts",
      from: "return latest?.blue === DURABLE_BLUE_MODE ? 'not-started' : 'uncertain';",
      to: "return 'uncertain';", tests: ["behavioral-repair-durable"] },
    { id: "ambiguity-not-detected", file: "src/m3/repair-edits.ts",
      from: "    if (original.indexOf(edit.search, first + 1) !== -1) fail('ambiguous');\n",
      to: "", tests: ["repair-edits", "behavioral-repair-durable"] },
    { id: "overlap-not-detected", file: "src/m3/repair-edits.ts",
      from: "      if (current.start < previous.start + previous.search.length) fail('overlapping');",
      to: "      if (false as boolean) fail('overlapping');", tests: ["repair-edits", "behavioral-repair-durable"] },
    { id: "parse-scope-not-checked", file: "src/m3/repair-edits.ts",
      from: "  for (const edit of collected) if (!editable.includes(edit.path)) fail('out-of-scope');\n",
      to: "", tests: ["repair-edits"] },
    { id: "container-budget-not-enforced", file: "src/local/benchmark-repair.ts",
      from: "      requireContainerBudget(store, missionId, limits, 1);\n      append(store, missionId, REPAIR_MISSION_CONTAINER_DISPATCHED",
      to: "      append(store, missionId, REPAIR_MISSION_CONTAINER_DISPATCHED", tests: ["benchmark-repair"] },
    { id: "interrupted-container-not-reconciled", file: "src/local/benchmark-repair.ts",
      from: "    const result = await options.removeContainer(`arima-m3-blackbox-${owner}`);",
      to: "    const result = 'absent' as const;", tests: ["benchmark-repair"] },
  ],
  'remote-gate': [
    { id: "analysis-revision-not-bound", file: "src/m3/repair-remote-gate.ts",
      from: "[evidence.candidateSha, evidence.workflowRun.headSha, evidence.sonar.revision].every",
      to: "[evidence.candidateSha, evidence.workflowRun.headSha].every", tests: ["repair-remote-gate"] },
    { id: "base-tree-not-bound", file: "src/m3/repair-remote-gate.ts",
      from: "typeof seededTree === 'string' && seededTree === evidence.baseTree &&",
      to: "typeof seededTree === 'string' &&", tests: ["repair-remote-gate"] },
    { id: "merged-or-ready-pr-accepted", file: "src/m3/repair-remote-gate.ts",
      from: "pr.state === 'open' && pr.draft && !pr.merged &&",
      to: "pr.state === 'open' &&", tests: ["repair-remote-gate"] },
    { id: "infrastructure-in-diff-accepted", file: "src/m3/repair-remote-gate.ts",
      from: " &&\n    !evidence.excludedPaths.some(path => pr.changedPaths.includes(path));",
      to: ";", tests: ["repair-remote-gate"] },
    { id: "inconsistent-gate-verified", file: "src/m3/repair-remote-gate.ts",
      from: "if (evidence.sonar.gateStatus === 'OK' && evidence.workflowRun.conclusion === 'success')",
      to: "if (evidence.sonar.gateStatus === 'OK')", tests: ["repair-remote-gate"] },
    { id: "no-local-pass-required", file: "src/m3/repair-remote-gate.ts",
      from: "||verdict.p.reason!==LOCAL_PASS_REASON) throw",
      to: "||false) throw", tests: ["repair-remote-gate"] },
    { id: "conflicting-record-overwritten", file: "src/m3/repair-remote-gate.ts",
      from: "if(prior.p.evidenceSha256!==evidenceSha256) throw new RemoteGateError('conflicting-record');",
      to: "", tests: ["repair-remote-gate"] },
    { id: "report-trusts-gate-event", file: "src/report/morning-verdict.ts",
      from: "if (!gated || !remoteGateRecordConsistent(g, gated, seededTree)) return invalid();",
      to: "if (!gated) return invalid();", tests: ["report-remote-gate"] },
    { id: "edition-trusts-gate-event", file: "src/report/investigation-sections.ts",
      from: "if (this.seededTrees.length !== 1 || !remoteGateRecordConsistent(p, gated, this.seededTrees[0])) return false;",
      to: "", tests: ["report-remote-gate"] },
    { id: "report-evidence-hash-ignored", file: "src/m3/repair-remote-gate.ts",
      from: "if (!valid(evidence) || payload.evidenceSha256 !== createHash('sha256').update(canonicalJson(evidence)).digest('hex')) return false;",
      to: "if (!valid(evidence)) return false;", tests: ["report-remote-gate"] },
    { id: "sonar-pr-binding-not-observed", file: "src/local/repair-remote-evidence.ts",
      from: "if(matches.length!==1)throw new Error('Sonar pull request not found.');",
      to: "", tests: ["repair-remote-gate"] },
    { id: "excluded-path-change-hidden", file: "src/local/repair-remote-evidence.ts",
      from: "if(x.mode!==y.mode||x.oid!==y.oid)throw new Error('Excluded path changed.');",
      to: "", tests: ["repair-remote-gate"] },
  ],
  'g1-blockers': [
    { id: "empty-refill-closes-exploration", file: "src/adapters/omega.ts",
      from: "if (state === 'exhausted') explorationDone = true;",
      to: "if (state !== 'available') explorationDone = true;", tests: ["omega-exploration-waiting"] },
    { id: "waiting-ignored", file: "src/adapters/omega.ts",
      from: "added.length > 0 ? 'available' : outstanding > 0 ? 'waiting' : 'exhausted';",
      to: "added.length > 0 ? 'available' : 'exhausted';", tests: ["omega-exploration-waiting"] },
    { id: "example-barrier-removed", file: "src/investigation/contract-exploration.ts",
      from: "        if (selectionPolicy === 2 && !examplesSettled()) break;\n",
      to: "", tests: ["investigation-selection-policy"] },
    { id: "barrier-ignores-results", file: "src/investigation/contract-exploration.ts",
      from: "    return planned.has(experimentId) && results.has(experimentId);",
      to: "    return planned.has(experimentId);", tests: ["investigation-selection-policy"] },
    { id: "lock-not-transient", file: "src/investigation/crash-watcher.ts",
      from: "  return record.errcode === 5 || record.errcode === 6 ||",
      to: "  return false && (record.errcode === 5 || record.errcode === 6) ||", tests: ["crash-watcher"] },
    { id: "transient-classification-removed", file: "src/investigation/crash-watcher.ts",
      from: "  if (typeof error !== 'object' || error === null) return false;\n  const record",
      to: "  if (typeof error === 'object') return false;\n  const record", tests: ["crash-watcher"] },
    { id: "retry-unbounded", file: "src/investigation/crash-watcher.ts",
      from: "if (consecutive > options.transientRetryLimit) return failed(",
      to: "if (consecutive > Number.MAX_SAFE_INTEGER) return failed(", tests: ["crash-watcher"] },
    { id: "kill-without-running-container", file: "src/investigation/crash-watcher.ts",
      from: "if (state.status === 'running' && state.ownerLabel === owner) {",
      to: "if (state.ownerLabel === owner) {", tests: ["crash-watcher"] },
    { id: "kill-without-owner-label", file: "src/investigation/crash-watcher.ts",
      from: "if (state.status === 'running' && state.ownerLabel === owner) {",
      to: "if (state.status === 'running') {", tests: ["crash-watcher"] },
    { id: "termination-not-verified", file: "src/investigation/crash-watcher.ts",
      from: "        if (deps.processAlive(pid)) return failed('process-survived-sigkill', transientErrors);\n",
      to: "", tests: ["crash-watcher"] },
  ],
  investigate: [
    { id: 'refill-ignores-container-budget', file: 'src/cli/run-investigation.ts',
      from: 'const pairs = Math.floor((budget.maxContainers - budget.used) / 2) - offered.size;', to: 'const pairs = 64;',
      tests: ['cli-run-investigation'] },
    { id: 'dispatch-not-reserved', file: 'src/cli/run-investigation.ts',
      from: "store.appendEvent(current.id, current.seq, 'investigation-mission.container-dispatched', JSON.stringify(event),",
      to: "if (false) store.appendEvent(current.id, current.seq, 'investigation-mission.container-dispatched', JSON.stringify(event),",
      tests: ['cli-run-investigation'] },
    { id: 'finished-mission-runs-again', file: 'src/cli/run-investigation.ts',
      from: "if (['COMPLETED', 'PARTIAL', 'FAILED', 'STOPPED'].includes(mission.state)) {",
      to: "if (['NOT-A-STATE'].includes(mission.state)) {",
      tests: ['cli-run-investigation'] },
    { id: 'stop-reason-ignores-remaining-containers', file: 'src/cli/run-investigation.ts',
      from: "signal.aborted ? 'aborted' : remaining < 2 ? 'container-budget-exhausted' :",
      to: "signal.aborted ? 'aborted' : remaining < 0 ? 'container-budget-exhausted' :",
      tests: ['cli-run-investigation'] },
    { id: 'selection-not-recorded', file: 'src/investigation/contract-exploration.ts',
      from: "        append(SELECTION, { selectionSeed, strategy: choice.strategy,",
      to: "        if (false as boolean) append(SELECTION, { selectionSeed, strategy: choice.strategy,",
      tests: ['investigation-contract-exploration'] },
  ],
};

const suite = process.argv[2] ?? 'contract-validator';
const mutants = SUITES[suite];
if (!mutants) { console.error(`unknown suite: ${suite}`); process.exit(2); }
if (execFileSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim() !== '') {
  console.error('commit first: tracked files have uncommitted changes (the check runs against HEAD)');
  process.exit(2);
}
let failures = 0;
for (const mutant of mutants) {
  const dir = mkdtempSync(join(tmpdir(), 'arima-mutant-'));
  const wt = join(dir, 'wt');
  try {
    execFileSync('git', ['-C', root, 'worktree', 'add', '-q', '--detach', wt, 'HEAD'], { stdio: 'pipe' });
    symlinkSync(join(root, 'node_modules'), join(wt, 'node_modules'));
    const path = join(wt, mutant.file);
    const text = readFileSync(path, 'utf8');
    const count = text.split(mutant.from).length - 1;
    if (count !== 1) { console.log(`INVALID ${mutant.id}: replacement matched ${count} times`); failures++; continue; }
    writeFileSync(path, text.replace(mutant.from, mutant.to));
    const build = spawnSync('npx', ['tsc', '-p', 'tsconfig.json'], { cwd: wt, encoding: 'utf8' });
    if (build.status !== 0) { console.log(`INVALID ${mutant.id}: the mutant does not compile, so it proves nothing`); failures++; continue; }
    const files = mutant.tests.map(name => join('dist', 'tests', `${name}.test.js`));
    const run = spawnSync(process.execPath, ['--test', ...files], { cwd: wt, encoding: 'utf8' });
    if (run.status === 0) { console.log(`SURVIVED ${mutant.id}`); failures++; } else console.log(`killed  ${mutant.id}`);
  } finally {
    spawnSync('git', ['-C', root, 'worktree', 'remove', '--force', wt], { stdio: 'pipe' });
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log(failures === 0 ? `MUTATION CHECK OK (${suite}, ${mutants.length} mutants killed)` : `MUTATION CHECK FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
