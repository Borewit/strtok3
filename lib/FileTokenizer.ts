import { constants } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import { AbortableRandomAccessTokenizer } from './AbortableRandomAccessTokenizer.js';
import { throwIfAborted } from './AbortSignal.js';
import { getMaxBufferSize } from './BufferSizeError.js';
import { NotRegularFileError } from './NotRegularFileError.js';
import { EndOfStreamError } from './stream/index.js';
import type {
  INormalizedReadChunkOptions,
  IRandomAccessFileInfo,
  IReadChunkOptions,
  ITokenizerOptions
} from './types.js';

/** Options for creating a tokenizer from a file path. */
export interface IFromFileOptions extends ITokenizerOptions {
  /**
   * Open without blocking on FIFOs and require the opened handle to refer to a regular file.
   * Rejects with NotRegularFileError for an opened non-regular file and closes its handle.
   * Disabled by default, preserving the existing file-opening behavior.
   */
  regularFileOnly?: boolean;
}

interface IFileTokenizerOptions extends ITokenizerOptions {
  /**
   * Pass additional file information to the tokenizer
   */
  fileInfo: IRandomAccessFileInfo;
}

export class FileTokenizer extends AbortableRandomAccessTokenizer {
  public fileInfo: IRandomAccessFileInfo;
  private readonly pendingReads = new Set<Promise<unknown>>();
  // The base class forgets its signal when close() starts
  private readonly signal?: AbortSignal;

  /**
   * Create tokenizer from provided file path
   * @param sourceFilePath File path
   * @param options Tokenizer options
   */
  static async fromFile(sourceFilePath: string, options?: IFromFileOptions): Promise<FileTokenizer> {
    getMaxBufferSize(options);
    throwIfAborted(options?.abortSignal);
    const flags = options?.regularFileOnly ? constants.O_RDONLY | constants.O_NONBLOCK : 'r';
    const fileHandle = await fs.open(sourceFilePath, flags);
    try {
      const stat = await fileHandle.stat();
      if (options?.regularFileOnly && !stat.isFile()) {
        throw new NotRegularFileError(sourceFilePath);
      }

      return new FileTokenizer(fileHandle, {
        ...options,
        fileInfo: { ...options?.fileInfo, path: sourceFilePath, size: stat.size }
      });
    } catch (error) {
      await fileHandle.close();
      throw error;
    }
  }

  protected constructor(
    private fileHandle: FileHandle,
    options: IFileTokenizerOptions
  ) {
    super(options);
    this.fileInfo = options.fileInfo;
    this.signal = options.abortSignal;
  }

  /**
   * Read buffer from file
   * @param uint8Array - Uint8Array to write result to
   * @param options - Read behaviour options
   * @returns Promise number of bytes read
   */
  public override async readBuffer(uint8Array: Uint8Array, options?: IReadChunkOptions): Promise<number> {
    this.assertNotAborted();
    // Unlike the shared implementation, the cursor follows each physical read, also when a later one fails.
    const normOptions = this.normalizeOptions(uint8Array, options);
    this.position = normOptions.position;
    return this.readBufferAt(uint8Array, normOptions, true);
  }

  protected readAt(target: Uint8Array, options: INormalizedReadChunkOptions): Promise<number> {
    return this.readBufferAt(target, options, false);
  }

  /**
   * Fill requests across short file reads; only a zero-byte read establishes EOF.
   * Keep this policy below token decoding and independent of the size recorded at open.
   * mayBeLess tolerates EOF, not fragmentation; peeks never commit cursor progress.
   */
  private async readBufferAt(
    uint8Array: Uint8Array,
    options: INormalizedReadChunkOptions,
    advancePosition: boolean
  ): Promise<number> {
    let bytesRead = 0;
    while (bytesRead < options.length) {
      this.assertNotAborted();
      const read = this.fileHandle.read(
        uint8Array,
        bytesRead,
        options.length - bytesRead,
        options.position + bytesRead
      );
      this.pendingReads.add(read);
      const res = await read.finally(() => this.pendingReads.delete(read));
      // A read which was pending during the abort is not reported, nor does it move the cursor
      this.assertNotAborted();
      bytesRead += res.bytesRead;
      if (advancePosition) {
        this.position += res.bytesRead;
      }
      if (res.bytesRead === 0) {
        break;
      }
    }
    if (!options.mayBeLess && bytesRead < options.length) {
      throw new EndOfStreamError();
    }
    return bytesRead;
  }

  protected async closeOnce(): Promise<void> {
    // Node.js waits for pending reads itself; Bun before 1.4 leaks the file descriptor when closed during a read
    await this.settlePendingReads();
    await this.fileHandle.close();
    await super.closeOnce();
  }

  /** Wait for the physical reads in progress, which the abort signal can still reject. */
  private async settlePendingReads(): Promise<void> {
    if (this.pendingReads.size === 0) {
      return;
    }
    const onAbort = (): void => {
      void this.abort();
    };
    if (this.signal?.aborted) {
      onAbort();
    }
    this.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.allSettled(this.pendingReads);
    } finally {
      this.signal?.removeEventListener('abort', onAbort);
    }
  }
}
