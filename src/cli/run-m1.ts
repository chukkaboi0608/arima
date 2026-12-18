import { assertSonarAssignment, type SonarAssignment } from '../adapters/sonar-worker.js';
import { runProductionM1 } from '../local/production-m1.js';
import { absoluteLocalPath } from '../local/files.js';

const flags = ['--config', '--approval', '--workspace', '--ledger', '--role-root', '--omega', '--tirion',
  '--mission-id', '--attempt-id', '--operation', '--mode'] as const;

export async function runM1Cli(args: string[]) {
  if (args.length !== flags.length * 2) throw new Error('Invalid run-m1 arguments.');
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (!flags.includes(args[i] as typeof flags[number]) || values.has(args[i])) throw new Error('Invalid run-m1 arguments.');
    values.set(args[i], args[i + 1]);
  }
  const get = (key: typeof flags[number]) => values.get(key)!;
  const paths = ['--config', '--approval', '--workspace', '--ledger', '--role-root', '--omega', '--tirion'] as const;
  if (paths.some(key => !absoluteLocalPath(get(key)))) throw new Error('Invalid run-m1 arguments.');
  const assignment = { role: 'sonar' as const, operation: get('--operation') as SonarAssignment['operation'],
    missionId: get('--mission-id'), attemptId: get('--attempt-id'), mode: get('--mode') as SonarAssignment['mode'] };
  assertSonarAssignment(assignment);
  const result = await runProductionM1({ baselineWorkspace: get('--workspace'), configPath: get('--config'),
    approvalPath: get('--approval'), ledgerPath: get('--ledger'), assignment,
    tirion: { roleRoot: get('--role-root'), omega: get('--omega'), tirion: get('--tirion') } });
  if (result.state !== 'BASELINED' || !('observation' in result)) return { missionId: assignment.missionId, state: result.state };
  return { missionId: assignment.missionId, state: result.state, receiptSha256: result.observation.receipt.receiptSha256 };
}
