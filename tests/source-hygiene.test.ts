import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

// Sonar S2871 (reliability) failed the exact-commit gate twice on argument-less sorts. Catch them before CI does:
// default sort order is code-unit order by accident, so every sort must state its comparator explicitly.
const root = resolve(import.meta.dirname, '..', '..', 'src');
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? sources(join(dir, entry.name))
    : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : []);
}

test('no source file sorts without an explicit comparator', () => {
  const files = sources(root);
  assert.ok(files.length > 50, `expected the source tree at ${root}`);
  const offenders = files.flatMap(file => readFileSync(file, 'utf8').split('\n')
    .map((line, index) => ({ file, line: index + 1, text: line }))
    .filter(({ text }) => /\.sort\(\s*\)/u.test(text)));
  assert.deepEqual(offenders.map(o => `${o.file}:${o.line}`), []);
});
