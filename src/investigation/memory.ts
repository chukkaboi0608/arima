import { createHash } from 'node:crypto';
import { eventsOfKinds, type LedgerStore } from '../ledger/store.js';

export interface StrategyStats {
  readonly attempts: number;
  readonly novel: number;
  readonly consecutiveMisses: number;
  readonly violations: number;
  readonly saturated: boolean;
}
export interface InvestigationPolicy { readonly saturationMisses: number; readonly explorationFloor: number; readonly version?: 1 | 2; readonly maxAmbiguityLeads?: number }
export interface SelectionScore { readonly strategy: string; readonly attempts: number; readonly novel: number;
  readonly consecutiveMisses: number; readonly score: number; readonly saturated: boolean }
export interface SelectionBasis {
  readonly mode: 'lead' | 'exploration-floor' | 'ranked' | 'example-round-robin';
  readonly leadReason: string | null;
  readonly scores: readonly SelectionScore[];
}
interface Lead { readonly leadId: string; readonly strategy: string; readonly reason: string; readonly sourceKey: string; readonly priority: number }
type Outcome = 'held' | 'violated' | 'ambiguous' | 'infra';
const STRATEGY = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const KEY = /^[0-9a-f]{64}$/u;
const INVALID = 'Invalid investigation memory.';
function fail(): never { throw new Error(INVALID); }

export class InvestigationMemory {
  readonly #store: LedgerStore;
  readonly #missionId: string;
  readonly #strategies: readonly string[];
  readonly #policy: InvestigationPolicy;
  readonly #seen = new Set<string>();
  readonly #stats = new Map<string, { attempts: number; novel: number; consecutiveMisses: number; violations: number }>();
  readonly #attemptLeads = new Set<string>();
  readonly #leads = new Map<string, Lead>();
  readonly #consumed = new Set<string>();

