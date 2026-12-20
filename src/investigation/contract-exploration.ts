import { createHash } from 'node:crypto';
import type { ScheduledMissionTask } from '../adapters/omega.js';
import { eventsOfKinds, type LedgerStore } from '../ledger/store.js';
import type { InvocationValue, StepRecord } from '../local/python-invocation-runner.js';
import {
  evaluateExample, instantiate, type ContractExample, type ContractProposal, type ContractRunner, type ExampleOutcome,
} from './contracts.js';
import { ContractBudgetExhausted } from './contract-runner.js';
import { InvestigationMemory, type InvestigationPolicy } from './memory.js';

export interface ContractExplorationOptions {
  readonly store: LedgerStore; readonly missionId: string; readonly origin: 'live' | 'simulated';
  /** Operator-reviewed contracts: 1..32, unique ids. */
  readonly contracts: readonly ContractProposal[];
  readonly run: ContractRunner;
  readonly policy: InvestigationPolicy;
  /** Integer 0..2^31-1. */
  readonly seed: number;
  /** Hard ceiling 1..10000 on planned experiments for the mission. */
  readonly maxExperiments: number;
  readonly selectionPolicy?: 1 | 2;
}
export interface ContractLead {
  readonly experimentId: string; readonly contractId: string; readonly inputs: Readonly<Record<string, InvocationValue>>;
  readonly cited: boolean; readonly status: ExampleOutcome['status']; readonly detail: string;
  /** The investigation outcome: an unanticipated exception makes a raw 'violated' status 'ambiguous' (input outside the domain). */
  readonly outcome: 'violated' | 'ambiguous';
}
export interface ContractExplorationSource {
  refill(limit: number): readonly ScheduledMissionTask[];
  /** Violations and ambiguities observed so far. These are LEADS for operator review: never findings, never sent to repair. */
  leads(): readonly ContractLead[];
  summary(): {
    readonly planned: number; readonly executed: number; readonly saturated: boolean;
    readonly byContract: Readonly<Record<string, { readonly planned: number; readonly executed: number; readonly examples: number;
      readonly examplesPlanned: number; readonly examplesExecuted: number }>>;
  };
}

type MemoryOutcome = 'held' | 'violated' | 'ambiguous' | 'infra';
interface Planned {
  readonly experimentId: string; readonly contractId: string; readonly inputs: Readonly<Record<string, InvocationValue>>;
  readonly cited: boolean; readonly parent: string | null;
}
interface Result {
  readonly experimentId: string; readonly status: ExampleOutcome['status']; readonly detail: string;
  readonly behaviourKey: string; readonly behaviourClass?: string; readonly outcome: MemoryOutcome;
}

// Not under 'investigation.*': InvestigationMemory owns that namespace and refuses kinds it does not know.
const SELECTION = 'contract.selection';
const PLANNED = 'contract.experiment-planned';
const RESULT = 'contract.experiment-result';
/** A planning step found nothing new for a contract: recorded as a non-novel attempt so saturation can progress. */
const EXHAUSTED = 'contract.experiment-exhausted';
const STATUSES: readonly ExampleOutcome['status'][] = ['held', 'violated', 'unsupported', 'nondeterministic', 'infra'];
const OUTCOMES: readonly MemoryOutcome[] = ['held', 'violated', 'ambiguous', 'infra'];
const HEX64 = /^[0-9a-f]{64}$/u;
const VARIANTS_PER_LEAD = 3;
const GENERATION_TRIES = 8;

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort(byCodeUnit).map(key => [key, canonical(record[key])]));
  }
  return value;
}
const json = (value: unknown): string => JSON.stringify(canonical(value));
const experimentIdFor = (contractId: string, inputs: unknown): string => hash(`${contractId}\n${json(inputs)}`);
function invalid(): never { throw new Error('Invalid contract exploration state.'); }
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).sort(byCodeUnit).join('|') === [...keys].sort(byCodeUnit).join('|');

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Every value the variant generator can substitute for one input value: the complete, fixed transformation set. Exposed so a
 * review can list a contract's possible variants without executing any of them. */
