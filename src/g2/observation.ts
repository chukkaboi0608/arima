// Trust boundary: converts untrusted TAP text into a bounded, deterministic behavioural summary.
import { canonicalJson, sha256Hex } from './canonical.js';
export interface TapResult { readonly name: string; readonly ok: boolean; readonly directive: 'skip' | 'todo' | null; readonly failure: string | null }
export interface Observation { readonly complete: boolean; readonly plan: number | null; readonly results: readonly TapResult[]; readonly digest: string }
export function parseTapObservation(stdout: string): Observation {
  const lines = stdout.split(/\r?\n/), results: TapResult[] = [];
  let plan: number | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const pm = /^1\.\.(\d+)$/.exec(line); if (pm) { plan = Number(pm[1]); continue; }
    const m = /^(ok|not ok) (\d+) - (.*?)(?:\s+#\s*(SKIP|TODO)(?:\s+.*)?)?$/.exec(line);
    if (!m) continue;
    const name = (m[3] ?? '').replace(/\s+#\s*(?:SKIP|TODO)(?:\s+.*)?$/i, '');
    const directive = m[4]?.toLowerCase();
    let result: TapResult = { name, ok: m[1] === 'ok', directive: directive === 'skip' || directive === 'todo' ? directive : null, failure: null };
    if (!result.ok) {
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j] ?? ''; if (!next.startsWith(' ')) break;
        const err = /^\s+error:\s*(.*)$/.exec(next); if (!err) continue;
        let val = err[1] ?? '';
        if (['|-','|','>-','>'].includes(val)) {
          for (let k = j + 1; k < lines.length && /^\s/.test(lines[k] ?? ''); k++) { const candidate = (lines[k] ?? '').trim(); if (candidate) { val = candidate; break; } }
        }
        if (val) result = { ...result, failure: val.slice(0,500) };
        break;
      }
    }
    results.push(result);
  }
  const numbered = [...stdout.matchAll(/^(?:ok|not ok) (\d+) - /gm)].map(m => Number(m[1]));
  const complete = plan !== null && results.length === plan && numbered.length === results.length && numbered.every((n,i) => n === i + 1);
  const digest = sha256Hex(canonicalJson(results.map(r => [r.name, r.ok, r.directive])));
  return Object.freeze({ complete, plan, results: Object.freeze(results), digest });
}
