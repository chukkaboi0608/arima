import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { runCrashWatcher, sqliteSnapshotReader } from '../dist/src/investigation/crash-watcher.js';

const [ledgerPath, missionId, pidFile, readyFile, evidenceFile] = process.argv.slice(2);
if (!ledgerPath || !missionId || !pidFile || !readyFile || !evidenceFile || process.argv.length !== 7) {
  process.stderr.write('Usage: node scripts/crash-watcher.mjs <ledger> <missionId> <pidFile> <readyFile> <evidence.json>\n');
  process.exit(3);
}

const writeEvidence = result => writeFileSync(evidenceFile, JSON.stringify({ ...result, watcherVersion: 2 }, null, 2),
  { flag: 'wx', mode: 0o600 });
let outcome;
try {
  outcome = await runCrashWatcher({ ledgerPath, missionId, minResults: 3, pollMs: 15, pidTimeoutMs: 60000,
    maxWatchMs: 25 * 60 * 1000, transientRetryLimit: 400, postKillTimeoutMs: 5000,
    onReady: () => writeFileSync(readyFile, JSON.stringify({ readyUtc: new Date().toISOString() }), { flag: 'wx', mode: 0o600 }) }, {
    readSnapshot: sqliteSnapshotReader(),
    containerState: async name => {
      try {
        const output = execFileSync('/usr/bin/docker', ['inspect', '--type', 'container', '--format',
          '{{.State.Status}} {{index .Config.Labels "arima.invoke-owner"}}', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        const [status, ownerLabel] = output.trim().split(/\s+/u);
        return { status: status ?? '', ownerLabel: ownerLabel ?? null };
      } catch (error) {
        const message = error?.stderr?.toString() ?? error?.message ?? '';
        if (/No such (object|container)/u.test(message)) return { status: 'absent', ownerLabel: null };
        throw error;
      }
    },
    processAlive: pid => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    },
    kill: (pid, signal) => process.kill(pid, signal),
    readPid: () => {
      if (!existsSync(pidFile)) return null;
      const text = readFileSync(pidFile, 'utf8').trim();
      if (!/^\d+$/u.test(text)) return null;
      const value = Number(text);
      return Number.isSafeInteger(value) ? value : null;
    },
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    now: () => Date.now()
  });
  writeEvidence(outcome);
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  try {
    writeEvidence({ outcome: 'watcher-failed', reason });
  } catch {
    // Evidence may already exist or the destination may be unavailable.
  }
  process.exit(3);
}
process.exit(outcome.outcome === 'killed' ? 0 : outcome.outcome === 'no-qualifying-container' ? 2 : 3);
