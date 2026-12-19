import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { manifest } from '../src/m2/candidate.js';
import { sealM2Candidate } from '../src/local/m2-seal.js';
import { checkStaticS8520 } from '../src/local/m2-static-s8520.js';

test('the static check recognizes the pinned rule shape and refuses unrelated source changes', { skip: process.platform !== 'linux' }, () => {
  const baseline = '\n'.repeat(231) + `def add_state_features():
    method_list = sum([c.dynamic_methods for c in inspect.getmro(CustomState) if hasattr(c, 'dynamic_methods')], [])
    return method_list
`;
  const edited = 'from itertools import chain\n' + baseline.replace(
    "sum([c.dynamic_methods for c in inspect.getmro(CustomState) if hasattr(c, 'dynamic_methods')], [])",
    "list(chain.from_iterable(c.dynamic_methods for c in inspect.getmro(CustomState) if hasattr(c, 'dynamic_methods')))");
  const signal = new AbortController().signal;
  const check = (source: string) => checkStaticS8520(Buffer.from(baseline), Buffer.from(source), signal);
  assert.equal(check(baseline), 'assertion-failure');
  assert.equal(check(edited), 'pass');
  assert.equal(check(edited.replace('return method_list', 'return []')), 'infra-error');
  assert.equal(check(edited + '\n# NOSONAR\n'), 'infra-error');
});

test('the local seal makes a Git candidate with the exact fixture parent and protected file', { skip: process.platform !== 'linux' }, t => {
  const root = mkdtempSync('/tmp/arima-seal-fixture-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, args: string[]) => execFileSync('/usr/bin/git', args, {
    cwd, encoding: 'utf8', env: { HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  git(root, ['init', '--quiet', '--template=', '--object-format=sha1']);
  writeFileSync(join(root, 'protected.txt'), 'protected\n');
  writeFileSync(join(root, 'source.py'), 'LABEL = 1\n');
  git(root, ['add', 'protected.txt', 'source.py']);
  git(root, ['-c', 'user.name=ARIMA fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'fixture']);
  const parent = git(root, ['rev-parse', 'HEAD']).trim();
  const files = (value: number) => [
    ['protected.txt', 'protected\n'], ['source.py', `LABEL = ${value}\n`],
  ].map(([path, text]) => ({ path, mode: 0o644 as const, size: Buffer.byteLength(text), readBytes: () => Buffer.from(text) }));
  const baseline = { treeDigest: git(root, ['rev-parse', 'HEAD^{tree}']).trim(), files: files(1) };
  const candidate = { treeDigest: manifest(files(2)), files: files(2) };
  const sealed = sealM2Candidate(root, parent, baseline, Buffer.from(git(root, ['cat-file', 'commit', parent])),
    candidate, new AbortController().signal);
  assert.equal(git(sealed.directory, ['rev-parse', 'candidate^']).trim(), parent);
  assert.equal(git(sealed.directory, ['diff', '--name-only', parent, sealed.headSha]).trim(), 'source.py');
  assert.equal(git(root, ['rev-parse', 'HEAD']).trim(), parent);
});
