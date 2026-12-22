// Local Relay auto-discovery & inbound HTTP service bridge client (modeled on apk-lab-relay & ios-browser-lab).
// Connects ws://127.0.0.1:<relayPort>/service so the local relay exposes the browser's Micronaut JAR
// on a real HTTP port on this machine (e.g. http://127.0.0.1:8080).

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
  };
}

function bytesToBase64(bytes) {
  if (!bytes || !bytes.length) return '';
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(b64) {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class RelayServiceClient {
  constructor({ onStatus = () => {}, onInboundRequest }) {
    this.onStatus = onStatus;
    this.onInboundRequest = onInboundRequest;
    this.relayOrigin = DEFAULT_RELAY_ORIGIN;
    this.autoExpose = true;
    this.ws = null;
    this.relayInfo = null;
    this.serviceInfo = null; // { appName, port, routes }
    this.exposedUrl = null;
    this.exposedPort = null;
    this.replaced = false;
    this.retryIdx = 0;
    this.timer = null;
    this.destroyed = false;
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
      this.retryIdx = 0;
      this._emit({ state: 'relay-found' });
      if (this.autoExpose && !this.replaced && info.features.includes('service-bridge')) {
        this._openBridge();
      }
      return info;
    } catch {
      this.relayInfo = null;
      this.exposedUrl = null;
      this.exposedPort = null;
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
      if (msg.t === 'http_req') {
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

  destroy() {
    this.destroyed = true;
    this.disconnectSocket();
  }

  _emit(extra = {}) {
    this.onStatus({
      connected: Boolean(this.relayInfo),
      bridgeOpen: Boolean(this.ws && this.ws.readyState === WebSocket.OPEN),
      relayOrigin: this.relayOrigin,
      version: this.relayInfo?.version || '',
      serviceUrl: this.exposedUrl,
      servicePort: this.exposedPort,
      replaced: this.replaced,
      ...extra,
    });
  }
}
