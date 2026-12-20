import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyInvestigatorEdition, writeInvestigatorEdition } from '../report/edition.js';
import { absoluteLocalPath } from '../local/files.js';
import { identifier, matches } from '../m2/contracts.js';
import {
  readMorningVerdict,
  readProviderDiagnosticFile,
  renderMorningVerdict,
  type MorningVerdictArtifacts,
} from '../report/morning-verdict.js';

const FILE_MAP = {
  json: 'mission-summary.json',
  markdown: 'morning-verdict.md',
  html: 'morning-verdict.html',
  socialDigest: 'social-digest.md',
} as const satisfies Record<keyof MorningVerdictArtifacts, string>;

const sha256 = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');

function parseFlags(args: string[], allowed: readonly string[]): Map<string, string> {
  if (args.length % 2 !== 0) throw new Error('Invalid report arguments.');
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (!allowed.includes(key) || values.has(key) || !value) {
      throw new Error('Invalid report arguments.');
    }
    values.set(key, value);
  }
  return values;
}

export interface ReportVerifyResult {
  readonly ok: boolean;
  readonly missionId: string;
  readonly eventCutoff: number;
  readonly mismatches: readonly string[];
  readonly hashes: Readonly<Record<string, string>>;
}

export function verifyMorningVerdictBundle(
  ledgerPath: string,
  missionId: string,
  dir: string,
  options?: { readonly providerDiagnosticPath?: string; readonly repository?: string; readonly reportMode?: 'live' | 'fixture' },
): ReportVerifyResult {
  if (!absoluteLocalPath(ledgerPath) || !absoluteLocalPath(dir) || !matches(missionId, identifier)) {
    throw new Error('Invalid report verify arguments.');
  }
  const providerDiagnostic = options?.providerDiagnosticPath
    ? readProviderDiagnosticFile(options.providerDiagnosticPath, missionId)
    : undefined;
  const snapshot = readMorningVerdict(ledgerPath, missionId, providerDiagnostic ? { providerDiagnostic } : undefined);
  const expected = renderMorningVerdict(snapshot, {
    ...(options?.repository ? { repository: options.repository } : {}),
    ...(options?.reportMode ? { reportMode: options.reportMode } : {}),
  });
  const mismatches: string[] = [];
  const hashes: Record<string, string> = {};
  for (const [key, filename] of Object.entries(FILE_MAP) as [keyof MorningVerdictArtifacts, string][]) {
    const path = join(dir, filename);
    if (!existsSync(path)) {
      mismatches.push(`missing:${filename}`);
      continue;
    }
    const actual = readFileSync(path, 'utf8');
    const actualHash = sha256(actual);
    const expectedHash = sha256(expected[key]);
    hashes[filename] = actualHash;
    if (actual !== expected[key] || actualHash !== expectedHash) {
      mismatches.push(`mismatch:${filename}`);
    }
  }
  return {
    ok: mismatches.length === 0,
    missionId,
    eventCutoff: snapshot.eventCutoff,
    mismatches,
    hashes,
  };
}

export function writeMorningVerdictBundle(
  ledgerPath: string,
  missionId: string,
  outDir: string,
  options?: { readonly providerDiagnosticPath?: string; readonly repository?: string; readonly reportMode?: 'live' | 'fixture' },
): Readonly<{ missionId: string; eventCutoff: number; outDir: string; hashes: Record<string, string> }> {
  if (!absoluteLocalPath(ledgerPath) || !absoluteLocalPath(outDir) || !matches(missionId, identifier)) {
    throw new Error('Invalid report output arguments.');
  }
  const providerDiagnostic = options?.providerDiagnosticPath
    ? readProviderDiagnosticFile(options.providerDiagnosticPath, missionId)
    : undefined;
  const snapshot = readMorningVerdict(ledgerPath, missionId, providerDiagnostic ? { providerDiagnostic } : undefined);
  const rendered = renderMorningVerdict(snapshot, {
    ...(options?.repository ? { repository: options.repository } : {}),
    ...(options?.reportMode ? { reportMode: options.reportMode } : {}),
  });
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const hashes: Record<string, string> = {};
  for (const [key, filename] of Object.entries(FILE_MAP) as [keyof MorningVerdictArtifacts, string][]) {
    const path = join(outDir, filename);
    writeFileSync(path, rendered[key], { mode: 0o600 });
    hashes[filename] = sha256(rendered[key]);
  }
  return { missionId, eventCutoff: snapshot.eventCutoff, outDir, hashes };
}

