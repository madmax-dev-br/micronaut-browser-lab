// The debugger's synchronous channel (modeled on apk-browser-lab's src/debug-channel.js):
// While the VM Web Worker is held at a breakpoint in-place, the page's debugger & code-service
// commands reach it through a SharedArrayBuffer shared at attach time; the Worker waits for
// commands in Atomics.wait and answers via ordinary postMessage.
//
// Buffer layout:
//   Int32[0] = state (0 = EMPTY, 1 = FULL)
//   Int32[1] = byteLength of UTF-8 JSON payload
//   Uint8[8..8+byteLength] = JSON { id, name, args }
//
// Zero DOM dependencies, zero Node-only APIs, zero process.*.

export const DEBUG_CHANNEL_BYTES = 1 << 20; // 1 MiB
const HEADER = 8;
const EMPTY = 0;
const FULL = 1;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Allocates a SharedArrayBuffer for synchronous Worker debugging, or returns null when
 * SharedArrayBuffer / Atomics.wait is unavailable (e.g. non-cross-origin-isolated pages).
 */
export function createDebugChannelBuffer(bytes = DEBUG_CHANNEL_BYTES) {
  if (typeof SharedArrayBuffer !== 'function' || typeof Atomics?.wait !== 'function') {
    return null;
  }
  try {
    return new SharedArrayBuffer(bytes);
  } catch {
    return null;
  }
}

/**
 * Main-thread end: writes a command into the shared buffer and notifies the held Worker.
 * Returns false if the previous command has not been consumed yet.
 */
export function sendDebugCommand(buffer, command) {
  const state = new Int32Array(buffer, 0, 2);
  const bytes = textEncoder.encode(JSON.stringify(command));
  if (bytes.length > buffer.byteLength - HEADER) {
    throw new Error('Debugger command too large for the channel');
  }
  if (Atomics.load(state, 0) !== EMPTY) return false;
  new Uint8Array(buffer, HEADER, bytes.length).set(bytes);
  Atomics.store(state, 1, bytes.length);
  Atomics.store(state, 0, FULL);
  Atomics.notify(state, 0);
  return true;
}

/**
 * Worker end (JavaDebugger's `channel`):
 * - receive(state) posts { type: 'debug-held', state } and blocks in Atomics.wait until a command arrives.
 * - reply(id, outcome) posts { type: 'debug-reply', id, ...outcome }.
 */
export class SharedDebugChannel {
  constructor(buffer, post, { waitMs = 1000 } = {}) {
    this.buffer = buffer;
    this.state = new Int32Array(buffer, 0, 2);
    this.post = post;
    this.waitMs = waitMs;
    this.closed = false;
  }

  receive(state) {
    try {
      this.post({ type: 'debug-held', state });
    } catch {
      /* page disconnected */
    }
    for (;;) {
      if (this.closed) return null;
      if (Atomics.load(this.state, 0) === FULL) {
        const length = Atomics.load(this.state, 1);
        const copy = new Uint8Array(length);
        copy.set(new Uint8Array(this.buffer, HEADER, length));
        Atomics.store(this.state, 0, EMPTY);
        try {
          return JSON.parse(textDecoder.decode(copy));
        } catch {
          return { id: null, name: 'state', args: {} };
        }
      }
      Atomics.wait(this.state, 0, EMPTY, this.waitMs);
    }
  }

  reply(id, outcome) {
    try {
      this.post({ type: 'debug-reply', id, ...outcome });
    } catch {
      /* page disconnected */
    }
  }

  close() {
    this.closed = true;
    try {
      Atomics.notify(this.state, 0);
    } catch {
      /* ignore */
    }
  }
}
