import { AbortableRandomAccessTokenizer } from './AbortableRandomAccessTokenizer.js';
import { followAbort } from './AbortSignal.js';
import { isRandomAccessTokenizer } from './isRandomAccessTokenizer.js';
import type {
  INormalizedReadChunkOptions,
  IRandomAccessFileInfo,
  IRandomAccessTokenizer,
  ITokenizerOptions
} from './types.js';
import { checkBytesRead } from './validate.js';

const defaultWindowSize = 16 * 1024;
const defaultMaxWindows = 4;

export interface IReadAheadOptions extends Omit<ITokenizerOptions, 'fileInfo'> {
  /**
   * Bytes read from the source when a small read is not in a window. Defaults to 16 KiB, capped by `maxBufferSize`.
   * A read of at least the current window size, which can grow up to `maxWindowSize`, goes straight to the source.
   */
  windowSize?: number;

  /**
   * Upper bound of the window size while reading sequentially, capped by `maxBufferSize`.
   * Each window which continues where data was read before is twice as large, up to this size;
   * a read elsewhere starts with `windowSize` again. Useful for a source with a high latency.
   * Defaults to `windowSize`: the windows do not grow.
   */
  maxWindowSize?: number;

  /**
   * Number of windows kept, including prefetched ranges; the least recently used is dropped first. Defaults to 4.
   */
  maxWindows?: number;
}

interface IWindow {
  position: number;
  bytes: Uint8Array;
  /** Window size a sequential read grows from; not the length of the bytes, as these may be prefetched or end at EOF */
  size: number;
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
  for (const name of ['windowSize', 'maxWindowSize', 'maxWindows'] as const) {
    const value = options?.[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new RangeError(`${name} must be a positive safe integer`);
    }
  }
  if (options?.maxWindowSize !== undefined && options.maxWindowSize < (options.windowSize ?? defaultWindowSize)) {
    throw new RangeError('maxWindowSize must not be less than windowSize');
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
  private readonly maxWindowSize: number;
  private readonly maxWindows: number;
  // Least recently used first
  private readonly windows: IWindow[] = [];
  // End of the last read which went straight to the source, and the window size to grow from when reading on from there
  private directRead?: { end: number; size: number };
  private readonly pending = new Set<IPendingRead>();
  private closing = false;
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
    this.maxWindowSize = Math.min(options?.maxWindowSize ?? this.windowSize, this.maxBufferSize);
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
    if (count <= 0 || this.closing || this.aborted) {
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
        bytesRead => this.addWindow(position, bytes.subarray(0, bytesRead), this.windowSize),
        () => {
          // Nothing waits for this read itself: a read of the same bytes reports the failure.
        }
      )
      .finally(() => this.pending.delete(read));
    this.pending.add(read);
  }

  protected async readAt(target: Uint8Array, options: INormalizedReadChunkOptions): Promise<number> {
    const { position, length } = options;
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
    const windowSize = this.getWindowSize(position);
    let bytesRead: number;
    if (length >= windowSize || length > available) {
      // Large reads go straight into the target. The source establishes the physical EOF.
      bytesRead = await this.source.peekBuffer(target, { length, position, mayBeLess: true });
      this.directRead = { end: position + bytesRead, size: windowSize };
    } else {
      const bytes = new Uint8Array(Math.min(windowSize, available));
      const count = await this.source.peekBuffer(bytes, { position, mayBeLess: true });
      this.addWindow(position, bytes.subarray(0, count), windowSize);
      bytesRead = Math.min(count, length);
      target.set(bytes.subarray(0, bytesRead));
    }
    this.assertNotAborted();
    return checkBytesRead(bytesRead, options);
  }

  /** Explicit cancellation propagates to the borrowed source and affects its other users. */
  public async abort(): Promise<void> {
    // Reach the source at once, also from an abort signal and while close() waits for a prefetch.
    // The cleanup of close() itself does not abort the source.
    const sourceAborted = this.cleanedUp ? undefined : this.source.abort();
    await super.abort();
    await sourceAborted;
  }

  /** Release the windows once the pending prefetches are done. Never close the borrowed source. */
  protected async closeOnce(): Promise<void> {
    this.closing = true;
    // The caller may close the source from onClose: not under a read which is still in progress
    const unfollow = followAbort(this.signal, this.aborted, () => this.abort());
    await Promise.allSettled([...this.pending].map(read => read.done));
    // From here up to `cleanedUp` without interruption: a later abort() must leave the source alone
    unfollow();
    this.windows.length = 0;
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

  /**
   * Get the size of the window to read at a position which is not in a window:
   * twice the previous size if it continues, or runs across the end of, data read before
   */
  private getWindowSize(position: number): number {
    const previous =
      this.windows.find(window => position > window.position && position <= window.position + window.bytes.length) ??
      (this.directRead?.end === position ? this.directRead : undefined);
    return previous ? Math.min(2 * previous.size, this.maxWindowSize) : this.windowSize;
  }

  private findPending(position: number, length: number): IPendingRead | undefined {
    for (const read of this.pending) {
      if (position >= read.position && position + length <= read.position + read.length) {
        return read;
      }
    }
    return undefined;
  }

  private addWindow(position: number, bytes: Uint8Array, size: number): void {
    if (bytes.length === 0 || this.closing) {
      return;
    }
    if (this.windows.length >= this.maxWindows) {
      this.windows.shift();
    }
    this.windows.push({ position, bytes, size });
  }
}
