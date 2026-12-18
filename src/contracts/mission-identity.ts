import { createHash } from 'node:crypto';
import { runtimeInferenceConfig, type MissionConfig } from './mission.js';

/** Compose the byte-exact approval digest with all effective route and budget defaults.
 * This is a ledger identity, never a substitute for the operator's approval digest. */
export function effectiveMissionIdentity(approvedConfigSha256: string, config: MissionConfig) {
  const inference = runtimeInferenceConfig(config);
  const dataClassification = config.dataClassification ?? 'private';
  const { providerProfile, baseModel, requestsPerMinute, tokensPerMinute, requestsPerDay } = inference;
  const configSha256 = createHash('sha256').update(JSON.stringify(['m1-effective-inference-v1', approvedConfigSha256,
    providerProfile, baseModel, requestsPerMinute, tokensPerMinute, requestsPerDay, dataClassification])).digest('hex');
  return Object.freeze({ configSha256, inference, dataClassification });
}
