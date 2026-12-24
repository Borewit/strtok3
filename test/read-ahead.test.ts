import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import * as Token from 'token-types';
import { assert, describe, it } from 'vitest';
import { ReadAheadTokenizer as coreExport } from '../lib/core.js';
import {
  AbortError,
  BufferSizeError,
  EndOfStreamError,
  fromBlob,
  fromBuffer,
  fromFile,
  fromStream,
  type IRandomAccessTokenizer,
  type IReadChunkOptions,
  isRandomAccessTokenizer,
  ReadAheadTokenizer
} from '../lib/index.js';

/** Record the positional reads a source receives */
function spyOnPeeks(source: IRandomAccessTokenizer): [number, number][] {
  const calls: [number, number][] = [];
  const peekBuffer = source.peekBuffer.bind(source);
  source.peekBuffer = (buffer: Uint8Array, options?: IReadChunkOptions) => {
    calls.push([options?.position ?? source.position, options?.length ?? buffer.length]);
    return peekBuffer(buffer, options);
  };
  return calls;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return assert.fail('Expected a rejection');
}

describe('ReadAheadTokenizer', () => {
  const data = Uint8Array.from({ length: 1024 }, (_, index) => (index * 3) & 0xff);

  it('is exported from the main and core entry points', () => {
    assert.strictEqual(ReadAheadTokenizer, coreExport);
  });

  it('serves small sequential reads from one read of the source', async () => {
    const source = fromBuffer(data);
    const calls = spyOnPeeks(source);
    const tokenizer = new ReadAheadTokenizer(source, { windowSize: 64 });
    assert.isTrue(isRandomAccessTokenizer(tokenizer));
    assert.strictEqual(tokenizer.fileInfo, source.fileInfo);

    for (let position = 0; position < 64; position += 4) {
      assert.strictEqual(await tokenizer.readToken(Token.UINT32_BE), Token.UINT32_BE.get(data, position));
    }
    assert.strictEqual(await tokenizer.peekNumber(Token.UINT8), data[64]);
    assert.strictEqual(tokenizer.position, 64);
    assert.deepEqual(calls, [
      [0, 64],
      [64, 64]
    ]);
    // The source is read by position only
    assert.strictEqual(source.position, 0);
    await tokenizer.close();
  });

  it('keeps both sides of a seek and returns independent bytes', async () => {
    const source = fromBuffer(data);
    const calls = spyOnPeeks(source);
    const tokenizer = new ReadAheadTokenizer(source, { windowSize: 32, maxWindows: 2 });
    const buffer = new Uint8Array(3);

    await tokenizer.readBuffer(buffer, { position: 64 });
    buffer.fill(0);
    await tokenizer.peekBuffer(buffer, { position: 1000 });
    assert.strictEqual(tokenizer.position, 67);
    await tokenizer.readBuffer(buffer, { position: 64 });
    assert.deepEqual(buffer, data.subarray(64, 67));
    assert.deepEqual(calls, [
      [64, 32],
      [1000, 24]
    ]);
    await tokenizer.close();
  });

  it('drops the least recently used window first', async () => {
    const source = fromBuffer(data);
    const calls = spyOnPeeks(source);
    const tokenizer = new ReadAheadTokenizer(source, { windowSize: 16, maxWindows: 2 });
    const buffer = new Uint8Array(2);
    await tokenizer.peekBuffer(buffer, { position: 0 });
    await tokenizer.peekBuffer(buffer, { position: 100 });
    // Using the first window again makes the second one the oldest
    await tokenizer.peekBuffer(buffer, { position: 4 });
    await tokenizer.peekBuffer(buffer, { position: 200 });
    await tokenizer.peekBuffer(buffer, { position: 8 });
    assert.lengthOf(calls, 3);
    await tokenizer.peekBuffer(buffer, { position: 100 });
    assert.lengthOf(calls, 4);
    await tokenizer.close();
  });

  it('reads a large range straight into the target without dropping a window', async () => {
    const source = fromBuffer(data);
    const tokenizer = new ReadAheadTokenizer(source, { windowSize: 32, maxWindows: 1 });
    const buffer = new Uint8Array(4);
    await tokenizer.readBuffer(buffer, { position: 500 });

    const targets: Uint8Array[] = [];
    const peekBuffer = source.peekBuffer.bind(source);
    source.peekBuffer = (target, options) => {
      targets.push(target);
      return peekBuffer(target, options);
    };
    const body = new Uint8Array(128);
    assert.strictEqual(await tokenizer.readBuffer(body, { position: 100 }), 128);
    assert.deepEqual(body, data.subarray(100, 228));
    assert.deepEqual(targets, [body]);
    assert.strictEqual(tokenizer.position, 228);

    await tokenizer.peekBuffer(buffer, { position: 510 });
    assert.lengthOf(targets, 1);
    await tokenizer.close();
  });

  describe('growing windows', () => {
    async function readSequentially(tokenizer: ReadAheadTokenizer, length: number, end: number): Promise<void> {
      const buffer = new Uint8Array(length);
      while (tokenizer.position < end) {
        const position = tokenizer.position;
        await tokenizer.readBuffer(buffer);
        assert.deepEqual(buffer, data.subarray(position, position + length));
      }
    }

    it('keeps the window size by default', async () => {
      const source = fromBuffer(data);
      const calls = spyOnPeeks(source);
      const tokenizer = new ReadAheadTokenizer(source, { windowSize: 256 });
      await readSequentially(tokenizer, 4, 1024);
      assert.deepEqual(
        calls.map(([, length]) => length),
        [256, 256, 256, 256]
      );
      await tokenizer.close();
    });

    it('doubles the window while reading sequentially, up to maxWindowSize', async () => {
      const source = fromBuffer(data);
      const calls = spyOnPeeks(source);
      const tokenizer = new ReadAheadTokenizer(source, { windowSize: 32, maxWindowSize: 256, maxWindows: 1 });
      await readSequentially(tokenizer, 4, 1024);
      assert.deepEqual(calls, [
        [0, 32],
        [32, 64],
        [96, 128],
        [224, 256],
        [480, 256],
        [736, 256],
        [992, 32]
      ]);
      await tokenizer.close();
    });

    it('grows when reads run across the end of a window', async () => {
      const source = fromBuffer(data);
      const calls = spyOnPeeks(source);
      const tokenizer = new ReadAheadTokenizer(source, { windowSize: 32, maxWindowSize: 128 });
      await readSequentially(tokenizer, 5, 200);
      assert.deepEqual(calls, [
        [0, 32],
        [30, 64],
        [90, 128]
      ]);
      await tokenizer.close();
    });

    it('starts with windowSize again after a read elsewhere, and grows on when returning', async () => {
      const source = fromBuffer(data);
      const calls = spyOnPeeks(source);
      const tokenizer = new ReadAheadTokenizer(source, { windowSize: 32, maxWindowSize: 256 });
      await readSequentially(tokenizer, 4, 96);
      await tokenizer.peekBuffer(new Uint8Array(4), { position: 900 });
      await readSequentially(tokenizer, 4, 100);
      assert.deepEqual(calls, [
        [0, 32],
        [32, 64],
        [900, 32],
        [96, 128]
      ]);
      await tokenizer.close();
    });

    it('grows until it reads ahead of sequential reads larger than windowSize', async () => {
      const source = fromBuffer(data);
      const calls = spyOnPeeks(source);
      const tokenizer = new ReadAheadTokenizer(source, { windowSize: 16, maxWindowSize: 256 });
      await readSequentially(tokenizer, 64, 640);
      assert.deepEqual(calls, [
        [0, 64],
        [64, 64],
        [128, 64],
        [192, 128],
        [320, 256],
        [576, 256]
      ]);
      await tokenizer.close();
    });

    it('does not grow from the length of a large read or a prefetched range', async () => {
      const source = fromBuffer(data);
      const calls = spyOnPeeks(source);
      const tokenizer = new ReadAheadTokenizer(source, { windowSize: 16, maxWindowSize: 512 });
      await tokenizer.readBuffer(new Uint8Array(300));
      await tokenizer.readBuffer(new Uint8Array(4));
      tokenizer.prefetch(500, 200);
      await tokenizer.readBuffer(new Uint8Array(4), { position: 500 });
      await tokenizer.readBuffer(new Uint8Array(4), { position: 700 });
      assert.deepEqual(calls, [
        [0, 300],
        [300, 32],
        [500, 200],
        [700, 32]
      ]);
      await tokenizer.close();
    });

    it('limits the growth to maxBufferSize', async () => {
      const source = fromBuffer(data);
      const calls = spyOnPeeks(source);
      const tokenizer = new ReadAheadTokenizer(source, { windowSize: 32, maxWindowSize: 256, maxBufferSize: 48 });
      await readSequentially(tokenizer, 4, 128);
      assert.deepEqual(calls, [
        [0, 32],
        [32, 48],
        [80, 48]
      ]);
      await tokenizer.close();
    });

    it('rejects an invalid maxWindowSize', () => {
      const source = fromBuffer(data);
      for (const maxWindowSize of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(() => new ReadAheadTokenizer(source, { maxWindowSize }), RangeError, 'maxWindowSize');
      }
      for (const options of [{ windowSize: 64, maxWindowSize: 32 }, { maxWindowSize: 1024 }]) {
        assert.throws(() => new ReadAheadTokenizer(source, options), RangeError, 'must not be less than windowSize');
      }
    });
  });

  describe('prefetch()', () => {
    it('reads ranges in parallel, before the parser asks for them', async () => {
      const source = fromBuffer(data);
      const calls = spyOnPeeks(source);
      const tokenizer = new ReadAheadTokenizer(source, { windowSize: 32 });
      tokenizer.prefetch(0, 32);
      tokenizer.prefetch(1008, 64);
      // A range which is already being read is not read again
      tokenizer.prefetch(8, 8);
      assert.deepEqual(calls, [
        [0, 32],
        [1008, 16]
      ]);

      const buffer = new Uint8Array(4);
      await tokenizer.readBuffer(buffer);
      assert.deepEqual(buffer, data.subarray(0, 4));
      await tokenizer.peekBuffer(buffer, { position: 1020 });
      assert.deepEqual(buffer, data.subarray(1020));
      tokenizer.prefetch(1010, 4);
      assert.lengthOf(calls, 2);
      await tokenizer.close();
    });

    it('accepts a range larger than the window, up to maxBufferSize', async () => {
      const source = fromBuffer(data);
      const calls = spyOnPeeks(source);
      const tokenizer = new ReadAheadTokenizer(source, { windowSize: 16, maxBufferSize: 256 });
      tokenizer.prefetch(100, 256);
      const buffer = new Uint8Array(200);
      assert.strictEqual(await tokenizer.peekBuffer(buffer, { position: 120 }), 200);
      assert.deepEqual(buffer, data.subarray(120, 320));
      assert.lengthOf(calls, 1);
      assert.throws(() => tokenizer.prefetch(0, 257), BufferSizeError);
      assert.throws(() => tokenizer.prefetch(-1, 4), RangeError);
      await tokenizer.close();
    });

    it('ignores a range beyond the end of the source', async () => {
      const source = fromBuffer(data);
      const calls = spyOnPeeks(source);
      const tokenizer = new ReadAheadTokenizer(source);
      tokenizer.prefetch(1024, 16);
      tokenizer.prefetch(4096, 16);
      tokenizer.prefetch(0, 0);
      assert.lengthOf(calls, 0);
      await tokenizer.close();
    });

    it('reports a failed prefetch when those bytes are read', async () => {
      const source = fromBuffer(data);
      const failure = new Error('read failed');
      source.peekBuffer = () => Promise.reject(failure);
      const tokenizer = new ReadAheadTokenizer(source, { windowSize: 32 });
      tokenizer.prefetch(0, 32);
      assert.strictEqual(await rejection(tokenizer.readBuffer(new Uint8Array(4))), failure);
      assert.strictEqual(tokenizer.position, 0);
      await tokenizer.close();
    });

    it('lets close() wait for a prefetch before invoking onClose', async () => {
      const source = fromBuffer(data);
      const events: string[] = [];
      const peekBuffer = source.peekBuffer.bind(source);
      source.peekBuffer = async (buffer, options) => {
        await new Promise(resolve => setTimeout(resolve, 5));
        events.push('read');
        return peekBuffer(buffer, options);
      };
      const close = source.close.bind(source);
      source.close = () => {
        events.push('source closed');
        return close();
      };
      // Hand the source over to the read-ahead tokenizer
      const tokenizer = new ReadAheadTokenizer(source, { onClose: () => source.close() });
      tokenizer.prefetch(0, 64);
      await Promise.all([tokenizer.close(), tokenizer.close()]);
      assert.deepEqual(events, ['read', 'source closed']);
    });

    it('does not start a prefetch once closed', async () => {
      const source = fromBuffer(data);
      const tokenizer = new ReadAheadTokenizer(source);
      await tokenizer.close();
      const calls = spyOnPeeks(source);
      tokenizer.prefetch(0, 64);
      assert.lengthOf(calls, 0);
    });
  });

  describe('end of the source', () => {
    it('rejects an exact read across the end and allows a partial one', async () => {
      const tokenizer = new ReadAheadTokenizer(fromBuffer(data), { windowSize: 32 });
      const buffer = new Uint8Array(8);
      assert.instanceOf(await rejection(tokenizer.readBuffer(buffer, { position: 1020 })), EndOfStreamError);
      assert.strictEqual(tokenizer.position, 0);
      assert.strictEqual(await tokenizer.readBuffer(buffer, { position: 1020, mayBeLess: true }), 4);
      assert.deepEqual(buffer.subarray(0, 4), data.subarray(1020));
      assert.strictEqual(tokenizer.position, 1024);
      assert.strictEqual(await tokenizer.peekBuffer(buffer, { position: 2000, mayBeLess: true }), 0);
      assert.instanceOf(await rejection(tokenizer.readToken(Token.UINT32_BE)), EndOfStreamError);
      await tokenizer.close();
    });

    it('follows the physical end when the advertised size is too large or too small', async () => {
      const source = fromBuffer(Uint8Array.of(10, 11, 12));
      source.fileInfo.size = 8;
      const tokenizer = new ReadAheadTokenizer(source, { windowSize: 16 });
      const buffer = new Uint8Array(2);
      assert.instanceOf(await rejection(tokenizer.peekBuffer(buffer, { position: 2 })), EndOfStreamError);
      assert.strictEqual(await tokenizer.peekBuffer(buffer, { position: 2, mayBeLess: true }), 1);
      assert.strictEqual(buffer[0], 12);

      // Nothing to keep from a read which starts at the physical end
      assert.strictEqual(await tokenizer.peekBuffer(buffer, { position: 4, mayBeLess: true }), 0);
      assert.instanceOf(await rejection(tokenizer.peekBuffer(buffer, { position: 4 })), EndOfStreamError);

      source.fileInfo.size = 1;
      assert.strictEqual(await tokenizer.readBuffer(buffer, { position: 1 }), 2);
      assert.deepEqual([...buffer], [11, 12]);
      await tokenizer.close();
    });
  });

  describe('options and lifecycle', () => {
    it('limits the window to maxBufferSize and applies the limit to tokens', async () => {
      const source = fromBuffer(data);
      const calls = spyOnPeeks(source);
      const tokenizer = new ReadAheadTokenizer(source, { maxBufferSize: 8 });
      await tokenizer.readNumber(Token.UINT8);
      assert.deepEqual(calls, [[0, 8]]);
      assert.instanceOf(await rejection(tokenizer.readToken({ len: 9, get: () => 0 })), BufferSizeError);
      await tokenizer.close();
    });

    it('rejects invalid options and a source without random access', () => {
      const source = fromBuffer(data);
      for (const options of [{ windowSize: 0 }, { windowSize: 1.5 }, { maxWindows: 0 }, { maxWindows: -1 }]) {
        assert.throws(() => new ReadAheadTokenizer(source, options), RangeError);
      }
      assert.throws(() => new ReadAheadTokenizer(source, { abortSignal: AbortSignal.abort() }), AbortError);
    });

    it('rejects a stream tokenizer', async () => {
      const stream = await fromStream(Readable.from([data]), { fileInfo: { size: data.length } });
      try {
        assert.throws(
          () => new ReadAheadTokenizer(stream as unknown as IRandomAccessTokenizer),
          TypeError,
          'Read-ahead requires a random-access tokenizer'
        );
      } finally {
        await stream.close();
      }
    });

    for (const cancel of ['abort()', 'the abort signal', 'the abort signal, aborted as close() is called'] as const) {
      it(`lets ${cancel} reach the source while close() waits for a prefetch`, async () => {
        const source = fromBuffer(data);
        let aborts = 0;
        let release: () => void = () => undefined;
        // A read which settles only when the source is aborted
        source.peekBuffer = () =>
          new Promise<number>((_, reject) => {
            release = () => reject(new AbortError());
          });
        source.abort = async () => {
          aborts++;
          release();
        };
        const controller = new AbortController();
        const tokenizer = new ReadAheadTokenizer(source, { abortSignal: controller.signal });
        tokenizer.prefetch(0, 64);
        const closed = tokenizer.close();
        if (cancel !== 'the abort signal, aborted as close() is called') {
          // Let close() start waiting for the prefetch
          await Promise.resolve();
          assert.strictEqual(aborts, 0);
        }
        if (cancel === 'abort()') {
          await tokenizer.abort();
        } else {
          controller.abort();
        }
        await closed;
        assert.strictEqual(aborts, 1);
        // Once closed, the source is left alone
        await tokenizer.abort();
        controller.abort();
        assert.strictEqual(aborts, 1);
      });
    }

    it('does not report a failing source abort from the signal while closing', async () => {
      const source = fromBuffer(data);
      let release: () => void = () => undefined;
      source.peekBuffer = () =>
        new Promise<number>(resolve => {
          release = () => resolve(0);
        });
      source.abort = async () => {
        release();
        throw new Error('abort failed');
      };
      const controller = new AbortController();
      const tokenizer = new ReadAheadTokenizer(source, { abortSignal: controller.signal });
      tokenizer.prefetch(0, 64);
      const closed = tokenizer.close();
      await Promise.resolve();
      controller.abort();
      // The signal has nobody to report to; close() completes
      await closed;
    });

    it('detaches the abort signal when close() completes', async () => {
      const source = fromBuffer(data);
      let aborts = 0;
      source.abort = async () => {
        aborts++;
      };
      const controller = new AbortController();
      const tokenizer = new ReadAheadTokenizer(source, { abortSignal: controller.signal });
      await tokenizer.close();
      controller.abort();
      await Promise.resolve();
      assert.strictEqual(aborts, 0);
    });

    it('leaves the source alone when aborted right after close() has waited for a prefetch', async () => {
      const source = fromBuffer(data);
      const { signal } = new AbortController();
      const tokenizer = new ReadAheadTokenizer(source, { abortSignal: signal });
      tokenizer.prefetch(0, 64);

      // close() detaches the signal when it starts, and again once the prefetch is done: abort directly after that
      let detached = 0;
      let aborted: Promise<void> | undefined;
      const removeEventListener = signal.removeEventListener.bind(signal);
      signal.removeEventListener = (...args: Parameters<AbortSignal['removeEventListener']>) => {
        removeEventListener(...args);
        if (++detached === 2) {
          queueMicrotask(() => {
            aborted = tokenizer.abort();
          });
        }
      };
      await tokenizer.close();

      assert.isDefined(aborted, 'abort() must have been called during close()');
      await aborted;
      assert.strictEqual(await source.readToken(Token.UINT8), data[0], 'the source must remain usable');
    });

    it('propagates abort() and the abort signal to the source', async () => {
      for (const useSignal of [false, true]) {
        const source = fromBuffer(data);
        const events: string[] = [];
        source.abort = async () => {
          events.push('abort');
        };
        source.close = async () => {
          events.push('close');
        };
        const controller = new AbortController();
        const tokenizer = new ReadAheadTokenizer(source, { abortSignal: controller.signal });
        if (useSignal) {
          controller.abort();
        } else {
          await tokenizer.abort();
        }
        assert.deepEqual(events, ['abort']);
        await tokenizer.close();
        assert.deepEqual(events, ['abort']);
      }
    });

    it('leaves the source open and unaborted when closed', async () => {
      const source = fromBuffer(data);
      const events: string[] = [];
      source.abort = async () => {
        events.push('abort');
      };
      source.close = async () => {
        events.push('close');
      };
      const tokenizer = new ReadAheadTokenizer(source);
      await tokenizer.readNumber(Token.UINT8);
      await tokenizer.close();
      assert.deepEqual(events, []);
    });

    it('leaves a file source usable until the caller closes it', async () => {
      const filePath = fileURLToPath(new URL('resources/id3v1.mp3', import.meta.url));
      const file = await fromFile(filePath);
      const tokenizer = new ReadAheadTokenizer(file);
      const expected = await tokenizer.readNumber(Token.UINT8);
      await tokenizer.close();
      assert.strictEqual(await file.readNumber(Token.UINT8), expected);
      await file.close();
      assert.instanceOf(await rejection(file.peekBuffer(new Uint8Array(1))), Error);
    });

    it('treats a zero-length read as a no-op', async () => {
      const source = fromBuffer(data);
      const calls = spyOnPeeks(source);
      const tokenizer = new ReadAheadTokenizer(source);
      assert.strictEqual(await tokenizer.readBuffer(new Uint8Array(0), { position: 10 }), 0);
      assert.strictEqual(await tokenizer.peekBuffer(new Uint8Array(4), { length: 0 }), 0);
      assert.strictEqual(tokenizer.position, 10);
      assert.lengthOf(calls, 0);
      await tokenizer.close();
    });
  });

  for (const [name, factory] of Object.entries({
    buffer: async () => fromBuffer(data),
    blob: async () => fromBlob(new Blob([data])),
    file: async () => fromFile(fileURLToPath(new URL('resources/id3v1.mp3', import.meta.url)))
  })) {
    it(`returns the same bytes as its ${name} source`, async () => {
      const reference = await factory();
      const source = await factory();
      const tokenizer = new ReadAheadTokenizer(source, { windowSize: 48, maxWindows: 2 });
      const size = reference.fileInfo.size;
      tokenizer.prefetch(0, 48);
      tokenizer.prefetch(Math.max(0, size - 128), 128);
      try {
        // Small tokens, a jump to the tail, a large read and a backward seek
        const steps: [number, number][] = [
          [0, 4],
          [4, 10],
          [size - 128, 3],
          [size - 125, 30],
          [20, 100],
          [10, 1],
          [44, 8],
          [size - 4, 4]
        ];
        for (const [position, length] of steps) {
          const expected = new Uint8Array(length);
          const actual = new Uint8Array(length);
          await reference.readBuffer(expected, { position });
          await tokenizer.readBuffer(actual, { position });
          assert.deepEqual(actual, expected, `bytes at ${position}`);
          assert.strictEqual(tokenizer.position, reference.position);
        }
      } finally {
        await tokenizer.close();
        await source.close();
        await reference.close();
      }
    });
  }
});
