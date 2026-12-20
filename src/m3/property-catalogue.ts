/**
 * Exploration property catalogue (P0-B): the exact definitions an operator approval binds to.
 *
 * Specification data only. Each definition states its preconditions and the observations the fixed black-box
 * runner must report when they hold, with the public documentation, tests and source lines that support it at the
 * pinned baseline. An approval names a definition by its digest, so any change to a definition (including its
 * wording) invalidates the approval. `authority` records the operator decision of 2026-12-19:
 * - 'authoritative-candidate': approved in principle; authoritative only once an approval record binds its digest.
 * - 'exploratory': may produce investigation evidence but can never confirm a defect or authorize a repair.
 * - 'unapproved-draft': not approved; presented for a later decision.
 * `executable: false` means the current runner cannot exercise the property faithfully; `blockedBy` says why.
 */

export const PROPERTY_BASELINE_SHA = 'a4f4d815ea3cc7715e73e15a26852c22a179794e';
export const PROPERTY_RUNNER_VERSION = 'docker-p0-v1';
const README = 'README.md@a4f4d815 (sha256 2904fec8...)';
const TESTS = 'tests/test_core.py@a4f4d815 (sha256 5767581b...)';
const CORE = 'transitions/core.py@a4f4d815';

export type PropertyKind = 'invariant-instance' | 'new-invariant' | 'metamorphic';
export type PropertyAuthority = 'authoritative-candidate' | 'exploratory' | 'unapproved-draft';

export interface PropertyDefinition {
  readonly id: string;
  readonly kind: PropertyKind;
  /** The approved invariant this property instantiates, or, for a new invariant, the id under which its approved definition becomes the oracle; null for a metamorphic relation. */
  readonly oracleInvariantId: string | null;
  readonly authority: PropertyAuthority;
  readonly executable: boolean;
  readonly blockedBy: string | null;
  readonly statement: string;
  /** In addition to UNIVERSAL_PRECONDITIONS. */
  readonly preconditions: readonly string[];
  /** Observations of the target operation (or, for a relation, of the compared executions). For an instance of an
   * approved invariant these are exactly what that invariant states, nothing more. */
  readonly expected: readonly string[];
  readonly support: readonly string[];
}

/** Hold for every property: they pin the configuration under which the definitions are valid. */
export const UNIVERSAL_PRECONDITIONS: readonly string[] = Object.freeze([
  `Experiment runs on the fixed runner ${PROPERTY_RUNNER_VERSION} against baseline ${PROPERTY_BASELINE_SHA}.`,
  'Machine options are the runner defaults: auto_transitions on, send_event False, no prepare_event, finalize_event, ' +
    'on_exception, before_state_change or after_state_change callbacks, ignore_invalid_triggers unset at machine and state level.',
  'Guards are absent, allow or deny; toggle_once is not used. Callbacks are absent or record unless the property names another.',
  'No trigger name starts with to_, is_ or may_, and none is trigger, may_trigger or state (no collision with auto transitions or model attributes).',
  'Before the target operation, only trigger operations on the target model occur, plus get_state or read_trace on any model; ' +
    'no add_model or remove_model, and no operation carries enqueueTrigger (no nested triggers).',
  'Each prefix trigger has exactly one transition from the model state at that point, with guard absent or allow, callback absent ' +
    'or record and a non-null destination; the state before the target is derived by applying those transitions in order.',
  'The target operation is a trigger on the target model without enqueueTrigger. S is the state before it; rules(T,S) are the ' +
    'transitions for its trigger T from S in declaration order.',
]);

const definition = (value: PropertyDefinition): PropertyDefinition =>
  Object.freeze({ ...value, preconditions: Object.freeze([...value.preconditions]), expected: Object.freeze([...value.expected]),
    support: Object.freeze([...value.support]) });

const simpleRule = 'guard absent or allow; callback absent or record';