export function mutationCandidates(value: InvocationValue): readonly InvocationValue[] {
  if (typeof value === 'string') {
    return ['', `${value}0`, value.toUpperCase(), `v${value}`, value.slice(0, -1), `${value}-rc.1`, `${value}+build.1`];
  }
  if (typeof value === 'number') return Number.isInteger(value) ? [value + 1, value - 1, 0, -1, 2 ** 31] : [Math.round(value)];
  if (typeof value === 'boolean') return [!value];
  if (value === null) return [0];
  if (Array.isArray(value)) return [value.slice(0, -1), [...value, value[0] ?? null]];
  return [value];
}

// Draws exactly as before: one random() call for strings, integers and arrays; none for the single-candidate kinds.
function mutate(value: InvocationValue, random: () => number): InvocationValue {
  const options = mutationCandidates(value);
  return options.length === 1 ? options[0]! : options[Math.floor(random() * options.length)]!;
}

/** Literal expected values make an oracle input-specific: mutating the inputs would make it wrong, so such contracts are
 * examples-only. Relational contracts (input-derived expectations, same-value, raises) may be explored with variants. */
export const contractAllowsVariants = (proposal: ContractProposal): boolean => proposal.assertions.every(assertion =>
  assertion.kind !== 'value-equals' || (isRecord(assertion.expected) && 'input' in assertion.expected));

function memoryOutcome(proposal: ContractProposal, status: ExampleOutcome['status'], steps: readonly StepRecord[]): MemoryOutcome {
  if (status === 'infra') return 'infra';
  if (status === 'held') return 'held';
  if (status === 'violated') {
    // Conservative: an exception the contract did not anticipate means the input left the callable's domain.
    const anticipatesRaise = proposal.assertions.some(assertion => assertion.kind === 'raises');
    return !anticipatesRaise && steps.some(step => step.kind === 'exception') ? 'ambiguous' : 'violated';
  }
  return 'ambiguous';
}

function parsePlanned(row: Record<string, unknown>, contracts: ReadonlyMap<string, ContractProposal>,
  known: ReadonlyMap<string, Planned>): Planned {
  if (!exactKeys(row, ['experimentId', 'contractId', 'inputs', 'cited', 'parent']) || typeof row.contractId !== 'string' ||
      !contracts.has(row.contractId) || !isRecord(row.inputs) || typeof row.cited !== 'boolean' ||
      typeof row.experimentId !== 'string' || row.experimentId !== experimentIdFor(row.contractId, row.inputs) ||
      known.has(row.experimentId) || !(row.parent === null || (typeof row.parent === 'string' && known.has(row.parent)))) invalid();
  return row as unknown as Planned;
}
function parseResult(row: Record<string, unknown>, known: ReadonlyMap<string, Planned>, results: ReadonlyMap<string, Result>, policy: 1 | 2): Result {
  const keys = policy === 2 ? ['experimentId', 'status', 'detail', 'behaviourKey', 'behaviourClass', 'outcome'] :
    ['experimentId', 'status', 'detail', 'behaviourKey', 'outcome'];
  if (!exactKeys(row, keys) || (policy === 2 && (typeof row.behaviourClass !== 'string' || !HEX64.test(row.behaviourClass))) ||
      typeof row.experimentId !== 'string' ||
      !known.has(row.experimentId) || results.has(row.experimentId) || !STATUSES.includes(row.status as ExampleOutcome['status']) ||
      typeof row.detail !== 'string' || row.detail.length > 500 || typeof row.behaviourKey !== 'string' ||
      !HEX64.test(row.behaviourKey) || !OUTCOMES.includes(row.outcome as MemoryOutcome)) invalid();
  return row as unknown as Result;
}

