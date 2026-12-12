// Runtime check of the compiled package, for runtimes which the test runner does not support.
// It needs no test runner and no development dependency: `node test/runtime-smoke.mjs`.
import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import * as core from '../lib/core.js';
import {
  AbortError,
  createTokenizerView,
  EndOfStreamError,
  fromBlob,
  fromBuffer,
  fromFile,
  fromStream,
  fromWebStream,
  isRandomAccessTokenizer,
  ReadAheadTokenizer,
  TokenWriter
} from '../lib/index.js';

const UINT8 = { len: 1, get: (buffer, offset) => buffer[offset] };
const UINT32_BE = {
  len: 4,
  get: (buffer, offset) => new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getUint32(offset),
  put: (buffer, offset, value) => {
    new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).setUint32(offset, value);
    return offset + 4;
  }
};

const data = Uint8Array.from({ length: 256 }, (_, index) => index);
const filePath = fileURLToPath(new URL('resources/id3v1.mp3', import.meta.url));

/** A byte stream which delivers the data in two chunks */
function nodeStream() {
  const stream = new PassThrough();
  stream.write(data.slice(0, 7));
  stream.end(data.slice(7));
  return stream;
}

function webStream(type) {
  return new ReadableStream({
    type,
    start(controller) {
      controller.enqueue(data.slice(0, 100));
      controller.enqueue(data.slice(100));
      controller.close();
    }
  });
}

/** Reads and peeks every tokenizer has to answer the same way */
async function checkTokenizer(tokenizer) {
  assert.equal(await tokenizer.peekToken(UINT32_BE), 0x00010203);
  assert.equal(await tokenizer.readToken(UINT32_BE), 0x00010203);
  assert.equal(await tokenizer.readNumber(UINT8), 4);
  assert.equal(await tokenizer.peekNumber(UINT8), 5);
  assert.equal(tokenizer.position, 5);

  const buffer = new Uint8Array(120);
  assert.equal(await tokenizer.readBuffer(buffer), 120);
  assert.deepEqual(buffer, data.subarray(5, 125));
  assert.equal(await tokenizer.ignore(100), 100);
  assert.equal(await tokenizer.readBuffer(buffer, { mayBeLess: true }), 31);
  assert.deepEqual(buffer.subarray(0, 31), data.subarray(225));
  await assert.rejects(tokenizer.readToken(UINT32_BE), EndOfStreamError);
}

const checks = {
  'fromBuffer()': async () => {
    const tokenizer = fromBuffer(data);
    assert.equal(isRandomAccessTokenizer(tokenizer), true);
    await checkTokenizer(tokenizer);
    tokenizer.setPosition(250);
    assert.equal(await tokenizer.readNumber(UINT8), 250);
    await tokenizer.close();
  },
  'fromBlob()': async () => {
    const tokenizer = fromBlob(new Blob([data]));
    await checkTokenizer(tokenizer);
    await tokenizer.close();
  },
  'fromStream()': async () => {
    const tokenizer = await fromStream(nodeStream());
    assert.equal(isRandomAccessTokenizer(tokenizer), false);
    await checkTokenizer(tokenizer);
    await tokenizer.close();
  },
  'fromStream() with a file stream': async () => {
    const stream = createReadStream(filePath);
    const tokenizer = await fromStream(stream);
    try {
      assert.ok(tokenizer.fileInfo.size > 128);
      const tag = new Uint8Array(3);
      await tokenizer.readBuffer(tag, { position: tokenizer.fileInfo.size - 128 });
      assert.equal(String.fromCharCode(...tag), 'TAG');
    } finally {
      await tokenizer.close();
      stream.destroy();
    }
  },
  'fromWebStream() with a byte stream': async () => {
    const tokenizer = fromWebStream(webStream('bytes'));
    await checkTokenizer(tokenizer);
    await tokenizer.close();
  },
  'fromWebStream() with a default stream': async () => {
    const tokenizer = fromWebStream(webStream(undefined));
    await checkTokenizer(tokenizer);
    await tokenizer.close();
  },
  'fromFile()': async () => {
    const tokenizer = await fromFile(filePath);
    try {
      const size = tokenizer.fileInfo.size;
      const tag = new Uint8Array(3);
      assert.equal(await tokenizer.peekBuffer(tag, { position: size - 128 }), 3);
      assert.equal(String.fromCharCode(...tag), 'TAG');
      assert.equal(tokenizer.position, 0);
      await assert.rejects(tokenizer.peekBuffer(tag, { position: size - 1 }), EndOfStreamError);
    } finally {
      await tokenizer.close();
    }
  },
  'fromFile() with a missing file': async () => {
    await assert.rejects(fromFile(`${filePath}.missing`), { code: 'ENOENT' });
  },
  'createTokenizerView()': async () => {
    const source = fromBuffer(data);
    await source.ignore(10);
    const view = createTokenizerView(source, 4);
    assert.equal(await view.readToken(UINT32_BE), 0x0a0b0c0d);
    assert.equal(view.remaining, 0);
    await view.close();
    assert.equal(source.position, 14);
  },
  ReadAheadTokenizer: async () => {
    const file = await fromFile(filePath);
    const tokenizer = new ReadAheadTokenizer(file, { windowSize: 64, onClose: () => file.close() });
    const size = tokenizer.fileInfo.size;
    tokenizer.prefetch(0, 64);
    tokenizer.prefetch(size - 128, 128);
    const expected = new Uint8Array(8);
    const actual = new Uint8Array(8);
    for (const position of [0, 8, size - 128, 100, size - 8]) {
      await file.peekBuffer(expected, { position });
      await tokenizer.readBuffer(actual, { position });
      assert.deepEqual(actual, expected);
    }
    await tokenizer.close();
    await assert.rejects(file.peekBuffer(actual, { position: 0 }));
  },
  TokenWriter: async () => {
    const writer = new TokenWriter();
    writer.writeToken(UINT32_BE, 0x01020304);
    writer.writeBytes(Uint8Array.of(5));
    assert.equal(writer.length, 5);
    assert.deepEqual(writer.toUint8Array(), Uint8Array.of(1, 2, 3, 4, 5));
  },
  'abort signal': async () => {
    assert.throws(() => fromBuffer(data, { abortSignal: AbortSignal.abort() }), AbortError);
    const controller = new AbortController();
    const tokenizer = await fromStream(new PassThrough(), { abortSignal: controller.signal });
    const pending = tokenizer.readNumber(UINT8);
    controller.abort();
    await assert.rejects(pending, AbortError);
    await tokenizer.close();
  },
  'core entry point': async () => {
    assert.equal(core.ReadAheadTokenizer, ReadAheadTokenizer);
    assert.equal(core.EndOfStreamError, EndOfStreamError);
    assert.equal('fromFile' in core, false);
    const tokenizer = core.fromBuffer(data);
    await checkTokenizer(tokenizer);
  }
};

let failed = 0;
for (const [name, check] of Object.entries(checks)) {
  try {
    await check();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed++;
    console.error(`not ok - ${name}`);
    console.error(error);
  }
}
const runtime = process.versions.bun ? `Bun ${process.versions.bun}` : `Node.js ${process.versions.node}`;
console.log(`${Object.keys(checks).length - failed} of ${Object.keys(checks).length} checks passed on ${runtime}`);
process.exitCode = failed ? 1 : 0;
