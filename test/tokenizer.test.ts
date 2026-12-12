import nodeAssert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import { createReadStream, type ReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import Path, { dirname } from 'node:path';
import process from 'node:process';
import { PassThrough, Readable } from 'node:stream';
import { setImmediate as waitForImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import * as Token from 'token-types';
import { stringToUint8Array } from 'uint8array-extras';
import { assert, describe, expect, it } from 'vitest';
import { fromStream as coreFromStream } from '../lib/core.js';
import {
  AbortError,
  fromBlob,
  fromBuffer,
  fromFile,
  fromStream,
  fromWebStream,
  type IRandomAccessTokenizer,
  type ITokenizer
} from '../lib/index.js';
import { EndOfStreamError, type IStreamReader, makeWebStreamReader, StreamReader } from '../lib/stream/index.js';
import {
  DelayedStream,
  errorLike,
  makeByteReadableStreamFromFile,
  SourceStream,
  stringToReadableStream
} from './util.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const [nodeMajorVersion] = process.versions.node.split('.').map(Number);
const isBun = Boolean(process.versions.bun);

interface ITokenizerTest {
  name: string;
  loadTokenizer: (testFile: string, delay?: number, abortSignal?: AbortSignal) => Promise<ITokenizer>;
  hasFileInfo: boolean;
  abortable: boolean;
  randomRead: boolean;
}

interface StreamFactorySuite {
  description: string;
  isDefaultWebReader?: true;
  fromString: (input: string, delay?: number) => IStreamReader;
}

function getResourcePath(testFile: string) {
  return Path.join(__dirname, 'resources', testFile);
}

async function getTokenizerWithData(
  testData: string,
  test: ITokenizerTest,
  delay?: number,
  abortSignal?: AbortSignal
): Promise<ITokenizer> {
  const testPath = getResourcePath('tmp.dat');
  await fs.writeFile(testPath, testData, { encoding: 'latin1' });
  return test.loadTokenizer('tmp.dat', delay, abortSignal);
}

const latin1TextDecoder = new TextDecoder('latin1');

function closeNodeStream(stream: ReadStream): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    stream.close(err => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

describe('Matrix tests', () => {
  const tokenizerTests: ITokenizerTest[] = [
    {
      name: 'fromStream()',
      loadTokenizer: async (testFile, delay, abortSignal?: AbortSignal) => {
        const stream = createReadStream(getResourcePath(testFile));
        const delayedStream = new DelayedStream(stream, delay);
        return fromStream(delayedStream, { abortSignal });
      },
      hasFileInfo: true,
      abortable: true,
      randomRead: false
    },
    {
      name: 'fromWebStream()',
      loadTokenizer: async (testFile, delay, abortSignal?: AbortSignal) => {
        const fileStream = makeByteReadableStreamFromFile(Path.join(__dirname, 'resources', testFile), delay);
        return fromWebStream(fileStream, { abortSignal });
      },
      hasFileInfo: false,
      abortable: true,
      randomRead: false
    },
    {
      name: 'fromFile()',
      loadTokenizer: async (testFile, _delay, abortSignal) => {
        return fromFile(Path.join(__dirname, 'resources', testFile), { abortSignal });
      },
      hasFileInfo: true,
      abortable: false,
      randomRead: true
    },
    {
      abortable: false,
      hasFileInfo: true,
      loadTokenizer: async (testFile, _delay, abortSignal) => {
        const data = await fs.readFile(Path.join(__dirname, 'resources', testFile));
        return fromBuffer(data, { abortSignal });
      },
      name: 'fromBuffer()',
      randomRead: true
    },
    {
      name: 'fromBlob()',
      loadTokenizer: async (testFile, _delay, abortSignal) => {
        const path = Path.join(__dirname, 'resources', testFile);
        const blob =
          nodeMajorVersion >= 20
            ? await (await import('node:fs')).openAsBlob(path)
            : new Blob([await fs.readFile(path)]);
        return fromBlob(blob, { abortSignal });
      },
      hasFileInfo: true,
      abortable: false,
      randomRead: true
    }
  ];

  tokenizerTests
    // .filter((x, n) => n === 1)
    .forEach(tokenizerType => {
      describe(tokenizerType.name, () => {
        for (const method of ['readBuffer', 'peekBuffer'] as const) {
          describe(`${method} completion contract`, () => {
            const reading = method === 'readBuffer';
            for (const length of [undefined, 2]) {
              it(`writes only the requested subarray region (length ${length})`, async () => {
                const target = new Uint8Array(8).fill(0xee);
                const tokenizer = await getTokenizerWithData('abcdef', tokenizerType);
                try {
                  const count = await tokenizer[method](target.subarray(1, 7), { length });
                  assert.strictEqual(count, length ?? 6);
                  assert.deepEqual(
                    target.subarray(1, 1 + count),
                    new TextEncoder().encode('abcdef').subarray(0, count)
                  );
                  assert.isTrue(target.subarray(1 + count).every(byte => byte === 0xee));
                  assert.strictEqual(target[0], 0xee);
                  assert.strictEqual(tokenizer.position, reading ? count : 0);
                } finally {
                  await tokenizer.close();
                }
              });
            }

            it('honors an explicit position without writing outside the result', async () => {
              const target = new Uint8Array(7).fill(0xee);
              const tokenizer = await getTokenizerWithData('abcdef', tokenizerType);
              try {
                assert.strictEqual(await tokenizer[method](target.subarray(1, 6), { position: 1 }), 5);
                assert.deepEqual(target, Uint8Array.of(0xee, 98, 99, 100, 101, 102, 0xee));
                assert.strictEqual(tokenizer.position, reading ? 6 : 0);
              } finally {
                await tokenizer.close();
              }
            });

            it('returns only the valid prefix in partial mode and preserves caller memory', async () => {
              const target = new Uint8Array(6).fill(0xee);
              const tokenizer = await getTokenizerWithData('abc', tokenizerType);
              try {
                assert.strictEqual(await tokenizer[method](target.subarray(1, 5), { mayBeLess: true }), 3);
                assert.deepEqual(target, Uint8Array.of(0xee, 97, 98, 99, 0xee, 0xee));
                assert.strictEqual(tokenizer.position, reading ? 3 : 0);
                target.fill(0xff);
                if (!reading) {
                  assert.strictEqual(await tokenizer.peekBuffer(target, { length: 3 }), 3);
                  assert.deepEqual(target.subarray(0, 3), new TextEncoder().encode('abc'));
                  assert.strictEqual(tokenizer.position, 0);
                  assert.strictEqual(await tokenizer.readBuffer(target, { length: 3 }), 3);
                }
                assert.strictEqual(await tokenizer[method](target, { mayBeLess: true }), 0);
                assert.isTrue(target.subarray(3).every(byte => byte === 0xff));
                assert.strictEqual(tokenizer.position, 3);
              } finally {
                await tokenizer.close();
              }
            });

            it('preserves backend-specific exact EOF progress', async () => {
              const target = new Uint8Array(6).fill(0xee);
              const tokenizer = await getTokenizerWithData('abc', tokenizerType);
              const prechecksEof = tokenizerType.name === 'fromBuffer()' || tokenizerType.name === 'fromBlob()';
              try {
                await expect(tokenizer[method](target.subarray(1, 5))).rejects.toThrow(EndOfStreamError);
                assert.deepEqual(
                  target,
                  prechecksEof ? new Uint8Array(6).fill(0xee) : Uint8Array.of(0xee, 97, 98, 99, 0xee, 0xee)
                );
                assert.strictEqual(tokenizer.position, reading && !prechecksEof ? 3 : 0);
                if (!reading || prechecksEof) {
                  target.fill(0xff);
                  assert.strictEqual(await tokenizer.readBuffer(target, { length: 3 }), 3);
                  assert.deepEqual(target.subarray(0, 3), new TextEncoder().encode('abc'));
                }
              } finally {
                await tokenizer.close();
              }
            });

            if (!reading) {
              it('preserves forward-peek EOF copy policy and retained input', async () => {
                const target = new Uint8Array(5).fill(0xee);
                const tokenizer = await getTokenizerWithData('abc', tokenizerType);
                try {
                  await expect(tokenizer.peekBuffer(target.subarray(1, 4), { position: 1 })).rejects.toThrow(
                    EndOfStreamError
                  );
                  assert.strictEqual(tokenizer.position, 0);
                  assert.deepEqual(
                    target,
                    tokenizerType.name === 'fromFile()'
                      ? Uint8Array.of(0xee, 98, 99, 0xee, 0xee)
                      : new Uint8Array(5).fill(0xee)
                  );
                  target.fill(0xff);
                  assert.strictEqual(await tokenizer.readBuffer(target, { length: 3 }), 3);
                  assert.deepEqual(target.subarray(0, 3), new TextEncoder().encode('abc'));
                } finally {
                  await tokenizer.close();
                }
              });
            }

            it('returns zero for empty requests but still honors read positioning', async () => {
              const target = Uint8Array.of(0xee);
              const tokenizer = await getTokenizerWithData('abc', tokenizerType);
              try {
                assert.strictEqual(await tokenizer[method](target, { length: 0, position: 2 }), 0);
                assert.deepEqual(target, Uint8Array.of(0xee));
                assert.strictEqual(tokenizer.position, reading ? 2 : 0);
                assert.strictEqual(await tokenizer.readNumber(Token.UINT8), reading ? 99 : 97);
              } finally {
                await tokenizer.close();
              }
            });
          });
        }

        it('does not enable partial token decoding with the legacy peekToken argument', async () => {
          const tokenizer = await getTokenizerWithData('ab', tokenizerType);
          try {
            await expect(
              tokenizer.peekToken({ len: 3, get: () => assert.fail('must not decode partial input') }, undefined, true)
            ).rejects.toThrow(EndOfStreamError);
            assert.strictEqual(tokenizer.position, 0);
            assert.strictEqual(await tokenizer.readNumber(Token.UINT8), 97);
          } finally {
            await tokenizer.close();
          }
        });

        it('should decode buffer', async () => {
          const rst = await getTokenizerWithData('\x05peter', tokenizerType);
          // should decode UINT8 from chunk
          assert.strictEqual(rst.position, 0);
          let value: string | number = await rst.readToken(Token.UINT8);
          assert.strictEqual(typeof value, 'number');
          assert.strictEqual(value, 5, '0x05 == 5');
          // should decode string from chunk
          assert.strictEqual(rst.position, 1);
          value = await rst.readToken(new Token.StringType(5, 'utf-8'));
          assert.strictEqual(typeof value, 'string');
          assert.strictEqual(value, 'peter');
          assert.strictEqual(rst.position, 6);
          // should should reject at the end of the stream
          try {
            await rst.readToken(Token.UINT8);
            assert.fail('Should reject due to end-of-stream');
          } catch (err) {
            assert.instanceOf(err, EndOfStreamError);
          } finally {
            await rst.close();
          }
        });

        it('should be able to read from an absolute offset', async () => {
          const rst = await getTokenizerWithData('\x05peter', tokenizerType);
          // should decode UINT8 from chunk
          assert.strictEqual(rst.position, 0);
          const value: string | number = await rst.readToken(new Token.StringType(5, 'utf-8'), 1);
          assert.strictEqual(typeof value, 'string');
          assert.strictEqual(value, 'peter');
          assert.strictEqual(rst.position, 6);

          try {
            await rst.readToken(Token.UINT8);
            assert.fail('Should reject due to end-of-stream');
          } catch (err) {
            assert.instanceOf(err, EndOfStreamError);
          } finally {
            await rst.close();
          }
        });

        it('should pick length from buffer, if length is not explicit defined', async () => {
          const rst = await getTokenizerWithData('\x05peter', tokenizerType);

          const buf = new Uint8Array(4);

          // should decode UINT8 from chunk
          assert.strictEqual(rst.position, 0);
          const bufferLength = await rst.readBuffer(buf);
          assert.strictEqual(bufferLength, buf.length);
          assert.strictEqual(rst.position, buf.length);
          await rst.close();
        });

        it('should contain fileSize if constructed from file-read-stream', async () => {
          if (tokenizerType.hasFileInfo) {
            const rst = await tokenizerType.loadTokenizer('test1.dat');
            assert.strictEqual(rst.fileInfo.size, 16, ' ReadStreamTokenizer.fileSize.size');
            await rst.close();
          }
        });

        describe('Parsing binary numbers', () => {
          for (const [name, token] of [
            ['Float80_BE', Token.Float80_BE],
            ['Float80_LE', Token.Float80_LE]
          ] as const) {
            it(`reads and repeatedly peeks ${name} through number helpers`, async () => {
              const values = [1, -2.5, Math.PI];
              const data = new Uint8Array(values.length * (token.len + 1));
              for (const [index, value] of values.entries()) {
                const offset = index * (token.len + 1);
                token.put(data, offset, value);
                data[offset + token.len] = 42;
              }
              const input = Array.from(data, byte => String.fromCharCode(byte)).join('');
              const tokenizer = await getTokenizerWithData(input, tokenizerType);
              try {
                for (const [index, value] of values.entries()) {
                  const position = index * (token.len + 1);
                  assert.strictEqual(await tokenizer.peekNumber(token), value);
                  assert.strictEqual(await tokenizer.peekNumber(token), value);
                  assert.strictEqual(tokenizer.position, position);
                  assert.strictEqual(await tokenizer.readNumber(token), value);
                  assert.strictEqual(tokenizer.position, position + token.len);
                  assert.strictEqual(await tokenizer.peekNumber(Token.UINT8), 42);
                  assert.strictEqual(await tokenizer.readNumber(Token.UINT8), 42);
                }
                assert.strictEqual(tokenizer.position, data.length);
              } finally {
                await tokenizer.close();
              }
            });

            for (const method of ['readNumber', 'peekNumber'] as const) {
              it(`reports EOF for truncated ${name} in ${method}`, async () => {
                const tokenizer = await getTokenizerWithData('\x00'.repeat(token.len - 1), tokenizerType);
                try {
                  await expect(tokenizer[method](token)).rejects.toThrow(EndOfStreamError);
                  if (method === 'peekNumber') {
                    assert.strictEqual(tokenizer.position, 0);
                    assert.strictEqual(await tokenizer.readNumber(Token.UINT8), 0);
                  }
                } finally {
                  await tokenizer.close();
                }
              });
            }
          }

          it('should encode signed 8-bit integer (INT8)', () => {
            const b = new Uint8Array(1);

            Token.INT8.put(b, 0, 0x00);
            assert.deepEqual(b, Uint8Array.from([0x00]));

            Token.INT8.put(b, 0, 0x22);
            assert.deepEqual(b, Uint8Array.from([0x22]));

            Token.INT8.put(b, 0, -0x22);
            assert.deepEqual(b, Uint8Array.from([0xde]));
          });

          it('should decode signed 8-bit integer (INT8)', async () => {
            const rst = await getTokenizerWithData('\x00\x7f\x80\xff\x81', tokenizerType);

            let value: number = await rst.readToken(Token.INT8);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0, 'INT8 #1 == 0');
            value = await rst.readToken(Token.INT8);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 127, 'INT8 #2 == 127');
            value = await rst.readToken(Token.INT8);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, -128, 'INT8 #3 == -128');
            value = await rst.readToken(Token.INT8);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, -1, 'INT8 #4 == -1');
            value = await rst.readToken(Token.INT8);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, -127, 'INT8 #5 == -127');

            await rst.close();
          });

          it('should encode signed 16-bit big-endian integer (INT16_BE)', () => {
            const b = new Uint8Array(2);

            Token.INT16_BE.put(b, 0, 0x00);
            assert.deepEqual(b, Uint8Array.from([0x00, 0x00]));

            Token.INT16_BE.put(b, 0, 0x0f0b);
            assert.deepEqual(b, Uint8Array.from([0x0f, 0x0b]));

            Token.INT16_BE.put(b, 0, -0x0f0b);
            assert.deepEqual(b, Uint8Array.from([0xf0, 0xf5]));
          });

          it('should decode signed 16-bit big-endian integer (INT16_BE)', async () => {
            const rst = await getTokenizerWithData('\x0a\x1a\x00\x00\xff\xff\x80\x00', tokenizerType);

            let value: number = await rst.readToken(Token.INT16_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 2586, 'INT16_BE#1');
            value = await rst.readToken(Token.INT16_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0, 'INT16_BE#2');
            value = await rst.readToken(Token.INT16_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, -1, 'INT16_BE#3');
            value = await rst.readToken(Token.INT16_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, -32768, 'INT16_BE#4');

            await rst.close();
          });

          it('should encode signed 24-bit big-endian integer (INT24_BE)', async () => {
            const b = new Uint8Array(3);

            Token.INT24_BE.put(b, 0, 0x00);
            assert.deepEqual(b, Uint8Array.from([0x00, 0x00, 0x00]));

            Token.INT24_BE.put(b, 0, 0x0f0ba0);
            assert.deepEqual(b, Uint8Array.from([0x0f, 0x0b, 0xa0]));

            Token.INT24_BE.put(b, 0, -0x0f0bcc);
            assert.deepEqual(b, Uint8Array.from([0xf0, 0xf4, 0x34]));
          });

          it('should decode signed 24-bit big-endian integer (INT24_BE)', async () => {
            const rst = await getTokenizerWithData('\x00\x00\x00\xff\xff\xff\x10\x00\xff\x80\x00\x00', tokenizerType);

            let value: number = await rst.readToken(Token.INT24_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0, 'INT24_BE#1');
            value = await rst.readToken(Token.INT24_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, -1, 'INT24_BE#2');
            value = await rst.readToken(Token.INT24_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 1048831, 'INT24_BE#3');
            value = await rst.readToken(Token.INT24_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, -8388608, 'INT24_BE#4');
            await rst.close();
          });

          // ToDo: test decoding: INT24_LE

          it('should encode signed 32-bit big-endian integer (INT32_BE)', () => {
            const b = new Uint8Array(4);

            Token.INT32_BE.put(b, 0, 0x00);
            assert.deepEqual(b, Uint8Array.from([0x00, 0x00, 0x00, 0x00]));

            Token.INT32_BE.put(b, 0, 0x0f0bcca0);
            assert.deepEqual(b, Uint8Array.from([0x0f, 0x0b, 0xcc, 0xa0]));

            Token.INT32_BE.put(b, 0, -0x0f0bcca0);
            assert.deepEqual(b, Uint8Array.from([0xf0, 0xf4, 0x33, 0x60]));
          });

          it('should decode signed 32-bit big-endian integer (INT32_BE)', async () => {
            const rst = await getTokenizerWithData(
              '\x00\x00\x00\x00\xff\xff\xff\xff\x00\x10\x00\xff\x80\x00\x00\x00',
              tokenizerType
            );

            let value: number = await rst.readToken(Token.INT32_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0, 'INT32_BE #1');
            value = await rst.readToken(Token.INT32_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, -1, 'INT32_BE #2');
            value = await rst.readToken(Token.INT32_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 1048831, 'INT32_BE #3');
            value = await rst.readToken(Token.INT32_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, -2147483648, 'INT32_BE #4');
            await rst.close();
          });

          it('should encode signed 8-bit big-endian integer (INT8)', () => {
            const b = new Uint8Array(1);

            Token.UINT8.put(b, 0, 0x00);
            assert.deepEqual(b, Uint8Array.from([0x00]));

            Token.UINT8.put(b, 0, 0xff);
            assert.deepEqual(b, Uint8Array.from([0xff]));
          });

          it('should decode unsigned 8-bit integer (UINT8)', async () => {
            const rst = await getTokenizerWithData('\x00\x1a\xff', tokenizerType);

            let value: number = await rst.readToken(Token.UINT8);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0, 'UINT8 #1');
            value = await rst.readToken(Token.UINT8);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 26, 'UINT8 #2');
            value = await rst.readToken(Token.UINT8);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 255, 'UINT8 #3');
            await rst.close();
          });

          it('should encode unsigned 16-bit big-endian integer (UINT16_LE)', () => {
            const b = new Uint8Array(4);

            Token.UINT16_LE.put(b, 0, 0x00);
            Token.UINT16_LE.put(b, 2, 0xffaa);
            assert.deepEqual(b, Uint8Array.from([0x00, 0x00, 0xaa, 0xff]));
          });

          it('should encode unsigned 16-bit little-endian integer (UINT16_BE)', () => {
            const b = new Uint8Array(4);
            Token.UINT16_BE.put(b, 0, 0xf);
            Token.UINT16_BE.put(b, 2, 0xffaa);
            assert.deepEqual(b, Uint8Array.from([0x00, 0x0f, 0xff, 0xaa]));
          });

          it('should encode unsigned 16-bit mixed little/big-endian integers', () => {
            const b = new Uint8Array(4);
            Token.UINT16_BE.put(b, 0, 0xffaa);
            Token.UINT16_LE.put(b, 2, 0xffaa);
            assert.deepEqual(b, Uint8Array.from([0xff, 0xaa, 0xaa, 0xff]));
          });

          it('should decode unsigned mixed 16-bit big/little-endian integer', async () => {
            const rst = await getTokenizerWithData('\x1a\x00\x1a\x00\x1a\x00\x1a\x00', tokenizerType);

            let value: number = await rst.readToken(Token.UINT16_LE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x001a, 'UINT16_LE #1');
            value = await rst.readToken(Token.UINT16_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x1a00, 'UINT16_BE #2');
            value = await rst.readToken(Token.UINT16_LE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x001a, 'UINT16_BE #3');
            value = await rst.readToken(Token.UINT16_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x1a00, 'UINT16_LE #4');

            await rst.close();
          });

          it('should encode unsigned 24-bit little-endian integer (UINT24_LE)', () => {
            const b = new Uint8Array(3);

            Token.UINT24_LE.put(b, 0, 0x00);
            assert.deepEqual(b, Uint8Array.from([0x00, 0x000, 0x00]));

            Token.UINT24_LE.put(b, 0, 0xff);
            assert.deepEqual(b, Uint8Array.from([0xff, 0x00, 0x00]));

            Token.UINT24_LE.put(b, 0, 0xaabbcc);
            assert.deepEqual(b, Uint8Array.from([0xcc, 0xbb, 0xaa]));
          });

          it('should encode unsigned 24-bit big-endian integer (UINT24_BE)', () => {
            const b = new Uint8Array(3);

            Token.UINT24_BE.put(b, 0, 0x00);
            assert.deepEqual(b, Uint8Array.from([0x00, 0x00, 0x00]));

            Token.UINT24_BE.put(b, 0, 0xff);
            assert.deepEqual(b, Uint8Array.from([0x00, 0x00, 0xff]));

            Token.UINT24_BE.put(b, 0, 0xaabbcc);
            assert.deepEqual(b, Uint8Array.from([0xaa, 0xbb, 0xcc]));
          });

          it('should decode signed 24-bit big/little-endian integer (UINT24_LE/INT24_BE)', async () => {
            const rst = await getTokenizerWithData('\x1a\x1a\x00\x1a\x1a\x00\x1a\x1a\x00\x1a\x1a\x00', tokenizerType);

            let value: number = await rst.readToken(Token.UINT24_LE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x001a1a, 'INT24_LE#1');
            value = await rst.readToken(Token.UINT24_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x1a1a00, 'INT24_BE#2');
            value = await rst.readToken(Token.UINT24_LE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x001a1a, 'INT24_LE#3');
            value = await rst.readToken(Token.UINT24_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x1a1a00, 'INT24_BE#4');

            await rst.close();
          });

          it('should encode unsigned 32-bit little-endian integer (UINT32_LE)', () => {
            const b = new Uint8Array(4);

            Token.UINT32_LE.put(b, 0, 0x00);
            assert.deepEqual(b, Uint8Array.from([0x00, 0x00, 0x00, 0x00]));

            Token.UINT32_LE.put(b, 0, 0xff);
            assert.deepEqual(b, Uint8Array.from([0xff, 0x00, 0x00, 0x00]));

            Token.UINT32_LE.put(b, 0, 0xaabbccdd);
            assert.deepEqual(b, Uint8Array.from([0xdd, 0xcc, 0xbb, 0xaa]));
          });

          it('should encode unsigned 32-bit big-endian integer (INT32_BE)', () => {
            const b = new Uint8Array(4);

            Token.UINT32_BE.put(b, 0, 0x00);
            assert.deepEqual(b, Uint8Array.from([0x00, 0x00, 0x00, 0x00]));

            Token.UINT32_BE.put(b, 0, 0xff);
            assert.deepEqual(b, Uint8Array.from([0x00, 0x00, 0x00, 0xff]));

            Token.UINT32_BE.put(b, 0, 0xaabbccdd);
            assert.deepEqual(b, Uint8Array.from([0xaa, 0xbb, 0xcc, 0xdd]));
          });

          it('should decode unsigned 32-bit little/big-endian integer (UINT32_LE/UINT32_BE)', async () => {
            const rst = await getTokenizerWithData(
              '\x1a\x00\x1a\x00\x1a\x00\x1a\x00\x1a\x00\x1a\x00\x1a\x00\x1a\x00',
              tokenizerType
            );

            let value: number = await rst.readToken(Token.UINT32_LE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x001a001a, 'UINT24_LE #1');
            value = await rst.readToken(Token.UINT32_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x1a001a00, 'UINT32_BE #2');
            value = await rst.readToken(Token.UINT32_LE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x001a001a, 'UINT32_LE #3');
            value = await rst.readToken(Token.UINT32_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x1a001a00, 'UINT32_BE #4');

            await rst.close();
          });
        });

        it('Transparency', { timeout: 5000 }, async () => {
          const size = 10 * 1024;
          const buf = new Uint8Array(size);

          for (let i = 0; i < size; ++i) {
            buf[i] = i % 255;
          }

          const testFile = 'test2.dat';
          const pathTestFile = Path.join(__dirname, 'resources', testFile);
          await fs.writeFile(pathTestFile, buf);

          const rst = await tokenizerType.loadTokenizer(testFile);
          let expected = 0;

          try {
            let v: number;
            do {
              v = await rst.readNumber(Token.UINT8);
              assert.strictEqual(v, expected % 255, `offset=${expected}`);
              ++expected;
            } while (v > 0);
          } catch (err) {
            assert.instanceOf(err, EndOfStreamError);
            assert.strictEqual(expected, size, 'total number of parsed bytes');
          }

          await rst.close();
        });

        it('Handle peek token', async () => {
          async function peekOnData(tokenizer: ITokenizer): Promise<void> {
            assert.strictEqual(tokenizer.position, 0);

            let value = await tokenizer.peekToken<number>(Token.UINT32_LE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x001a001a, 'UINT24_LE #1');
            assert.strictEqual(tokenizer.position, 0);

            value = await tokenizer.peekToken(Token.UINT32_LE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x001a001a, 'UINT24_LE sequential peek #2');
            assert.strictEqual(tokenizer.position, 0);
            value = await tokenizer.readToken(Token.UINT32_LE);

            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x001a001a, 'UINT24_LE #3');
            assert.strictEqual(tokenizer.position, 4);
            value = await tokenizer.readToken(Token.UINT32_BE);
            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x1a001a00, 'UINT32_BE #4');
            assert.strictEqual(tokenizer.position, 8);
            value = await tokenizer.readToken(Token.UINT32_LE);

            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x001a001a, 'UINT32_LE #5');
            assert.strictEqual(tokenizer.position, 12);
            value = await tokenizer.readToken(Token.UINT32_BE);

            assert.strictEqual(typeof value, 'number');
            assert.strictEqual(value, 0x1a001a00, 'UINT32_BE #6');
            assert.strictEqual(tokenizer.position, 16);
          }

          const rst = await tokenizerType.loadTokenizer('test1.dat');

          if (rst.supportsRandomAccess()) {
            assert.strictEqual(rst.fileInfo.size, 16, 'check file size property');
          }
          await peekOnData(rst);
          await rst.close();
        });

        it('Overlapping peeks', async () => {
          const rst = await getTokenizerWithData('\x01\x02\x03\x04\x05', tokenizerType);
          const peekBuffer = new Uint8Array(3);
          const readBuffer = new Uint8Array(1);

          assert.strictEqual(0, rst.position);
          let len = await rst.peekBuffer(peekBuffer, { length: 3 }); // Peek #1
          assert.strictEqual(3, len);
          assert.deepEqual(peekBuffer, stringToUint8Array('\x01\x02\x03'), 'Peek #1');
          assert.strictEqual(rst.position, 0);
          len = await rst.readBuffer(readBuffer, { length: 1 }); // Read #1
          assert.strictEqual(len, 1);
          assert.strictEqual(rst.position, 1);
          assert.deepEqual(readBuffer, stringToUint8Array('\x01'), 'Read #1');
          len = await rst.peekBuffer(peekBuffer, { length: 3 }); // Peek #2
          assert.strictEqual(len, 3);
          assert.strictEqual(rst.position, 1);
          assert.deepEqual(peekBuffer, stringToUint8Array('\x02\x03\x04'), 'Peek #2');
          len = await rst.readBuffer(readBuffer, { length: 1 }); // Read #2
          assert.strictEqual(len, 1);
          assert.strictEqual(rst.position, 2);
          assert.deepEqual(readBuffer, stringToUint8Array('\x02'), 'Read #2');
          len = await rst.peekBuffer(peekBuffer, { length: 3 }); // Peek #3
          assert.strictEqual(len, 3);
          assert.strictEqual(rst.position, 2);
          assert.deepEqual(peekBuffer, stringToUint8Array('\x03\x04\x05'), 'Peek #3');
          len = await rst.readBuffer(readBuffer, { length: 1 }); // Read #3
          assert.strictEqual(len, 1);
          assert.strictEqual(rst.position, 3);
          assert.deepEqual(readBuffer, stringToUint8Array('\x03'), 'Read #3');
          len = await rst.peekBuffer(peekBuffer, { length: 2 }); // Peek #4
          assert.strictEqual(len, 2, '3 bytes requested to peek, only 2 bytes left');
          assert.strictEqual(rst.position, 3);
          assert.deepEqual(peekBuffer, stringToUint8Array('\x04\x05\x05'), 'Peek #4');
          len = await rst.readBuffer(readBuffer, { length: 1 }); // Read #4
          assert.strictEqual(len, 1);
          assert.strictEqual(rst.position, 4);
          assert.deepEqual(readBuffer, stringToUint8Array('\x04'), 'Read #4');

          await rst.close();
        });

        it('should be able to read at position ahead', async () => {
          const rst = await getTokenizerWithData('\x05peter', tokenizerType);
          // should decode string from chunk
          assert.strictEqual(rst.position, 0);
          const value = await rst.readToken(new Token.StringType(5, 'utf-8'), 1);
          assert.strictEqual(typeof value, 'string');
          assert.strictEqual(value, 'peter');
          assert.strictEqual(rst.position, 6);
          // should should reject at the end of the stream
          try {
            await rst.readToken(Token.UINT8);
            assert.fail('Should reject due to end-of-stream');
          } catch (err) {
            assert.instanceOf(err, EndOfStreamError);
          } finally {
            await rst.close();
          }
        });

        it('should be able to peek at position ahead', async () => {
          const rst = await getTokenizerWithData('\x05peter', tokenizerType);
          // should decode string from chunk
          assert.strictEqual(rst.position, 0);
          const value = await rst.peekToken(new Token.StringType(5, 'latin1'), 1);
          assert.strictEqual(typeof value, 'string');
          assert.strictEqual(value, 'peter');
          assert.strictEqual(rst.position, 0);

          await rst.close();
        });

        it('number', async () => {
          const tokenizer = await tokenizerType.loadTokenizer('test3.dat');
          assert.isDefined(tokenizer.fileInfo, 'tokenizer.fileInfo');
          await tokenizer.ignore(1);
          const x = await tokenizer.peekNumber(Token.INT32_BE);
          assert.strictEqual(x, 33752069);

          await tokenizer.close();
        });

        it('should throw an Error if we reach EOF while peeking a number', async () => {
          const tokenizer = await tokenizerType.loadTokenizer('test3.dat');
          if (tokenizerType.hasFileInfo) {
            assert.isDefined(tokenizer.fileInfo, 'tokenizer.fileInfo');
          }
          await tokenizer.ignore(2);
          try {
            await tokenizer.peekNumber(Token.INT32_BE);
            assert.fail('Should throw Error: End-Of-File');
          } catch (err) {
            assert.instanceOf(err, EndOfStreamError);
          }
          await tokenizer.close();
        });

        it('should be able to handle multiple ignores', async () => {
          const tokenizer = await tokenizerType.loadTokenizer('test1.dat');
          let value = await tokenizer.readToken(Token.UINT32_LE);
          assert.strictEqual(typeof value, 'number');
          assert.strictEqual(value, 0x001a001a, 'UINT24_LE #1');
          await tokenizer.ignore(Token.UINT32_BE.len);
          await tokenizer.ignore(Token.UINT32_LE.len);
          value = await tokenizer.readToken(Token.UINT32_BE);
          assert.strictEqual(typeof value, 'number');
          assert.strictEqual(value, 0x1a001a00, 'UINT32_BE #4');
          await tokenizer.close();
        });

        it('should be able to ignore (skip)', async () => {
          const tokenizer = await tokenizerType.loadTokenizer('test1.dat');
          assert.strictEqual(tokenizer.position, 0);
          await tokenizer.ignore(4);
          assert.strictEqual(tokenizer.position, 4);
          let value = await tokenizer.readToken(Token.UINT32_BE);
          assert.strictEqual(typeof value, 'number');
          assert.strictEqual(value, 0x1a001a00, 'UINT32_BE #2');
          value = await tokenizer.readToken(Token.UINT32_LE);
          assert.strictEqual(typeof value, 'number');
          assert.strictEqual(value, 0x001a001a, 'UINT32_LE #3');
          value = await tokenizer.readToken(Token.UINT32_BE);
          assert.strictEqual(typeof value, 'number');
          assert.strictEqual(value, 0x1a001a00, 'UINT32_BE #4');
          await tokenizer.close();
        });

        it('should reject negative ignore length', async () => {
          const tokenizer = await tokenizerType.loadTokenizer('test1.dat');
          try {
            await expect(tokenizer.ignore(-1)).rejects.toSatisfy(
              errorLike(RangeError, 'ignore length must be ≥ 0 bytes')
            );
            assert.strictEqual(tokenizer.position, 0, 'position should remain unchanged');
          } finally {
            await tokenizer.close();
          }
        });

        describe('End-Of-File exception behaviour', () => {
          it('should not throw an Error if we read exactly until the end of the file', async () => {
            const rst = await getTokenizerWithData('\x89\x54\x40', tokenizerType);
            const num = await rst.readToken(Token.UINT24_BE);
            assert.strictEqual(num, 9000000);
            await rst.close();
          });

          it('readBuffer()', async () => {
            const testFile = 'test1.dat';

            const stat = await fs.stat(getResourcePath(testFile));
            const tokenizer = await tokenizerType.loadTokenizer(testFile);
            const buf = new Uint8Array(stat.size);
            const bytesRead = await tokenizer.readBuffer(buf);
            assert.ok(typeof bytesRead === 'number', 'readBuffer promise should provide a number');
            assert.strictEqual(stat.size, bytesRead);
            try {
              await tokenizer.readBuffer(buf);
              assert.fail('Should throw EOF');
            } catch (err) {
              assert.instanceOf(err, EndOfStreamError);
            } finally {
              await tokenizer.close();
            }
          });

          it('should handle zero byte read', async () => {
            const rst = await getTokenizerWithData('\x00\x00\x00', tokenizerType);
            const uint8Array = await rst.readToken(new Token.Uint8ArrayType(0));
            assert.strictEqual(uint8Array.length, 0);
            await rst.close();
          });

          it('should be thrown if a token EOF reached in the middle of a token', async () => {
            const rst = await getTokenizerWithData('\x89\x54\x40', tokenizerType);
            try {
              await rst.readToken(Token.INT32_BE);
              assert.fail('It should throw EndOfFile Error');
            } catch (err) {
              assert.instanceOf(err, EndOfStreamError);
            } finally {
              await rst.close();
            }
          });

          it('should throw an EOF if we read to buffer', async () => {
            const buffer = new Uint8Array(4);

            const rst = await getTokenizerWithData('\x89\x54\x40', tokenizerType);
            try {
              await rst.readBuffer(buffer);
              assert.fail('It should throw EndOfFile Error');
            } catch (err) {
              assert.instanceOf(err, EndOfStreamError);
            } finally {
              await rst.close();
            }
          });

          it('should throw an EOF if we peek to buffer', async () => {
            const buffer = new Uint8Array(4);
            const rst = await getTokenizerWithData('\x89\x54\x40', tokenizerType);
            try {
              await rst.peekBuffer(buffer);
              assert.fail('It should throw EndOfFile Error');
            } catch (err) {
              assert.instanceOf(err, EndOfStreamError);
            } finally {
              await rst.close();
            }
          });
        });

        it('should be able to read from a file', async () => {
          const tokenizer = await tokenizerType.loadTokenizer('test1.dat');
          if (tokenizerType.hasFileInfo) {
            assert.strictEqual(tokenizer.fileInfo.size, 16, 'check file size property');
          }
          let value = await tokenizer.readToken(Token.UINT32_LE);
          assert.strictEqual(typeof value, 'number');
          assert.strictEqual(value, 0x001a001a, 'UINT24_LE #1');
          value = await tokenizer.readToken(Token.UINT32_BE);
          assert.strictEqual(typeof value, 'number');
          assert.strictEqual(value, 0x1a001a00, 'UINT32_BE #2');
          value = await tokenizer.readToken(Token.UINT32_LE);
          assert.strictEqual(typeof value, 'number');
          assert.strictEqual(value, 0x001a001a, 'UINT32_LE #3');
          value = await tokenizer.readToken(Token.UINT32_BE);
          assert.strictEqual(typeof value, 'number');
          assert.strictEqual(value, 0x1a001a00, 'UINT32_BE #4');
          await tokenizer.close();
        });

        it('should be able to parse the IgnoreType-token', async () => {
          const tokenizer = await tokenizerType.loadTokenizer('test1.dat');
          await tokenizer.readToken(new Token.IgnoreType(4));
          let value = await tokenizer.readToken(Token.UINT32_BE);
          assert.strictEqual(typeof value, 'number');
          assert.strictEqual(value, 0x1a001a00, 'UINT32_BE #2');
          value = await tokenizer.readToken(Token.UINT32_LE);
          assert.strictEqual(typeof value, 'number');
          assert.strictEqual(value, 0x001a001a, 'UINT32_LE #3');
          value = await tokenizer.readToken(Token.UINT32_BE);
          assert.strictEqual(typeof value, 'number');
          assert.strictEqual(value, 0x1a001a00, 'UINT32_BE #4');
          await tokenizer.close();
        });

        it('should be able to read 0 bytes from a file', async () => {
          const bufZero = new Uint8Array(0);
          const tokenizer = await tokenizerType.loadTokenizer('test1.dat');
          try {
            await tokenizer.readBuffer(bufZero);
          } finally {
            await tokenizer.close();
          }
        });

        if (tokenizerType.abortable) {
          describe('Abort delayed read', () => {
            it('without aborting', async () => {
              const fileReadStream = await getTokenizerWithData('123', tokenizerType, 500);
              try {
                const promise = fileReadStream.readToken(new Token.StringType(3, 'utf-8'), 0);
                assert.strictEqual(await promise, '123');
              } finally {
                await fileReadStream.close();
              }
            });

            it.skipIf(isBun)('abort async operation using `abort()`', async () => {
              // Fails with Bun 1.2
              const fileReadStream = await getTokenizerWithData('123', tokenizerType, 500);
              try {
                const promise = fileReadStream.readToken(new Token.StringType(3, 'utf-8'), 0);
                await fileReadStream.abort();
                await expect(promise).rejects.toThrow(Error);
              } finally {
                await fileReadStream.close();
              }
            });

            it.skipIf(isBun)('abort async operation using `close()`', async () => {
              // Fails with Bun 1.2
              const fileReadStream = await getTokenizerWithData('123', tokenizerType, 500);
              const promise = fileReadStream.readToken(new Token.StringType(3, 'utf-8'), 0);
              await fileReadStream.close();
              await expect(promise).rejects.toThrow(Error);
            });

            it.skipIf(isBun)('abort async operation using `AbortController`', async () => {
              // Fails with Bun 1.2

              const abortController = new AbortController();
              const fileReadStream = await getTokenizerWithData('123', tokenizerType, 500, abortController.signal);
              try {
                const promise = fileReadStream.readToken(new Token.StringType(3, 'utf-8'), 0);
                abortController.abort();
                await expect(promise).rejects.toThrow(Error);
              } finally {
                await fileReadStream.close();
              }
            });
          });
        }
      }); // End of test "Tokenizer-types"
    });

  describe('AbortSignal lifecycle', () => {
    const filePath = getResourcePath('test3.dat');

    function webStream(byob: boolean): ReadableStream<Uint8Array> {
      if (byob) {
        return new ReadableStream<Uint8Array>({ type: 'bytes' });
      }
      return new ReadableStream<Uint8Array>();
    }

    it('rejects already-aborted signals before acquiring Node stream listeners', async () => {
      const controller = new AbortController();
      controller.abort();
      for (const factory of [coreFromStream, fromStream]) {
        const stream = new PassThrough();
        try {
          await nodeAssert.rejects(async () => factory(stream, { abortSignal: controller.signal }), AbortError);
          for (const event of ['readable', 'end', 'error', 'close']) {
            assert.strictEqual(stream.listenerCount(event), 0, event);
          }
          assert.strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
        } finally {
          stream.destroy();
        }
      }
    });

    for (const byob of [false, true]) {
      it(`rejects already-aborted signals before locking a ${byob ? 'BYOB' : 'default'} web stream`, () => {
        const controller = new AbortController();
        controller.abort();
        const stream = webStream(byob);
        assert.throws(() => fromWebStream(stream, { abortSignal: controller.signal }), AbortError);
        assert.strictEqual(stream.locked, false);
      });
    }

    it('rejects already-aborted signals for buffer, Blob and file factories', async () => {
      const controller = new AbortController();
      controller.abort();
      const options = { abortSignal: controller.signal };
      assert.throws(() => fromBuffer(new Uint8Array(1), options), AbortError);
      assert.throws(() => fromBlob(new Blob(), options), AbortError);
      await nodeAssert.rejects(fromFile(`${filePath}.missing`, options), AbortError);
    });

    for (const tokenizerType of tokenizerTests) {
      it(`removes signal listeners when closing a ${tokenizerType.name} tokenizer`, async () => {
        const controller = new AbortController();
        let lateAborts = 0;
        for (let index = 0; index < 5; ++index) {
          const tokenizer = await tokenizerType.loadTokenizer('test3.dat', undefined, controller.signal);
          try {
            assert.strictEqual(getEventListeners(controller.signal, 'abort').length, 1);
          } finally {
            await tokenizer.close();
          }
          if (tokenizerType.abortable) {
            tokenizer.abort = async () => {
              ++lateAborts;
            };
          }
          assert.strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
        }
        controller.abort();
        if (tokenizerType.abortable) {
          assert.strictEqual(lateAborts, 0);
        }
      });
    }

    for (const method of ['abort', 'close'] as const) {
      it(`removes signal listeners after a Node tokenizer ${method}`, async () => {
        const stream = new PassThrough();
        const controller = new AbortController();
        const tokenizer = coreFromStream(stream, { abortSignal: controller.signal });
        try {
          await tokenizer[method]();
          assert.strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
        } finally {
          await tokenizer.close();
          stream.destroy();
        }
      });
    }

    for (const tokenizerType of tokenizerTests.filter(type => type.abortable)) {
      it(`removes the signal listener after the signal fires for ${tokenizerType.name}`, async () => {
        const controller = new AbortController();
        const tokenizer = await tokenizerType.loadTokenizer('test3.dat', undefined, controller.signal);
        try {
          let aborts = 0;
          tokenizer.abort = async () => {
            ++aborts;
          };
          controller.abort();
          assert.strictEqual(aborts, 1);
          assert.strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
        } finally {
          await tokenizer.close();
        }
      });
    }

    it('removes the signal listener even when closing a stream fails', async () => {
      const error = new Error('cancel failed');
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          throw error;
        }
      });
      const controller = new AbortController();
      const tokenizer = fromWebStream(stream, { abortSignal: controller.signal });
      await nodeAssert.rejects(tokenizer.close(), error);
      assert.strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
      if (stream.locked) {
        await tokenizer.close();
      }
    });
  });

  describe('Random-read-access', async () => {
    tokenizerTests
      .filter(tokenizerType => tokenizerType.randomRead)
      .forEach(tokenizerType => {
        describe(tokenizerType.name, () => {
          for (const position of [
            -1,
            0.5,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            Number.MAX_SAFE_INTEGER + 1
          ]) {
            it(`rejects invalid seek position ${position} without changing the cursor`, async () => {
              const tokenizer = (await getTokenizerWithData('\x01\x02\x03', tokenizerType)) as IRandomAccessTokenizer;
              try {
                tokenizer.setPosition(1);
                assert.throws(() => tokenizer.setPosition(position), RangeError, 'position');
                assert.strictEqual(tokenizer.position, 1);
                assert.strictEqual(await tokenizer.readNumber(Token.UINT8), 2);
              } finally {
                await tokenizer.close();
              }
            });
          }

          for (const position of [3, 4]) {
            it(`keeps ignores non-negative without moving backward at position ${position}`, async () => {
              const tokenizer = (await getTokenizerWithData('\x01\x02\x03', tokenizerType)) as IRandomAccessTokenizer;
              try {
                tokenizer.setPosition(position);
                for (const length of [0, 1, 10]) {
                  assert.strictEqual(await tokenizer.ignore(length), 0);
                  assert.strictEqual(tokenizer.position, position);
                }
                assert.strictEqual(await tokenizer.readBuffer(new Uint8Array(1), { mayBeLess: true }), 0);
                assert.strictEqual(tokenizer.position, position);
                tokenizer.setPosition(0);
                assert.strictEqual(await tokenizer.readNumber(Token.UINT8), 1);
              } finally {
                await tokenizer.close();
              }
            });
          }

          it('accepts the maximum safe seek position and rejects unsafe ignore arithmetic', async () => {
            const tokenizer = (await getTokenizerWithData('', tokenizerType)) as IRandomAccessTokenizer;
            try {
              tokenizer.setPosition(Number.MAX_SAFE_INTEGER);
              assert.strictEqual(await tokenizer.ignore(0), 0);
              assert.strictEqual(tokenizer.position, Number.MAX_SAFE_INTEGER);
              await expect(tokenizer.ignore(1)).rejects.toSatisfy(errorLike(RangeError, 'end position'));
              assert.strictEqual(tokenizer.position, Number.MAX_SAFE_INTEGER);
              tokenizer.setPosition(0);
              assert.strictEqual(await tokenizer.ignore(1), 0);
            } finally {
              await tokenizer.close();
            }
          });

          it('Read ID3v1 header at the end of the file', async () => {
            const tokenizer = (await tokenizerType.loadTokenizer('id3v1.mp3')) as IRandomAccessTokenizer;
            try {
              assert.isTrue(tokenizer.supportsRandomAccess(), 'Tokenizer should support random reads');
              const id3HeaderSize = 128;
              const id3Header = new Uint8Array(id3HeaderSize);
              await tokenizer.readBuffer(id3Header, { position: tokenizer.fileInfo.size - id3HeaderSize });
              const id3Tag = new TextDecoder('utf-8').decode(id3Header.subarray(0, 3));
              assert.strictEqual(id3Tag, 'TAG');
              assert.strictEqual(
                tokenizer.position,
                tokenizer.fileInfo.size,
                'Tokenizer position should be at the end of the file'
              );
              tokenizer.setPosition(0);
              assert.strictEqual(tokenizer.position, 0, 'Tokenizer position should be at the beginning of the file');
            } finally {
              await tokenizer.close();
            }
          });

          it('Be able to random read from position 0', async () => {
            const tokenizer = await fromFile(getResourcePath('id3v1.mp3'));
            try {
              // Advance tokenizer.position
              await tokenizer.ignore(20);
              const mpegSync = new Uint8Array(2);
              await tokenizer.readBuffer(mpegSync, { position: 0 });
              assert.strictEqual(mpegSync[0], 255, 'First sync byte');
              assert.strictEqual(mpegSync[1], 251, 'Second sync byte');
            } finally {
              await tokenizer.close();
            }
          });
        });
      });
  });
});

