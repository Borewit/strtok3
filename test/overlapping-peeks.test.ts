import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as Token from 'token-types';
import { afterAll, afterEach, assert, beforeAll, beforeEach, describe, it } from 'vitest';
import { EndOfStreamError, fromBlob, fromBuffer, fromFile, type IRandomAccessTokenizer } from '../lib/index.js';

describe('Overlapping peeks at explicit positions', () => {
  const data = Uint8Array.from({ length: 4096 }, (_, index) => (index * 7) & 0xff);
  let directory: string;
  let filePath: string;

  beforeAll(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'strtok3-overlapping-peeks-'));
    filePath = path.join(directory, 'data.bin');
    await fs.writeFile(filePath, data);
  });

  afterAll(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  const factories: Record<string, () => Promise<IRandomAccessTokenizer>> = {
    buffer: async () => fromBuffer(data),
    blob: async () => fromBlob(new Blob([data])),
    // A small limit splits each blob peek into several asynchronous slices
    'blob in slices': async () => fromBlob(new Blob([data]), { maxBufferSize: 16 }),
    file: () => fromFile(filePath)
  };

  for (const [name, factory] of Object.entries(factories)) {
    describe(name, () => {
      let tokenizer: IRandomAccessTokenizer;

      beforeEach(async () => {
        tokenizer = await factory();
        tokenizer.setPosition(100);
      });

      afterEach(async () => {
        await tokenizer.close();
      });

      it('resolves each peekBuffer with the bytes of its own range', async () => {
        // The head, the tail, and ranges which overlap each other, started before any of them completes
        const ranges = [
          [0, 64],
          [4032, 64],
          [1000, 48],
          [1016, 48],
          [1000, 48],
          [50, 100]
        ];
        const peeks = ranges.map(([position, length]) => {
          const buffer = new Uint8Array(length);
          return tokenizer.peekBuffer(buffer, { position }).then(count => ({ buffer, count }));
        });
        assert.strictEqual(tokenizer.position, 100);
        const results = await Promise.all(peeks);
        for (const [index, [position, length]] of ranges.entries()) {
          assert.strictEqual(results[index].count, length);
          assert.deepEqual(results[index].buffer, data.subarray(position, position + length));
        }
        assert.strictEqual(tokenizer.position, 100);
      });

      it('resolves each peekToken with the token at its own position', async () => {
        const positions = [4092, 0, 2048, 2046, 2048];
        const values = await Promise.all(positions.map(position => tokenizer.peekToken(Token.UINT32_BE, position)));
        assert.deepEqual(
          values,
          positions.map(position => Token.UINT32_BE.get(data, position))
        );
        assert.strictEqual(tokenizer.position, 100);
      });

      it('rejects a peek beyond the end without affecting the others', async () => {
        const head = new Uint8Array(32);
        const tail = new Uint8Array(32);
        const [first, beyond, partial] = await Promise.allSettled([
          tokenizer.peekBuffer(head, { position: 0 }),
          tokenizer.peekBuffer(new Uint8Array(32), { position: 4080 }),
          tokenizer.peekBuffer(tail, { position: 4080, mayBeLess: true })
        ]);
        assert.deepEqual(first, { status: 'fulfilled', value: 32 });
        assert.strictEqual(beyond.status, 'rejected');
        assert.instanceOf((beyond as PromiseRejectedResult).reason, EndOfStreamError);
        assert.deepEqual(partial, { status: 'fulfilled', value: 16 });
        assert.deepEqual(head, data.subarray(0, 32));
        assert.deepEqual(tail.subarray(0, 16), data.subarray(4080));
        assert.strictEqual(tokenizer.position, 100);
      });

      it('continues reading at the cursor afterwards', async () => {
        await Promise.all([0, 2000, 4000].map(position => tokenizer.peekBuffer(new Uint8Array(8), { position })));
        assert.strictEqual(await tokenizer.readToken(Token.UINT16_BE), Token.UINT16_BE.get(data, 100));
        assert.strictEqual(tokenizer.position, 102);
      });
    });
  }
});
