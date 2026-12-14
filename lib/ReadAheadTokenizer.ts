import { AbortableRandomAccessTokenizer } from './AbortableRandomAccessTokenizer.js';
import { isRandomAccessTokenizer } from './isRandomAccessTokenizer.js';
import { EndOfStreamError } from './stream/index.js';
import type {
  INormalizedReadChunkOptions,
  IRandomAccessFileInfo,
  IRandomAccessTokenizer,
  ITokenizerOptions
} from './types.js';

const defaultWindowSize = 16 * 1024;
const defaultMaxWindows = 4;

export interface IReadAheadOptions extends Omit<ITokenizerOptions, 'fileInfo'> {
  /**
   * Bytes read from the source when a small read is not in a window. Defaults to 16 KiB, capped by `maxBufferSize`.
   * A read of this size or larger goes straight to the source.
   */
  windowSize?: number;

  /**
   * Number of windows kept, including prefetched ranges; the least recently used is dropped first. Defaults to 4.
   */
  maxWindows?: number;
}

interface IWindow {
  position: number;
  bytes: Uint8Array;
}

interface IPendingRead {
  position: number;
  length: number;
  done: Promise<void>;
}

function validateOptions(source: IRandomAccessTokenizer, options?: IReadAheadOptions): IReadAheadOptions | undefined {
  if (!isRandomAccessTokenizer(source)) {
    throw new TypeError('Read-ahead requires a random-access tokenizer');
  }
  for (const name of ['windowSize', 'maxWindows'] as const) {
    const value = options?.[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new RangeError(`${name} must be a positive safe integer`);
    }
  }
  return options;
}

/**
 * Serves small reads and peeks of a random-access tokenizer from a few windows read in one piece,
 * so that parsing many small tokens does not read from the source for each of them.
 * It has its own cursor and reads the source by position only.
 * The source is borrowed: `close()` leaves it open, `abort()` propagates to it.
 */
export class ReadAheadTokenizer extends AbortableRandomAccessTokenizer {
  public readonly fileInfo: IRandomAccessFileInfo;
  private readonly windowSize: number;
  private readonly maxWindows: number;
  // Least recently used first
  private readonly windows: IWindow[] = [];
  private readonly pending = new Set<IPendingRead>();
  private closing = false;
  // Set once the pending prefetches are done: from then on the source is left alone
  private released = false;
  private sourceAborted = false;
  // The base class forgets its signal when close() starts
  private readonly signal?: AbortSignal;

  /**
   * @param source - Tokenizer to read from, which the caller closes after this one;
   * `prefetch()` requires that it supports overlapping peeks at explicit positions
   * @param options - Window and tokenizer options
   */
  public constructor(
    private readonly source: IRandomAccessTokenizer,
    options?: IReadAheadOptions
  ) {
    // Validate before the base class attaches the abort signal
    super(validateOptions(source, options));
    this.fileInfo = source.fileInfo;
    this.signal = options?.abortSignal;
    this.windowSize = Math.min(options?.windowSize ?? defaultWindowSize, this.maxBufferSize);
    this.maxWindows = options?.maxWindows ?? defaultMaxWindows;
  }

  /**
   * Start reading a range ahead of the parser, without waiting for it.
   * Ranges requested together are read in parallel, such as the head and the tail of a file.
   * A read within the range waits for it; a failed prefetch is reported by the read of those bytes.
   * @param position - First byte of the range
   * @param length - Length of the range, at most `maxBufferSize`; the part beyond the size of the source is ignored
   */
  public prefetch(position: number, length: number): void {
    this.validateLength(position, 'position');
    this.validateLength(length, 'length');
    this.validateLength(position + length, 'end position');
    const count = Math.min(length, this.fileInfo.size - position);
    if (count <= 0 || this.closing || this.sourceAborted) {
      return;
    }
    this.validateBufferSize(count);
    if (this.findWindow(position, count) || this.findPending(position, count)) {
      return;
    }
    const bytes = new Uint8Array(count);
    const read: IPendingRead = { position, length: count, done: Promise.resolve() };
    read.done = this.source
      .peekBuffer(bytes, { position, mayBeLess: true })
      .then(
        bytesRead => this.addWindow(position, bytes.subarray(0, bytesRead)),
        () => {
          // Nothing waits for this read itself: a read of the same bytes reports the failure.
        }
      )
      .finally(() => this.pending.delete(read));
    this.pending.add(read);
  }

  protected async readAt(target: Uint8Array, options: INormalizedReadChunkOptions): Promise<number> {
    const { position, length, mayBeLess } = options;
    if (length === 0) {
      return 0;
    }
    await this.findPending(position, length)?.done;
    this.assertNotAborted();
    const window = this.findWindow(position, length);
    if (window) {
      const offset = position - window.position;
      target.set(window.bytes.subarray(offset, offset + length));
      return length;
    }

    const available = this.fileInfo.size - position;
    let bytesRead: number;
    if (length >= this.windowSize || length > available) {
      // Large reads go straight into the target. The source establishes the physical EOF.
      bytesRead = await this.source.peekBuffer(target, { length, position, mayBeLess: true });
    } else {
      const bytes = new Uint8Array(Math.min(this.windowSize, available));
      const count = await this.source.peekBuffer(bytes, { position, mayBeLess: true });
      this.addWindow(position, bytes.subarray(0, count));
      bytesRead = Math.min(count, length);
      target.set(bytes.subarray(0, bytesRead));
    }
    this.assertNotAborted();
    if (!mayBeLess && bytesRead < length) {
      throw new EndOfStreamError();
    }
    return bytesRead;
  }

  /** Explicit cancellation propagates to the borrowed source and affects its other users. */
  public async abort(): Promise<void> {
    // Reach the source at once, also from an abort signal and while close() waits for a prefetch.
    // The cleanup of close() itself does not abort the source.
    const sourceAborted = this.released ? undefined : this.source.abort();
    this.sourceAborted ||= !this.released;
    await super.abort();
    await sourceAborted;
  }

  /** Release the windows once the pending prefetches are done. Never close the borrowed source. */
  protected async closeOnce(): Promise<void> {
    this.closing = true;
    // close() detached the abort signal, while a pending prefetch may settle only once its source is aborted
    const onAbort = (): void => {
      void this.abort().catch(() => {
        // Signal events cannot propagate cancellation errors; an explicit abort() still rejects.
      });
    };
    if (this.signal?.aborted && !this.sourceAborted) {
      onAbort();
    }
    this.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // The caller may close the source from onClose: not under a read which is still in progress
      await Promise.all([...this.pending].map(read => read.done));
    } finally {
      this.signal?.removeEventListener('abort', onAbort);
    }
    this.windows.length = 0;
    this.released = true;
    await super.closeOnce();
  }

  private findWindow(position: number, length: number): IWindow | undefined {
    const index = this.windows.findIndex(
      window => position >= window.position && position + length <= window.position + window.bytes.length
    );
    if (index === -1) {
      return undefined;
    }
    const [window] = this.windows.splice(index, 1) as [IWindow];
    this.windows.push(window);
    return window;
  }

  private findPending(position: number, length: number): IPendingRead | undefined {
    for (const read of this.pending) {
      if (position >= read.position && position + length <= read.position + read.length) {
        return read;
      }
    }
    return undefined;
  }

  private addWindow(position: number, bytes: Uint8Array): void {
    if (bytes.length === 0 || this.closing) {
      return;
    }
    if (this.windows.length >= this.maxWindows) {
      this.windows.shift();
    }
    this.windows.push({ position, bytes });
  }
}
