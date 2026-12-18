import { createHash } from 'node:crypto';
import { readSonarWireObject, sonarTools } from '../adapters/sonar-receipt.js';

export type Origin = 'live' | 'simulated';
export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export const digest = (value: unknown) => hash(JSON.stringify(value));
export const sha = /^[a-f0-9]{40}$/u;
export const hex = /^[a-f0-9]{64}$/u;
export const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const sonarId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,399}$/u;
export const matches = (v: unknown, re: RegExp): v is string =>
  typeof v === 'string' && !/[\r\n]/u.test(v) && re.test(v);
export const isOrigin = (v: unknown): v is Origin => v === 'live' || v === 'simulated';
export const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const safePath = (v: unknown): v is string => typeof v === 'string' && v.length <= 512 &&
  v.split('/').every(part => matches(part, /^[A-Za-z0-9_.-]{1,255}$/u) && part !== '.' && part !== '..' &&
    part.toLowerCase() !== '.git' && !part.startsWith('-'));
export const count = (v: unknown, max = 1_000_000): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max;

export function invalid(): never { throw new Error('Invalid M2 evidence.'); }
export function exact<K extends string>(value: unknown, ...keys: K[]): Record<K, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).length !== keys.length || !keys.every(k => {
        const descriptor = Object.getOwnPropertyDescriptor(value, k);
        return descriptor?.enumerable && Object.hasOwn(descriptor, 'value');
      })) invalid();
  return value as Record<K, unknown>;
}

function wire(raw: string, limit: number) {
  if (typeof raw !== 'string' || raw.length > limit || Buffer.byteLength(raw) > limit) invalid();
  return readSonarWireObject(raw);
}

const severityOrder = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO'] as const;
type Severity = typeof severityOrder[number];

/** Broker projection of one MCP search receipt paired with independent revision metadata.
 * No messages, descriptions, or other free text cross this boundary. */
export function scout(raw: string, pins: { project: string; baselineSha: string }) {
  const observation = exact(wire(raw, 64 * 1024), 'schemaVersion', 'origin', 'tool', 'project', 'revision',
    'analysisId', 'taskId', 'receiptSha256', 'issues');
  const { origin, tool, project, revision, analysisId, taskId, receiptSha256, issues } = observation;
  if (observation.schemaVersion !== 1 || !isOrigin(origin) || tool !== sonarTools.search_sonar_issues_in_projects ||
      project !== pins.project || !matches(project, sonarId) || revision !== pins.baselineSha || !matches(revision, sha) ||
      !matches(analysisId, sonarId) || !matches(taskId, sonarId) || !matches(receiptSha256, hex) ||
      !Array.isArray(issues) || issues.length > 5) invalid();
  const provenance = Object.freeze({ origin, tool, project, revision, analysisId, taskId, receiptSha256 });
  return Object.freeze({ provenance, findings: normalizeScoutIssues(issues, project) });
}

export function normalizeScoutIssues(issues: unknown, project: string) {
  if (!Array.isArray(issues) || issues.length > 5) invalid();
  const byKey = new Map<string, Readonly<{ id: string; key: string; rule: string; severity: Severity; path: string; line: number }>>();
  for (const row of issues as unknown[]) {
    const { key, rule, severity, path, line } = exact(row, 'key', 'rule', 'severity', 'path', 'line');
    if (!matches(key, sonarId) || !matches(rule, /^[\w.-]+:[\w.-]+$/u) || rule.length > 160 ||
        !severityOrder.includes(severity as Severity) || !safePath(path) || !count(line) || line === 0) invalid();
    const normalized = Object.freeze({ id: digest([project, key]), key, rule, severity: severity as Severity, path, line });
    const previous = byKey.get(key);
    if (previous && digest(previous) !== digest(normalized)) invalid();
    byKey.set(key, normalized);
  }
  const findings = Object.freeze([...byKey.values()].sort((a, b) => severityOrder.indexOf(a.severity) -
    severityOrder.indexOf(b.severity) || compare(a.rule, b.rule) || compare(a.path, b.path) || a.line - b.line || compare(a.id, b.id)));
  return findings;
}
export type Finding = ReturnType<typeof scout>['findings'][number];

/** A small closed vocabulary rather than trying to detect instructions in free text.
 * Artifact IDs are looked up in a Commander-owned manifest, not accepted as paths. */
export function investigation(raw: string, binding: {
  findingId: string; baselineSha: string; oracleId: string; artifactIds: readonly string[];
}) {
  const v = exact(wire(raw, 16 * 1024), 'schemaVersion', 'findingId', 'baselineSha', 'oracleId', 'hypothesis', 'artifactIds');
  if (v.schemaVersion !== 1 || v.findingId !== binding.findingId || v.baselineSha !== binding.baselineSha ||
      v.oracleId !== binding.oracleId || !matches(v.oracleId, identifier) ||
      v.hypothesis !== 'rule-violation-at-location' || !Array.isArray(v.artifactIds) ||
      !v.artifactIds.length || v.artifactIds.length > 8) invalid();
  const ids: string[] = [];
  for (const id of v.artifactIds as unknown[]) {
    if (!matches(id, hex) || !binding.artifactIds.includes(id) || ids.includes(id)) invalid();
    ids.push(id);
  }
  return Object.freeze({ schemaVersion: 1, findingId: binding.findingId, baselineSha: binding.baselineSha,
    oracleId: binding.oracleId, hypothesis: v.hypothesis, artifactIds: Object.freeze(ids.sort(compare)) });
}
