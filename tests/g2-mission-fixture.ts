// Shared G2 mission test fixtures (moved unchanged from g2-mission.test.ts).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BaselineDockerExecResult } from '../src/adapters/baseline-docker-exec.js';
import type { DiscoveryInvoker, DiscoveryReceipt } from '../src/investigation/discovery-stage.js';
import { LedgerStore } from '../src/ledger/store.js';
import { manifestDigest } from '../src/g2/archive.js';
import { canonicalJson } from '../src/g2/canonical.js';
import { loadApprovedProfile, type ProfileApproval } from '../src/g2/approval.js';
import { runG2Mission, type G2MissionOptions } from '../src/g2/mission.js';
import { executionProfileDigest, parseExecutionProfile } from '../src/g2/profile.js';
import { readG2Report, renderG2Markdown } from '../src/g2/report.js';
import type { G2Docker } from '../src/g2/sandbox.js';
import { profileJson, sha } from './g2-fixture.js';
import { waitUntil } from './wait-until.js';

export const BASE = `sha256:${'1'.repeat(64)}`; export const BUILT = `sha256:${'2'.repeat(64)}`;
export const ok = (out = '', o: Partial<BaselineDockerExecResult> = {}): BaselineDockerExecResult => ({ ok: true, exitCode: 0, exitSignal: null,
  timedOut: false, aborted: false, stdout: { bytes: Buffer.from(out), truncated: false }, stderr: { bytes: Buffer.alloc(0), truncated: false }, ...o });
export const fail = (err: string): BaselineDockerExecResult => ({ ...ok(), ok: false, exitCode: 1, stderr: { bytes: Buffer.from(err), truncated: false } });
export const README = ['# Demo', '', 'The ledger is append-only: an appended event is never rewritten.', 'Sequence numbers increase by one.', ''].join('\n');
export const SRC = 'export function next(seq: number): number { return seq + 1; }\n';
export const HOLD_TAP = 'TAP version 13\nok 1 - seq increases\n1..1\n';
export const FAIL_TAP = "TAP version 13\nnot ok 1 - never rewritten\n  ---\n  error: 'event was rewritten'\n  ...\n1..1\n";

export function artifact(marker: string): { language: string; content: string; sha256: string } {
  const content = `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n// ${marker}\ntest('x', () => { assert.ok(true); });\n`;
  return { language: 'typescript', content, sha256: sha(content) };
}
export function proposal(id: string, marker: string, o: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, hypothesis: `H ${id}`, rationale: `R ${id}`, expected: { behaviour: 'An appended event is never rewritten.',
    evidence: [{ path: 'README.md', startLine: 3, endLine: 3, quote: 'an appended event is never rewritten.' }] },
  preconditions: [], inputDomain: 'events', artifact: artifact(marker), observation: 'tap-13', resources: { timeoutMs: 5000 }, ...o };
}
export const receipt = (text: string, o: Partial<DiscoveryReceipt> = {}): DiscoveryReceipt => ({ outcome: 'completed', text, sessionId: `sess-${sha(text).slice(0, 8)}`,
  usage: { providerAttempts: 1, inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 }, toolCalls: 0, failureKind: null, problems: [],
  evidenceSha256: 'e'.repeat(64), ...o });
export const batch = (...experiments: Record<string, unknown>[]): string => JSON.stringify({ schema: 'arima.experiment-batch/1', experiments });
export const verdict = (decision: string, evidence: unknown[] = [{ path: 'README.md', startLine: 3, endLine: 3, quote: 'never rewritten' }]): string =>
  JSON.stringify({ decision, expectedBehaviour: 'Appended events are never rewritten.', evidence, reasoning: 'Documented in README.' });

