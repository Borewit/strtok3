import type { OnClose } from '../types.js';
import { AbstractStreamReader } from './AbstractStreamReader.js';

interface WebStreamByteReader {
  // Both Node.js and browser BYOB readers accept non-shared byte buffers.
  read(
    view: Uint8Array<ArrayBuffer>,
    options?: { min?: number }
  ): Promise<{ done: boolean; value?: Uint8Array<ArrayBuffer> }>;
  releaseLock(): void;
}

export abstract class WebStreamReader extends AbstractStreamReader {
  public constructor(
    protected reader: WebStreamByteReader,
    options?: { onClose?: OnClose }
  ) {
    super(options);
  }

  private released = false;

  public async abort(): Promise<void> {
    if (!this.released) {
      this.reader.releaseLock();
      this.released = true;
    }
  }
}
