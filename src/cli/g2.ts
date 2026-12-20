import { isAbsolute } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { LedgerStore } from '../ledger/store.js';
import { execBaselineDocker } from '../adapters/baseline-docker-exec.js';
import { loadApprovedProfile } from '../g2/approval.js';
import { runG2Mission } from '../g2/mission.js';
import { readG2Report, renderG2Markdown } from '../g2/report.js';
import { preflightDiscoveryTirion, productionDiscoveryInvoker, type DiscoveryTirionInstallation } from '../local/production-discovery-tirion.js';

function invalid(): never { throw new Error('Invalid G2 investigate arguments.'); }

export async function runG2Cli(args: readonly string[], signal: AbortSignal): Promise<{ missionId: string; terminalState: string; resumed: boolean }> {
  const repeat = new Set(['--context']);
  const allowed = new Set(['--profile', '--approval', '--operator-root', '--repo', '--ledger', '--mission-id', '--focus', '--context', '--max-experiments', '--max-containers', '--requests-per-call', '--tirion-installation', '--auth-source', '--out', '--deadline-utc']);
  const values = new Map<string, string[]>();
  for (let index = 0; index < args.length;) {
    const key = args[index++];
    if (!key || !allowed.has(key) || args[index] === undefined || (!repeat.has(key) && values.has(key))) invalid();
    (values.get(key) ?? (values.set(key, []), values.get(key)!)).push(args[index++]!);
  }
  if ([...allowed].some(key => !values.has(key))) invalid();
  const one = (key: string) => values.get(key)![0]!;
  const contexts = values.get('--context')!;
  for (const key of ['--profile', '--approval', '--operator-root', '--repo', '--ledger', '--tirion-installation', '--out']) if (!isAbsolute(one(key))) invalid();
  for (const path of contexts) if (path.startsWith('/') || path.split('/').includes('..') || path.length === 0) invalid();
  const number = (key: string, min: number, max: number) => {
    const value = one(key);
    if (!/^(0|[1-9][0-9]*)$/.test(value) || Number(value) < min || Number(value) > max) invalid();
    return Number(value);
  };
  const id = one('--mission-id'), deadline = one('--deadline-utc');
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(deadline) || !one('--focus')) invalid();
  const loaded = loadApprovedProfile(one('--profile'), one('--approval'), one('--operator-root'));
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(one('--tirion-installation'), 'utf8')) as unknown; } catch { invalid(); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid();
  const installation = raw as Record<string, unknown>;
  const fields = ['tirion', 'home', 'configSet', 'providerProfile', 'receiptProvider', 'model', 'scratch', 'timeoutSeconds'];
  if (Object.keys(installation).length !== fields.length || fields.some(key => !Object.hasOwn(installation, key)) || fields.slice(0, 7).some(key => typeof installation[key] !== 'string') || typeof installation.timeoutSeconds !== 'number') invalid();
  const inst = installation as unknown as DiscoveryTirionInstallation;
  preflightDiscoveryTirion(inst, one('--auth-source'));
  const maxExperiments = number('--max-experiments', 1, 16), maxContainers = number('--max-containers', 1, 256), requestsPerCall = number('--requests-per-call', 1, 32);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const timer = setTimeout(abort, Math.max(0, Date.parse(deadline) - Date.now()));
  const store = new LedgerStore(one('--ledger'));
  try {
    const missionOptions = { store, missionId: id, profile: loaded.profile, approval: loaded.approval, repoPath: one('--repo'), focus: one('--focus'), contextPaths: contexts, maxExperiments, maxContainers, requestsPerCall, deadlineUtc: deadline };
    let result: Awaited<ReturnType<typeof runG2Mission>> | undefined;
    let failure: unknown;
    try {
      result = await runG2Mission({ docker: execBaselineDocker, investigator: productionDiscoveryInvoker(inst), judge: productionDiscoveryInvoker(inst), signal: controller.signal }, missionOptions);
    } catch (error) { failure = error; }
    if (store.getMission(id)) {
      const output = one('--out');
      mkdirSync(output, { recursive: true, mode: 0o700 });
      const report = readG2Report(store, id);
      const jsonPath = `${output}/g2-report.json`, markdownPath = `${output}/g2-report.md`;
      writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
      writeFileSync(markdownPath, renderG2Markdown(report), { mode: 0o600 });
      chmodSync(jsonPath, 0o600);
      chmodSync(markdownPath, 0o600);
    }
    if (failure !== undefined) throw failure;
    return { missionId: result!.missionId, terminalState: result!.terminalState, resumed: result!.resumed };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    store.close();
  }
}
