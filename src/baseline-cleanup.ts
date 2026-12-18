type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Run mandatory cleanup before resolving the operation, without masking either failure. */
export async function withBaselineCleanup<T>(run: () => Promise<T>, cleanup: () => void | Promise<void>,
  message: string): Promise<T> {
  let operation: Outcome<T>;
  try {
    operation = { ok: true, value: await run() };
  } catch (error) {
    operation = { ok: false, error };
  }

  let cleanupFailure: { error: unknown } | undefined;
  try {
    await cleanup();
  } catch (error) {
    cleanupFailure = { error };
  }

  if (!operation.ok) {
    if (cleanupFailure) throw new AggregateError([operation.error, cleanupFailure.error], message);
    throw operation.error;
  }
  if (cleanupFailure) throw cleanupFailure.error;
  return operation.value;
}
