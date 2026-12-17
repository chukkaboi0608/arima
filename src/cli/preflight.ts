import { preflightWithPins } from '../contracts/mission.js';
import { absoluteLocalPath } from '../local/files.js';
import { verifyPinnedCommit } from '../local/git-baseline.js';

export function runPreflight(args: string[]) {
  const flags = ['--config', '--approval'];
  const values = new Map<string, string>();
  if (args.length !== 4) throw new Error('Invalid preflight arguments.');
  for (let i = 0; i < args.length; i += 2) {
    if (!flags.includes(args[i]) || values.has(args[i])) throw new Error('Invalid preflight arguments.');
    values.set(args[i], args[i + 1]);
  }
  const [configPath, approvalPath] = flags.map(flag => values.get(flag));
  if (!absoluteLocalPath(configPath) || !absoluteLocalPath(approvalPath)) {
    throw new Error('Invalid preflight arguments.');
  }
  const { config, configSha256, checkout } = preflightWithPins(configPath, approvalPath, Date.now());
  const { baselineSha, targetRoot } = config;
  verifyPinnedCommit(targetRoot, checkout, baselineSha);
  return { configSha256, baselineSha };
}