  private constructor(store: LedgerStore, missionId: string, strategies: readonly string[], policy: InvestigationPolicy) {
    this.#store = store;
    this.#missionId = missionId;
    this.#strategies = strategies;
    this.#policy = policy;
    for (const strategy of strategies) this.#stats.set(strategy, { attempts: 0, novel: 0, consecutiveMisses: 0, violations: 0 });
    try {
      for (const event of eventsOfKinds(store, missionId, ['investigation.*'])) {
        const p: unknown = JSON.parse(event.payload ?? 'null');
        if (!p || typeof p !== 'object' || Array.isArray(p)) fail();
        const row = p as Record<string, unknown>;
        if (event.kind === 'investigation.attempt') {
          if (Object.keys(row).length !== 4 || typeof row.strategy !== 'string' || !this.#stats.has(row.strategy) ||
            typeof row.behaviourKey !== 'string' || !KEY.test(row.behaviourKey) || typeof row.novel !== 'boolean' ||
            !['held', 'violated', 'ambiguous', 'infra'].includes(String(row.outcome))) fail();
          const stats = this.#stats.get(row.strategy as string)!;
          // Policy 2 counts only held and violated outcomes as novel.
          const novel = this.#policy.version === 2
            ? (row.outcome === 'held' || row.outcome === 'violated') && !this.#seen.has(row.behaviourKey as string)
            : !this.#seen.has(row.behaviourKey as string);
          if (row.novel !== novel) fail();
          this.#seen.add(row.behaviourKey as string);
          const reason = row.outcome === 'violated' ? 'neighbourhood-of-violation' :
            row.outcome === 'ambiguous' ? 'resolve-ambiguity' : null;
          if (reason) this.#attemptLeads.add(`${row.strategy}\n${row.behaviourKey}\n${reason}`);
          stats.attempts++;
          stats.novel += novel ? 1 : 0;
          stats.consecutiveMisses = novel ? 0 : stats.consecutiveMisses + 1;
          stats.violations += row.outcome === 'violated' ? 1 : 0;
        } else if (event.kind === 'investigation.lead') {
          if (Object.keys(row).length !== 5 || typeof row.leadId !== 'string' || typeof row.strategy !== 'string' ||
            !this.#stats.has(row.strategy) || typeof row.reason !== 'string' || row.reason.length > 200 ||
            typeof row.sourceKey !== 'string' || !KEY.test(row.sourceKey) || !Number.isInteger(row.priority) ||
            (row.priority as number) < 1 || (row.priority as number) > 3) fail();
          const expected = `lead-${createHash('sha256').update(`${row.strategy}\n${row.sourceKey}\n${row.reason}`).digest('hex').slice(0, 16)}`;
          if (row.leadId !== expected) fail();
          const lead = row as unknown as Lead;
          const prior = this.#leads.get(lead.leadId);
          if (prior && (prior.strategy !== lead.strategy || prior.reason !== lead.reason ||
            prior.sourceKey !== lead.sourceKey || prior.priority !== lead.priority)) fail();
          this.#leads.set(lead.leadId, lead);
        } else if (event.kind === 'investigation.lead-consumed') {
          if (Object.keys(row).length !== 1 || typeof row.leadId !== 'string' || !this.#leads.has(row.leadId) ||
            this.#consumed.has(row.leadId)) fail();
          this.#consumed.add(row.leadId);
        } else fail();
      }
    } catch { fail(); }
  }

  static open(store: LedgerStore, missionId: string, strategies: readonly string[], policy: InvestigationPolicy): InvestigationMemory {
    if (!Array.isArray(strategies) || strategies.length === 0 || strategies.some(s => !STRATEGY.test(s)) ||
      new Set(strategies).size !== strategies.length || !Number.isInteger(policy.saturationMisses) ||
      policy.saturationMisses < 1 || policy.saturationMisses > 1000 ||
      (policy.version !== undefined && policy.version !== 1 && policy.version !== 2) ||
      (policy.version === 2 && policy.maxAmbiguityLeads !== undefined &&
        (!Number.isInteger(policy.maxAmbiguityLeads) || policy.maxAmbiguityLeads < 0 || policy.maxAmbiguityLeads > 100)) ||
      !Number.isFinite(policy.explorationFloor) ||
      policy.explorationFloor < 0 || policy.explorationFloor > 1) fail();
    return new InvestigationMemory(store, missionId, strategies, policy);
  }

  #append(kind: string, payload: object): void {
    const mission = this.#store.getMission(this.#missionId);
    if (!mission) fail();
    this.#store.appendEvent(this.#missionId, mission.seq, kind, JSON.stringify(payload),
      { state: mission.state, checkpoint: mission.checkpoint });
  }
  #unknown(strategy: string): void { if (!this.#stats.has(strategy)) fail(); }

  recordAttempt(strategy: string, behaviourKey: string, outcome: Outcome): { novel: boolean; leads: readonly string[] } {
    this.#unknown(strategy);
    if (!KEY.test(behaviourKey) || !['held', 'violated', 'ambiguous', 'infra'].includes(outcome)) fail();
    // Policy 2 counts only held and violated outcomes as novel.
    const novel = this.#policy.version === 2
      ? (outcome === 'held' || outcome === 'violated') && !this.#seen.has(behaviourKey)
      : !this.#seen.has(behaviourKey);
    this.#append('investigation.attempt', { strategy, behaviourKey, novel, outcome });
    this.#seen.add(behaviourKey);
    const stats = this.#stats.get(strategy)!;
    stats.attempts++;
    stats.novel += novel ? 1 : 0;
    stats.consecutiveMisses = novel ? 0 : stats.consecutiveMisses + 1;
    stats.violations += outcome === 'violated' ? 1 : 0;
    const leads: string[] = [];
    const reason = outcome === 'violated' ? 'neighbourhood-of-violation' : outcome === 'ambiguous' ? 'resolve-ambiguity' : null;
    const attemptKey = reason ? `${strategy}\n${behaviourKey}\n${reason}` : '';
    // Policy 2 bounds ambiguity leads over their full recorded lifetime, not just while open.
    const ambiguityCount = [...this.#leads.values()].filter(lead => lead.strategy === strategy && lead.reason === 'resolve-ambiguity').length;
    const ambiguityAllowed = this.#policy.version !== 2 || outcome !== 'ambiguous' ||
      ambiguityCount < (this.#policy.maxAmbiguityLeads ?? 2);
    if (reason && ambiguityAllowed && !this.#attemptLeads.has(attemptKey) && this.openLeads().length < 10_000) {
      const priority = outcome === 'violated' ? 1 : 2;
      const leadId = `lead-${createHash('sha256').update(`${strategy}\n${behaviourKey}\n${reason}`).digest('hex').slice(0, 16)}`;
      this.#attemptLeads.add(attemptKey);
      if (!this.#leads.has(leadId)) {
        const lead = { leadId, strategy, reason, sourceKey: behaviourKey, priority };
        this.#append('investigation.lead', lead);
        this.#leads.set(leadId, lead);
        leads.push(leadId);
      }
    }
    return { novel, leads };
  }
  stats(strategy: string): StrategyStats {
    this.#unknown(strategy);
    const value = this.#stats.get(strategy)!;
    return { ...value, saturated: value.consecutiveMisses >= this.#policy.saturationMisses &&
      !this.openLeads().some(lead => lead.strategy === strategy) };
  }
  openLeads(): readonly Lead[] {
    return [...this.#leads.values()].filter(lead => !this.#consumed.has(lead.leadId))
      .sort((a, b) => a.priority - b.priority || (a.leadId < b.leadId ? -1 : a.leadId > b.leadId ? 1 : 0));
  }
  consumeLead(leadId: string): void {
    if (!this.#leads.has(leadId) || this.#consumed.has(leadId)) fail();
    this.#append('investigation.lead-consumed', { leadId });
    this.#consumed.add(leadId);
  }
  next(seed: number): { strategy: string; leadId: string | null; basis: SelectionBasis } | null {
    const scores = this.#strategies.map(strategy => {
      const stats = this.stats(strategy);
      return { strategy, attempts: stats.attempts, novel: stats.novel, consecutiveMisses: stats.consecutiveMisses,
        score: (stats.novel + 1) / (stats.attempts + 2), saturated: stats.saturated };
    });
    const lead = this.openLeads()[0];
    if (lead) return { strategy: lead.strategy, leadId: lead.leadId,
      basis: { mode: 'lead', leadReason: lead.reason, scores } };
    const available = this.#strategies.filter(strategy => !this.stats(strategy).saturated);
    if (!available.length) return null;
    const total = [...this.#stats.values()].reduce((sum, value) => sum + value.attempts, 0);
    let value = (seed + total) >>> 0;
    const random = (): number => {
      value = (value + 0x6D2B79F5) >>> 0;
      let t = value;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let chosen: string;
    const exploration = random() < this.#policy.explorationFloor;
    if (exploration) chosen = available[Math.floor(random() * available.length)]!;
    else chosen = [...available].sort((a, b) => {
      const x = this.#stats.get(a)!; const y = this.#stats.get(b)!;
      return ((y.novel + 1) / (y.attempts + 2)) - ((x.novel + 1) / (x.attempts + 2)) ||
        this.#strategies.indexOf(a) - this.#strategies.indexOf(b);
    })[0]!;
    return { strategy: chosen, leadId: null,
      basis: { mode: exploration ? 'exploration-floor' : 'ranked', leadReason: null, scores } };
  }
}