export function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'arima-g2-mission-')); chmodSync(dir, 0o700);
  const repo = join(dir, 'repo'); mkdirSync(join(repo, 'src'), { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q'); writeFileSync(join(repo, 'README.md'), README); writeFileSync(join(repo, 'src/a.ts'), SRC);
  git('add', '-A'); git('commit', '-qm', 'c');
  const node = join(dir, 'node'); writeFileSync(node, 'node-binary'); chmodSync(node, 0o755);
  const base = profileJson();
  const raw = { ...base, source: { ...(base.source as object), commit: git('rev-parse', 'HEAD'), includePaths: ['README.md', 'src'] },
    environment: { baseImage: `python@sha256:${'3'.repeat(64)}`, runtimes: [{ name: 'node', hostPath: node, installPath: '/opt/node/bin/node', sha256: sha('node-binary') }], dependencies: [] },
    build: null, evidence: { citationRoots: ['README.md', 'src'], forbiddenImports: ['child_process', 'net'] } };
  const profile = parseExecutionProfile(raw);
  const approval: ProfileApproval = { profileSha256: executionProfileDigest(profile), approvedBy: 'claude-code (test)', basis: 'test',
    approvedUtc: '2026-12-20T00:00:00Z', scope: { maxContainers: 32, maxRequests: 16, maxExperiments: 4 }, fileSha256: 'f'.repeat(64) };
  const ledger = join(dir, 'l.sqlite');
  return { dir, repo, raw, profile, approval, ledger, close: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Stateful fake daemon; experiment outcomes come from the artifact's marker (HOLD, FAIL, FLAKY). */
export function daemon(o: { hangOnExperimentStart?: number;
  /** Controlled evidence: output captured from a real executed fixture, chosen by the artifact text. */
  experimentOutput?: (artifact: string) => { stdout: string; exitCode: number } | undefined } = {}) {
  const containers = new Map<string, { argv: string[]; state: string; exit: number }>();
  const images = new Set<string>(); const log: string[] = []; let flaky = 0, experimentStarts = 0;
  const docker: G2Docker = async (command, args, options) => {
    log.push(`${command} ${args.at(-1) ?? ''}`);
    const find = (ref: string) => containers.get(ref) ?? [...containers.values()].find(() => ref === 'f'.repeat(64));
    switch (command) {
      case 'inspect': {
        const ref = args.at(-1)!;
        if (args.includes('--type=image')) {
          if (ref.startsWith('python@')) return ok(JSON.stringify({ Id: BASE, RepoDigests: [ref] }));
          return images.has(ref) ? ok(JSON.stringify({ Id: BUILT, RepoTags: [ref] })) : fail('No such image');
        }
        const name = ref === 'f'.repeat(64) ? [...containers.keys()][0] ?? ref : ref;
        const c = containers.get(name); if (!c) return fail('No such object');
        const ep = c.argv.findIndex(a => a.startsWith('--entrypoint=')); const image = c.argv[ep + 1]!;
        return ok(JSON.stringify({ Id: 'f'.repeat(64), Name: `/${name}`, Image: image, State: { Status: c.state, ExitCode: c.exit, OOMKilled: false },
          HostConfig: { NetworkMode: 'none', ReadonlyRootfs: c.argv.includes('--read-only'), Privileged: false, IpcMode: 'none', CapDrop: ['ALL'], CapAdd: null,
            SecurityOpt: ['no-new-privileges'], Memory: 512 * 1048576, MemorySwap: 512 * 1048576, NanoCpus: 1e9, PidsLimit: 64, Binds: null, Devices: null,
            Tmpfs: { '/scratch': 'rw' }, PublishAllPorts: false }, Mounts: [],
          Config: { User: '65534:65534', Entrypoint: [c.argv[ep]!.slice(13)], Cmd: c.argv.slice(ep + 2), OpenStdin: true,
            Labels: Object.fromEntries(c.argv.filter(a => a.startsWith('--label=')).map(a => a.slice(8).split('=') as [string, string])) } }));
      }
      case 'create': {
        assert.ok(args.includes('--network=none') && args.includes('--pull=never'));
        containers.set(args[args.indexOf('--name') + 1]!, { argv: [...args], state: 'created', exit: 0 }); return ok(`${'f'.repeat(64)}\n`);
      }
      case 'cp': return ok();
      case 'start': {
        const name = args.at(-1)!; const c = find(name)!; c.state = 'exited';
        if (!c.argv.includes('-')) return ok('ok\n');
        experimentStarts += 1;
        if (o.hangOnExperimentStart === experimentStarts) return new Promise<BaselineDockerExecResult>(() => undefined);
        const text = Buffer.from(options.stdin ?? new Uint8Array()).toString('utf8');
        if (text.includes('EMPTY')) return ok('', { exitCode: 0 });
        const captured = o.experimentOutput?.(text);
        if (captured) { c.exit = captured.exitCode; return ok(captured.stdout, { exitCode: captured.exitCode }); }
        const failing = text.includes('FAIL') || (text.includes('FLAKY') && flaky++ % 2 === 1);
        c.exit = failing ? 1 : 0; return ok(failing ? FAIL_TAP : HOLD_TAP, { exitCode: c.exit });
      }
      case 'commit': {
        // Like Docker: a removed container cannot be committed.
        const ref = args.at(-2)!; if (!containers.has(ref) && !(ref === 'f'.repeat(64) && containers.size > 0)) return fail('No such container');
        images.add(args.at(-1)!); return ok(`${BUILT}\n`);
      }
      case 'kill': return ok();
      case 'rm': { const n = args.at(-1)!; const key = n === 'f'.repeat(64) ? [...containers.keys()][0] ?? n : n;
        return containers.delete(key) ? ok() : fail('No such container'); }
      case 'image': return images.delete(args.at(-1)!) ? ok() : fail('No such image');
    }
  };
  return { docker, containers, images, log, experimentStarts: () => experimentStarts };
}

export function scripted(replies: (string | DiscoveryReceipt | Error)[]) {
  const prompts: string[] = [];
  const invoke: DiscoveryInvoker = async prompt => {
    prompts.push(prompt); const r = replies.shift();
    if (r === undefined) throw new Error('unexpected model call');
    if (r instanceof Error) throw r;
    return typeof r === 'string' ? receipt(r) : r;
  };
  return { invoke, prompts };
}

export function options(s: ReturnType<typeof setup>, store: LedgerStore, o: Partial<G2MissionOptions> = {}): G2MissionOptions {
  return { store, missionId: 'g2-m', profile: s.profile, approval: s.approval, repoPath: s.repo, focus: 'ledger integrity',
    contextPaths: ['README.md', 'src/a.ts'], maxExperiments: 4, maxContainers: 32, requestsPerCall: 2,
    deadlineUtc: new Date(Date.now() + 3600_000).toISOString().replace(/\.\d{3}Z$/u, 'Z'), ...o };
}
export const signal = new AbortController().signal;
