import type { DiscoveryTirionInstallation } from './production-discovery-tirion.js';
import { productionDiscoveryInvoker } from './production-discovery-tirion.js';
import type { BlueReceipt } from '../m3/behavioral-repair.js';

export function productionRepairBlue(inst: DiscoveryTirionInstallation, retainRaw?: (raw: string) => void):
  (prompt: string, maxRequests: number, signal: AbortSignal) => Promise<BlueReceipt> {
  const invoke = productionDiscoveryInvoker(inst, retainRaw);
  return async (prompt, maxRequests, signal) => {
    const receipt = await invoke(prompt, maxRequests, signal);
    const problems = [...receipt.problems];
    if (receipt.toolCalls === null) problems.push('tool-calls-unknown');
    else if (receipt.toolCalls !== 0) problems.push('tool-calls');
    return { outcome: receipt.outcome, text: receipt.text, sessionId: receipt.sessionId, usage: receipt.usage,
      evidenceSha256: receipt.evidenceSha256, problems };
  };
}
