import { getEventListeners } from 'node:events';
import { existsSync, readdirSync, readlinkSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as Token from 'token-types';
import { afterAll, assert, beforeAll, describe, it } from 'vitest';
import {
  AbortError,
  createTokenizerView,
  EndOfStreamError,
  fromBlob,
  fromBuffer,
  fromFile,
  type IRandomAccessTokenizer,
  type ITokenizerOptions,
  ReadAheadTokenizer
} from '../lib/index.js';

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return assert.fail('Expected a rejection');
}

interface IFileHandleLike {
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
}

/** Replace the physical read of a file tokenizer, given the original */
function interceptReads(
  tokenizer: IRandomAccessTokenizer,
  intercept: (read: IFileHandleLike['read']) => IFileHandleLike['read']
): void {
  const { fileHandle } = tokenizer as unknown as { fileHandle: IFileHandleLike };
  fileHandle.read = intercept(fileHandle.read.bind(fileHandle));
}

describe('Abort random-access tokenizers', () => {
  const data = Uint8Array.from({ length: 64 }, (_, index) => index);
  let directory: string;
  let filePath: string;

  beforeAll(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'strtok3-abort-'));
    filePath = path.join(directory, 'data.bin');
    await fs.writeFile(filePath, data);
  });

  afterAll(() => fs.rm(directory, { recursive: true }));

  const factories: [string, (options?: ITokenizerOptions) => Promise<IRandomAccessTokenizer>][] = [
    ['buffer', async options => fromBuffer(data, options)],
    ['blob', async options => fromBlob(new Blob([data]), options)],
    ['file', options => fromFile(filePath, options)],
    [
      'read-ahead',
      async options => {
        const file = await fromFile(filePath);
        return new ReadAheadTokenizer(file, { ...options, onClose: () => file.close() });
      }
    ]
  ];

  for (const [name, create] of factories) {
    describe(name, () => {
      for (const method of ['abort()', 'the abort signal'] as const) {
        it(`rejects every operation after ${method}, and closes`, async () => {
          const controller = new AbortController();
          const tokenizer = await create({ abortSignal: controller.signal });
          try {
            assert.strictEqual(await tokenizer.readNumber(Token.UINT8), 0);
            if (method === 'abort()') {
              await tokenizer.abort();
            } else {
              controller.abort();
            }
            const buffer = new Uint8Array(4);
            const operations: (() => Promise<unknown>)[] = [
              () => tokenizer.readBuffer(buffer),
              () => tokenizer.readBuffer(buffer, { position: data.length, mayBeLess: true }),
              () => tokenizer.peekBuffer(buffer),
              () => tokenizer.readToken(Token.UINT8),
              () => tokenizer.peekToken(Token.UINT8),
              () => tokenizer.readToken(Token.UINT8, data.length),
              () => tokenizer.peekToken(Token.UINT8, data.length),
              () => tokenizer.readNumber(Token.UINT8),
              () => tokenizer.peekNumber(Token.UINT8),
              () => tokenizer.ignore(1)
            ];
            for (const operation of operations) {
              assert.instanceOf(await rejection(operation()), AbortError, operation.toString());
            }
            assert.strictEqual(tokenizer.position, 1);
          } finally {
            await tokenizer.close();
          }
        });
      }

      it('rejects an operation which is pending during the abort', async () => {
        for (const operation of ['readBuffer', 'peekBuffer'] as const) {
          const controller = new AbortController();
          const tokenizer = await create({ abortSignal: controller.signal });
          try {
            const pending = rejection(tokenizer[operation](new Uint8Array(4)));
            controller.abort();
            assert.instanceOf(await pending, AbortError);
            assert.strictEqual(tokenizer.position, 0);
          } finally {
            await tokenizer.close();
          }
        }
      });

      it('rejects through a view', async () => {
        const controller = new AbortController();
        const tokenizer = await create({ abortSignal: controller.signal });
        try {
          const view = createTokenizerView(tokenizer, 8);
          assert.strictEqual(await view.readNumber(Token.UINT8), 0);
          controller.abort();
          assert.instanceOf(await rejection(view.readNumber(Token.UINT8)), AbortError);
          assert.instanceOf(await rejection(view.ignore(1)), AbortError);
        } finally {
          await tokenizer.close();
        }
      });
    });
  }

  it('does not report a normal close as an abort', async () => {
    const buffer = fromBuffer(data);
    await buffer.close();
    assert.strictEqual(await buffer.readNumber(Token.UINT8), 0);

    const file = await fromFile(filePath);
    await file.close();
    assert.notInstanceOf(await rejection(file.readNumber(Token.UINT8)), AbortError);
  });

  it('stops a file read between physical reads, with the cursor after the last completed one', async () => {
    const controller = new AbortController();
    const tokenizer = await fromFile(filePath, { abortSignal: controller.signal });
    let reads = 0;
    interceptReads(tokenizer, read => async (buffer, offset, length, position) => {
      const result = await read(buffer, offset, Math.min(length, 4), position);
      if (++reads === 2) {
        controller.abort();
      }
      return result;
    });
    try {
      assert.instanceOf(await rejection(tokenizer.readBuffer(new Uint8Array(32))), AbortError);
      assert.strictEqual(reads, 2);
      assert.strictEqual(tokenizer.position, 4);
    } finally {
      await tokenizer.close();
    }
  });

  it('reports the abort instead of EOF, and an I/O error as is', async () => {
    const failure = new Error('read failed');
    for (const outcome of ['EOF', 'error'] as const) {
      const controller = new AbortController();
      const tokenizer = await fromFile(filePath, { abortSignal: controller.signal });
      interceptReads(tokenizer, () => async () => {
        controller.abort();
        if (outcome === 'error') {
          throw failure;
        }
        return { bytesRead: 0 };
      });
      try {
        const error = await rejection(tokenizer.readBuffer(new Uint8Array(4)));
        assert.notInstanceOf(error, EndOfStreamError);
        if (outcome === 'error') {
          assert.strictEqual(error, failure);
        } else {
          assert.instanceOf(error, AbortError);
        }
      } finally {
        await tokenizer.close();
      }
    }
  });

  for (const moment of ['as close() is called', 'while close() waits', 'never'] as const) {
    it(`closes during a file read, with the signal aborted ${moment}`, async () => {
      const controller = new AbortController();
      const tokenizer = await fromFile(filePath, { abortSignal: controller.signal });
      let release = (): void => undefined;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      interceptReads(tokenizer, read => async (...args) => {
        await gate;
        return read(...args);
      });
      const pending = tokenizer.readBuffer(new Uint8Array(4)).catch((error: unknown) => error);
      const closed = tokenizer.close();
      if (moment === 'while close() waits') {
        await new Promise(resolve => setImmediate(resolve));
      }
      if (moment !== 'never') {
        controller.abort();
      }
      release();
      await closed;
      const result = await pending;
      if (moment === 'never') {
        assert.strictEqual(result, 4);
      } else {
        assert.instanceOf(result, AbortError);
      }
      assert.lengthOf(getEventListeners(controller.signal, 'abort'), 0);
    });
  }

  it('stops a blob read between chunks', async () => {
    const controller = new AbortController();
    const blob = new Blob([data]);
    let slices = 0;
    const slice = blob.slice.bind(blob);
    blob.slice = (...args) => {
      if (++slices === 2) {
        controller.abort();
      }
      return slice(...args);
    };
    const tokenizer = fromBlob(blob, { abortSignal: controller.signal, maxBufferSize: 4 });
    assert.instanceOf(await rejection(tokenizer.readBuffer(new Uint8Array(32))), AbortError);
    assert.strictEqual(slices, 2);
    await tokenizer.close();
  });

  it('does not prefetch after an abort', async () => {
    const source = fromBuffer(data);
    const tokenizer = new ReadAheadTokenizer(source);
    await tokenizer.abort();
    let peeks = 0;
    source.peekBuffer = async () => {
      ++peeks;
      return 0;
    };
    tokenizer.prefetch(0, 8);
    await tokenizer.close();
    assert.strictEqual(peeks, 0);
  });

  for (const abortFirst of [false, true]) {
    it.skipIf(!existsSync('/proc/self/fd'))(
      `leaves no file handle open when closed during a read (abort first=${abortFirst})`,
      async () => {
        const countHandles = () =>
          readdirSync('/proc/self/fd').filter(fd => {
            try {
              return readlinkSync(`/proc/self/fd/${fd}`) === filePath;
            } catch {
              return false;
            }
          }).length;
        const tokenizer = await fromFile(filePath);
        const pending = tokenizer.readBuffer(new Uint8Array(32)).catch((error: unknown) => error);
        if (abortFirst) {
          await tokenizer.abort();
        }
        assert.strictEqual(countHandles(), 1);
        await tokenizer.close();
        const result = await pending;
        if (abortFirst) {
          assert.instanceOf(result, AbortError);
        } else {
          assert.strictEqual(result, 32);
        }
        assert.strictEqual(countHandles(), 0);
      }
    );
  }
});
