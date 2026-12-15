import type { OnClose } from '../types.js';
import { AbstractStreamReader } from './AbstractStreamReader.js';

export class WebStreamDefaultReader extends AbstractStreamReader {
  private buffer: Uint8Array | null = null; // Internal buffer to store excess data

  public constructor(
    private reader: ReadableStreamDefaultReader<Uint8Array>,
    options?: { onClose?: OnClose }
  ) {
    super(options);
  }

  /**
   * Copy chunk to target, and store the remainder in this.buffer
   */
  private writeChunk(target: Uint8Array, chunk: Uint8Array): number {
    const written = Math.min(chunk.length, target.length);
    target.set(chunk.subarray(0, written));

    this.buffer = written < chunk.length ? chunk.subarray(written) : null;
    return written;
  }

  /**
   * Read from stream
   * @param buffer - Target Uint8Array (or Buffer) to store data read from stream in
   * @protected Bytes read
   */
  protected async readFromStream(buffer: Uint8Array): Promise<number> {
    let totalBytesRead = 0;

    // Serve from the internal buffer first
    if (this.buffer) {
      totalBytesRead += this.writeChunk(buffer, this.buffer);
    }

    // Continue reading from the stream if more data is needed
    while (totalBytesRead < buffer.length && !this.endOfStream) {
      const result = await this.reader.read();

      if (result.done) {
        this.endOfStream = true;
        break;
      }

      if (result.value) {
        totalBytesRead += this.writeChunk(buffer.subarray(totalBytesRead), result.value);
      }
    }

    return totalBytesRead;
  }

  public abort(): Promise<void> {
    this.interrupted = true;
    return this.reader.cancel();
  }

  protected async closeResource(): Promise<void> {
    try {
      await this.abort();
    } finally {
      this.reader.releaseLock();
    }
  }
}
