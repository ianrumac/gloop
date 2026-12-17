/**
 * Abort primitives shared by the interpreter and the retry helper.
 * Split out of `core.ts` so `retry.ts` can import them without pulling
 * the whole interpreter in (and without an import cycle).
 */

export class AbortError extends Error {
  constructor() { super("Interrupted by user"); this.name = "AbortError"; }
}

/**
 * Race a promise against an AbortSignal.  Rejects with AbortError if signal
 * fires.  The abort listener is removed as soon as the promise settles, so a
 * long-lived signal raced many times (once per stream chunk) does not
 * accumulate listeners.
 */
export function raceAbort<T>(signal: AbortSignal | undefined, promise: Promise<T>): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new AbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new AbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}
