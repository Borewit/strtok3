import { AbortableRandomAccessTokenizer } from './AbortableRandomAccessTokenizer.js';
import { EndOfStreamError } from './stream/index.js';
import type { INormalizedReadChunkOptions, IRandomAccessFileInfo, ITokenizerOptions } from './types.js';

export class BlobTokenizer extends AbortableRandomAccessTokenizer {
  public fileInfo: IRandomAccessFileInfo;

  /**
   * Construct BlobTokenizer
   * @param blob - Blob to tokenize
   * @param options Tokenizer options
   */
  constructor(
    private blob: Blob,
    options?: ITokenizerOptions
  ) {
    super(options);
    this.fileInfo = { ...(options?.fileInfo ?? {}), ...{ size: blob.size, mimeType: blob.type } };
  }

  protected async readAt(target: Uint8Array, options: INormalizedReadChunkOptions): Promise<number> {
    const bytes2read = Math.max(0, Math.min(this.blob.size - options.position, options.length));
    if (!options.mayBeLess && bytes2read < options.length) {
      throw new EndOfStreamError();
    }
    for (let offset = 0; offset < bytes2read; ) {
      this.assertNotAborted();
      const chunkLength = Math.min(this.maxBufferSize, bytes2read - offset);
      const position = options.position + offset;
      const arrayBuffer = await this.blob.slice(position, position + chunkLength).arrayBuffer();
      target.set(new Uint8Array(arrayBuffer), offset);
      offset += chunkLength;
    }
    return bytes2read;
  }
}
