// Main-thread RPC client for the Micronaut Browser Lab Web Worker with clean cancellation & restart.

export class MicronautWorkerClient {
  constructor(workerUrl, { onEvent = () => {} } = {}) {
    this.workerUrl = workerUrl;
    this.onEvent = onEvent;
    this.worker = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  _ensureWorker() {
    if (this.worker) return this.worker;
    const w = new Worker(this.workerUrl, { type: 'module', name: 'micronaut-jvm' });
    w.onmessage = (e) => {
      const msg = e.data;
      if (!msg) return;
      if (msg.kind === 'event') {
        this.onEvent(msg.event);
        return;
      }
      if (msg.kind === 'reply') {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(Object.assign(new Error(msg.error?.message || 'Worker error'), msg.error));
      }
    };
    w.onerror = (err) => {
      for (const p of this.pending.values()) p.reject(new Error(err.message || 'Worker crashed'));
      this.pending.clear();
      this.worker = null;
    };
    this.worker = w;
    return w;
  }

  call(action, payload = {}, transfer = []) {
    const w = this._ensureWorker();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      w.postMessage({ id, action, payload }, transfer);
    });
  }

  terminate() {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const p of this.pending.values()) {
      p.reject(new Error('Worker terminated'));
    }
    this.pending.clear();
  }
}
