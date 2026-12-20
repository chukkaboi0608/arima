import type { LedgerStore, MissionState } from '../ledger/store.js';
import { eventsOfKinds } from '../ledger/store.js';
import type { FindingClass } from './adjudication.js';

export interface G2Report {
  readonly missionId: string;
  readonly state: MissionState;
  readonly profile: { readonly id: string; readonly commit: string; readonly sha: string };
  readonly approval: { readonly approvedBy: string; readonly basis: string };
  readonly environment: unknown;
  readonly resourceUsage: { readonly containersReserved: number; readonly dockerMs: number; readonly inferenceAttempts: number };
  readonly investigator: { readonly sessionId: string | null; readonly accepted: readonly string[]; readonly rejected: readonly unknown[] };
  readonly experiments: readonly { readonly id: string; readonly hypothesis: string; readonly expected: string; readonly citations: readonly unknown[]; readonly status: string; readonly reason: string; readonly classification: FindingClass; readonly judgeDecision: unknown; readonly failing: readonly string[] }[];
  readonly counts: Readonly<Record<FindingClass, number>>;
  readonly rejectedProposals: readonly { readonly index: number; readonly id: string | null; readonly problems: readonly string[] }[];
  readonly finalReason: string | null;
  readonly disclosures: readonly string[];
}

