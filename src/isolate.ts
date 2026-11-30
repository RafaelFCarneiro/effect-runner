const ignoreFailure = (): void => {};

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as { then?: unknown } | null | undefined)?.then === 'function';

/**
 * Runs `work` so it never fails or delays its caller: a throw or rejection goes to `onFailure`, and a failing
 * `onFailure` is dropped.
 */
export const runIsolated = (work: () => unknown, onFailure: (cause: unknown) => unknown = ignoreFailure): void => {
  const report = (cause: unknown): void => {
    try {
      const reported = onFailure(cause);
      if (isThenable(reported)) Promise.resolve(reported).then(undefined, ignoreFailure);
    } catch {
      // Nowhere left to report to.
    }
  };
  try {
    const result = work();
    if (isThenable(result)) Promise.resolve(result).then(undefined, report);
  } catch (cause) {
    report(cause);
  }
};
