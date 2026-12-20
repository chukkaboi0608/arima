#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
// Require a complete SemVer string, with no trailing whitespace or newline.
const semver = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?![\s\S])/;

if (args.length === 0 || (args.length === 1 && args[0] === '--help')) {
  console.log('Usage: arima [--help | --version]\n       arima preflight --config ABS --approval ABS\n       arima run-m2 --config ABS --approval ABS [--ledger ABS --role-root ABS --omega ABS --tirion ABS --mission-id ID [--model-auth-root ABS [--baseline-workspace ABS --scratch ABS]]]\n       arima run-m1 --config ABS --approval ABS --workspace ABS --ledger ABS --role-root ABS --omega ABS --tirion ABS --mission-id ID --attempt-id ID --operation OP --mode ask|build\n       arima run-mission --config ABS --approval ABS --ledger ABS --mission-id ID --baseline-workspace ABS --report-dir ABS [--role-root ABS --omega ABS --tirion ABS --model-auth-root ABS --scratch ABS] [--red-rounds N] [--hypotheses ABS --black-red-root ABS] [--readiness ABS]\n       arima report [verify] --ledger ABS --mission-id ID [--out ABS | --dir ABS [--report-mode live|fixture]] [--provider-diagnostic ABS] | arima report edition [verify] ...\n       arima repair-gate --ledger ABS --mission-id ID --finding ID --attempt N --repository OWNER/NAME --pr N --workflow-run N --sonar-project KEY --candidate-repo ABS [--exclude PATH]...\n       arima investigate --profile ID --workspace ABS --ledger ABS --mission-id ID --reviewed-contracts ABS --operator-root ABS --seed N --max-experiments N --max-containers N --report-dir ABS [--image SHA256]');
} else if (args.length === 1 && args[0] === '--version') {
  try {
    const manifest = new URL('../../../package.json', import.meta.url);
    const data: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
    if (
      typeof data !== 'object' || data === null || !('version' in data) ||
      typeof data.version !== 'string' || !semver.test(data.version)
    ) {
      throw new Error('Invalid package version');
    }
    console.log(data.version);
  } catch {
    console.error('Unable to determine package version.');
    process.exitCode = 1;
  }
} else if (args[0] === 'preflight') {
  try {
    const { runPreflight } = await import('./preflight.js');
    const { configSha256, baselineSha } = runPreflight(args.slice(1));
    console.log(`PREFLIGHT: configSha256=${configSha256} baselineSha=${baselineSha}`);
  } catch {
    console.error('Mission preflight failed.');
    process.exitCode = 1;
  }
} else if (args[0] === 'run-m2') {
  try {
    const { runM2Cli } = await import('./run-m2.js');
    const result = await runM2Cli(args.slice(1));
    console.log(JSON.stringify(result));
    process.exitCode = result.decision === 'verified' ? 0 : 1;
  } catch {
    console.error('M2 preflight or execution failed.');
    process.exitCode = 1;
  }
} else if (args[0] === 'run-m1') {
  try {
    const { runM1Cli } = await import('./run-m1.js');
    const result = await runM1Cli(args.slice(1));
    console.log(JSON.stringify(result));
  } catch {
    console.error('Production M1 execution failed.');
    process.exitCode = 1;
  }
} else if (args[0] === 'run-mission') {
  // Safe stop: the first SIGINT/SIGTERM requests a human stop; the scheduler finalizes as STOPPED.
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const { runMissionCli } = await import('./run-mission.js');
    const result = await runMissionCli(args.slice(1), controller.signal);
    console.log(JSON.stringify(result));
    process.exitCode = result.state === 'COMPLETED' ? 0 : 1;
  } catch {
    console.error('Production mission execution failed.');
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
} else if (args[0] === 'investigate') {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const { runInvestigationCli } = await import('./run-investigation.js');
    console.log(JSON.stringify(await runInvestigationCli(args.slice(1), { signal: controller.signal })));
  } catch (error) {
    // Only ARIMA's own fixed refusal messages are shown; anything else may carry untrusted or sensitive text.
    const message = error instanceof Error ? error.message : '';
    const known = ['Invalid investigate arguments.', 'Invalid reviewed contracts.', 'Untrusted reviewed-contracts storage.',
      "Investigation configuration differs from the mission's recorded configuration."];
    console.error(known.includes(message) ? `Investigation refused: ${message}` : 'Investigation execution failed.');
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
} else if (args[0] === 'g2' && args[1] === 'investigate') {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const { runG2Cli } = await import('./g2.js');
    const result = await runG2Cli(args.slice(2), controller.signal);
    console.log(JSON.stringify(result));
    process.exitCode = result.terminalState === 'FAILED' ? 1 : 0;
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 300) : '';
    console.error(`G2 investigation failed: ${message}`);
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
} else if (args[0] === 'repair-gate') {
  try {
    const { runRepairGateCli } = await import('./repair-gate.js');
    const result = await runRepairGateCli(args.slice(1));
    console.log(JSON.stringify(result.payload));
    process.exitCode = result.ok ? 0 : 1;
  } catch {
    console.error('Repair remote gate failed.');
    process.exitCode = 1;
  }
} else if (args[0] === 'report') {
  try {
    const { runReportCli } = await import('./report.js');
    const { ok, payload } = runReportCli(args.slice(1));
    console.log(JSON.stringify(payload));
    process.exitCode = ok ? 0 : 1;
  } catch {
    console.error('Morning Verdict report generation or verification failed.');
    process.exitCode = 1;
  }
} else {
  console.error('Invalid arguments. See arima --help.');
  process.exitCode = 1;
}
