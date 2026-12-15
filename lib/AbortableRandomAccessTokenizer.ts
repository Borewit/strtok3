import type { IGetToken } from '@tokenizer/token';
import { AbstractRandomAccessTokenizer } from './AbstractRandomAccessTokenizer.js';
import { AbortError } from './stream/index.js';
import type { IReadChunkOptions } from './types.js';

/**
 * Base of the random-access tokenizers in this package: once aborted, reads, peeks and `ignore()` reject with AbortError.
 * Separate from AbstractRandomAccessTokenizer, whose external implementations define their own abort behavior.
 */
export abstract class AbortableRandomAccessTokenizer extends AbstractRandomAccessTokenizer {
  protected aborted = false;
  /** Set once `closeOnce()` has waited for pending reads: a later `abort()` is part of the cleanup. */
  protected cleanedUp = false;

  /** Call before each physical read, and before using its result. */
  protected assertNotAborted(): void {
    if (this.aborted) {
      throw new AbortError();
    }
  }

  public override async readBuffer(uint8Array: Uint8Array, options?: IReadChunkOptions): Promise<number> {
    this.assertNotAborted();
    return super.readBuffer(uint8Array, options);
  }

  public override async peekBuffer(uint8Array: Uint8Array, options?: IReadChunkOptions): Promise<number> {
    this.assertNotAborted();
    const bytesRead = await super.peekBuffer(uint8Array, options);
    this.assertNotAborted();
    return bytesRead;
  }

  // The token methods compare with the known size before reading: an aborted tokenizer must not report EOF instead
  public override async readToken<Value>(token: IGetToken<Value>, position?: number): Promise<Value> {
    this.assertNotAborted();
    return super.readToken(token, position);
  }

  public override async peekToken<Value>(token: IGetToken<Value>, position?: number | null): Promise<Value> {
    this.assertNotAborted();
    return super.peekToken(token, position);
  }

  public override async ignore(length: number): Promise<number> {
    this.assertNotAborted();
    return super.ignore(length);
  }

  /** Reject pending and later operations. Resources are kept until `close()`. */
  public override abort(): Promise<void> {
    // closeOnce() calls abort() as well: a normal close is not an abort
    this.aborted ||= !this.cleanedUp;
    return super.abort();
  }

  protected override async closeOnce(): Promise<void> {
    this.cleanedUp = true;
    await super.closeOnce();
  }
}