export const PROPERTY_CATALOGUE: readonly PropertyDefinition[] = Object.freeze([
  definition({
    id: 'P-I1-unconditional-enters-dest', kind: 'invariant-instance', oracleInvariantId: 'inv-unconditional-trigger-enters-dest',
    authority: 'authoritative-candidate', executable: true, blockedBy: null,
    statement: 'An unqueued trigger with exactly one passing, non-raising transition to another state returns True and enters it.',
    preconditions: ['queued is false', `exactly one rule in rules(T,S); its dest D is non-null and differs from S; ${simpleRule}`],
    expected: ['returned is true', 'state is D'],
    support: [`${README} L520-543`, `${TESTS} L101`, `${CORE} Transition.execute L258-282, Event._process L438-445`],
  }),
  definition({
    id: 'P-I2-false-condition-halts', kind: 'invariant-instance', oracleInvariantId: 'inv-false-condition-halts-unqueued',
    authority: 'authoritative-candidate', executable: true, blockedBy: null,
    statement: 'An unqueued trigger whose every transition from the current state has a failing condition returns False and keeps the state.',
    preconditions: ['queued is false', 'rules(T,S) is non-empty; every rule has guard deny and callback absent or record'],
    expected: ['returned is false', 'state is S'],
    support: [`${README} L741-750, L763-777`, `${TESTS} L160`, `${CORE} Transition._eval_conditions L250-256, Event._process L438-445`],
  }),
  definition({
    id: 'P-I3-queued-returns-true', kind: 'invariant-instance', oracleInvariantId: 'inv-queued-trigger-returns-true',
    authority: 'authoritative-candidate', executable: true, blockedBy: null,
    statement: 'A queued trigger that is valid from the current state returns True even when every condition fails; the state is kept.',
    preconditions: ['queued is true', 'rules(T,S) is non-empty; every rule has guard deny and callback absent or record',
      'no event is pending (no enqueueTrigger anywhere in the experiment)'],
    expected: ['returned is true', 'state is S'],
    support: [`${README} L741-750`, `${TESTS} L596`, `${CORE} Machine._process L1236-1260 (queued branch returns True)`],
  }),
  definition({
    id: 'P-I4-internal-keeps-state', kind: 'invariant-instance', oracleInvariantId: 'inv-internal-transition-keeps-state',
    authority: 'authoritative-candidate', executable: true, blockedBy: null,
    statement: 'An unqueued internal transition (dest None) keeps the state and runs its before and after callbacks.',
    preconditions: ['queued is false', `exactly one rule in rules(T,S); its dest is null; ${simpleRule}`],
    expected: ['state is S', 'trace includes before:T', 'trace includes after:T'],
    support: [`${README} L638-646`, `${TESTS} L1161`, `${CORE} Transition.execute L276-277 (no state change when dest is None)`],
  }),
  definition({
    id: 'P-I5-reflexive-same-state', kind: 'invariant-instance', oracleInvariantId: 'inv-reflexive-transition-same-state',
    authority: 'authoritative-candidate', executable: true, blockedBy: null,
    statement: 'An unqueued reflexive transition (dest equal to source) ends in the same state and runs its after callback.',
    preconditions: ['queued is false', `exactly one rule in rules(T,S); its dest is S; ${simpleRule}`],
    expected: ['state is S', 'trace includes after:T'],
    support: [`${README} L626-636`, `${TESTS} L1145`, `${CORE} Transition._change_state L284-291`],
  }),
  definition({
    id: 'P-I6-after-runs-on-success', kind: 'invariant-instance', oracleInvariantId: 'inv-after-callback-runs-on-success',
    authority: 'authoritative-candidate', executable: true, blockedBy: null,
    statement: 'A successful unqueued transition to another state runs its after callback during the trigger call.',
    preconditions: ['queued is false', `exactly one rule in rules(T,S); its dest D is non-null and differs from S; ${simpleRule}`],
    expected: ['state is D', 'trace includes after:T'],
    support: [`${README} L817-836, L993-1015`, `${TESTS} L236`, `${CORE} Transition.execute L279-280`],
  }),
  definition({
    id: 'P-I7-before-exception-halts', kind: 'invariant-instance', oracleInvariantId: 'inv-before-exception-halts-transition',
    authority: 'authoritative-candidate', executable: true, blockedBy: null,
    statement: 'Without on_exception, an exception raised by a before callback halts the transition: the state is kept and the error reaches the caller.',
    preconditions: ['queued is false', 'exactly one rule in rules(T,S); its dest is non-null; guard absent or allow; callback throw_before_change'],
    expected: ['state is S', 'exceptionCategory is controlled_before_change'],
    support: [`${README} L1017`, `${CORE} Transition.execute L273-277 (before runs ahead of _change_state), Event._trigger L408-436 (re-raise)`],
  }),
  definition({
    id: 'P-I8-after-exception-keeps-change', kind: 'invariant-instance', oracleInvariantId: 'inv-after-exception-keeps-state-change',
    authority: 'authoritative-candidate', executable: true, blockedBy: null,
    statement: 'Without on_exception, an exception raised by an after callback leaves the state change in place (no rollback).',
    preconditions: ['queued is false',
      'exactly one rule in rules(T,S); its dest D is non-null and differs from S; guard absent or allow; callback throw_after_change'],
    expected: ['state is D', 'exceptionCategory is controlled_after_change'],
    support: [`${README} L1017`, `${TESTS} L1238`, `${CORE} Transition.execute L276-280 (state changed before after callbacks)`],
  }),
  definition({
    id: 'P-N1-first-match-wins', kind: 'new-invariant', oracleInvariantId: 'inv-first-match-wins',
    authority: 'authoritative-candidate', executable: true, blockedBy: null,
    statement: 'When several transitions for an unqueued trigger leave the current state, only the first whose condition passes executes.',
    preconditions: ['queued is false', 'rules(T,S) has two or more rules; the first has guard absent or allow and callback absent or record; later rules may have any guard, callback or destination'],
    expected: ['returned is true', "state is D1, the first rule's destination (S for a reflexive or internal first rule)", 'trace is exactly the prefix trace followed by before:T and after:T'],
    support: [`${README} L605-614`, `${CORE} Event._process L438-445 (break after the first successful execute)`],
  }),
  definition({
    id: 'P-N2-failed-condition-falls-through', kind: 'new-invariant', oracleInvariantId: 'inv-failed-condition-falls-through',
    authority: 'authoritative-candidate', executable: true, blockedBy: null,
    statement: 'When the first transitions for an unqueued trigger have failing conditions, the first later transition whose condition passes executes.',
    preconditions: ['queued is false', 'rules(T,S) starts with one or more rules with guard deny, followed by a rule with ' +
      `${simpleRule} and dest Dp; deny-guarded rules have callback absent or record; later rules may have any guard, callback or destination`],
    expected: ['returned is true', 'state is Dp (S for a reflexive or internal Dp rule)', 'trace is exactly the prefix trace followed by before:T and after:T'],
    support: [`${TESTS} L199 test_multiple_add_transitions_from_state`, `${CORE} Transition.execute L271-272, Event._process L438-445`],
  }),
  definition({
    id: 'P-N8-condition-reevaluated-per-call', kind: 'new-invariant', oracleInvariantId: 'inv-condition-reevaluated-per-call',
    authority: 'authoritative-candidate', executable: true, blockedBy: null,
    statement: 'A transition condition is evaluated on every call of its trigger: when it passes on one call and fails on the next ' +
      'call from the same state, the first call executes the transition and the second does not.',
    preconditions: ['queued is false', 'exactly one rule for (T,S) (no fallback transition); its guard is toggle_once, its callback ' +
      'absent or record and its destination S or internal', 'the target operation is the second of two consecutive calls of T on the ' +
      'target model; the first call is the only earlier evaluation of the toggle key (model, T, S)', 'no other rule uses toggle_once; ' +
      'this replaces the universal toggle_once exclusion for this rule only'],
    expected: ['returned is false', 'state is S', 'trace is exactly the prefix trace, which ends with the first call\'s before:T and ' +
      'after:T; the second call adds nothing'],
    support: [`${CORE} Transition.execute L268-272 (_eval_conditions at L271 runs on every execute)`,
      `${README} L763-790 (a transition executes only if its conditions pass; re-evaluation per call is source-supported)`],
  }),
  definition({
    id: 'M3-model-isolation-shared-machine', kind: 'metamorphic', oracleInvariantId: null,
    authority: 'authoritative-candidate', executable: false,
    blockedBy: 'runner R5: the current runner builds a separate Machine per model, so isolation would be true by construction',
    statement: 'On one unqueued Machine holding several models, interleaving operations on model B does not change any observation of model A.',
    preconditions: ['one Machine constructed with all models (runner R5)', 'queued is false (the queued event queue is machine-wide)',
      'no callback, guard state or other mutable state is shared between models (toggle_once excluded; runner callbacks write per-model traces)',
      'no enqueueTrigger, add_model or remove_model in either execution', 'B operations only trigger, get_state or read_trace on B'],
    expected: ['for every operation on A, state, returned, exceptionCategory and trace are identical with and without the B operations'],
    support: [`${TESTS} L819 test_multiple_models`, `${README} L1124-1128`, `${README} L2096-2106 (queued=True queue is machine-wide; excluded)`],
  }),
  definition({
    id: 'M4-added-model-initial-state', kind: 'metamorphic', oracleInvariantId: null,
    authority: 'authoritative-candidate', executable: false,
    blockedBy: 'runner R5: the current runner builds a new Machine for an added model instead of calling Machine.add_model',
    statement: 'A model added to an existing Machine with add_model starts in the initial state given to add_model, or the machine initial ' +
      'state when none is given, whatever other models did before; its trace starts empty.',
    preconditions: ['Machine.add_model on the shared Machine (runner R5)', 'model id not currently registered',
      'explicit initial, when given, is a declared state (requires the add_model operation to carry it)', 'queued is false'],
    expected: ['state of the added model is the explicit initial, else the machine initial state', 'trace of the added model is empty'],
    support: [`${README} L1126, L1137-1145 (add_model(lump2, initial='liquid'))`, `${TESTS} L842, L852`, `${CORE} Machine.add_model L615-637`],
  }),
  definition({
    id: 'M1-renaming-invariance', kind: 'metamorphic', oracleInvariantId: null,
    authority: 'exploratory', executable: false, blockedBy: 'metamorphic comparator (R2) not yet built',
    statement: 'A consistent bijective renaming of states, triggers and models, using only neutral generated names, yields observations equal under the renaming.',
    preconditions: ['names exclude Python keywords, Machine and model attribute names and to_/is_/may_ prefixes'],
    expected: ['observations equal under the renaming'],
    support: [`inferred from ${README} L206-283; no document makes this authoritative`],
  }),
  definition({
    id: 'M2-unused-extension-invariance', kind: 'metamorphic', oracleInvariantId: null,
    authority: 'exploratory', executable: false, blockedBy: 'metamorphic comparator (R2) not yet built',
    statement: 'Adding states and transitions whose triggers are never invoked and absent from the base experiment leaves every base observation unchanged.',
    preconditions: ['added trigger names are new and never invoked; added states are never entered by the base operations'],
    expected: ['observations of the base operations unchanged'],
    support: [`inferred from ${README} L484-543`],
  }),
  definition({
    id: 'P-N3-invalid-trigger-raises', kind: 'new-invariant', oracleInvariantId: null,
    authority: 'unapproved-draft', executable: false, blockedBy: 'runner R3 (MachineError category) and operator approval',
    statement: 'Calling a trigger that the Machine defines but that has no transition from the current state raises MachineError and keeps the ' +
      'state, unless ignore_invalid_triggers is set for that state or the machine. An undefined trigger name is a different case (AttributeError).',
    preconditions: ['queued is false', 'T is defined on the Machine (at least one transition for T exists) and rules(T,S) is empty',
      'ignore_invalid_triggers unset at machine and state level'],
    expected: ['state is S', 'exceptionCategory is invalid_trigger (runner R3)'],
    support: [`${README} L545-560`, `${TESTS} L436 test_ignore_invalid_triggers`, `${CORE} Event._is_valid_source L447-457`,
      `${CORE} Machine._get_trigger L931-950 (undefined name: AttributeError, distinct)`],
  }),
  definition({
    id: 'P-N4-unqueued-nested-trigger-immediate', kind: 'new-invariant', oracleInvariantId: 'inv-unqueued-nested-trigger-immediate',
    authority: 'authoritative-candidate', executable: true, blockedBy: null,
    statement: 'In an unqueued machine, a trigger called from inside a transition\'s after callback is processed immediately, before the outer trigger call returns.',
    preconditions: ['queued is false', 'the target operation carries enqueueTrigger T2; this replaces the universal no-nested-trigger clause for the target operation only',
      'the outer rule is the only rule for (T,S); its guard is absent or allow, its callback absent or record and its destination D (S for a reflexive or internal rule)',
      'rules(T2,D) is not empty; its first rule has guard absent or allow, callback absent or record and destination D2 (D for a reflexive or internal rule)'],
    expected: ['returned is true', 'state is D2', 'trace is exactly the prefix trace followed by before:T, after:T, before:T2 and after:T2'],
    support: [`${README} L690-722 (events within callbacks are processed instantly in an unqueued machine)`, `${CORE} Machine._process L1239-1242 (unqueued: return trigger() immediately)`],
  }),
  definition({
    id: 'P-N6-queued-exception-discards-queue', kind: 'new-invariant', oracleInvariantId: null,
    authority: 'exploratory', executable: true, blockedBy: null,
    statement: 'In a queued machine, if the executing transition raises, the pending queued events are discarded and the exception propagates.',
    preconditions: ['queued is true', 'the target operation carries enqueueTrigger T2; this replaces the universal no-nested-trigger clause for the target operation only',
      'the outer rule is the only rule for (T,S); its guard is absent or allow, its callback throw_after_change and its destination D (S for a reflexive or internal rule)',
      'T2 is a trigger defined by some transition'],
    expected: ['returned is false', 'state is D', 'exceptionCategory is controlled_after_change', 'trace is exactly the prefix trace followed by before:T and after:T (no before:T2)'],
    support: [`${CORE} Machine._process L1256-1258 (if a transition raises an exception, clear queue and delegate exception handling); source support only, the README does not state it`],
  }),
]);
