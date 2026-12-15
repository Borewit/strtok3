import { AbstractTokenizer } from './AbstractTokenizer.js';
import { EndOfStreamError, type IStreamReader } from './stream/index.js';
import type { IFileInfo, IReadChunkOptions, ITokenizerOptions } from './types.js';
import { checkBytesRead } from './validate.js';

const ignoreChunkSize = 256000;

export class ReadStreamTokenizer extends AbstractTokenizer {
  public fileInfo: IFileInfo;

  /**
   * Constructor
   * @param streamReader stream-reader to read from
   * @param options Tokenizer options
   */
  public constructor(
    private streamReader: IStreamReader,
    options?: ITokenizerOptions
  ) {
    super(options);
    this.fileInfo = options?.fileInfo ?? {};
  }

  /**
   * Read buffer from tokenizer
   * @param uint8Array - Target Uint8Array to fill with data read from the tokenizer-stream
   * @param options - Read behaviour options
   * @returns Promise with number of bytes read
   */
  public async readBuffer(uint8Array: Uint8Array, options?: IReadChunkOptions): Promise<number> {
    const normOptions = this.normalizeOptions(uint8Array, options);
    const skipBytes = normOptions.position - this.position;
    if (skipBytes > 0) {
      await this.ignore(skipBytes);
    }
    let bytesRead = 0;
    // Account for partial input before reporting an exact-read failure.
    while (bytesRead < normOptions.length) {
      const chunkLength = Math.min(this.maxBufferSize, normOptions.length - bytesRead);
      const count = await this.streamReader.read(uint8Array.subarray(bytesRead, bytesRead + chunkLength), true);
      bytesRead += count;
      this.position += count;
      if (count < chunkLength) {
        break;
      }
    }
    return checkBytesRead(bytesRead, normOptions);
  }

  /**
   * Peek (read ahead) buffer from tokenizer
   * @param uint8Array - Uint8Array (or Buffer) to write data to
   * @param options - Read behaviour options
   * @returns Promise with number of bytes peeked
   */
  public async peekBuffer(uint8Array: Uint8Array, options?: IReadChunkOptions): Promise<number> {
    const normOptions = this.normalizeOptions(uint8Array, options);
    if (normOptions.length === 0) {
      return 0;
    }
    // A known-empty range needs neither lookahead allocation nor source I/O.
    if (this.fileInfo.size !== undefined && normOptions.position >= this.fileInfo.size) {
      return checkBytesRead(0, normOptions);
    }
    const skipBytes = normOptions.position - this.position;
    const lookaheadSize = normOptions.length + skipBytes;
    this.validateBufferSize(lookaheadSize);
    if (skipBytes > 0) {
      const skipBuffer = new Uint8Array(lookaheadSize);
      const bytesPeeked = await this.peekBuffer(skipBuffer, { mayBeLess: normOptions.mayBeLess });
      uint8Array.set(skipBuffer.subarray(skipBytes, bytesPeeked));
      return Math.max(0, bytesPeeked - skipBytes);
    }

    try {
      // The reader retains this buffer. Keep it independent of caller-owned memory,
      // including partial bytes retained when an exact peek encounters truncation.
      const peekBuffer = new Uint8Array(normOptions.length);
      const bytesRead = await this.streamReader.peek(peekBuffer, true);
      uint8Array.set(peekBuffer.subarray(0, bytesRead));
      return checkBytesRead(bytesRead, normOptions);
    } catch (err) {
      if (normOptions.mayBeLess && err instanceof EndOfStreamError) {
        return 0;
      }
      throw err;
    }
  }

  /**
   * @param length Number of bytes to ignore. Must be ≥ 0.
   */
  public async ignore(length: number): Promise<number> {
    if (length < 0) {
      throw new RangeError('ignore length must be ≥ 0 bytes');
    }
    this.validateLength(length, 'ignore length');
    this.validateLength(this.position + length, 'end position');
    if (length > 0 && this.fileInfo.size !== undefined && length > this.fileInfo.size - this.position) {
      throw new EndOfStreamError();
    }
    const bufSize = Math.min(ignoreChunkSize, this.maxBufferSize, length);
    const buf = new Uint8Array(bufSize);
    let totBytesRead = 0;
    while (totBytesRead < length) {
      const remaining = length - totBytesRead;
      totBytesRead += await this.readBuffer(buf, { length: Math.min(bufSize, remaining) });
    }
    return totBytesRead;
  }

  public abort(): Promise<void> {
    this.removeAbortListener();
    return this.streamReader.abort();
  }

  public async close(): Promise<void> {
    this.removeAbortListener();
    return this.streamReader.close();
  }

  supportsRandomAccess(): boolean {
    return false;
  }
}
