import { DatabaseSync } from 'node:sqlite';

export interface LedgerSnapshot {
  readonly results: number;
  readonly lastDispatchedOwner: string | null;
  readonly executedOwners: ReadonlySet<string>;
}

export interface WatcherDeps {
  readSnapshot(ledgerPath: string, missionId: string): LedgerSnapshot;
  containerState(name: string): Promise<{ readonly status: string; readonly ownerLabel: string | null }>;
  processAlive(pid: number): boolean;
  kill(pid: number, signal: 'SIGKILL'): void;
  readPid(): number | null;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface WatcherOptions {
  readonly ledgerPath: string;
  readonly missionId: string;
  readonly minResults: number;
  readonly pollMs: number;
  readonly pidTimeoutMs: number;
  readonly maxWatchMs: number;
  readonly transientRetryLimit: number;
  readonly postKillTimeoutMs: number;
  readonly onReady: () => void;
}

export type WatcherResult =
  | { readonly outcome: 'killed'; readonly pid: number; readonly owner: string; readonly containerName: string;
      readonly killedUtc: string; readonly resultsBeforeKill: number; readonly containerStatusAtKill: 'running';
      readonly processTerminatedUtc: string; readonly containerStatusAfterKill: string; readonly transientErrors: number }
  | { readonly outcome: 'no-qualifying-container'; readonly reason: string; readonly transientErrors: number }
  | { readonly outcome: 'watcher-failed'; readonly reason: string; readonly transientErrors: number };

const failed = (reason: string, transientErrors: number): WatcherResult => ({ outcome: 'watcher-failed', reason, transientErrors });
const ended = (reason: string, transientErrors: number): WatcherResult => ({ outcome: 'no-qualifying-container', reason, transientErrors });

export function isTransientLedgerError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as { errcode?: unknown; message?: unknown };
  return record.errcode === 5 || record.errcode === 6 ||
    (typeof record.message === 'string' && /database is locked|database table is locked|no such table: events|unable to open database file/u.test(record.message));
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

export async function runCrashWatcher(options: WatcherOptions, deps: WatcherDeps): Promise<WatcherResult> {
  let transientErrors = 0;
  try {
    await deps.containerState('arima-invoke-readiness-probe');
  } catch {
    return failed('docker-unavailable', transientErrors);
  }
  options.onReady();

  const pidStart = deps.now();
  let pid: number | null = null;
  while (deps.now() - pidStart <= options.pidTimeoutMs) {
    const candidate = deps.readPid();
    if (Number.isInteger(candidate) && candidate !== null && candidate > 0) {
      pid = candidate;
      break;
    }
    await deps.sleep(options.pollMs);
  }
  if (pid === null) return failed('pid-not-provided', transientErrors);

  let consecutive = 0;
  const watchStart = deps.now();
  while (deps.processAlive(pid) && deps.now() - watchStart < options.maxWatchMs) {
    let snapshot: LedgerSnapshot;
    try {
      snapshot = deps.readSnapshot(options.ledgerPath, options.missionId);
    } catch (error) {
      if (isTransientLedgerError(error)) {
        consecutive++;
        transientErrors++;
        if (consecutive > options.transientRetryLimit) return failed('transient-ledger-errors-exceeded', transientErrors);
        await deps.sleep(options.pollMs);
        continue;
      }
      return failed(`ledger-error: ${errorMessage(error)}`, transientErrors);
    }
    consecutive = 0;
    const owner = snapshot.lastDispatchedOwner;
    if (snapshot.results >= options.minResults && owner !== null && !snapshot.executedOwners.has(owner)) {
      const containerName = `arima-invoke-${owner}`;
      let state: { readonly status: string; readonly ownerLabel: string | null };
      try {
        state = await deps.containerState(containerName);
      } catch {
        return failed('docker-unavailable', transientErrors);
      }
      if (state.status === 'running' && state.ownerLabel === owner) {
        deps.kill(pid, 'SIGKILL');
        const killedUtc = new Date(deps.now()).toISOString();
        const terminateStart = deps.now();
        while (deps.processAlive(pid) && deps.now() - terminateStart < options.postKillTimeoutMs) {
          await deps.sleep(options.pollMs);
        }
        if (deps.processAlive(pid)) return failed('process-survived-sigkill', transientErrors);
        const processTerminatedUtc = new Date(deps.now()).toISOString();
        let containerStatusAfterKill: string;
        try {
          containerStatusAfterKill = (await deps.containerState(containerName)).status;
        } catch {
          return failed('docker-unavailable', transientErrors);
        }
        return { outcome: 'killed', pid, owner, containerName, killedUtc, resultsBeforeKill: snapshot.results,
          containerStatusAtKill: 'running', processTerminatedUtc, containerStatusAfterKill, transientErrors };
      }
    }
    await deps.sleep(options.pollMs);
  }
  if (!deps.processAlive(pid)) return ended('mission-ended-before-qualifying-container', transientErrors);
  return ended('watch-timeout', transientErrors);
}

export function sqliteSnapshotReader(): WatcherDeps['readSnapshot'] {
  return (ledgerPath, missionId) => {
    const db = new DatabaseSync(ledgerPath, { readOnly: true });
    try {
      const result = db.prepare("SELECT COUNT(*) AS count FROM events WHERE missionId = ? AND kind = ?")
        .get(missionId, 'contract.experiment-result') as { count: number | bigint };
      const dispatched = db.prepare("SELECT json_extract(payload, '$.owner') AS owner FROM events WHERE missionId = ? AND kind = ? ORDER BY seq DESC LIMIT 1")
        .get(missionId, 'investigation-mission.container-dispatched') as { owner: string | null } | undefined;
      const executed = db.prepare("SELECT json_extract(payload, '$.owner') AS owner FROM events WHERE missionId = ? AND kind = ?")
        .all(missionId, 'investigation-mission.container') as Array<{ owner: string | null }>;
      const executedOwners = new Set(executed.flatMap(event => typeof event.owner === 'string' ? [event.owner] : []));
      return { results: Number(result.count), lastDispatchedOwner: typeof dispatched?.owner === 'string' ? dispatched.owner : null,
        executedOwners };
    } finally {
      db.close();
    }
  };
}
