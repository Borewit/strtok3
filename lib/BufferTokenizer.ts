import { AbortableRandomAccessTokenizer } from './AbortableRandomAccessTokenizer.js';
import type { INormalizedReadChunkOptions, IRandomAccessFileInfo, ITokenizerOptions } from './types.js';
import { checkBytesRead } from './validate.js';

export class BufferTokenizer extends AbortableRandomAccessTokenizer {
  public fileInfo: IRandomAccessFileInfo;

  /**
   * Construct BufferTokenizer
   * @param uint8Array - Uint8Array to tokenize
   * @param options Tokenizer options
   */
  constructor(
    private uint8Array: Uint8Array,
    options?: ITokenizerOptions
  ) {
    super(options);
    this.fileInfo = { ...options?.fileInfo, size: uint8Array.length };
  }

  protected async readAt(target: Uint8Array, options: INormalizedReadChunkOptions): Promise<number> {
    const bytes2read = checkBytesRead(
      Math.max(0, Math.min(this.uint8Array.length - options.position, options.length)),
      options
    );
    target.set(this.uint8Array.subarray(options.position, options.position + bytes2read));
    return bytes2read;
  }
}
