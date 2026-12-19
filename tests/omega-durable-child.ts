import { appendFileSync, writeFileSync } from 'node:fs';
import { openMissionTaskJournal, runTaskStep } from '../src/adapters/omega-durable.js';

const journalPath = process.argv[2];
const effectsPath = process.argv[3];
const markerPath = process.argv[4];
const mode = process.argv[5];
if (!journalPath || !effectsPath || !markerPath || !mode) throw new Error('Missing child arguments.');

const journal = await openMissionTaskJournal(journalPath);
await runTaskStep({
  journal,
  missionId: 'mission-1',
  operationId: 'op-1',
  takeOver: false,
  handler: async () => {
    if (mode === 'before-effect') process.kill(process.pid, 'SIGKILL');
    appendFileSync(effectsPath, 'effect\n');
    if (mode === 'after-effect') process.kill(process.pid, 'SIGKILL');
    return { outcome: 'adjudicated', operationId: 'op-1' };
  },
});
if (mode === 'after-step') process.kill(process.pid, 'SIGKILL');
if (mode === 'after-settle') writeFileSync(markerPath, 'settled');
