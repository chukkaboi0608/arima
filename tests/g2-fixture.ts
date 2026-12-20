// Shared G2 test fixtures: a valid execution profile and a real Node 22 TAP sample (captured from node --test-reporter=tap).
import { createHash } from 'node:crypto';

export const TAP_SAMPLE = "TAP version 13\n# Subtest: adds\nok 1 - adds\n  ---\n  duration_ms: 0.435116\n  type: 'test'\n  ...\n# Subtest: fails\nnot ok 2 - fails\n  ---\n  duration_ms: 0.541847\n  type: 'test'\n  location: '[eval]:4:1'\n  failureType: 'testCodeFailure'\n  error: |-\n    Expected values to be strictly equal:\n    \n    3 !== 4\n    \n  code: 'ERR_ASSERTION'\n  name: 'AssertionError'\n  expected: 4\n  actual: 3\n  operator: 'strictEqual'\n  stack: |-\n    TestContext.<anonymous> ([eval]:4:30)\n    Test.runInAsyncScope (node:async_hooks:214:14)\n    Test.run (node:internal/test_runner/test:1047:25)\n    Test.processPendingSubtests (node:internal/test_runner/test:744:18)\n    Test.postRun (node:internal/test_runner/test:1173:19)\n    Test.run (node:internal/test_runner/test:1101:12)\n    process.processTicksAndRejections (node:internal/process/task_queues:103:5)\n    async startSubtestAfterBootstrap (node:internal/test_runner/harness:296:3)\n  ...\n# Subtest: later\nok 3 - later # SKIP not now\n  ---\n  duration_ms: 0.732987\n  type: 'test'\n  ...\n# Subtest: outer\n    # Subtest: inner\n    ok 1 - inner\n      ---\n      duration_ms: 0.087918\n      type: 'test'\n      ...\n    1..1\nok 4 - outer\n  ---\n  duration_ms: 0.281574\n  type: 'test'\n  ...\n1..4\n# tests 5\n# suites 0\n# pass 3\n# fail 1\n# cancelled 0\n# skipped 1\n# todo 0\n# duration_ms 9.580844\n";
export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const COMMIT = 'dddddddddddddddddddddddddddddddddddddddd';

export function profileJson(o: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'arima.execution-profile/1', id: 'arima-self',
    source: { repository: 'chukkaboi0608/arima', commit: COMMIT, root: '/target', includePaths: ['README.md', 'docs', 'src', 'tsconfig.json'] },
    environment: { baseImage: 'python:3.14-slim@sha256:' + 'a'.repeat(64),
      runtimes: [{ name: 'node', hostPath: '/opt/host/node', installPath: '/opt/node/bin/node', sha256: 'b'.repeat(64) }],
      dependencies: [{ name: 'typescript', hostPath: '/opt/host/typescript', installPath: '/opt/deps/node_modules/typescript', sha256: 'c'.repeat(64) }] },
    build: { argv: ['/opt/node/bin/node', '/opt/deps/node_modules/typescript/bin/tsc', '--outDir', '/target/dist'], workdir: '/target', timeoutMs: 300000 },
    baseline: { argv: ['/opt/node/bin/node', '--test', 'dist/tests/x.test.js'], workdir: '/target', timeoutMs: 300000 },
    experiment: { argv: ['/opt/node/bin/node', '--experimental-strip-types', '--input-type=module-typescript', '--test-reporter=tap', '-'],
      workdir: '/scratch', timeoutMs: 60000, language: 'typescript', delivery: 'stdin', observation: 'tap-13', maxArtifactBytes: 65536,
      runs: 2, importRoot: '/target/dist' },
    sandbox: { scratchPath: '/scratch', scratchMiB: 64, cpus: 1, memoryMiB: 512, pids: 64, stdoutBytes: 262144, stderrBytes: 65536 },
    evidence: { citationRoots: ['README.md', 'docs', 'src'], forbiddenImports: ['child_process', 'cluster', 'dgram', 'http', 'https', 'net', 'worker_threads'] },
    ...o,
  };
}
