import { runExplorationMission, runMission, type ExploreKill, type KillPoint } from './omega-durable-scheduler-fixture.js';

if (process.argv[3]!.startsWith('explore:')) {
  await runExplorationMission(process.argv[2]!, process.argv[3]!.slice(8) as ExploreKill);
} else {
  await runMission(process.argv[2]!, process.argv[3] as KillPoint, process.argv[4] === 'reconcile');
}
