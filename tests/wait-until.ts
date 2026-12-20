/** Bounded, condition-based synchronization for tests that coordinate with another process.
 * Resolves as soon as `ready()` holds. Rejects as soon as `failed()` reports a reason (for example: the child exited
 * before reaching the expected point), or when `timeoutMs` elapses. Never resolves on time alone. */
export async function waitUntil(ready: () => boolean, o: { readonly timeoutMs: number; readonly intervalMs?: number;
  readonly failed?: () => string | null; readonly what: string; readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void> }): Promise<void> {
  const now = o.now ?? (() => performance.now());
  const sleep = o.sleep ?? (ms => new Promise<void>(done => setTimeout(done, ms)));
  const deadline = now() + o.timeoutMs;
  for (;;) {
    if (ready()) return;
    const reason = o.failed?.() ?? null;
    if (reason !== null) throw new Error(`${o.what}: ${reason}`);
    if (now() >= deadline) throw new Error(`${o.what}: not reached within ${o.timeoutMs} ms`);
    await sleep(o.intervalMs ?? 25);
  }
}
