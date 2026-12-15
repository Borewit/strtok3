import { AbortError } from './stream/Errors.js';

/** Reject an already-cancelled operation before acquiring tokenizer resources. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new AbortError();
  }
}

/**
 * Follow the abort signal while closing waits for pending reads, after the tokenizer has detached its signal.
 * A pending read may settle only once it is aborted.
 * @param aborted - Whether the tokenizer is aborted already, which an aborted signal must not repeat
 * @returns Function to stop following the signal
 */
export function followAbort(signal: AbortSignal | undefined, aborted: boolean, abort: () => Promise<void>): () => void {
  const onAbort = (): void => {
    void abort().catch(() => {
      // Signal events cannot propagate cancellation errors; an explicit abort() still rejects.
    });
  };
  if (signal?.aborted && !aborted) {
    onAbort();
  }
  signal?.addEventListener('abort', onAbort, { once: true });
  return () => signal?.removeEventListener('abort', onAbort);
}
