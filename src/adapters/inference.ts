import { isAbsolute, normalize } from 'node:path';
import { runtimeInferenceConfig, type MissionConfig, type RuntimeInferenceConfig } from '../contracts/mission.js';
import { LedgerStore, type InferenceBudgetLimits, type InferenceUsage } from '../ledger/store.js';

const SESSION_ID = /^sess_[0-9a-f]{16}(?![\s\S])/;

export class ProviderAttemptBudgetExceeded extends Error {
  constructor() {
    super('Tirion exceeded the reserved provider request ceiling.');
  }
}

export interface StructuredInferencePlan {
  readonly providerProfile: string;
  readonly baseModel: string;
  readonly strategy: 'single-stage' | 'two-stage';
  readonly stageOneArgs: readonly string[];
  readonly stageTwoArgs?: (sessionId: string) => readonly string[];
}

function validSchemaPath(path: string): boolean {
  return isAbsolute(path) && normalize(path) === path && !path.includes('\0') &&
    !/[\r\n]/.test(path) && !path.startsWith('-');
}

/** Build only route/schema flags; callers retain the task's existing tool allowlist. */
export function structuredInferencePlan(profile: RuntimeInferenceConfig, schemaPath: string,
  investigationRequestLimit = 4, routeMode: 'build-flags' | 'isolated-settings' = 'build-flags',
  taskMode: 'tool-bearing' | 'tool-free' = 'tool-bearing'): StructuredInferencePlan {
  if (!validSchemaPath(schemaPath) || !/^[a-z][a-z0-9_-]{0,63}(?![\s\S])/.test(profile.providerProfile) ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}(?![\s\S])/.test(profile.baseModel) ||
      !Number.isInteger(investigationRequestLimit) || investigationRequestLimit < 1 || investigationRequestLimit > 8 ||
      (routeMode !== 'build-flags' && routeMode !== 'isolated-settings')) {
    throw new Error('Invalid runtime inference route.');
  }
  const route = routeMode === 'build-flags' ? ['--build-provider-profile', profile.providerProfile,
    '--build-base-model', profile.baseModel] as const : [];
  if (profile.providerProfile === 'google' && taskMode !== 'tool-free') {
    return Object.freeze({
      providerProfile: profile.providerProfile,
      baseModel: profile.baseModel,
      strategy: 'two-stage',
      stageOneArgs: Object.freeze([...route, '--max-model-requests', String(investigationRequestLimit)]),
      stageTwoArgs(sessionId: string) {
        if (!SESSION_ID.test(sessionId)) throw new Error('Invalid Tirion resume session.');
        return Object.freeze([...route, '--resume', sessionId, '--deny-tool', '*',
          '--max-model-requests', '1', '--output-schema', `@${schemaPath}`, '--output-schema-retries', '0']);
      },
    });
  }
  return Object.freeze({
    providerProfile: profile.providerProfile,
    baseModel: profile.baseModel,
    strategy: 'single-stage',
    stageOneArgs: Object.freeze([...route, '--max-model-requests', String(investigationRequestLimit),
      '--output-schema', `@${schemaPath}`, '--output-schema-retries', '0']),
  });
}

/** Conservative pre-dispatch TPM reservation: UTF-8 bytes bound input tokens, plus output cap. */
export function reserveTokenUpperBound(prompt: string, maxOutputTokens: number): number {
  if (typeof prompt !== 'string' || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 ||
      maxOutputTokens > 1_000_000) throw new Error('Invalid inference reservation.');
  const total = Buffer.byteLength(prompt, 'utf8') + maxOutputTokens;
  if (!Number.isSafeInteger(total) || total < 1) throw new Error('Invalid inference reservation.');
  return total;
}

export function inferenceBudgetLimits(config: MissionConfig): InferenceBudgetLimits {
  const { requestsPerMinute, tokensPerMinute, requestsPerDay } = runtimeInferenceConfig(config);
  const dailyMissionLimit = config.requestLimit;
  if (![requestsPerMinute, tokensPerMinute, requestsPerDay, dailyMissionLimit]
    .every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('Invalid runtime inference budget.');
  }
  return Object.freeze({ requestsPerMinute, tokensPerMinute,
    requestsPerDay: Math.min(requestsPerDay, dailyMissionLimit) });
}

/** Reserve before every Tirion dispatch. A thrown/lost response remains counted after restart. */
export async function runBudgetedTirionAttempt<T>(store: LedgerStore, missionId: string,
  attemptId: string, prompt: string, maxOutputTokens: number, maxProviderRequests: number,
  limits: InferenceBudgetLimits,
  dispatch: () => Promise<{ value: T; usage?: InferenceUsage }>,
  inputTokenCeiling = 0): Promise<T> {
  if (!Number.isInteger(maxProviderRequests) || maxProviderRequests < 1 || maxProviderRequests > 8) {
    throw new Error('Invalid Tirion request ceiling.');
  }
  if (!Number.isSafeInteger(inputTokenCeiling) || inputTokenCeiling < 0) throw new Error('Invalid input token ceiling.');
  const reservedTokens = Math.max(reserveTokenUpperBound(prompt, maxOutputTokens),
    inputTokenCeiling + maxOutputTokens) * maxProviderRequests;
  if (!Number.isSafeInteger(reservedTokens)) throw new Error('Invalid inference reservation.');
  store.reserveInferenceAttempt(missionId, attemptId, reservedTokens, limits, Date.now(), maxProviderRequests);
  try {
    const result = await dispatch();
    if (!result.usage) {
      store.settleInferenceAttempt(missionId, attemptId, 'unknown');
      throw new Error('Tirion provider usage receipt is missing.');
    }
    store.settleInferenceAttempt(missionId, attemptId, 'succeeded', result.usage);
    if (result.usage && result.usage.providerAttempts > maxProviderRequests) {
      throw new ProviderAttemptBudgetExceeded();
    }
    return result.value;
  } catch (error) {
    // Without a provider receipt the request may have reached the provider.
    try {
      store.settleInferenceAttempt(missionId, attemptId, 'unknown');
    } catch {
      // The reservation itself is durable; preserve the primary dispatch error.
    }
    throw error;
  }
}
