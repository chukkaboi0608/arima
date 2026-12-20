import { createHash } from 'node:crypto';
import type {
  ExceptionCategory,
  ExperimentResult,
  ExperimentSpec,
  NormalizedOperationObservation,
  TransitionRule,
} from './contracts.js';

export type SimulatedFault =
  | 'wrong-destination'
  | 'guard-inversion'
  | 'skip-queue-clear'
  | 'rollback-after-change'
  | 'infra-error'
  | 'flaky-once';

export interface SimulatedRunnerOptions {
  readonly targetSha: string;
  readonly seed: number;
  readonly timeoutMs?: number;
  readonly runIndex?: number;
  readonly fault?: SimulatedFault;
}

interface ModelRuntime {
  state: string;
  trace: string[];
  queue: string[];
}

/** Deterministic simulated P0 PyTransitions reference executor for contract & adjudication tests.
 * Always emits origin: 'simulated' and normalized observations with zero paths or stack traces. */
export function runSimulatedBlackBoxExperiment(
  spec: ExperimentSpec,
  options: SimulatedRunnerOptions,
): ExperimentResult {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const runId = createHash('sha256')
    .update(JSON.stringify(['sim-m3-v1', options.targetSha, options.seed, options.runIndex ?? 0, spec]))
    .digest('hex');

  if (options.fault === 'infra-error') {
    return Object.freeze({
      id: runId,
      origin: 'simulated',
      targetSha: options.targetSha,
      runnerVersion: 'simulated-p0-1',
      imageDigest: 'sha256:' + '0'.repeat(64),
      seed: options.seed,
      timeoutMs,
      status: 'infra_error',
      observations: Object.freeze([]),
      exitCode: 70,
      artifactIds: Object.freeze([`exp:${runId}`]),
    });
  }

  const models = new Map<string, ModelRuntime>();
  for (const modelId of spec.modelIds) {
    models.set(modelId, { state: spec.initialState, trace: [], queue: [] });
  }
  const toggleUsed = new Set<string>();
  const observations: NormalizedOperationObservation[] = [];

  const evalGuard = (rule: TransitionRule, modelKey: string): boolean => {
    let result = true;
    if (rule.guard === 'deny') result = false;
    else if (rule.guard === 'toggle_once') {
      const k = `${modelKey}:${rule.trigger}:${rule.source}`;
      result = !toggleUsed.has(k);
      toggleUsed.add(k);
    }
    return options.fault === 'guard-inversion' ? !result : result;
  };

  const executeSingleTrigger = (
    modelId: string,
    runtime: ModelRuntime,
    trigger: string,
    enqueueTrigger?: string,
    inQueue = false,
  ): { returned: boolean; exceptionCategory: ExceptionCategory; traceDelta: string[] } => {
    const traceDelta: string[] = [];
    // Like pytransitions (Event._process): candidate rules are tried in declaration order and the first whose guard passes
    // executes; a denied rule falls through to the next. Only when every candidate is denied does the call return false.
    const candidates = spec.transitions.filter(t => t.trigger === trigger && t.source === runtime.state);
    if (candidates.length === 0) {
      return { returned: false, exceptionCategory: 'none', traceDelta };
    }
    const rule = candidates.find(candidate => evalGuard(candidate, modelId));
    if (!rule) {
      traceDelta.push(`guard_blocked:${trigger}`);
      runtime.trace.push(...traceDelta);
      return { returned: false, exceptionCategory: 'none', traceDelta };
    }
    const previousState = runtime.state;
    const isInternal = rule.dest === null;
    traceDelta.push(`before:${trigger}`);
    if (rule.callback === 'throw_before_change') {
      traceDelta.push(`exception:before_change:${trigger}`);
      runtime.trace.push(...traceDelta);
      return { returned: false, exceptionCategory: 'controlled_before_change', traceDelta };
    }
    if (!isInternal) {
      traceDelta.push(`exit:${previousState}`);
      const nextState = options.fault === 'wrong-destination'
        ? spec.states.find(s => s !== rule.dest && s !== previousState) ?? rule.dest!
        : rule.dest!;
      if (options.fault === 'flaky-once' && (options.runIndex ?? 0) === 0) {
        runtime.state = previousState;
      } else {
        runtime.state = nextState;
      }
      traceDelta.push(`enter:${runtime.state}`);
    } else {
      traceDelta.push(`internal:${trigger}`);
    }
    if (enqueueTrigger && !inQueue) {
      // Like the production harness: the after callback records after:<T>, then calls the nested trigger. Unqueued, the
      // library runs it at once (Machine._process); queued, it is appended and, if the outer transition then raises, the
      // library clears the queue. Only operations carrying enqueueTrigger take this path.
      traceDelta.push(`after:${trigger}`);
      runtime.trace.push(...traceDelta);
      traceDelta.length = 0;
      if (spec.queued) {
        runtime.queue.push(enqueueTrigger);
        runtime.trace.push(`enqueue:${enqueueTrigger}`);
      } else {
        executeSingleTrigger(modelId, runtime, enqueueTrigger, undefined, true);
      }
      if (rule.callback === 'throw_after_change') {
        if (spec.queued) runtime.queue.length = 0;
        runtime.trace.push(`exception:after_change:${trigger}`);
        return { returned: false, exceptionCategory: 'controlled_after_change', traceDelta };
      }
      return { returned: true, exceptionCategory: 'none', traceDelta };
    }
    if (rule.callback === 'throw_after_change') {
      if (options.fault === 'rollback-after-change') {
        runtime.state = previousState;
      }
      traceDelta.push(`exception:after_change:${trigger}`);
      runtime.trace.push(...traceDelta);
      return { returned: false, exceptionCategory: 'controlled_after_change', traceDelta };
    }
    traceDelta.push(`after:${trigger}`);
    runtime.trace.push(...traceDelta);
    return { returned: true, exceptionCategory: 'none', traceDelta };
  };

  spec.operations.forEach((operation, index) => {
    const runtime = models.get(operation.model);
    if (operation.op === 'add_model') {
      if (!runtime) {
        models.set(operation.model, { state: spec.initialState, trace: [], queue: [] });
      }
      const created = models.get(operation.model)!;
      observations.push(Object.freeze({
        index,
        op: 'add_model',
        model: operation.model,
        returned: true,
        state: created.state,
        trace: Object.freeze([...created.trace]),
        exceptionCategory: 'none',
      }));
      return;
    }
    if (!runtime) {
      observations.push(Object.freeze({
        index,
        op: operation.op,
        model: operation.model,
        returned: false,
        state: null,
        trace: Object.freeze([]),
        exceptionCategory: 'invalid_operation',
      }));
      return;
    }
    if (operation.op === 'remove_model') {
      if (options.fault === 'skip-queue-clear') {
        // Leave stale queued items behind to exercise defect adjudication.
        runtime.trace.push('removed_without_queue_clear');
      } else {
        runtime.queue.length = 0;
        models.delete(operation.model);
      }
      observations.push(Object.freeze({
        index,
        op: 'remove_model',
        model: operation.model,
        returned: true,
        state: null,
        trace: Object.freeze([...runtime.trace]),
        exceptionCategory: 'none',
      }));
      return;
    }
    if (operation.op === 'get_state') {
      observations.push(Object.freeze({
        index,
        op: 'get_state',
        model: operation.model,
        returned: runtime.state,
        state: runtime.state,
        trace: Object.freeze([...runtime.trace]),
        exceptionCategory: 'none',
      }));
      return;
    }
    if (operation.op === 'read_trace') {
      observations.push(Object.freeze({
        index,
        op: 'read_trace',
        model: operation.model,
        returned: Object.freeze([...runtime.trace]),
        state: runtime.state,
        trace: Object.freeze([...runtime.trace]),
        exceptionCategory: 'none',
      }));
      return;
    }
    // trigger
    const first = executeSingleTrigger(operation.model, runtime, operation.trigger, operation.enqueueTrigger, false);
    let lastException: ExceptionCategory = first.exceptionCategory;
    if (spec.queued) {
      while (runtime.queue.length > 0 && models.has(operation.model)) {
        const nextTrigger = runtime.queue.shift()!;
        const queuedOutcome = executeSingleTrigger(operation.model, runtime, nextTrigger, undefined, true);
        if (queuedOutcome.exceptionCategory !== 'none') lastException = queuedOutcome.exceptionCategory;
      }
    }
    // Under queued semantics, a queued trigger returns true even if a guard later fails.
    // An exception raised by the outer transition propagates out of the call (the library clears the queue), so it never returns true.
    const returned = spec.queued && operation.enqueueTrigger && first.exceptionCategory === 'none' ? true : first.returned;
    observations.push(Object.freeze({
      index,
      op: 'trigger',
      model: operation.model,
      returned,
      state: runtime.state,
      trace: Object.freeze([...runtime.trace]),
      exceptionCategory: lastException,
    }));
  });

  return Object.freeze({
    id: runId,
    origin: 'simulated',
    targetSha: options.targetSha,
    runnerVersion: 'simulated-p0-1',
    imageDigest: 'sha256:' + '0'.repeat(64),
    seed: options.seed,
    timeoutMs,
    status: 'pass',
    observations: Object.freeze(observations),
    exitCode: 0,
    artifactIds: Object.freeze([`exp:${runId}`]),
  });
}

/** The reference simulator's trace is a superset of the production Docker runner's (it adds exit:, enter:, internal:,
 * guard_blocked: and enqueue: entries). Where simulated evidence stands in for production evidence, view it in the production
 * vocabulary (before:/after:) so exact-trace oracles compare like with like. */
export function productionTraceView<T extends { readonly observations: readonly { readonly trace: readonly string[] }[] }>(result: T): T {
  return { ...result, observations: result.observations.map(observation => ({ ...observation,
    trace: observation.trace.filter(entry => entry.startsWith('before:') || entry.startsWith('after:')) })) };
}
