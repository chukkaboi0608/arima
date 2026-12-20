import { randomBytes } from 'node:crypto';
import {
  runInvocationInDocker,
  type BlackBoxDockerExec,
} from '../local/python-invocation-runner.js';
import { execBaselineDocker } from '../adapters/baseline-docker-exec.js';
import type { ContractRunner } from './contracts.js';
import { profileTreeLabel, type InvestigationTargetProfile } from '../targets/investigation-profiles.js';

export interface ContractRunnerBudget { readonly maxContainers: number; used: number }
export interface ProfileContractRunnerOptions {
  readonly profile: InvestigationTargetProfile;
  readonly imageId: string;
  readonly budget: ContractRunnerBudget;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly docker?: BlackBoxDockerExec;
  /** Called SYNCHRONOUSLY after the budget is charged and BEFORE the container is dispatched, so a durable reservation exists
   * even if the container or the process then fails. Throwing here aborts the dispatch (the charge stays: fail closed). */
  /** Called synchronously before the container is created. `owner` names the container (arima-invoke-<owner>), so a
   * durable record of it lets a resumed mission find and remove a container its crashed process never cleaned up. */
  readonly onDispatch?: (event: { readonly runIndex: 0 | 1; readonly owner: string }) => void;
  readonly onExecution?: (event: { readonly runIndex: 0 | 1; readonly owner: string; readonly status: string; readonly runnerVersion: string }) => Promise<void> | void;
}
export class ContractBudgetExhausted extends Error {}

export async function createProfileContractRunner(options: ProfileContractRunnerOptions): Promise<ContractRunner> {
  if (!/^sha256:[a-f0-9]{64}$/u.test(options.imageId)) throw new Error('Contract runner: image provenance mismatch.');
  const { budget } = options;
  if (!Number.isInteger(budget.maxContainers) || budget.maxContainers < 1 || budget.maxContainers > 64 ||
      !Number.isInteger(budget.used) || budget.used < 0 || budget.used > budget.maxContainers) throw new Error('Invalid contract runner budget.');
  const docker = options.docker ?? execBaselineDocker;
  const inspected = await docker('inspect', ['--type=image', '--format={{json .}}', options.imageId], {
    timeoutMs: 30_000, stdoutLimitBytes: 256 * 1024, signal: options.signal,
  });
  let image: unknown;
  try { image = JSON.parse(inspected.stdout.bytes.toString('utf8')); } catch { image = null; }
  const record = image && typeof image === 'object' ? image as Record<string, unknown> : null;
  const config = record?.Config && typeof record.Config === 'object' ? record.Config as Record<string, unknown> : null;
  const labels = config?.Labels && typeof config.Labels === 'object' ? config.Labels as Record<string, unknown> : null;
  if (!inspected.ok || record?.Id !== options.imageId || labels?.['arima.baseline.source-tree'] !== profileTreeLabel(options.profile)) {
    throw new Error('Contract runner: image provenance mismatch.');
  }
  return async (plan, runIndex) => {
    if (budget.used >= budget.maxContainers) throw new ContractBudgetExhausted();
    budget.used += 1;
    const owner = randomBytes(16).toString('hex');
    options.onDispatch?.({ runIndex, owner });
    const result = await runInvocationInDocker({ imageId: options.imageId, plan, owner,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }), docker, importRoots: options.profile.importRoots });
    await options.onExecution?.({ runIndex, owner, status: result.status, runnerVersion: result.runnerVersion });
    return { status: result.status, steps: result.steps };
  };
}
