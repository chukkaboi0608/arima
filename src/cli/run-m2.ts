import type { M2Plan, M2Ports } from '../m2/coordinator.js';
import { identifier, matches } from '../m2/contracts.js';
import { absoluteLocalPath } from '../local/files.js';

const baseFlags = ['--config', '--approval'] as const;
const scoutFlags = ['--ledger', '--role-root', '--omega', '--tirion', '--mission-id'] as const;
const modelAuthFlag = '--model-auth-root';
const localFlags = ['--baseline-workspace', '--scratch'] as const;

/** No fixture or role may be selected through argv. Fixture injection is only
 * for in-process tests. The full flag set selects the operator's M1 installation. */
export async function runM2Cli(args: string[], fixture?: Readonly<{ ledger: string; plan: M2Plan; ports: M2Ports }>) {
  if (fixture) {
    if (args.length || fixture.ports.origin !== 'simulated' || fixture.plan.config.dataClassification !== 'synthetic') {
      throw new Error('M2 fixture must be simulated.');
    }
    const { runM2 } = await import('../m2/coordinator.js');
    return runM2(fixture.ledger, fixture.plan, fixture.ports);
  }
  const fullFlags = [...baseFlags, ...scoutFlags];
  const modelFlags = [...fullFlags, modelAuthFlag];
  const flagSets: readonly (readonly string[])[] = [baseFlags, fullFlags, modelFlags, [...modelFlags, ...localFlags]];
  const reject = (): never => { throw new Error('Invalid run-m2 arguments.'); };
  const flags = flagSets.find(set => args.length === set.length * 2) ?? reject();
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (!flags.includes(flag) || values.has(flag) ||
        !(flag === '--mission-id' ? matches(value, identifier) : absoluteLocalPath(value))) reject();
    values.set(flag, value);
  }
  const get = (flag: string) => values.get(flag)!;
  const scout = flags.length === baseFlags.length ? undefined : {
    ledgerPath: get('--ledger'), missionId: get('--mission-id'),
    tirion: { roleRoot: get('--role-root'), omega: get('--omega'), tirion: get('--tirion'), modelAuthRoot: values.get(modelAuthFlag) },
    ...(values.has('--baseline-workspace') ? { local: { workspace: get('--baseline-workspace'), scratch: get('--scratch') } } : {}),
  };
  const { runProductionM2 } = await import('../local/production-m2.js');
  return runProductionM2(get('--config'), get('--approval'), scout);
}
