import type { LedgerStore } from '../ledger/store.js';
import { eventsOfKinds } from '../ledger/store.js';
import { canonicalJson, sha256Hex } from './canonical.js';
import type { ExperimentProposal } from './experiment.js';

export interface ExperimentIdentity { readonly exact: string; readonly behavioural: string }

const pythonKeep = new Set('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield print len range str int list dict set tuple isinstance getattr setattr hasattr Exception ValueError TypeError RuntimeError KeyError AttributeError sys'.split(' '));
const jsKeep = new Set('await break case catch class const continue default delete do else export extends false finally for from function if import in instanceof let new null return super switch this throw true try typeof undefined var void while yield async of Array Boolean Error Math Number Object Promise String JSON console require process assert test describe it'.split(' '));

function isWordStart(character: string): boolean {
  return /^[A-Za-z_$]$/.test(character);
}

function isWord(character: string): boolean {
  return /^[A-Za-z0-9_$]$/.test(character);
}

function tokenise(language: string, source: string): string[] {
  const python = language === 'python';
  const comments = python || language === 'javascript' || language === 'typescript';
  const tokens: string[] = [];
  let i = 0;
  while (i < source.length) {
    const character = source[i]!;
    // A line break ends a python import clause; it is a marker token, never part of the normalised output.
    if (character === '\n') tokens.push('\n');
    if (/\s/.test(character)) {
      i++;
      continue;
    }
    let quoteIndex = i;
    let raw = false;
    if (python) {
      const prefix = source.slice(i).match(/^(?:rb|br|fr|rf|r|b|f|u)?(?=['"])/i)?.[0] ?? '';
      quoteIndex += prefix.length;
      raw = /r/i.test(prefix);
    }
    const quote = source[quoteIndex];
    const triple = python && (quote === "'" || quote === '"') && source.slice(quoteIndex, quoteIndex + 3) === quote.repeat(3);
    const isString = quote === "'" || quote === '"' || (!python && language !== 'python' && quote === '`');
    if (isString && quoteIndex === i + (python ? quoteIndex - i : 0)) {
      const delimiter = triple ? quote!.repeat(3) : quote!;
      let end = quoteIndex + delimiter.length;
      while (end < source.length) {
        if (source.startsWith(delimiter, end)) {
          end += delimiter.length;
          break;
        }
        if (source[end] === '\\' && !raw) {
          end += Math.min(2, source.length - end);
        } else {
          end++;
        }
      }
      tokens.push(`\u0001${source.slice(i, end)}`);
      i = end;
      continue;
    }
    if (comments && python && character === '#') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (comments && !python && source.startsWith('//', i)) {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (comments && !python && source.startsWith('/*', i)) {
      const close = source.indexOf('*/', i + 2);
      i = close < 0 ? source.length : close + 2;
      continue;
    }
    const number = source.slice(i).match(/^(?:0[xX][0-9A-Fa-f]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/)?.[0];
    if (number) {
      tokens.push(number);
      i += number.length;
      continue;
    }
    if (isWordStart(character)) {
      let end = i + 1;
      while (end < source.length && isWord(source[end]!)) end++;
      tokens.push(source.slice(i, end));
      i = end;
      continue;
    }
    tokens.push(character);
    i++;
  }
  return tokens;
}

function importNames(tokens: readonly string[], python: boolean): Set<string> {
  const names = new Set<string>();
  let inImport = false;
  let requireName = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.includes('\n') || token === ';') {
      inImport = false;
      requireName = false;
    }
    if (token === 'import' || token === 'from') inImport = true;
    if (python && inImport && /^[A-Za-z_$]/.test(token)) names.add(token);
    if (!python && inImport && token !== 'import' && token !== 'from' && /^[A-Za-z_$]/.test(token)) names.add(token);
    if (!python && token === 'require' && tokens[i + 1] === '(') requireName = true;
    if (requireName && token === '=') {
      const previous = tokens[i - 1];
      if (previous && /^[A-Za-z_$]/.test(previous)) names.add(previous);
      requireName = false;
    }
  }
  return names;
}

// Deterministic heuristic; this is not complete semantic equivalence.
export function normaliseArtifact(language: string, source: string): string {
  const tokens = tokenise(language, source);
  const python = language === 'python';
  const keep = python ? pythonKeep : jsKeep;
  const imports = importNames(tokens, python);
  const strings = new Map<string, string>();
  const variables = new Map<string, string>();
  const output: string[] = [];
  let parens = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === '\n') continue;
    if (token.startsWith('\u0001')) {
      const literal = token.slice(1);
      if (!strings.has(literal)) strings.set(literal, `S${strings.size}`);
      output.push(strings.get(literal)!);
    } else if (/^\d/.test(token)) {
      output.push(token);
    } else if (/^[A-Za-z_$]/.test(token)) {
      // Python keyword arguments (name= inside a call) and js/ts object-literal keys (name:) name API options, not locals.
      const apiName = python ? tokens[i + 1] === '=' && tokens[i + 2] !== '=' && parens > 0 : tokens[i + 1] === ':';
      const preserved = keep.has(token) || tokens[i - 1] === '.' || imports.has(token) || apiName;
      if (preserved) output.push(token);
      else {
        if (!variables.has(token)) variables.set(token, `V${variables.size}`);
        output.push(variables.get(token)!);
      }
    } else {
      output.push(token);
    }
    if (token === '(') parens++;
    if (token === ')') parens = Math.max(0, parens - 1);
  }
  return output.join(' ');
}

export function experimentIdentity(p: ExperimentProposal): ExperimentIdentity {
  const cited = [...new Set(p.expected.evidence.map(c => `${c.path}:${c.startLine}-${c.endLine}`))].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  return { exact: p.artifact.sha256, behavioural: sha256Hex(canonicalJson({ language: p.artifact.language, artifact: normaliseArtifact(p.artifact.language, p.artifact.content), cited })) };
}

function records(store: LedgerStore, missionId: string, kinds: readonly string[] = ['g2.novelty']): Record<string, unknown>[] {
  return [...eventsOfKinds(store, missionId, kinds)].map(event => {
    try {
      const value: unknown = JSON.parse(event.payload ?? '{}');
      return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
    } catch {
      return {};
    }
  });
}

export function noveltyCounters(store: LedgerStore, missionId: string): readonly { batch: number; proposed: number; rejected: number; accepted: number; novel: number; exactDuplicates: number; behaviouralDuplicates: number }[] {
  const groups = new Map<number, Record<string, unknown>[]>();
  for (const item of records(store, missionId)) {
    const batch = Number(item.batch);
    if (Number.isInteger(batch)) groups.set(batch, [...(groups.get(batch) ?? []), item]);
  }
  return [...groups.entries()].sort(([a], [b]) => a - b).map(([batch, items]) => ({
    batch,
    proposed: items.length,
    rejected: items.filter(item => item.verdict === 'rejected').length,
    accepted: items.filter(item => item.verdict !== 'rejected').length,
    novel: items.filter(item => item.verdict === 'novel').length,
    exactDuplicates: items.filter(item => item.verdict === 'exact-duplicate').length,
    behaviouralDuplicates: items.filter(item => item.verdict === 'behavioural-duplicate').length,
  }));
}

export function consecutiveNonNovelBatches(store: LedgerStore, missionId: string): number {
  const completed = [...eventsOfKinds(store, missionId, ['g2.batch-completed'])].map(event => {
    try {
      return Number((JSON.parse(event.payload ?? '{}') as Record<string, unknown>).batch);
    } catch {
      return NaN;
    }
  }).filter(Number.isInteger).sort((a, b) => b - a);
  const counts = new Map(noveltyCounters(store, missionId).map(item => [item.batch, item.novel]));
  let count = 0;
  for (const batch of completed) {
    if ((counts.get(batch) ?? 0) > 0) break;
    count++;
  }
  return count;
}

export function investigationMemory(store: LedgerStore, missionId: string, source: { readFile(path: string): string | null }, contextPaths: readonly string[], limits = { entries: 40, chars: 12000 }): string | null {
  if (![...eventsOfKinds(store, missionId, ['g2.batch-completed'])].length) return null;
  const safe = (value: unknown): string => String(value ?? '').replace(/[\x00-\x1f\x7f`]/g, ' ').slice(0, 160);
  const experiments = records(store, missionId, ['g2.experiment']);
  const rejected = records(store, missionId, ['g2.experiment-rejected']);
  const findings = records(store, missionId, ['g2.finding']);
  const novelty = records(store, missionId, ['g2.novelty']);
  const lines: string[] = [];
  let used = 0;
  const add = (line: string): boolean => {
    if (used >= limits.entries || line.length + (lines.length ? 1 : 0) > limits.chars) return false;
    lines.push(line);
    used++;
    return true;
  };
  add('Explored experiments:');
  for (const experiment of experiments.slice().reverse()) {
    const batch = safe(experiment.batch);
    const id = safe(experiment.id);
    const evidence = Array.isArray((experiment.expected as Record<string, unknown> | undefined)?.evidence) ? (experiment.expected as { evidence: unknown[] }).evidence : [];
    const citations = evidence.map(value => {
      const citation = value as Record<string, unknown>;
      return `${safe(citation.path)}:${safe(citation.startLine)}-${safe(citation.endLine)}`;
    }).join(', ');
    const finding = findings.find(item => item.batch === experiment.batch && item.experimentId === experiment.id);
    const status = finding ? `${safe(finding.classification)}: ${safe(finding.reason)}` : 'unadjudicated';
    if (!add(`batch ${batch}, ${id}, ${safe(experiment.hypothesis)}, ${citations}, ${status}`)) return lines.join('\n');
  }
  add('Rejected proposals:');
  for (const item of rejected.slice().reverse()) {
    const problems = Array.isArray(item.problems) ? item.problems.slice(0, 3).map(safe).join(', ') : '';
    if (!add(`batch ${safe(item.batch)}, ${safe(item.id)}, ${problems}`)) return lines.join('\n');
  }
  add('Duplicates:');
  const exact = novelty.filter(item => item.verdict === 'exact-duplicate');
  const behavioural = novelty.filter(item => item.verdict === 'behavioural-duplicate');
  if (!add(`exact ${exact.length}: ${exact.map(item => safe(item.experimentId)).join(', ')}`)) return lines.join('\n');
  if (!add(`behavioural ${behavioural.length}: ${behavioural.map(item => safe(item.experimentId)).join(', ')}`)) return lines.join('\n');
  add('Cited source ranges so far:');
  for (const path of contextPaths) {
    const content = source.readFile(path);
    if (content === null) continue;
    const ranges = experiments.flatMap(experiment => {
      const evidence = (experiment.expected as Record<string, unknown> | undefined)?.evidence;
      return Array.isArray(evidence) ? evidence.filter(value => (value as Record<string, unknown>).path === path).map(value => value as Record<string, unknown>) : [];
    }).map(citation => [Number(citation.startLine), Number(citation.endLine)] as const).filter(([start, end]) => Number.isInteger(start) && Number.isInteger(end) && start > 0 && end >= start).sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const range of ranges) {
      const last = merged[merged.length - 1];
      if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
      else merged.push([range[0], range[1]]);
    }
    const total = content.split(/\r?\n/).length;
    const cited = merged.reduce((sum, [start, end]) => sum + Math.max(0, Math.min(total, end) - start + 1), 0);
    if (!add(`${safe(path)}: ${merged.map(([start, end]) => `${start}-${end}`).join(', ')}; ${Math.max(0, total - cited)} of ${total} lines never cited`)) return lines.join('\n');
  }
  return lines.join('\n').slice(0, limits.chars);
}
