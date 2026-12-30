// Main-thread RPC client for the Micronaut Browser Lab Web Worker with clean cancellation,
// restart, Code Service inspection, DI Class Mocking, and SharedArrayBuffer in-place debugging.
// Zero Node-only imports, zero process.* references.

import { createDebugChannelBuffer, sendDebugCommand } from './jvm/debug-channel.js';

export class MicronautWorkerClient {
  constructor(workerUrl = new URL('./worker.js', import.meta.url), { onEvent = () => {}, onDebugEvent = null, workerFactory = null } = {}) {
    this.workerUrl = workerUrl;
    this.onEvent = onEvent;
    this.onDebugEvent = onDebugEvent;
    this.workerFactory = typeof workerFactory === 'function' ? workerFactory : null;
    this.worker = null;
    this.nextId = 1;
    this.pending = new Map();

    // In-place synchronous debugger channel state (SharedArrayBuffer + Atomics)
    this._debugHeld = false;
    this._debugBusy = false;
    this._debugChannel = null;
    this._debugQueue = [];
    this._debugReplies = new Map();
  }

  get debugHeld() {
    return this._debugHeld;
  }

  _ensureWorker() {
    if (this.worker) return this.worker;
    const w = this.workerFactory
      ? this.workerFactory(this.workerUrl)
      : new Worker(this.workerUrl, { type: 'module', name: 'micronaut-jvm' });

    w.onmessage = (e) => {
      const msg = e.data;
      if (!msg) return;

      // Top-level synchronous debug channel messages from SharedDebugChannel
      if (msg.type === 'debug-held' || msg.type === 'debug-reply' || msg.type === 'debug-event') {
        this._handleDebugMessage(msg);
        return;
      }

      if (msg.kind === 'event') {
        const ev = msg.event;
        if (ev?.type === 'debug-event') {
          this._handleDebugMessage({ type: 'debug-event', event: ev.event });
          if (this.onDebugEvent) return;
        }
        this.onEvent(ev);
        return;
      }

      if (msg.kind === 'reply') {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.ok) {
          p.resolve(msg.result);
        } else {
          const err = new Error(msg.error?.message || 'Worker error');
          if (msg.error) Object.assign(err, msg.error);
          p.reject(err);
        }
      }
    };

    w.onerror = (err) => {
      this._rejectAll(new Error(err?.message || 'Worker crashed'));
      this.worker = null;
    };

    this.worker = w;
    return w;
  }

  _handleDebugMessage(msg) {
    if (msg.type === 'debug-held') {
      this._debugHeld = true;
      this._debugBusy = false;
      this._flushDebugQueue();
      return;
    }
    if (msg.type === 'debug-reply') {
      const call = this._debugReplies.get(msg.id);
      this._debugBusy = false;
      if (call) {
        clearTimeout(call.timer);
        this._debugReplies.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message || 'Debugger error');
          Object.assign(err, msg.error);
          call.reject(err);
        } else {
          call.resolve(msg.result);
        }
      }
      this._flushDebugQueue();
      return;
    }
    if (msg.type === 'debug-event') {
      const event = msg.event;
      if (event?.type === 'resumed' || event?.type === 'detached') {
        this._debugHeld = false;
        this._debugBusy = false;
      } else if (event?.type === 'paused' && event.mode === 'in-place' && event.held !== false && this._debugChannel) {
        this._debugHeld = true;
      }
      this.onDebugEvent?.(event);
    }
  }

  _debugInPlace(name, args, timeoutMs = 30000) {
    if (!this._debugChannel) {
      return Promise.reject(Object.assign(new Error('No synchronous debug channel attached.'), { code: 'no-channel' }));
    }
    const id = `dbg-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._debugReplies.delete(id);
        reject(Object.assign(new Error(`Held Worker did not answer "${name}" within ${Math.round(timeoutMs / 1000)}s.`), { code: 'timeout' }));
      }, timeoutMs);
      this._debugReplies.set(id, { resolve, reject, timer });
      this._debugQueue.push({ id, name, args });
      this._flushDebugQueue();
    });
  }

  _flushDebugQueue() {
    if (!this._debugQueue.length || !this._debugHeld || this._debugBusy || !this._debugChannel) return;
    if (!sendDebugCommand(this._debugChannel, this._debugQueue[0])) return;
    this._debugQueue.shift();
    this._debugBusy = true;
  }

  _rejectAll(err) {
    this._debugHeld = false;
    this._debugBusy = false;
    this._debugQueue.length = 0;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    for (const d of this._debugReplies.values()) {
      clearTimeout(d.timer);
      d.reject(err);
    }
    this._debugReplies.clear();
  }

  call(action, payload = {}, transfer = []) {
    const w = this._ensureWorker();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      w.postMessage({ id, action, payload }, transfer);
    });
  }

  // ---- High-level Engine, Inspection, Mocking & Debugger APIs ----

  async loadAndRun({ bytes, fileName = 'app.jar', config = {}, debugAttach = null, breakpoints = null } = {}) {
    const copy = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes);
    return await this.call('loadAndRun', { bytes: copy, fileName, config, debugAttach, breakpoints }, [copy.buffer]);
  }

  /** Opens JarArchive in the Worker strictly for code-service inspection without starting the JS JVM. */
  async loadJarForInspection({ bytes, fileName = 'app.jar' } = {}) {
    const copy = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes);
    return await this.call('loadJarForInspection', { bytes: copy, fileName }, [copy.buffer]);
  }

  async analyzeJar({ bytes, fileName = 'app.jar' } = {}) {
    const copy = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes);
    return await this.call('analyzeJar', { bytes: copy, fileName }, [copy.buffer]);
  }

  async request(req) {
    return await this.call('handleRequest', req);
  }

  async getFile(name) {
    return await this.codeService('read-file', { path: name });
  }

  async listEntries(options = {}) {
    return await this.call('listCode', options);
  }

  async updateNetworkConfig(network) {
    return await this.call('updateConfig', { network });
  }

  async updateClassMocks(classMocks) {
    return await this.call('updateClassMocks', { classMocks });
  }

  async updateMethodOverrides(methodOverrides) {
    return await this.call('updateMethodOverrides', { methodOverrides });
  }

  async debugAttach({ suspend = 'all' } = {}) {
    this._debugChannel ??= createDebugChannelBuffer();
    const payload = { suspend };
    if (this._debugChannel) payload.channel = this._debugChannel;
    return await this.call('debugAttach', payload);
  }

  async debug(cmd, args = {}, timeoutMs = 30000) {
    const command = String(cmd ?? '').replace(/^debug-/, '');
    if (command === 'attach') return await this.debugAttach(args);
    if (this._debugHeld) {
      return await this._debugInPlace(command, args, timeoutMs);
    }
    return await this.call('debug', { cmd: command, args });
  }

  async codeService(op, args = {}) {
    if (this._debugHeld) {
      return await this.debug('code', { op, args });
    }
    return await this.call('codeService', { op, args });
  }

  async stop() {
    if (!this.worker) return { stopped: true };
    if (this._debugHeld) {
      try { await this.debug('detach'); } catch { /* ignore */ }
    }
    try { return await this.call('stop'); } catch { return { stopped: true }; }
  }

  async cancel() {
    if (!this.worker) return { ok: true };
    return await this.call('cancel');
  }

  terminate() {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this._debugChannel = null;
    this._rejectAll(new Error('Worker terminated'));
  }

  destroy() {
    this.terminate();
  }
}