describe('fromStream with mayBeLess flag', () => {
  it('mayBeLess=true', async () => {
    // Initialize empty stream
    const stream = new PassThrough();
    const tokenizer = await fromStream(stream);
    try {
      stream.end();

      // Try to read 5 bytes from empty stream, with mayBeLess flag enabled
      const buffer = new Uint8Array(5);
      const bytesRead = await tokenizer.peekBuffer(buffer, { mayBeLess: true });
      assert.strictEqual(bytesRead, 0);
    } finally {
      await tokenizer.close();
    }
  });

  it('mayBeLess=false', async () => {
    // Initialize empty stream
    const stream = new PassThrough();
    const tokenizer = await fromStream(stream);
    try {
      stream.end();

      // Try to read 5 bytes from empty stream, with mayBeLess flag enabled
      const buffer = new Uint8Array(5);
      await tokenizer.peekBuffer(buffer, { mayBeLess: false });
    } catch (err) {
      if (err instanceof Error) {
        assert.strictEqual(err.message, 'End-Of-Stream');
      } else {
        assert.fail('Expected: err instanceof Error');
      }
      return;
    } finally {
      if (tokenizer) {
        await tokenizer.close();
      }
    }
    assert.fail('Should throw End-Of-Stream error');
  });

  describe('stream', () => {
    const streamFactories: StreamFactorySuite[] = [
      {
        description: 'Node.js StreamReader',
        fromString: (input, delay) => new StreamReader(new SourceStream(input, delay))
      },
      {
        description: 'WebStream BYOB Reader',
        fromString: (input, delay) => makeWebStreamReader(stringToReadableStream(input, false, delay))
      },
      {
        description: 'WebStream Default Reader',
        isDefaultWebReader: true,
        fromString: (input, delay) => makeWebStreamReader(stringToReadableStream(input, true, delay))
      }
    ];

    streamFactories
      //.filter((q, n) => n===1)
      .forEach(factory => {
        describe(factory.description, () => {
          it('should be able to handle 0 byte read request', async () => {
            const streamReader = factory.fromString('abcdefg');

            const buf = new Uint8Array(0);
            const bytesRead = await streamReader.read(buf);
            assert.strictEqual(bytesRead, 0, 'Should return');
          });

          it('should not throw an end-of-stream-error when mayBeLess=true', async () => {
            const streamReader = factory.fromString('');
            const buf = new Uint8Array(1);
            const bytesRead = await streamReader.read(buf, true);
            assert.strictEqual(bytesRead, 0, 'Expect 0 byte read');
          });

          it('read from a streamed data chunk', async () => {
            const streamReader = factory.fromString('\x05peter');

            let uint8Array: Uint8Array;
            let bytesRead: number;

            // read only one byte from the chunk
            uint8Array = new Uint8Array(1);
            bytesRead = await streamReader.read(uint8Array.subarray(0, 1));
            assert.strictEqual(bytesRead, 1, 'Should read exactly one byte');
            assert.strictEqual(uint8Array[0], 5, '0x05 == 5');

            // should decode string from chunk
            uint8Array = new Uint8Array(5);
            bytesRead = await streamReader.read(uint8Array.subarray(0, 5));
            assert.strictEqual(bytesRead, 5, 'Should read 5 bytes');
            assert.strictEqual(new TextDecoder('latin1').decode(uint8Array), 'peter');

            // should reject at the end of the stream
            uint8Array = new Uint8Array(1);
            try {
              await streamReader.read(uint8Array.subarray(0, 1));
              assert.fail('Should reject due to end-of-stream');
            } catch (err) {
              assert.instanceOf(err, EndOfStreamError);
            }
          });

          describe('peek', () => {
            it('borrows the returned target prefix until the peek is consumed', async () => {
              const reader = factory.fromString('abc');
              const target = new Uint8Array(3);
              try {
                assert.strictEqual(await reader.peek(target), 3);
                target[0] = 120;
                const result = new Uint8Array(3);
                assert.strictEqual(await reader.read(result), 3);
                assert.deepEqual(result, Uint8Array.of(120, 98, 99));
              } finally {
                await reader.close();
              }
            });

            it('should be able to read a peeked chunk', async () => {
              const streamReader = factory.fromString('\x05peter');

              const uint8Array = new Uint8Array(1);

              let bytesRead = await streamReader.peek(uint8Array.subarray(0, 1));
              assert.strictEqual(bytesRead, 1, 'Should peek exactly one byte');
              assert.strictEqual(uint8Array[0], 5, '0x05 == 5');
              bytesRead = await streamReader.read(uint8Array.subarray(0, 1));
              assert.strictEqual(bytesRead, 1, 'Should re-read the peaked byte');
              assert.strictEqual(uint8Array[0], 5, '0x05 == 5');
            });

            it('should be able to read a larger chunk overlapping the peeked chunk', async () => {
              const streamReader = factory.fromString('\x05peter');

              const uint8Array = new Uint8Array(6).fill(0);

              let bytesRead = await streamReader.peek(uint8Array.subarray(0, 1));
              assert.strictEqual(bytesRead, 1, 'Should peek exactly one byte');
              assert.strictEqual(uint8Array[0], 5, '0x05 == 5');
              bytesRead = await streamReader.read(uint8Array.subarray(0, 6));
              assert.strictEqual(bytesRead, 6, 'Should overlap the peaked byte');
              assert.strictEqual(latin1TextDecoder.decode(uint8Array.buffer), '\x05peter');
            });

            it('should be able to read a smaller chunk then the overlapping peeked chunk', async () => {
              const streamReader = factory.fromString('\x05peter');

              const uint8Array = new Uint8Array(6).fill(0);

              let bytesRead = await streamReader.peek(uint8Array.subarray(0, 2));
              assert.strictEqual(bytesRead, 2, 'Should peek 2 bytes');
              assert.strictEqual(uint8Array[0], 5, '0x05 == 5');
              bytesRead = await streamReader.read(uint8Array.subarray(0, 1));
              assert.strictEqual(bytesRead, 1, 'Should read only 1 byte');
              assert.strictEqual(uint8Array[0], 5, '0x05 == 5');
              bytesRead = await streamReader.read(uint8Array.subarray(1, 6));
              assert.strictEqual(bytesRead, 5, 'Should read remaining 5 byte');
              assert.strictEqual(latin1TextDecoder.decode(uint8Array), '\x05peter');
            });

            it('should be able to handle overlapping peeks', async () => {
              const streamReader = factory.fromString('\x01\x02\x03\x04\x05');

              const peekBufferShort = new Uint8Array(1);
              const peekBuffer = new Uint8Array(3);
              const readBuffer = new Uint8Array(1);

              let len = await streamReader.peek(peekBuffer.subarray(0, 3)); // Peek #1
              assert.equal(3, len);
              assert.strictEqual(latin1TextDecoder.decode(peekBuffer), '\x01\x02\x03', 'Peek #1');
              len = await streamReader.peek(peekBufferShort.subarray(0, 1)); // Peek #2
              assert.equal(1, len);
              assert.strictEqual(latin1TextDecoder.decode(peekBufferShort), '\x01', 'Peek #2');
              len = await streamReader.read(readBuffer.subarray(0, 1)); // Read #1
              assert.equal(len, 1);
              assert.strictEqual(latin1TextDecoder.decode(readBuffer), '\x01', 'Read #1');
              len = await streamReader.peek(peekBuffer.subarray(0, 3)); // Peek #3
              assert.equal(len, 3);
              assert.strictEqual(latin1TextDecoder.decode(peekBuffer), '\x02\x03\x04', 'Peek #3');
              len = await streamReader.read(readBuffer.subarray(0, 1)); // Read #2
              assert.equal(len, 1);
              assert.strictEqual(latin1TextDecoder.decode(readBuffer), '\x02', 'Read #2');
              len = await streamReader.peek(peekBuffer.subarray(0, 3)); // Peek #3
              assert.equal(len, 3);
              assert.strictEqual(latin1TextDecoder.decode(peekBuffer), '\x03\x04\x05', 'Peek #3');
              len = await streamReader.read(readBuffer.subarray(0, 1)); // Read #3
              assert.equal(len, 1);
              assert.strictEqual(latin1TextDecoder.decode(readBuffer), '\x03', 'Read #3');
              len = await streamReader.peek(peekBuffer.subarray(0, 2)); // Peek #4
              assert.equal(len, 2, '3 bytes requested to peek, only 2 bytes left');
              assert.strictEqual(latin1TextDecoder.decode(peekBuffer), '\x04\x05\x05', 'Peek #4');
              len = await streamReader.read(readBuffer.subarray(0, 1)); // Read #4
              assert.equal(len, 1);
              assert.strictEqual(latin1TextDecoder.decode(readBuffer), '\x04', 'Read #4');
            });
          });

          describe('EndOfStream Error', () => {
            it('should not throw an EndOfStream Error if we read exactly until the end of the stream', async () => {
              const streamReader = factory.fromString('123');

              const res = new Uint8Array(3);

              const len = await streamReader.peek(res, false);
              assert.equal(len, 3);
            });

            it('can return retained partial data at known EOF even without partial mode', async () => {
              const reader = factory.fromString('abc');
              const target = new Uint8Array(4).fill(0xee);
              try {
                assert.strictEqual(await reader.peek(target, true), 3);
                assert.strictEqual(await reader.read(target, false), 3);
                assert.deepEqual(target, Uint8Array.of(97, 98, 99, 0xee));
                await expect(reader.read(target, false)).rejects.toThrow(EndOfStreamError);
              } finally {
                await reader.close();
              }
            });

            it('should return a partial result from a stream if EOF is reached', async () => {
              const streamReader = factory.fromString('123');

              const res = new Uint8Array(4);

              let len = await streamReader.peek(res, true);
              assert.equal(len, 3, 'should indicate only 3 bytes are actually peeked');
              len = await streamReader.read(res, true);
              assert.equal(len, 3, 'should indicate only 3 bytes are actually read');
            });
          });

          describe('Handle delayed read', () => {
            it('handle delay', async () => {
              const streamReader = factory.fromString('123', 500);
              const res = new Uint8Array(3);
              const promise = streamReader.read(res.subarray(0, 3));
              assert.strictEqual(await promise, 3);
            });

            it.skipIf(isBun)('abort async operation', async () => {
              // https://github.com/oven-sh/bun/issues/17008
              const fileReadStream = factory.fromString('123', 500);
              const res = new Uint8Array(3);
              const promise = fileReadStream.read(res.subarray(0, 3));
              await fileReadStream.abort();
              await expect(promise).rejects.toThrow(Error);
            });
          });
        });
      });
  });

  describe('file-stream', () => {
    const fileSize = 5;
    const uint8Array = new Uint8Array(17);

    it('should return a partial size, if full length cannot be read', async () => {
      const fileReadStream = createReadStream(new URL('resources/test3.dat', import.meta.url));
      const streamReader = new StreamReader(fileReadStream);
      const actualRead = await streamReader.read(uint8Array.subarray(0, 17), true);
      assert.strictEqual(actualRead, fileSize);
      fileReadStream.close();
    });
  });

  describe('exception', () => {
    const uint8Array = new Uint8Array(17);

    it('handle stream closed', async () => {
      const fileReadStream = createReadStream(new URL('resources/test3.dat', import.meta.url));
      const streamReader = new StreamReader(fileReadStream);
      fileReadStream.close(); // Sabotage stream

      try {
        await streamReader.read(uint8Array.subarray(0, 17));
        assert.fail('Should throw an exception');
      } catch (err: unknown) {
        assert.instanceOf(err, AbortError);
      }
    });

    it('handle stream error', async () => {
      const fileReadStream = createReadStream(new URL('resources/file-does-not-exist', import.meta.url));
      const streamReader = new StreamReader(fileReadStream);
      try {
        try {
          await streamReader.read(uint8Array.subarray(0, 17));
          assert.fail('Should throw an exception');
        } catch (err) {
          if (err instanceof Error) {
            assert.strictEqual((err as Error & { code: string }).code, 'ENOENT');
          } else {
            assert.fail('Should throw an exception');
          }
        }
      } finally {
        await streamReader.close();
      }
    });
  });

  describe('Node.js StreamReader', () => {
    describe('Lifecycle listener cleanup', () => {
      for (const factory of [coreFromStream, fromStream]) {
        for (const action of ['abort', 'close', 'signal', 'error', 'source-close'] as const) {
          it(`detaches only its own listeners after ${action} (${factory.name}, async=${factory === fromStream})`, async () => {
            const stream = new PassThrough();
            const events = ['readable', 'end', 'error', 'close'] as const;
            const ownerListener = () => undefined;
            for (const event of events) {
              stream.on(event, ownerListener);
            }
            const controller = new AbortController();
            const tokenizer = await factory(stream, { abortSignal: controller.signal });
            const output = Uint8Array.of(99);
            const error = new Error('source failure');
            const rejected = nodeAssert.rejects(tokenizer.readBuffer(output), action === 'error' ? error : AbortError);
            try {
              if (action === 'signal') {
                controller.abort();
              } else if (action === 'error') {
                stream.emit('error', error);
              } else if (action === 'source-close') {
                stream.emit('close');
              } else {
                await tokenizer[action]();
              }
              await rejected;
              for (const event of events) {
                assert.deepEqual(stream.listeners(event), [ownerListener], event);
              }
              assert.deepEqual(output, Uint8Array.of(99));
              assert.isFalse(stream.destroyed);
              await tokenizer.close();
              await tokenizer.abort();
              for (const event of events) {
                assert.deepEqual(stream.listeners(event), [ownerListener], event);
              }
              stream.write(Uint8Array.of(42));
              assert.deepEqual(new Uint8Array(stream.read()), Uint8Array.of(42));
            } finally {
              await tokenizer.close();
              stream.destroy();
            }
          });
        }
      }

      it('does not accumulate listeners when repeatedly borrowing an open stream', async () => {
        const stream = new PassThrough();
        try {
          for (let count = 0; count < 12; count++) {
            const tokenizer = coreFromStream(stream);
            await tokenizer.close();
            for (const event of ['end', 'error', 'close']) {
              assert.strictEqual(stream.listenerCount(event), 0, event);
            }
          }
          assert.isFalse(stream.destroyed);
        } finally {
          stream.destroy();
        }
      });

      it('detaches lifecycle listeners on source end without close while retaining peeked bytes', async () => {
        const stream = Readable.from([Uint8Array.of(42)], { objectMode: false, emitClose: false });
        const ended = new Promise<void>(resolve => stream.once('end', resolve));
        const tokenizer = coreFromStream(stream);
        try {
          assert.strictEqual(await tokenizer.peekBuffer(new Uint8Array(2), { mayBeLess: true }), 1);
          await ended;
          assert.strictEqual(stream.listenerCount('end'), 0);
          assert.deepEqual(
            stream.listeners('error').map(listener => listener.name),
            ['handlePostEndError']
          );
          assert.deepEqual(
            stream.listeners('close').map(listener => listener.name),
            ['removePostEndErrorHandler']
          );
          assert.strictEqual(await tokenizer.readNumber(Token.UINT8), 42);
        } finally {
          await tokenizer.close();
          stream.destroy();
        }
      });

      it('handles a source destruction error emitted after end and tokenizer close', async () => {
        const destroyError = new Error('destroy failed after end');
        const stream = new Readable({
          emitClose: false,
          read() {
            this.push(Uint8Array.of(42));
            this.push(null);
          },
          destroy(_error, callback) {
            setImmediate(() => callback(destroyError));
          }
        });
        const error = new Promise<Error>(resolve => stream.once('error', resolve));
        const tokenizer = coreFromStream(stream);
        try {
          assert.strictEqual(await tokenizer.peekBuffer(new Uint8Array(2), { mayBeLess: true }), 1);
          await tokenizer.close();
          assert.include(
            stream.listeners('error').map(listener => listener.name),
            'handlePostEndError'
          );
          assert.include(
            stream.listeners('close').map(listener => listener.name),
            'removePostEndErrorHandler'
          );
          assert.strictEqual(await error, destroyError);
          for (const event of ['end', 'error', 'close']) {
            assert.strictEqual(stream.listenerCount(event), 0, event);
          }
        } finally {
          await tokenizer.close();
          stream.destroy();
        }
      });

      for (const failure of ['stat', 'metadata'] as const) {
        it(`cleans up when fromStream fails during ${failure} discovery`, async () => {
          const stream = new PassThrough();
          Object.assign(stream, {
            path: getResourcePath(failure === 'stat' ? 'file-does-not-exist' : 'test1.dat')
          });
          const controller = new AbortController();
          try {
            await nodeAssert.rejects(
              fromStream(stream, { abortSignal: controller.signal, fileInfo: Object.freeze({}) }),
              failure === 'stat' ? { code: 'ENOENT' } : TypeError
            );
            for (const event of ['readable', 'end', 'error', 'close']) {
              assert.strictEqual(stream.listenerCount(event), 0, event);
            }
            assert.strictEqual(getEventListeners(controller.signal, 'abort').length, 0);
            assert.isFalse(stream.destroyed);
          } finally {
            stream.destroy();
          }
        });
      }

      it('handles a pending file-open error when metadata discovery fails', () => {
        const sourceTests = import.meta.url.endsWith('.ts');
        const indexUrl = new URL(sourceTests ? '../lib/index.ts' : '../lib/index.js', import.meta.url).href;
        const missingFile = new URL('resources/file-does-not-exist', import.meta.url).href;
        const result = spawnSync(
          process.execPath,
          [
            '--unhandled-rejections=strict',
            '--input-type=module',
            ...(sourceTests ? ['--import', 'tsx'] : []),
            '--eval',
            `
              import nodeAssert from 'node:assert/strict';
              import { createReadStream } from 'node:fs';
              import { setImmediate as waitForImmediate } from 'node:timers/promises';
              import { fromStream } from ${JSON.stringify(indexUrl)};
              const stream = createReadStream(new URL(${JSON.stringify(missingFile)}), { autoClose: false });
              await nodeAssert.rejects(fromStream(stream), { code: 'ENOENT' });
              await waitForImmediate();
              nodeAssert.strictEqual(stream.listenerCount('error'), 0);
            `
          ],
          { encoding: 'utf8', timeout: 5000 }
        );
        assert.strictEqual(result.error, undefined, result.error?.message);
        assert.strictEqual(result.status, 0, result.stderr);
      });

      for (const event of ['open', 'error', 'close'] as const) {
        it(`waits for a pending file-open to settle with '${event}' when metadata discovery fails`, async () => {
          const stream = Object.assign(new PassThrough(), {
            path: getResourcePath('file-does-not-exist'),
            pending: true
          });
          let settled = false;
          const rejected = nodeAssert.rejects(fromStream(stream), { code: 'ENOENT' }).finally(() => {
            settled = true;
          });
          try {
            await expect.poll(() => stream.listenerCount('open')).toBe(1);
            await waitForImmediate();
            assert.isFalse(settled, 'should wait for the file-open to settle');

            stream.emit(event, ...(event === 'error' ? [new Error('open failed')] : []));
            await rejected;
            for (const name of ['open', 'readable', 'end', 'error', 'close']) {
              assert.strictEqual(stream.listenerCount(name), 0, name);
            }
          } finally {
            stream.destroy();
          }
        });
      }

      it('does not wait for file-open events after the stream is destroyed', async () => {
        const stream = Object.assign(new PassThrough(), {
          path: getResourcePath('file-does-not-exist'),
          pending: true
        });
        const closed = new Promise<void>(resolve => stream.once('close', resolve));
        stream.destroy();
        await closed;

        await nodeAssert.rejects(fromStream(stream), { code: 'ENOENT' });
        for (const event of ['readable', 'end', 'error', 'close']) {
          assert.strictEqual(stream.listenerCount(event), 0, event);
        }
      });

      it('does not wait for file-open events after the stream has errored', async () => {
        const stream = Object.assign(new PassThrough(), {
          path: getResourcePath('file-does-not-exist'),
          pending: true
        });
        Object.defineProperty(stream, 'errored', { value: new Error('open failed') });

        await nodeAssert.rejects(fromStream(stream), { code: 'ENOENT' });
        for (const event of ['readable', 'end', 'error', 'close']) {
          assert.strictEqual(stream.listenerCount(event), 0, event);
        }
      });
    });

    describe('Peeked data after normal stream close', () => {
      it('preserves peeked bytes for repeated peeks and partial reads after EOF', async () => {
        const data = Uint8Array.of(1, 2, 3, 4);
        const stream = Readable.from([data], { objectMode: false });
        const closed = new Promise<void>(resolve => stream.once('close', resolve));
        const reader = new StreamReader(stream);
        try {
          const peeked = new Uint8Array(8);
          assert.strictEqual(await reader.peek(peeked, true), data.length);
          await closed;
          assert.deepEqual(peeked.subarray(0, data.length), data);

          const repeatedPeek = new Uint8Array(data.length);
          assert.strictEqual(await reader.peek(repeatedPeek), data.length);
          assert.deepEqual(repeatedPeek, data);

          const first = new Uint8Array(2);
          assert.strictEqual(await reader.read(first), first.length);
          assert.deepEqual(first, data.subarray(0, 2));
          const remainder = new Uint8Array(8);
          assert.strictEqual(await reader.read(remainder, true), 2);
          assert.deepEqual(remainder.subarray(0, 2), data.subarray(2));
          assert.strictEqual(await reader.read(remainder, true), 0);
          await nodeAssert.rejects(reader.read(new Uint8Array(1)), EndOfStreamError);
        } finally {
          await reader.close();
          stream.destroy();
        }
      });

      it('reads tokens from peeked data after the source closes during processing', async () => {
        const stream = Readable.from([Uint8Array.of(1, 2, 3, 4)], { objectMode: false });
        const closed = new Promise<void>(resolve => stream.once('close', resolve));
        const tokenizer = await fromStream(stream);
        try {
          assert.strictEqual(await tokenizer.peekBuffer(new Uint8Array(8), { mayBeLess: true }), 4);
          assert.strictEqual(tokenizer.position, 0);
          await closed;
          assert.strictEqual(await tokenizer.readToken(Token.UINT16_LE), 0x0201);
          assert.strictEqual(await tokenizer.readToken(Token.UINT16_LE), 0x0403);
          assert.strictEqual(tokenizer.position, 4);
          await nodeAssert.rejects(tokenizer.readToken(Token.UINT8), EndOfStreamError);
        } finally {
          await tokenizer.close();
          stream.destroy();
        }
      });

      for (const action of ['abort', 'close'] as const) {
        it(`still discards peeked bytes on explicit ${action} after normal stream close`, async () => {
          const stream = Readable.from([Uint8Array.of(1, 2)], { objectMode: false });
          const closed = new Promise<void>(resolve => stream.once('close', resolve));
          const reader = new StreamReader(stream);
          try {
            assert.strictEqual(await reader.peek(new Uint8Array(4), true), 2);
            await closed;
            await reader[action]();
            assert.strictEqual(await reader.read(new Uint8Array(2), true), 0);
          } finally {
            await reader.close();
            stream.destroy();
          }
        });
      }
    });

    it('should throw an exception if constructor argument is not a stream', () => {
      const not_a_stream = new EventEmitter();

      expect(() => {
        new StreamReader(not_a_stream as unknown as Readable);
      }).to.throw('Expected an instance of stream.Readable');
    });

    it('rejects reads before the current stream position without consuming input', async () => {
      const tokenizer = await fromStream(Readable.from([Uint8Array.of(1, 2, 3, 4)], { objectMode: false }));
      const expected = { message: '`options.position` must be equal or greater than `tokenizer.position`' };
      try {
        await tokenizer.ignore(2);
        await nodeAssert.rejects(tokenizer.readToken(Token.UINT8, 1), expected);
        await nodeAssert.rejects(tokenizer.peekToken(Token.UINT8, 1), expected);
        await nodeAssert.rejects(tokenizer.readBuffer(new Uint8Array(1), { position: 1 }), expected);
        await nodeAssert.rejects(tokenizer.peekBuffer(new Uint8Array(1), { position: 1 }), expected);
        assert.strictEqual(tokenizer.position, 2);
        assert.strictEqual(await tokenizer.readToken(Token.UINT8), 3);
      } finally {
        await tokenizer.close();
      }
    });

    it('does not fall back to a default web reader on an unexpected getReader() error', () => {
      const error = new Error('getReader failed');
      const modes: (string | undefined)[] = [];
      const stream = new ReadableStream<Uint8Array>();
      stream.getReader = ((options?: { mode?: string }) => {
        modes.push(options?.mode);
        throw error;
      }) as typeof stream.getReader;
      nodeAssert.throws(() => makeWebStreamReader(stream), error);
      assert.deepEqual(modes, ['byob']);
    });

    describe('Pending read cleanup', () => {
      for (const action of ['abort', 'close', 'error'] as const) {
        it(`detaches pending reads and stops buffer writes after ${action}`, async () => {
          const stream = new PassThrough();
          const tokenizer = await fromStream(stream);
          const output = Uint8Array.of(99);
          const error = new Error('source error');
          const rejected = nodeAssert.rejects(tokenizer.readBuffer(output), action === 'error' ? error : AbortError);
          const callback = stream.listeners('readable')[0] as () => void;
          try {
            if (action === 'error') {
              stream.emit('error', error);
            } else {
              await tokenizer[action]();
            }
            await rejected;
            assert.strictEqual(stream.listenerCount('readable'), 0);
            stream.write(Uint8Array.of(42));
            // A listener captured by an ongoing event dispatch must also be inert.
            callback();
            await waitForImmediate();
            assert.deepEqual(output, Uint8Array.of(99));
            assert.strictEqual(stream.listenerCount('readable'), 0);
            assert.deepEqual(new Uint8Array(stream.read()), Uint8Array.of(42));
          } finally {
            await tokenizer.close();
            stream.destroy();
          }
        });
      }

      for (const failure of ['throw', 'close'] as const) {
        it(`settles a pending read without writing bytes when the source synchronously ${failure}s`, async () => {
          const stream = new PassThrough();
          const reader = new StreamReader(stream);
          const output = Uint8Array.of(99);
          const error = new Error('synchronous read failure');
          const rejected = nodeAssert.rejects(reader.read(output), failure === 'throw' ? error : AbortError);
          try {
            stream.read = () => {
              if (failure === 'throw') {
                throw error;
              }
              stream.emit('close');
              return Uint8Array.of(42);
            };
            stream.emit('readable');
            await rejected;
            assert.deepEqual(output, Uint8Array.of(99));
            assert.strictEqual(stream.listenerCount('readable'), 0);
          } finally {
            await reader.close();
            stream.destroy();
          }
        });
      }

      it('wraps a non-Error value thrown by the source', async () => {
        const stream = new PassThrough();
        const reader = new StreamReader(stream);
        const rejected = nodeAssert.rejects(reader.read(new Uint8Array(1)), new Error('not an error object'));
        try {
          stream.read = () => {
            // biome-ignore lint/style/useThrowOnlyError: a third-party stream may throw any value
            throw 'not an error object';
          };
          stream.emit('readable');
          await rejected;
        } finally {
          await reader.close();
          stream.destroy();
        }
      });

      for (const mayBeLess of [false, true]) {
        it(`propagates a source error to a pending peek (mayBeLess ${mayBeLess})`, async () => {
          const stream = new PassThrough();
          const tokenizer = await fromStream(stream);
          const error = new Error('source error');
          const output = Uint8Array.of(99);
          const rejected = nodeAssert.rejects(tokenizer.peekBuffer(output, { mayBeLess }), error);
          try {
            stream.emit('error', error);
            await rejected;
            assert.deepEqual(output, Uint8Array.of(99));
            assert.strictEqual(tokenizer.position, 0);
          } finally {
            await tokenizer.close();
            stream.destroy();
          }
        });
      }

      it('rejects new reads after the reader was aborted', async () => {
        const stream = new PassThrough();
        const reader = new StreamReader(stream);
        const output = Uint8Array.of(99);
        try {
          await reader.abort();
          stream.write(Uint8Array.of(42));
          await nodeAssert.rejects(reader.read(output), AbortError);
          await nodeAssert.rejects(reader.read(output, true), AbortError);
          assert.deepEqual(output, Uint8Array.of(99));
        } finally {
          stream.destroy();
        }
      });

      it('settles every pending read when cancellation occurs', async () => {
        const stream = new PassThrough();
        const reader = new StreamReader(stream);
        const output = [Uint8Array.of(99), Uint8Array.of(98)];
        const rejected = output.map(buffer => nodeAssert.rejects(reader.read(buffer), AbortError));
        try {
          await reader.abort();
          await Promise.all(rejected);
          assert.strictEqual(stream.listenerCount('readable'), 0);
          stream.write(Uint8Array.of(42, 43));
          await waitForImmediate();
          assert.deepEqual(output, [Uint8Array.of(99), Uint8Array.of(98)]);
        } finally {
          stream.destroy();
        }
      });

      it('detaches pending callbacks at end of stream', async () => {
        const stream = new PassThrough();
        const reader = new StreamReader(stream);
        const rejected = nodeAssert.rejects(reader.read(new Uint8Array(1)), EndOfStreamError);
        try {
          stream.end();
          await rejected;
          assert.strictEqual(stream.listenerCount('readable'), 0);
        } finally {
          await reader.close();
          stream.destroy();
        }
      });

      it('removes completed requests without affecting later reads', async () => {
        const stream = new PassThrough();
        const reader = new StreamReader(stream);
        try {
          for (const value of [42, 43]) {
            const output = new Uint8Array(1);
            const read = reader.read(output);
            stream.write(Uint8Array.of(value));
            assert.strictEqual(await read, 1);
            assert.deepEqual(output, Uint8Array.of(value));
            assert.strictEqual(stream.listenerCount('readable'), 0);
          }
        } finally {
          await reader.close();
          stream.destroy();
        }
      });
    });

    describe('disjoint', () => {
      const TESTTAB = [[1, 1, 1, 1], [4], [1, 1, 1, 1, 4], [2, 2], [3, 3, 3, 3], [1, 4, 3], [5], [5, 5, 5]];

      // A net.Stream workalike that emits the indefinitely repeating string
      // '\x01\x02\x03\x04' in chunks specified by the 'lens' array param.
      class LensSourceStream extends Readable {
        public nvals: number;
        private buf: Uint8Array;

        public constructor(private lens: number[]) {
          super();

          let len = 0;

          for (const v of lens) {
            len += v;
          }

          this.nvals = Math.floor(len / 4);

          const string = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
          this.buf = new Uint8Array((this.nvals + 1) * string.length);
          for (let i = 0; i < this.nvals + 1; i++) {
            this.buf.set(string, i * string.length);
          }
        }

        public _read() {
          if (this.lens.length === 0) {
            this.push(null); // push the EOF-signaling `null` chunk
            return;
          }

          const l = this.lens.shift();
          const b = this.buf.slice(0, l);
          this.buf = this.buf.slice(l, this.buf.length);

          this.push(b);
        }
      }

      const t = TESTTAB.shift();
      if (!t) {
        return;
      }
      const s = new LensSourceStream(t);

      const uint8Array = new Uint8Array(4);

      const run = async (): Promise<void> => {
        const sb = new StreamReader(s);
        try {
          const bytesRead = await sb.read(uint8Array.subarray(0, 4));
          assert.strictEqual(bytesRead, 4);
          assert.strictEqual(new DataView(uint8Array.buffer).getUint32(0, false), 16909060);
          if (--s.nvals > 0) {
            return run();
          }
        } finally {
          await sb.close();
        }
      };

      it('should parse disjoint', () => {
        return run();
      });
    });

    describe('file-stream', () => {
      const fileSize = 5;
      const uint8Array = new Uint8Array(17);

      it('should return a partial size, if full length cannot be read', async () => {
        const fileReadStream = createReadStream(new URL('resources/test3.dat', import.meta.url));
        try {
          const streamReader = new StreamReader(fileReadStream);
          try {
            const actualRead = await streamReader.read(uint8Array.subarray(0, 17), true);
            assert.strictEqual(actualRead, fileSize);
          } finally {
            await streamReader.close();
          }
        } finally {
          await closeNodeStream(fileReadStream);
        }
      });
    });
  });

  describe('Web stream cancellation', () => {
    const sourceTests = import.meta.url.endsWith('.ts');
    const coreUrl = new URL(sourceTests ? '../lib/core.ts' : '../lib/core.js', import.meta.url).href;

    it('does not crash the process when an abort signal cancels an errored stream', () => {
      const result = spawnSync(
        process.execPath,
        [
          '--unhandled-rejections=strict',
          '--input-type=module',
          ...(sourceTests ? ['--import', 'tsx'] : []),
          '--eval',
          `
            import nodeAssert from 'node:assert/strict';
            import { fromWebStream } from ${JSON.stringify(coreUrl)};
            let source;
            const stream = new ReadableStream({ start(controller) { source = controller; } });
            const controller = new AbortController();
            const tokenizer = fromWebStream(stream, { abortSignal: controller.signal });
            const error = new Error('remote disconnect');
            source.error(error);
            await nodeAssert.rejects(tokenizer.readBuffer(new Uint8Array(1)), error);
            controller.abort();
            await new Promise(resolve => setImmediate(resolve));
            await nodeAssert.rejects(tokenizer.close(), error);
            nodeAssert.equal(stream.locked, false);
          `
        ],
        { encoding: 'utf8', timeout: 5000 }
      );
      assert.strictEqual(result.error, undefined, result.error?.message);
      assert.strictEqual(result.status, 0, result.stderr);
    });

    it('releases the stream lock even when the underlying cancel operation rejects', async () => {
      const error = new Error('cancel failed');
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          throw error;
        }
      });
      let callbacks = 0;
      const reader = makeWebStreamReader(stream, {
        onClose: async () => {
          callbacks++;
        }
      });
      const first = reader.close();
      assert.strictEqual(first, reader.close());
      await nodeAssert.rejects(first, caught => caught === error);
      await nodeAssert.rejects(reader.close(), caught => caught === error);
      assert.strictEqual(callbacks, 0, 'failed cleanup does not invoke the callback');
      assert.strictEqual(stream.locked, false);
    });

    it('preserves cancellation errors for callers explicitly awaiting abort', async () => {
      const error = new Error('cancel failed');
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          throw error;
        }
      });
      const tokenizer = fromWebStream(stream);
      await nodeAssert.rejects(tokenizer.abort(), error);
      await tokenizer.close();
      assert.strictEqual(stream.locked, false);
    });

    describe('source lifecycle', () => {
      const readerTypes = [
        { name: 'BYOB', type: 'bytes' as const, cancelsSource: false },
        { name: 'default', type: undefined, cancelsSource: true }
      ];

      for (const readerType of readerTypes) {
        for (const operation of ['close', 'abort'] as const) {
          it(`${operation}() ${readerType.cancelsSource ? 'cancels' : 'preserves'} the ${readerType.name} reader's source`, async () => {
            let cancelCalls = 0;
            const readableStream = new ReadableStream<Uint8Array>({
              type: readerType.type,
              start(controller) {
                controller.enqueue(new Uint8Array([1]));
                controller.enqueue(new Uint8Array([2, 3]));
              },
              cancel() {
                ++cancelCalls;
              }
            });
            assert.isFalse(readableStream.locked, 'stream is unlocked before initializing tokenizer');
            const tokenizer = fromWebStream(readableStream);
            try {
              try {
                assert.isTrue(readableStream.locked, 'tokenizer holds the stream lock');
                const firstByte = new Uint8Array(1);
                assert.strictEqual(await tokenizer.readBuffer(firstByte), 1);
                assert.deepEqual(firstByte, new Uint8Array([1]));
                assert.strictEqual(cancelCalls, 0, 'reading does not cancel the source');

                if (operation === 'abort') {
                  await tokenizer.abort();
                  assert.strictEqual(cancelCalls, readerType.cancelsSource ? 1 : 0);
                  assert.strictEqual(readableStream.locked, readerType.cancelsSource);
                }
              } finally {
                await tokenizer.close();
              }
              assert.strictEqual(cancelCalls, readerType.cancelsSource ? 1 : 0);
              assert.isFalse(readableStream.locked, 'close releases the stream lock');
              const reader = readableStream.getReader();
              try {
                const result = await reader.read();
                if (readerType.cancelsSource) {
                  assert.isTrue(result.done, 'the cancelled source has no remaining data');
                  assert.isUndefined(result.value);
                } else {
                  assert.isFalse(result.done, 'another reader can continue reading the source');
                  assert.deepEqual(result.value, new Uint8Array([2, 3]));
                }
              } finally {
                reader.releaseLock();
              }
            } finally {
              await readableStream.cancel();
            }
          });
        }
      }
    });
  });
});

it('should determine the file size using a file stream', async () => {
  const stream = createReadStream(Path.join(__dirname, 'resources', 'test1.dat'));
  const tokenizer = await fromStream(stream);
  try {
    assert.isDefined(tokenizer.fileInfo, '`fileInfo` should be defined');
    assert.strictEqual(tokenizer.fileInfo.size, 16, 'fileInfo.size');
  } finally {
    await tokenizer.close();
  }
});

it('should release stream after close', async () => {
  const fileStream = makeByteReadableStreamFromFile(Path.join(__dirname, 'resources', 'test1.dat'), 0);
  assert.isFalse(fileStream.locked, 'stream is unlocked before initializing tokenizer');
  const webStreamTokenizer = fromWebStream(fileStream);
  assert.isTrue(fileStream.locked, 'stream is locked after initializing tokenizer');
  await webStreamTokenizer.close();
  assert.isFalse(fileStream.locked, 'stream is unlocked after closing tokenizer');
});
