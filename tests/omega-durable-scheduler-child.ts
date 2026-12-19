import { runMission, type KillPoint } from './omega-durable-scheduler-fixture.js';

await runMission(process.argv[2]!, process.argv[3] as KillPoint, process.argv[4] === 'reconcile');