export function contractExplorationSource(options: ContractExplorationOptions): ContractExplorationSource {
  const ids = options.contracts.map(contract => contract.id);
  if (!Number.isInteger(options.seed) || options.seed < 0 || options.seed > 0x7fffffff || !Number.isInteger(options.maxExperiments) ||
      options.maxExperiments < 1 || options.maxExperiments > 10_000 ||
      (options.selectionPolicy !== undefined && options.selectionPolicy !== 1 && options.selectionPolicy !== 2) || ids.length < 1 || ids.length > 32 || new Set(ids).size !== ids.length) {
    throw new Error('Invalid contract exploration options.');
  }
  const contracts = new Map(options.contracts.map(contract => [contract.id, contract]));
  const selectionPolicy = options.selectionPolicy ?? 1;
  const memory = InvestigationMemory.open(options.store, options.missionId, ids,
    selectionPolicy === 2 ? { ...options.policy, version: selectionPolicy } : options.policy);
  const append = (kind: string, value: unknown): void => {
    const mission = options.store.getMission(options.missionId);
    if (!mission) invalid();
    options.store.appendEvent(options.missionId, mission.seq, kind, JSON.stringify(value),
      { state: mission.state, checkpoint: mission.checkpoint });
  };

  // ---- Replay (single writer: the mission's ledger lease) ----
  const planned = new Map<string, Planned>();
  const results = new Map<string, Result>();
  /** Results and exhaustions in ledger order: each one must be matched by exactly one memory attempt. */
  const attemptSources: { readonly contractId: string; readonly behaviourKey: string; readonly outcome: MemoryOutcome }[] = [];
  try {
    for (const event of eventsOfKinds(options.store, options.missionId, [PLANNED, RESULT, EXHAUSTED])) {
      const row: unknown = JSON.parse(event.payload ?? 'null');
      if (!isRecord(row)) invalid();
      if (event.kind === PLANNED) {
        const value = parsePlanned(row, contracts, planned);
        planned.set(value.experimentId, value);
      } else if (event.kind === RESULT) {
        const value = parseResult(row, planned, results, selectionPolicy);
        results.set(value.experimentId, value);
        attemptSources.push({ contractId: planned.get(value.experimentId)!.contractId,
          behaviourKey: selectionPolicy === 2 ? value.behaviourClass! : value.behaviourKey, outcome: value.outcome });
      } else {
        if (!exactKeys(row, ['contractId', 'behaviourKey']) || typeof row.contractId !== 'string' || !contracts.has(row.contractId) ||
            typeof row.behaviourKey !== 'string' || !HEX64.test(row.behaviourKey)) invalid();
        attemptSources.push({ contractId: row.contractId, behaviourKey: row.behaviourKey, outcome: 'held' });
      }
    }
    // Each result/exhaustion is appended together with its memory attempt, with no await between them. Only the very last
    // can be missing its attempt (an interruption between the two appends); anything else is an inconsistent ledger.
    const attempts = ids.reduce((total, id) => total + memory.stats(id).attempts, 0);
    if (attemptSources.length === attempts + 1) {
      const last = attemptSources.at(-1)!;
      memory.recordAttempt(last.contractId, last.behaviourKey, last.outcome);
    } else if (attemptSources.length !== attempts) invalid();
  } catch { invalid(); }

  // Interrupted experiments are offered again exactly once; anything planned later is returned by the refill that plans it.
  const recovered = [...planned.values()].filter(item => !results.has(item.experimentId));

  const memoryKey = (result: Result): string => selectionPolicy === 2 ? result.behaviourClass! : result.behaviourKey;
  const latestBehaviour = (contractId: string): string | null => {
    let key: string | null = null;
    for (const item of planned.values()) {
      const result = results.get(item.experimentId);
      if (item.contractId === contractId && result) key = memoryKey(result);
    }
    return key;
  };
  const exhaust = (contractId: string): boolean => {
    const behaviourKey = latestBehaviour(contractId);
    if (behaviourKey === null) return false; // nothing executed yet: no behaviour to count a miss against
    append(EXHAUSTED, { contractId, behaviourKey });
    memory.recordAttempt(contractId, behaviourKey, 'held');
    return true;
  };

  const task = (item: Planned): ScheduledMissionTask => {
    const proposal = contracts.get(item.contractId)!;
    const example: ContractExample = { inputs: item.inputs, cited: item.cited };
    const execute: NonNullable<ScheduledMissionTask['execute']> = async context => {
      if (results.has(item.experimentId)) return { status: 'completed' };
      let status: ExampleOutcome['status'] = 'infra';
      let detail = 'Runner infrastructure failure.';
      let steps: readonly StepRecord[] = [];
      // A refused dispatch (spent container budget) or an abort is not an outcome of the experiment: nothing is recorded,
      // so the experiment stays unresolved and is offered again on resume, and the refusal reaches the caller.
      let refused: unknown = null;
      const run: ContractRunner = async (plan, runIndex) => {
        try { return await options.run(plan, runIndex); } catch (error) {
          if (error instanceof ContractBudgetExhausted || context.signal?.aborted) refused = error;
          throw error;
        }
      };
      try {
        const evaluated = await evaluateExample(proposal, example, 0, run);
        ({ status, detail, steps } = evaluated);
      } catch { /* recorded as infra below */ }
      if (refused !== null) throw refused;
      if (context.signal?.aborted) throw new Error('Contract experiment aborted before its result was recorded.');
      if (results.has(item.experimentId)) return { status: 'completed' };
      const behaviourKey = hash(`${item.contractId}\n${json(steps)}`);
      const outcome = memoryOutcome(proposal, status, steps);
      // Policy 2 groups by observable behaviour shape, excluding values and exception messages.
      const behaviourClass = hash(['class-v2', item.contractId, outcome, status, detail,
        ...steps.map(step => `${step.kind}:${step.type}`)].join('\n'));
      const result: Result = { experimentId: item.experimentId, status, detail, behaviourKey,
        ...(selectionPolicy === 2 ? { behaviourClass } : {}), outcome };
      // Same synchronous block: the result and its memory attempt are appended together.
      append(RESULT, result);
      results.set(item.experimentId, result);
      memory.recordAttempt(item.contractId, memoryKey(result), result.outcome);
      return { status: 'completed' };
    };
    const op = `contract-${item.experimentId.slice(0, 32)}`;
    return { id: op, operationId: op, kind: 'discovery', requiresAi: false, deterministic: true, novel: true,
      estimatedDurationMs: 10_000, priority: { impact: 1, evidenceConfidence: 2, novelty: 2, riskRelevance: 1, estimatedEffort: 1,
        repeatPenalty: 0, rationale: `contract experiment ${item.contractId}` }, execute };
  };

  const plan = (contractId: string, inputs: Readonly<Record<string, InvocationValue>>, cited: boolean, parent: string | null): Planned | null => {
    const experimentId = experimentIdFor(contractId, inputs);
    if (planned.has(experimentId) || planned.size >= options.maxExperiments) return null;
    const item: Planned = { experimentId, contractId, inputs, cited, parent };
    append(PLANNED, item);
    planned.set(experimentId, item);
    return item;
  };
  const triedKinds = (contractId: string): Set<string> => {
    const tried = new Set<string>();
    for (const item of planned.values()) {
      if (item.contractId !== contractId || item.parent === null) continue;
      const parent = planned.get(item.parent);
      if (!parent) continue;
      for (const key of Object.keys(parent.inputs)) {
        const parentValue = parent.inputs[key]!;
        const childValue = item.inputs[key]!;
        if (json(parentValue) === json(childValue)) continue;
        const index = mutationCandidates(parentValue).findIndex(candidate => json(candidate) === json(childValue));
        if (index >= 0) tried.add(`${key}\n${index}`);
      }
    }
    return tried;
  };
  /** One new relational variant of `source`, or null after GENERATION_TRIES duplicates or invalid instantiations. */
  const variant = (source: Planned): Planned | null => {
    const proposal = contracts.get(source.contractId)!;
    if (!contractAllowsVariants(proposal)) return null;
    const keys = Object.keys(source.inputs).sort(byCodeUnit);
    if (keys.length === 0) return null;
    if (selectionPolicy === 2) {
      // Input novelty only orders variant generation; it is never counted as behavioural novelty.
      const tried = triedKinds(source.contractId);
      const kinds = keys.flatMap(key => mutationCandidates(source.inputs[key]!).map((_, index) => ({ key, index })))
        .filter(kind => !tried.has(`${kind.key}\n${kind.index}`));
      if (kinds.length > 0) {
        const rotate = Math.floor(mulberry32(options.seed + planned.size)() * kinds.length);
        const ordered = [...kinds.slice(rotate), ...kinds.slice(0, rotate)];
        for (const kind of ordered) {
          const candidates = mutationCandidates(source.inputs[kind.key]!);
          const inputs = { ...source.inputs, [kind.key]: candidates[kind.index]! };
          if (planned.has(experimentIdFor(source.contractId, inputs))) continue;
          try { instantiate(proposal, { inputs, cited: false }); } catch { continue; }
          return plan(source.contractId, inputs, false, source.experimentId);
        }
      }
    }
    for (let attempt = 0; attempt < GENERATION_TRIES; attempt++) {
      const random = mulberry32(options.seed + planned.size + attempt);
      const key = keys[Math.floor(random() * keys.length)]!;
      const inputs = { ...source.inputs, [key]: mutate(source.inputs[key]!, random) };
      if (planned.has(experimentIdFor(source.contractId, inputs))) continue;
      try { instantiate(proposal, { inputs, cited: false }); } catch { continue; }
      return plan(source.contractId, inputs, false, source.experimentId);
    }
    return null;
  };
  const executedOf = (contractId: string): Planned[] =>
    [...planned.values()].filter(item => item.contractId === contractId && results.has(item.experimentId));
  const examplesSettled = (): boolean => ids.every(id => contracts.get(id)!.examples.every(example => {
    const experimentId = experimentIdFor(id, example.inputs);
    return planned.has(experimentId) && results.has(experimentId);
  }));

  /** Plans work for one choice; returns the new experiments, or null when the choice cannot make progress now. */
  const planChoice = (choice: { readonly strategy: string; readonly leadId: string | null }): Planned[] | null => {
    const proposal = contracts.get(choice.strategy)!;
    if (choice.leadId !== null) {
      const lead = memory.openLeads().find(item => item.leadId === choice.leadId)!;
      const matches = executedOf(lead.strategy).filter(item => memoryKey(results.get(item.experimentId)!) === lead.sourceKey);
      let source: Planned | undefined = matches[0];
      if (selectionPolicy === 2 && lead.reason === 'resolve-ambiguity') {
        // Policy 2 resolves ambiguity from the last matching experiment's first eligible ancestor.
        let ancestor: Planned | undefined = matches.at(-1);
        source = undefined;
        while (ancestor?.parent) {
          ancestor = planned.get(ancestor.parent);
          if (ancestor && ['held', 'violated'].includes(results.get(ancestor.experimentId)?.outcome ?? '')) {
            source = ancestor;
            break;
          }
        }
      }
      const fresh: Planned[] = [];
      for (let i = 0; source && i < (selectionPolicy === 2 && lead.reason === 'resolve-ambiguity' ? 1 : VARIANTS_PER_LEAD); i++) {
        const next = variant(source);
        if (next) fresh.push(next);
      }
      memory.consumeLead(lead.leadId); // a lead is explored once; its variants carry the investigation forward
      return fresh;
    }
    const example = proposal.examples.find(item => !planned.has(experimentIdFor(proposal.id, item.inputs)));
    if (example) {
      const item = plan(proposal.id, example.inputs, example.cited, null);
      return item ? [item] : null;
    }
    const executed = executedOf(proposal.id);
    const eligible = selectionPolicy === 2 ? executed.filter(item => {
      const outcome = results.get(item.experimentId)!.outcome;
      return outcome === 'held' || outcome === 'violated';
    }) : executed;
    if (eligible.length > 0) {
      const random = mulberry32(options.seed + planned.size);
      const next = variant(eligible[Math.floor(random() * eligible.length)]!);
      if (next) return [next];
    }
    // Nothing new to try for this contract: count a miss so saturation progresses, or wait for its pending results.
    return exhaust(proposal.id) ? [] : null;
  };

  return {
    refill(limit) {
      if (!Number.isInteger(limit) || limit < 1) return [];
      const out = recovered.splice(0, limit).filter(item => !results.has(item.experimentId)).map(task);
      for (let guard = 0; out.length < limit && planned.size < options.maxExperiments && guard < limit * 64; guard++) {
        // Policy 2 schedules documented examples round-robin before consulting memory selection.
        if (selectionPolicy === 2) {
          const candidates = ids.map((id, index) => ({ id, index,
            examples: contracts.get(id)!.examples.filter(example => !planned.has(experimentIdFor(id, example.inputs))) }));
          const available = candidates.filter(item => item.examples.length > 0);
          if (available.length > 0) {
            const chosen = available.sort((a, b) => [...planned.values()].filter(item => item.contractId === a.id && item.parent === null).length -
              [...planned.values()].filter(item => item.contractId === b.id && item.parent === null).length || a.index - b.index)[0]!;
            const example = chosen.examples[0]!;
            const selectionSeed = options.seed + planned.size;
            const item = plan(chosen.id, example.inputs, example.cited, null);
            if (item) {
              append(SELECTION, { selectionSeed, strategy: chosen.id, leadId: null, mode: 'example-round-robin',
                leadReason: null, scores: [], outcome: 'planned', experimentIds: [item.experimentId], selectionPolicy: 2 });
              out.push(task(item));
            }
            continue;
          }
        }
        // Policy 2: initial coverage barrier: every documented example has a durable result before any memory-driven choice (variants, leads, exhaustion).
        if (selectionPolicy === 2 && !examplesSettled()) break;
        const choice = memory.next(options.seed + planned.size);
        if (!choice) break;
        const selectionSeed = options.seed + planned.size;
        const fresh = planChoice(choice);
        if (fresh === null) break; // its pending experiments must finish first
        append(SELECTION, { selectionSeed, strategy: choice.strategy, leadId: choice.leadId, ...choice.basis,
          outcome: fresh.length > 0 ? 'planned' : 'exhausted', experimentIds: fresh.map(item => item.experimentId),
          ...(selectionPolicy === 2 ? { selectionPolicy: 2 } : {}) });
        out.push(...fresh.map(task));
      }
      return Object.freeze(out);
    },
    leads() {
      return Object.freeze([...planned.values()].flatMap(item => {
        const result = results.get(item.experimentId);
        if (!result || !(result.outcome === 'ambiguous' || ['violated', 'nondeterministic', 'unsupported'].includes(result.status))) return [];
        return [Object.freeze({ experimentId: item.experimentId, contractId: item.contractId, inputs: item.inputs, cited: item.cited,
          status: result.status, detail: result.detail, outcome: result.outcome === 'violated' ? 'violated' as const : 'ambiguous' as const })];
      }));
    },
    summary() {
      const byContract: Record<string, { planned: number; executed: number; examples: number; examplesPlanned: number; examplesExecuted: number }> = {};
      for (const id of ids) byContract[id] = { planned: 0, executed: 0, examples: contracts.get(id)!.examples.length,
        examplesPlanned: 0, examplesExecuted: 0 };
      for (const item of planned.values()) {
        const entry = byContract[item.contractId]!;
        entry.planned++;
        if (item.parent === null && contracts.get(item.contractId)!.examples.some(example =>
          experimentIdFor(item.contractId, example.inputs) === item.experimentId)) entry.examplesPlanned++;
        if (results.has(item.experimentId)) {
          entry.executed++;
          if (item.parent === null && contracts.get(item.contractId)!.examples.some(example =>
            experimentIdFor(item.contractId, example.inputs) === item.experimentId)) entry.examplesExecuted++;
        }
      }
      const saturated = memory.openLeads().length === 0 && ids.every(id => memory.stats(id).saturated);
      return { planned: planned.size, executed: results.size, saturated, byContract };
    },
  };
}
