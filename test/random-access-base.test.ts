import * as Token from 'token-types';
import { assert, describe, expect, it } from 'vitest';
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

  it('lets a subclass validate its own lengths', () => {
    class RecordTokenizer extends ArrayTokenizer {
      public skipRecords(count: number): void {
        this.validateLength(count, 'record count');
        this.setPosition(this.position + count * 4);
      }
    }
    const tokenizer = new RecordTokenizer(data);
    tokenizer.skipRecords(2);
    assert.strictEqual(tokenizer.position, 8);
    for (const count of [-1, 0.5, Number.NaN]) {
      assert.throws(() => tokenizer.skipRecords(count), RangeError, 'record count must be a non-negative safe integer');
    }
    assert.strictEqual(tokenizer.position, 8);
  });

  it('applies the length validation of a subclass to every operation', async () => {
    const limit = 8;
    class LimitedTokenizer extends ArrayTokenizer {
      protected override validateLength(value: number, name: string): void {
        super.validateLength(value, name);
        if (value > limit) {
          throw new RangeError(`${name} exceeds the limit`);
        }
      }
    }
    const tokenizer = new LimitedTokenizer(data);
    const beyond = { position: limit };
    const operations: (() => unknown)[] = [
      () => tokenizer.setPosition(limit + 1),
      () => tokenizer.ignore(limit + 1),
      () => tokenizer.readBuffer(new Uint8Array(1), beyond),
      () => tokenizer.peekBuffer(new Uint8Array(1), beyond),
      () => tokenizer.readToken(Token.UINT8, limit),
      () => tokenizer.peekToken(Token.UINT8, limit)
    ];
    for (const operation of operations) {
      await expect((async () => operation())()).rejects.toThrow('exceeds the limit');
    }
    assert.strictEqual(tokenizer.position, 0);
    assert.isEmpty(tokenizer.calls, 'the source must not be read');
    assert.strictEqual(await tokenizer.readToken(Token.UINT8, limit - 1), data[limit - 1]);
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
