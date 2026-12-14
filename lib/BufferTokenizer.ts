import { AbortableRandomAccessTokenizer } from './AbortableRandomAccessTokenizer.js';
import { EndOfStreamError } from './stream/index.js';
import type { INormalizedReadChunkOptions, IRandomAccessFileInfo, ITokenizerOptions } from './types.js';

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
    this.fileInfo = { ...(options?.fileInfo ?? {}), ...{ size: uint8Array.length } };
  }

  protected async readAt(target: Uint8Array, options: INormalizedReadChunkOptions): Promise<number> {
    const bytes2read = Math.max(0, Math.min(this.uint8Array.length - options.position, options.length));
    if (!options.mayBeLess && bytes2read < options.length) {
      throw new EndOfStreamError();
    }
    target.set(this.uint8Array.subarray(options.position, options.position + bytes2read));
    return bytes2read;
  }
}
