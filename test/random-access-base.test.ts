import * as Token from 'token-types';
import { assert, describe, it } from 'vitest';
import {
  AbstractRandomAccessTokenizer,
  EndOfStreamError,
  type INormalizedReadChunkOptions,
  type IRandomAccessFileInfo,
  type ITokenizerOptions,
  isRandomAccessTokenizer
} from '../lib/core.js';
import { fromBlob, fromBuffer, AbstractRandomAccessTokenizer as mainExport } from '../lib/index.js';

/** A source which implements only the positional read */
class ArrayTokenizer extends AbstractRandomAccessTokenizer {
  public fileInfo: IRandomAccessFileInfo;
  public readonly calls: INormalizedReadChunkOptions[] = [];

  public constructor(
    private readonly data: Uint8Array,
    options?: ITokenizerOptions
  ) {
    super(options);
    this.fileInfo = { size: data.length };
  }

  protected async readAt(target: Uint8Array, options: INormalizedReadChunkOptions): Promise<number> {
    this.calls.push(options);
    const available = Math.max(0, Math.min(this.data.length - options.position, options.length));
    if (!options.mayBeLess && available < options.length) {
      throw new EndOfStreamError();
    }
    target.set(this.data.subarray(options.position, options.position + available));
    return available;
  }
}

describe('AbstractRandomAccessTokenizer', () => {
  const data = Uint8Array.from({ length: 16 }, (_, index) => index);

  it('is exported from the main and core entry points', () => {
    assert.strictEqual(mainExport, AbstractRandomAccessTokenizer);
  });

  it('is the base of the buffer and blob tokenizers', () => {
    assert.isTrue(fromBuffer(data) instanceof AbstractRandomAccessTokenizer);
    assert.isTrue(fromBlob(new Blob([data])) instanceof AbstractRandomAccessTokenizer);
  });

  it('provides the cursor, peeks and tokens from the positional read', async () => {
    const tokenizer = new ArrayTokenizer(data);
    assert.isTrue(isRandomAccessTokenizer(tokenizer));

    const buffer = new Uint8Array(4);
    assert.strictEqual(await tokenizer.peekBuffer(buffer, { position: 8 }), 4);
    assert.deepEqual([...buffer], [8, 9, 10, 11]);
    assert.strictEqual(tokenizer.position, 0);

    assert.strictEqual(await tokenizer.readBuffer(buffer, { position: 2, length: 2 }), 2);
    assert.deepEqual([...buffer.subarray(0, 2)], [2, 3]);
    assert.strictEqual(tokenizer.position, 4);

    assert.strictEqual(await tokenizer.readToken(Token.UINT16_BE), 0x0405);
    assert.strictEqual(await tokenizer.peekNumber(Token.UINT8), 6);
    assert.strictEqual(tokenizer.position, 6);

    // A position before the cursor is allowed
    tokenizer.setPosition(1);
    assert.strictEqual(await tokenizer.readNumber(Token.UINT8), 1);
    assert.deepEqual(tokenizer.calls[tokenizer.calls.length - 1], { length: 1, position: 1, mayBeLess: false });
  });

  it('leaves the cursor in place when the positional read rejects', async () => {
    const tokenizer = new ArrayTokenizer(data);
    tokenizer.setPosition(14);
    const buffer = new Uint8Array(4);
    let error: unknown;
    try {
      await tokenizer.readBuffer(buffer);
    } catch (caught) {
      error = caught;
    }
    assert.instanceOf(error, EndOfStreamError);
    assert.strictEqual(tokenizer.position, 14);

    assert.strictEqual(await tokenizer.readBuffer(buffer, { mayBeLess: true }), 2);
    assert.strictEqual(tokenizer.position, 16);
  });

  it('validates options before calling the positional read', async () => {
    const tokenizer = new ArrayTokenizer(data);
    let error: unknown;
    try {
      await tokenizer.peekBuffer(new Uint8Array(2), { length: 4 });
    } catch (caught) {
      error = caught;
    }
    assert.instanceOf(error, RangeError);
    assert.throws(() => tokenizer.setPosition(-1), RangeError);
    assert.strictEqual(tokenizer.position, 0);
    assert.lengthOf(tokenizer.calls, 0);
  });
});