const kinds = ['g2.configured', 'g2.reconciled', 'g2.preflight', 'g2.baselined', 'g2.environment', 'g2.experimenting', 'g2.experiment', 'g2.experiments-proposed', 'g2.investigator-uncertain', 'g2.investigator-failed', 'g2.experiment-rejected', 'g2.experiment-run', 'g2.experiment-classified', 'g2.adjudicating', 'g2.finding', 'g2.reporting', 'g2.container-reserved', 'g2.container-finished', 'g2.container-reconciled', 'g2.image-reconciled', 'g2.environment-removed', 'g2.finalized', 'g2.failed'] as const;
type Event = { kind: string; payload: string | null };
function payload(event: Event): Record<string, unknown> {
  try { const value: unknown = JSON.parse(event.payload ?? '{}'); return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
  catch { return {}; }
}
function str(value: unknown): string { return typeof value === 'string' ? value : ''; }
function arr(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
const order: FindingClass[] = ['confirmed-defect', 'suspected-unconfirmed', 'rejected-unsupported', 'held', 'nondeterministic', 'infrastructure', 'invalid'];

export function readG2Report(store: LedgerStore, missionId: string): G2Report {
  const mission = store.getMission(missionId);
  if (!mission) throw new Error('Mission missing.');
  const all = [...eventsOfKinds(store, missionId, kinds)];
  const by = (kind: string) => all.filter(event => event.kind === kind).map(payload);
  const configured = by('g2.configured')[0] ?? {};
  const approval = configured.approval as Record<string, unknown> | undefined;
  const environment = by('g2.environment')[0] ?? {};
  const proposalEvents = by('g2.experiment');
  const classificationEvents = by('g2.experiment-classified');
  const findingEvents = by('g2.finding');
  const experiments = proposalEvents.map(proposal => {
    const classification = classificationEvents.find(item => item.experimentId === proposal.id) ?? {};
    const finding = findingEvents.find(item => item.experimentId === proposal.id) ?? {};
    const expected = proposal.expected as Record<string, unknown> | undefined;
    return {
      id: str(proposal.id), hypothesis: str(proposal.hypothesis), expected: str(expected?.behaviour), citations: arr(expected?.evidence),
      status: str(classification.status), reason: str(finding.reason ?? classification.reason),
      classification: (finding.classification ?? 'infrastructure') as FindingClass, judgeDecision: finding.verdict ?? null,
      failing: arr(classification.failing).map(str),
    };
  });
  experiments.sort((a, b) => a.id.localeCompare(b.id));
  const counts = Object.fromEntries(order.map(kind => [kind, experiments.filter(item => item.classification === kind).length])) as Record<FindingClass, number>;
  const proposed = by('g2.experiments-proposed')[0] ?? {};
  const rejectedList = arr(proposed.rejected).filter(value => value && typeof value === 'object') as Record<string, unknown>[];
  const rejectedProposals = by('g2.experiment-rejected').map(item => { const index = Number(item.index); let id = typeof item.id === 'string' ? item.id : null; if (id === null) { try { const proposal = JSON.parse(str(item.proposal)) as Record<string, unknown>; id = typeof proposal.id === 'string' ? proposal.id : null; } catch { /* use batch record */ } } if (id === null) { const match = rejectedList.find(value => value.index === index); if (typeof match?.id === 'string') id = match.id; } return { index, id, problems: arr(item.problems).map(str) }; });
  const rejectedSeen = new Set(rejectedProposals.map(item => item.index));
  for (const value of arr(proposed.rejected)) if (value && typeof value === 'object') { const r=value as Record<string,unknown>; if(Number.isInteger(r.index)&&!rejectedSeen.has(Number(r.index))) rejectedProposals.push({index:Number(r.index),id:typeof r.id==='string'?r.id:null,problems:arr(r.problems).map(str)}); }
  const finalReason = str(by('g2.finalized')[0]?.reason) || null;
  const approvedBy = str(approval?.approvedBy);
  const attempts = store.listInferenceAttempts(missionId);
  return {
    missionId, state: mission.state,
    profile: { id: str((configured.profile as Record<string, unknown> | undefined)?.id), commit: mission.baselineSha, sha: str(configured.profileSha256) },
    approval: { approvedBy, basis: str(approval?.basis) }, environment,
    resourceUsage: { containersReserved: all.filter(event => event.kind === 'g2.container-reserved').length, dockerMs: all.filter(event => event.kind === 'g2.container-finished').reduce((sum, event) => sum + Number(payload(event).dockerMs ?? 0), 0), inferenceAttempts: attempts.length },
    investigator: { sessionId: typeof proposed.sessionId === 'string' ? proposed.sessionId : null, accepted: arr(proposed.accepted).map(str), rejected: arr(proposed.rejected) },
    experiments, counts, rejectedProposals, finalReason,
    disclosures: ['AI-generated experiments are not authoritative; only a Judge-confirmed classification with verified evidence is a confirmed defect.', 'No defect was planted.', ...(approvedBy.startsWith('operator:') ? [] : ["Profile approval was recorded on the operator's instruction and is not operator-signed."])],
  };
}

export function renderG2Markdown(report: G2Report): string {
  const rank = new Map(order.map((kind, index) => [kind, index]));
  const experiments = [...report.experiments].sort((a, b) => (rank.get(a.classification) ?? 99) - (rank.get(b.classification) ?? 99) || a.id.localeCompare(b.id));
  const citationText = (citation: unknown): string => {
    if (!citation || typeof citation !== 'object') return String(citation);
    const item = citation as Record<string, unknown>;
    return `${str(item.path)}:${String(item.startLine ?? '')}-${String(item.endLine ?? '')}`;
  };
  const findings = experiments.length ? experiments.map(item => {
    const decision = item.judgeDecision && typeof item.judgeDecision === 'object' ? str((item.judgeDecision as Record<string, unknown>).decision) : 'none';
    return `### ${item.id}\n\n- Classification: ${item.classification}\n- Reason: ${item.reason}\n- Hypothesis: ${item.hypothesis}\n- Expected behaviour: ${item.expected}\n- Citations: ${item.citations.map(citationText).join(', ') || 'none'}\n- Failing tests: ${item.failing.join(', ') || 'none'}\n- Judge decision: ${decision}`;
  }).join('\n\n') : 'No findings.';
  const rejected = report.rejectedProposals.length ? report.rejectedProposals.map(item => `- Index ${item.index} (${item.id ?? 'unknown'}): ${item.problems.join(', ') || 'unknown'}`).join('\n') : 'None.';
  return `# G2 investigation ${report.missionId}\n\nState: ${report.state} (reason: ${report.finalReason ?? 'none'})\n\nProfile: ${report.profile.id} / commit ${report.profile.commit} (sha ${report.profile.sha})\n\nApproval: ${report.approval.approvedBy} — ${report.approval.basis}\n\nResource usage: ${report.resourceUsage.containersReserved} containers reserved; ${report.resourceUsage.dockerMs} ms Docker; ${report.resourceUsage.inferenceAttempts} inference attempts\n\n## Rejected proposals\n\n${rejected}\n\n## Findings\n\n${findings}\n\n## Disclosures\n\n${report.disclosures.map(line => `- ${line}`).join('\n')}\n`;
}
