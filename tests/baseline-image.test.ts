import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { APPROVED_BASELINE_TREE } from '../src/local/snapshot-baseline.js';

const adapterUrl = new URL('../src/adapters/baseline-image.js?archive-pin', import.meta.url).href;

test('rejects a synthetic archive carrying the approved Git tree digest before Docker', async () => {
  const modules = new Map([
    ['../local/baseline-wheels.js', 'export const captureBaselineWheels = () => ({ wheels: [] });'],
    ['../local/snapshot-baseline.js', `export const captureApprovedSnapshot = () => ({
      treeDigest: ${JSON.stringify(APPROVED_BASELINE_TREE)},
      files: [{ path: 'fixture.bin', mode: 0o644, size: 1, readBytes: () => Buffer.from([42]) }],
    });
    export const captureProfileSnapshot = () => { throw new Error('unexpected profile capture'); };`],
    ['./baseline-docker-exec.js', 'export const execBaselineDocker = () => { throw new Error("unexpected Docker call"); };'],
  ]);
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const source = context.parentURL === adapterUrl ? modules.get(specifier) : undefined;
      return source === undefined ? nextResolve(specifier, context) :
        { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    },
  });
  const { buildBaselineImage } = await import(adapterUrl).finally(() => hook.deregister()) as
    typeof import('../src/adapters/baseline-image.js');
  await assert.rejects(buildBaselineImage('/synthetic'), /source archive digest mismatch/);
});
