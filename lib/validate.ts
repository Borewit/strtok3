import { EndOfStreamError } from './stream/Errors.js';
import type { INormalizedReadChunkOptions } from './types.js';

/** Validate a byte length or position before using it in buffer calculations. */
export function validateLength(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}

/** Reject reading backwards from a source without random access. */
export function validateForward(position: number, currentPosition: number): void {
  if (position < currentPosition) {
    throw new Error('`options.position` must be equal or greater than `tokenizer.position`');
  }
}

/** Return the number of bytes read, rejecting a short read unless `mayBeLess` is set. */
export function checkBytesRead(bytesRead: number, options: INormalizedReadChunkOptions): number {
  if (!options.mayBeLess && bytesRead < options.length) {
    throw new EndOfStreamError();
  }
  return bytesRead;
}