function artworkFlags(flags: Map<string, string>) {
  const path = flags.get('--artwork'), alt = flags.get('--artwork-alt'), provenance = flags.get('--artwork-provenance');
  return { ...(path ? { artworkPath: path } : {}), ...(alt ? { artworkAlt: alt } : {}), ...(provenance ? { artworkProvenance: provenance } : {}) };
}

export function runReportCli(args: string[]): { ok: boolean; payload: unknown } {
  if (args[0] === 'edition') {
    const verify = args[1] === 'verify';
    const flags = parseFlags(args.slice(verify ? 2 : 1), verify
      ? ['--ledger', '--mission-id', '--dir', '--artwork', '--artwork-alt', '--artwork-provenance', '--reviewed-contracts']
      : ['--ledger', '--mission-id', '--out', '--generated-at', '--repository', '--codename', '--artwork', '--artwork-alt', '--artwork-provenance', '--reviewed-contracts']);
    const ledger = flags.get('--ledger');
    const missionId = flags.get('--mission-id');
    if (!ledger || !missionId) throw new Error('Invalid edition arguments.');
    if (verify) {
      const dir = flags.get('--dir');
      if (!dir) throw new Error('Invalid edition arguments.');
      const payload = verifyInvestigatorEdition(ledger, missionId, dir, { ...artworkFlags(flags), ...(flags.has('--reviewed-contracts') ? { reviewedContractsPath: flags.get('--reviewed-contracts') } : {}) });
      return { ok: payload.ok, payload };
    }
    const out = flags.get('--out');
    const generatedAtUtc = flags.get('--generated-at');
    if (!out || !generatedAtUtc) throw new Error('Invalid edition arguments.');
    const payload = writeInvestigatorEdition(ledger, missionId, out, { generatedAtUtc,
      ...(flags.has('--repository') ? { repository: flags.get('--repository') } : {}),
      ...(flags.has('--codename') ? { operationCodename: flags.get('--codename') } : {}),
      ...artworkFlags(flags), ...(flags.has('--reviewed-contracts') ? { reviewedContractsPath: flags.get('--reviewed-contracts') } : {}) });
    return { ok: true, payload };
  }
  const isVerify = args[0] === 'verify';
  const subArgs = isVerify ? args.slice(1) : args;
  const flags = parseFlags(
    subArgs,
    isVerify
      ? ['--ledger', '--mission-id', '--dir', '--provider-diagnostic', '--repository', '--report-mode']
      : ['--ledger', '--mission-id', '--out', '--provider-diagnostic', '--repository'],
  );
  const ledger = flags.get('--ledger');
  const missionId = flags.get('--mission-id');
  const diag = flags.get('--provider-diagnostic');
  const repository = flags.get('--repository');
  if (!ledger || !missionId || (diag !== undefined && !absoluteLocalPath(diag))) {
    throw new Error('Invalid report arguments.');
  }
  if (isVerify) {
    const dir = flags.get('--dir');
    if (!dir) throw new Error('Missing --dir for report verify.');
    const reportMode = flags.get('--report-mode');
    if (reportMode !== undefined && reportMode !== 'live' && reportMode !== 'fixture') throw new Error('Invalid report arguments.');
    const result = verifyMorningVerdictBundle(ledger, missionId, dir, {
      ...(diag ? { providerDiagnosticPath: diag } : {}),
      ...(repository ? { repository } : {}),
      ...(reportMode ? { reportMode } : {}),
    });
    return { ok: result.ok, payload: result };
  }
  const out = flags.get('--out');
  if (!out) {
    const providerDiagnostic = diag ? readProviderDiagnosticFile(diag, missionId) : undefined;
    const snapshot = readMorningVerdict(ledger, missionId, providerDiagnostic ? { providerDiagnostic } : undefined);
    return { ok: true, payload: snapshot };
  }
  const result = writeMorningVerdictBundle(ledger, missionId, out, {
    ...(diag ? { providerDiagnosticPath: diag } : {}),
    ...(repository ? { repository } : {}),
  });
  return { ok: true, payload: result };
}
