// Local Relay auto-discovery, inbound HTTP service bridge, and Local OpenJDK 21 runner client.
// - Service bridge: ws://127.0.0.1:<relayPort>/service (exposes the browser-worker Micronaut JAR on 127.0.0.1:<port>)
// - Local Java runner: /local-java/status, /local-java/download, /local-java/upload, ws://127.0.0.1:<relayPort>/local-java

export const DEFAULT_RELAY_ORIGIN = 'http://127.0.0.1:8788';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const LNA_NAMES = ['loopback-network', 'local-network-access'];
const RETRY_DELAYS_MS = [1500, 3000, 5000, 8000];

export function loopbackOrigin(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return null;
    if (url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export async function localNetworkAccess({ permissions = globalThis.navigator?.permissions, location = globalThis.location } = {}) {
  try { if (LOOPBACK_HOSTS.has(String(location?.hostname ?? ''))) return 'granted'; } catch { /* ignore */ }
  if (typeof permissions?.query !== 'function') return 'unsupported';
  for (const name of LNA_NAMES) {
    try {
      const status = await permissions.query({ name });
      if (['granted', 'prompt', 'denied'].includes(status?.state)) return status.state;
    } catch { /* unsupported permission name */ }
  }
  return 'unsupported';
}

export async function probeRelay(origin, { timeoutMs = 2000 } = {}) {
  const clean = loopbackOrigin(origin);
  if (!clean) throw new Error('Relay address must be a loopback http://127.0.0.1:<port> URL');
  const resp = await fetch(`${clean}/hello`, {
    signal: AbortSignal.timeout(timeoutMs),
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const info = await resp.json();
  if (info?.relay !== 'micronaut-lab-relay') {
    throw new Error('Unexpected response from local relay');
  }
  return {
    origin: clean,
    version: String(info.version || ''),
    features: Array.isArray(info.features) ? info.features.map(String) : [],
    defaultServicePort: info.defaultServicePort || 8080,
    localJava: info.localJava && typeof info.localJava === 'object' ? info.localJava : null,
  };
}

function bytesToBase64(bytes) {
  if (!bytes || !bytes.length) return '';
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const chunkSize = 0x8000;
  let bin = '';
  for (let i = 0; i < u8.length; i += chunkSize) {
    const slice = u8.subarray(i, Math.min(i + chunkSize, u8.length));
    bin += String.fromCharCode(...slice);
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function safeHeaderFileName(name) {
  return String(name || 'app.jar').replace(/[^\x20-\x7E]/g, '_').slice(0, 200);
}

export class RelayServiceClient {
  constructor({
    onStatus = () => {},
    onInboundRequest = null,
    onLocalJavaStatus = () => {},
    onLocalProgress = () => {},
    onLocalLog = () => {},
    onLocalTrace = () => {},
    onLocalNetwork = () => {},
    onLocalMockHit = () => {},
    onLocalDebugEvent = () => {},
    onLocalError = () => {},
    onLocalStopped = () => {},
  } = {}) {
    this.onStatus = onStatus;
    this.onInboundRequest = onInboundRequest;
    this.onLocalJavaStatus = onLocalJavaStatus;
    this.onLocalProgress = onLocalProgress;
    this.onLocalLog = onLocalLog;
    this.onLocalTrace = onLocalTrace;
    this.onLocalNetwork = onLocalNetwork;
    this.onLocalMockHit = onLocalMockHit;
    this.onLocalDebugEvent = onLocalDebugEvent;
    this.onLocalError = onLocalError;
    this.onLocalStopped = onLocalStopped;

    this.relayOrigin = DEFAULT_RELAY_ORIGIN;
    this.autoExpose = true;
    this.ws = null;
    this.relayInfo = null;
    this.localJavaStatus = null;
    this.serviceInfo = null; // { appName, port, routes }
    this.exposedUrl = null;
    this.exposedPort = null;
    this.replaced = false;
    this.retryIdx = 0;
    this.timer = null;
    this.destroyed = false;

    // Local Java WebSocket session state
    this.localWs = null;
    this.localRunning = false;
    this.localReadyInfo = null;
    this._localNextId = 1;
    this._localPendingHttp = new Map();
    this._localPendingDebug = new Map();
    this._localStartDeferred = null;
  }

  get localJavaOpen() {
    return Boolean(this.localWs && this.localWs.readyState === WebSocket.OPEN);
  }

  configure({ relayOrigin, autoExpose }) {
    const nextOrigin = loopbackOrigin(relayOrigin || DEFAULT_RELAY_ORIGIN) || DEFAULT_RELAY_ORIGIN;
    const changed = nextOrigin !== this.relayOrigin || Boolean(autoExpose) !== this.autoExpose;
    this.relayOrigin = nextOrigin;
    this.autoExpose = Boolean(autoExpose);
    if (changed) {
      this.replaced = false;
      this.disconnectSocket();
      this.retryIdx = 0;
      this.probeNow();
    }
  }

  setService(serviceInfo) {
    this.serviceInfo = serviceInfo;
    if (!serviceInfo) {
      this.exposedUrl = null;
      this.exposedPort = null;
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ t: 'stop' }));
      }
      this._emit();
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this._sendHello();
    } else if (this.autoExpose && !this.replaced) {
      this.probeNow();
    }
  }

  startAutoDiscovery() {
    this.destroyed = false;
    this.probeNow();
  }

  async probeNow({ manual = false } = {}) {
    if (this.destroyed) return null;
    clearTimeout(this.timer);
    if (manual) this.replaced = false;
    if (!manual) {
      const lna = await localNetworkAccess();
      if (lna === 'prompt' || lna === 'denied') {
        this._emit({ state: 'permission-needed' });
        return null;
      }
    }
    try {
      const info = await probeRelay(this.relayOrigin);
      this.relayInfo = info;
      if (info.localJava) {
        this.localJavaStatus = info.localJava;
        this.onLocalJavaStatus(this.localJavaStatus);
      }
      this.retryIdx = 0;
      this._emit({ state: 'relay-found' });
      if (this.autoExpose && !this.replaced && info.features.includes('service-bridge')) {
        this._openBridge();
      }
      return info;
    } catch {
      this.relayInfo = null;
      this.localJavaStatus = null;
      this.exposedUrl = null;
      this.exposedPort = null;
      this.onLocalJavaStatus(null);
      this._emit({ state: 'disconnected' });
      this._scheduleRetry();
      return null;
    }
  }

  _openBridge() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    const wsUrl = this.relayOrigin.replace(/^http/, 'ws') + '/service';
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      this.retryIdx = 0;
      if (this.serviceInfo) this._sendHello();
      this._emit({ state: 'connected' });
    };

    ws.onmessage = async (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }

      if (msg.t === 'ready') {
        this.exposedUrl = msg.serviceUrl;
        this.exposedPort = msg.port;
        this._emit({ state: 'exposed' });
        return;
      }
      if (msg.t === 'stopped') {
        this.exposedUrl = null;
        this.exposedPort = null;
        this._emit({ state: 'connected' });
        return;
      }
      if (msg.t === 'replaced') {
        this.replaced = true;
        this.exposedUrl = null;
        this.exposedPort = null;
        this._emit({ state: 'replaced' });
        return;
      }
      if (msg.t === 'error') {
        this._emit({ state: 'error', error: msg.message });
        return;
      }
      if (msg.t === 'http_req' && typeof this.onInboundRequest === 'function') {
        const bodyBytes = base64ToBytes(msg.bodyBase64 || '');
        const bodyText = bodyBytes.length ? new TextDecoder('utf-8').decode(bodyBytes) : null;
        try {
          const res = await this.onInboundRequest({
            method: msg.method,
            path: msg.path,
            query: msg.query || '',
            headers: msg.headers || {},
            bodyText,
            bodyBytes,
            source: 'machine',
          });
          const respBytes = res.bodyBytes instanceof Uint8Array
            ? res.bodyBytes
            : new TextEncoder().encode(res.bodyText || '');
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              t: 'http_res',
              id: msg.id,
              status: res.status || 200,
              statusText: res.statusText || 'OK',
              headers: res.headers || {},
              bodyBase64: bytesToBase64(respBytes),
            }));
          }
        } catch (err) {
          if (ws.readyState === WebSocket.OPEN) {
            const payload = JSON.stringify({ error: 'LAB_EXECUTION_ERROR', message: err?.message || String(err) });
            ws.send(JSON.stringify({
              t: 'http_res',
              id: msg.id,
              status: 500,
              statusText: 'Internal Server Error',
              headers: { 'Content-Type': 'application/json' },
              bodyBase64: bytesToBase64(new TextEncoder().encode(payload)),
            }));
          }
        }
      }
    };

    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      this.exposedUrl = null;
      this.exposedPort = null;
      if (!this.replaced && !this.destroyed) {
        this._emit({ state: 'disconnected' });
        this._scheduleRetry();
      }
    };

    ws.onerror = () => {
      // handled cleanly by onclose
    };
  }

  _sendHello() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.serviceInfo) return;
    this.ws.send(JSON.stringify({
      t: 'hello',
      v: 1,
      appName: this.serviceInfo.appName,
      port: this.serviceInfo.port,
      routes: (this.serviceInfo.routes || []).map((r) => ({ httpMethod: r.httpMethod, uri: r.uri })),
    }));
  }

  _scheduleRetry() {
    if (this.destroyed || this.replaced) return;
    const delay = RETRY_DELAYS_MS[Math.min(this.retryIdx++, RETRY_DELAYS_MS.length - 1)];
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.probeNow(), delay);
  }

  disconnectSocket() {
    clearTimeout(this.timer);
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
    this.exposedUrl = null;
    this.exposedPort = null;
  }

  // ---- Local Java Runtime (OpenJDK 21 via Relay) ----

  async getLocalJavaStatus({ timeoutMs = 4000 } = {}) {
    const clean = loopbackOrigin(this.relayOrigin);
    if (!clean) throw new Error('Relay address must be a loopback URL');
    const resp = await fetch(`${clean}/local-java/status`, {
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    });
    if (resp.status === 404) {
      // Older relay without local-java endpoints — fall back to /hello
      const info = await probeRelay(clean, { timeoutMs });
      this.relayInfo = info;
      this.localJavaStatus = info.localJava || null;
      this.onLocalJavaStatus(this.localJavaStatus);
      this._emit();
      return this.localJavaStatus;
    }
    if (!resp.ok) throw new Error(`HTTP ${resp.status} checking local Java status`);
    const status = await resp.json();
    this.localJavaStatus = status;
    this.onLocalJavaStatus(status);
    this._emit();
    return status;
  }

  async checkLocalJava(options = {}) {
    try {
      return await this.getLocalJavaStatus(options);
    } catch {
      try {
        const info = await probeRelay(this.relayOrigin, options);
        this.relayInfo = info;
        this.localJavaStatus = info.localJava || null;
        this.onLocalJavaStatus(this.localJavaStatus);
        this._emit();
        return this.localJavaStatus;
      } catch {
        return null;
      }
    }
  }

  async downloadLocalJava({ onProgress = () => {}, pollIntervalMs = 500, timeoutMs = 600_000 } = {}) {
    const clean = loopbackOrigin(this.relayOrigin);
    if (!clean) throw new Error('Relay address must be a loopback URL');
    const resp = await fetch(`${clean}/local-java/download`, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    });
    if (!resp.ok) {
      const msg = await resp.text().catch(() => '');
      throw new Error(msg || `HTTP ${resp.status} starting OpenJDK 21 download`);
    }
    const started = await resp.json();
    let status = started?.status || started;
    if (status && typeof status === 'object') {
      this.localJavaStatus = status;
      this.onLocalJavaStatus(status);
      onProgress(status);
    }
    if (status?.available && !status?.downloading) return status;

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      status = await this.getLocalJavaStatus({ timeoutMs: 8000 });
      if (status) onProgress(status);
      if (status?.error) throw new Error(status.error);
      if (status?.available && !status?.downloading) return status;
      if (status && !status.downloading) {
        if (status.available) return status;
        throw new Error(status.detail || 'OpenJDK 21 download did not complete.');
      }
    }
    throw new Error('Timed out waiting for OpenJDK 21 download to complete.');
  }

  async startLocalJavaJar({ bytes, fileName = 'app.jar', config = {}, debugAttach = false, breakpoints = [] }) {
    const clean = loopbackOrigin(this.relayOrigin);
    if (!clean) throw new Error('Relay address must be a loopback URL');
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);

    // Stop any previous Local Java session before starting a new one
    this.stopLocalJava();

    this.onLocalProgress({ phase: 'upload', value: 0.1, detail: `Uploading ${fileName} to local relay…` });
    const uploadResp = await fetch(`${clean}/local-java/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': safeHeaderFileName(fileName),
      },
      body: u8,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    });
    if (!uploadResp.ok) {
      const txt = await uploadResp.text().catch(() => '');
      throw new Error(txt || `HTTP ${uploadResp.status} uploading JAR to local relay`);
    }
    const uploaded = await uploadResp.json();
    const uploadId = uploaded?.uploadId;
    if (!uploadId) throw new Error('Relay did not return an uploadId');

    const wsUrl = clean.replace(/^http/, 'ws') + '/local-java';
    return new Promise((resolveReady, rejectReady) => {
      const ws = new WebSocket(wsUrl);
      this.localWs = ws;
      this.localRunning = false;
      this.localReadyInfo = null;
      let settled = false;

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        this._localStartDeferred = null;
        rejectReady(err);
      };
      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        this._localStartDeferred = null;
        resolveReady(val);
      };
      this._localStartDeferred = { resolve: finishResolve, reject: finishReject };

      ws.onopen = () => {
        this.onLocalProgress({ phase: 'boot', value: 0.25, detail: `Launching ${fileName} on local OpenJDK 21…` });
        ws.send(JSON.stringify({
          t: 'start',
          uploadId,
          fileName: uploaded.fileName || fileName,
          config,
          debugAttach: Boolean(debugAttach),
          breakpoints: Array.isArray(breakpoints) ? breakpoints : [],
        }));
      };

      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(String(ev.data)); } catch { return; }

        switch (msg.t) {
          case 'progress':
            this.onLocalProgress(msg);
            break;
          case 'ready':
            this.localRunning = true;
            this.localReadyInfo = msg;
            this._emit({ state: 'local-java-running' });
            finishResolve(msg);
            break;
          case 'http_res': {
            const p = this._localPendingHttp.get(msg.id);
            if (!p) break;
            this._localPendingHttp.delete(msg.id);
            const bodyBytes = msg.bodyBase64
              ? base64ToBytes(msg.bodyBase64)
              : (typeof msg.bodyText === 'string' ? new TextEncoder().encode(msg.bodyText) : new Uint8Array(0));
            const bodyText = msg.bodyBase64
              ? (bodyBytes.length ? new TextDecoder('utf-8').decode(bodyBytes) : '')
              : (msg.bodyText || '');
            const headers = msg.headers || {};
            const ctKey = Object.keys(headers).find((k) => k.toLowerCase() === 'content-type');
            p.resolve({
              status: msg.status ?? 200,
              statusText: msg.statusText || '',
              headers,
              contentType: ctKey ? headers[ctKey] : '',
              bodyBytes,
              bodyText,
              durationMs: msg.durationMs ?? 0,
              route: msg.route || null,
            });
            break;
          }
          case 'debug_res': {
            const p = this._localPendingDebug.get(msg.id);
            if (!p) break;
            this._localPendingDebug.delete(msg.id);
            if (msg.error) {
              const err = Object.assign(
                new Error(msg.error.message || 'Debugger error'),
                { code: msg.error.code || 'debug-error' },
              );
              p.reject(err);
            } else {
              p.resolve(msg.result);
            }
            break;
          }
          case 'debug_event':
            this.onLocalDebugEvent(msg.event);
            break;
          case 'log':
            if (msg.entry) this.onLocalLog(msg.entry);
            break;
          case 'trace':
            this.onLocalTrace({ at: msg.at || Date.now(), message: msg.message || '' });
            break;
          case 'network':
            if (msg.entry) this.onLocalNetwork(msg.entry);
            break;
          case 'mock_hit':
            this.onLocalMockHit(msg);
            break;
          case 'error': {
            const e = msg.error || { message: msg.message || 'Local Java error' };
            const err = Object.assign(new Error(e.message || 'Local Java error'), {
              name: e.name || 'LocalJavaError',
              stack: e.stack || '',
              javaStack: e.javaStack || null,
            });
            if (!settled) {
              finishReject(err);
            } else {
              this.onLocalError(err);
            }
            break;
          }
          case 'stopped':
            this.localRunning = false;
            this.localReadyInfo = null;
            this._rejectAllLocalPending('Local Java process stopped');
            if (!settled) {
              finishReject(new Error(`Local Java process exited before ready (code=${msg.code ?? '?'}, signal=${msg.signal ?? 'none'})`));
            }
            this.onLocalStopped(msg);
            this._emit();
            break;
          default:
            break;
        }
      };

      ws.onerror = () => {
        if (!settled) finishReject(new Error(`Could not connect to Local Java WebSocket at ${wsUrl}`));
      };

      ws.onclose = () => {
        if (this.localWs === ws) this.localWs = null;
        const wasRunning = this.localRunning;
        this.localRunning = false;
        this.localReadyInfo = null;
        this._rejectAllLocalPending('Local Java connection closed');
        if (!settled) {
          finishReject(new Error('Local Java WebSocket closed before service became ready'));
        } else if (wasRunning) {
          this.onLocalStopped({ code: null, signal: 'closed' });
        }
        this._emit();
      };
    });
  }

  _rejectAllLocalPending(reason) {
    const err = Object.assign(new Error(reason), { code: 'disconnected' });
    for (const p of this._localPendingHttp.values()) p.reject(err);
    this._localPendingHttp.clear();
    for (const p of this._localPendingDebug.values()) p.reject(err);
    this._localPendingDebug.clear();
  }

  stopLocalJava() {
    const ws = this.localWs;
    this.localWs = null;
    this.localRunning = false;
    this.localReadyInfo = null;
    if (this._localStartDeferred) {
      this._localStartDeferred.reject(new Error('Local Java start cancelled'));
      this._localStartDeferred = null;
    }
    this._rejectAllLocalPending('Local Java stopped');
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ t: 'stop' }));
        }
      } catch { /* ignore */ }
      try { ws.close(); } catch { /* ignore */ }
    }
    this._emit();
  }

  sendLocalJavaRequest({ method = 'GET', path = '/', query = '', headers = {}, bodyText = null, bodyBytes = null } = {}) {
    if (!this.localWs || this.localWs.readyState !== WebSocket.OPEN) {
      return Promise.reject(Object.assign(new Error('Local Java session is not connected'), { code: 'not-running' }));
    }
    const id = `req-${this._localNextId++}`;
    let b64 = '';
    if (bodyBytes instanceof Uint8Array && bodyBytes.length) {
      b64 = bytesToBase64(bodyBytes);
    } else if (typeof bodyText === 'string' && bodyText.length) {
      b64 = bytesToBase64(new TextEncoder().encode(bodyText));
    }
    return new Promise((resolve, reject) => {
      this._localPendingHttp.set(id, { resolve, reject });
      try {
        this.localWs.send(JSON.stringify({
          t: 'http_req',
          id,
          method: String(method || 'GET').toUpperCase(),
          path: String(path || '/'),
          query: String(query || ''),
          headers: headers || {},
          bodyBase64: b64,
        }));
      } catch (err) {
        this._localPendingHttp.delete(id);
        reject(err);
      }
    });
  }

  sendLocalJavaDebug(cmd, args = {}) {
    if (!this.localWs || this.localWs.readyState !== WebSocket.OPEN) {
      return Promise.reject(Object.assign(new Error('Local Java session is not connected'), { code: 'not-running' }));
    }
    const id = `dbg-${this._localNextId++}`;
    return new Promise((resolve, reject) => {
      this._localPendingDebug.set(id, { resolve, reject });
      try {
        this.localWs.send(JSON.stringify({
          t: 'debug_cmd',
          id,
          cmd: String(cmd || '').replace(/^debug-/, ''),
          args: args || {},
        }));
      } catch (err) {
        this._localPendingDebug.delete(id);
        reject(err);
      }
    });
  }

  updateLocalJavaMocks(classMocks = [], methodOverrides = []) {
    if (!this.localWs || this.localWs.readyState !== WebSocket.OPEN) return false;
    this.localWs.send(JSON.stringify({
      t: 'update_mocks',
      classMocks: Array.isArray(classMocks) ? classMocks : [],
      methodOverrides: Array.isArray(methodOverrides) ? methodOverrides : [],
    }));
    return true;
  }

  updateLocalJavaNetwork(network = {}) {
    if (!this.localWs || this.localWs.readyState !== WebSocket.OPEN) return false;
    this.localWs.send(JSON.stringify({
      t: 'update_network',
      network: network || {},
    }));
    return true;
  }

  destroy() {
    this.destroyed = true;
    this.stopLocalJava();
    this.disconnectSocket();
  }

  _emit(extra = {}) {
    this.onStatus({
      connected: Boolean(this.relayInfo),
      bridgeOpen: Boolean(this.ws && this.ws.readyState === WebSocket.OPEN),
      relayOrigin: this.relayOrigin,
      version: this.relayInfo?.version || '',
      features: this.relayInfo?.features || [],
      localJava: this.localJavaStatus,
      localJavaRunning: this.localRunning,
      localJavaServiceUrl: this.localReadyInfo?.serviceUrl || null,
      serviceUrl: this.localRunning ? (this.localReadyInfo?.serviceUrl || null) : this.exposedUrl,
      servicePort: this.localRunning ? (this.localReadyInfo?.port || null) : this.exposedPort,
      replaced: this.replaced,
      ...extra,
    });
  }
}

export { RelayServiceClient as RelayClient };
