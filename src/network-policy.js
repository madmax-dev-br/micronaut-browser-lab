// Outbound Network Policy Engine (exact apk-browser-lab precedence):
// 1. Blocked calls -> 2. Endpoint Mocks (replace / RFC 7386 JSON Merge Patch) ->
// 3. Offline check -> 4. Redirect hosts -> 5. Allowed hosts -> 6. Local Relay or fetch().

export function wildcardMatch(pattern, text) {
  if (!pattern || pattern === '*') return true;
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE::')
    .replace(/\*/g, '[^/]*')
    .replace(/::DOUBLE::/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(text);
}

export function hostMatches(pattern, hostname, port = '') {
  const clean = String(pattern || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!clean || clean === '*') return true;
  const hostWithPort = port ? `${hostname}:${port}`.toLowerCase() : hostname.toLowerCase();
  const target = clean.includes(':') ? hostWithPort : hostname.toLowerCase();
  if (clean.startsWith('*.')) {
    const suffix = clean.slice(1);
    return target.endsWith(suffix) && target.length > suffix.length;
  }
  return target === clean;
}

export function urlMatchesRule(rule, method, urlObj) {
  if (rule.enabled === false) return false;
  if (rule.method && rule.method !== '*' && rule.method.toUpperCase() !== method.toUpperCase()) return false;
  if (rule.kind === 'host') {
    return hostMatches(rule.host || rule.url, urlObj.hostname, urlObj.port);
  }
  const pat = String(rule.url || '').trim();
  if (!pat) return false;
  if (pat.startsWith('/')) {
    return wildcardMatch(pat, urlObj.pathname);
  }
  const withoutQuery = `${urlObj.protocol}//${urlObj.host}${urlObj.pathname}`;
  return wildcardMatch(pat, withoutQuery) || wildcardMatch(pat, urlObj.href);
}

export function applyJsonMergePatch(target, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const base = (target && typeof target === 'object' && !Array.isArray(target)) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete base[k];
    else base[k] = applyJsonMergePatch(base[k], v);
  }
  return base;
}

export class NetworkPolicy {
  constructor(options = {}) {
    this.connectivity = options.connectivity || 'online'; // 'online' | 'offline'
    this.allowAllHosts = options.allowAllHosts ?? true;
    this.allowedHosts = options.allowedHosts || [];
    this.relayOrigin = options.relayOrigin || null;
    this.redirects = options.redirects || [];
    this.mocks = options.mocks || [];
    this.blocked = options.blocked || [];
    this.onNetworkEvent = options.onNetworkEvent || (() => {});
    this.fetchImpl = options.fetchImpl || globalThis.fetch?.bind(globalThis);
  }

  update(patch = {}) {
    if (patch.connectivity !== undefined) this.connectivity = patch.connectivity;
    if (patch.allowAllHosts !== undefined) this.allowAllHosts = Boolean(patch.allowAllHosts);
    if (patch.allowedHosts !== undefined) this.allowedHosts = [...patch.allowedHosts];
    if (patch.relayOrigin !== undefined) this.relayOrigin = patch.relayOrigin || null;
    if (patch.redirects !== undefined) this.redirects = patch.redirects.map((r) => ({ ...r, hits: r.hits || 0 }));
    if (patch.mocks !== undefined) this.mocks = patch.mocks.map((m) => ({ ...m, hits: m.hits || 0 }));
    if (patch.blocked !== undefined) this.blocked = patch.blocked.map((b) => ({ ...b, hits: b.hits || 0 }));
  }

  async execute(req) {
    const startMs = performance.now();
    const method = (req.method || 'GET').toUpperCase();
    const urlObj = new URL(req.url);
    const id = `out-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const emit = (extra) => {
      this.onNetworkEvent({
        id,
        direction: 'outbound',
        at: Date.now(),
        method,
        url: req.url,
        host: urlObj.host,
        path: urlObj.pathname + urlObj.search,
        requestHeaders: req.headers || {},
        requestBody: typeof req.body === 'string' ? req.body : null,
        durationMs: Math.round((performance.now() - startMs) * 100) / 100,
        ...extra,
      });
    };

    // 1. Blocked calls (always wins over mocks, redirects, allowlist)
    for (const rule of this.blocked) {
      if (urlMatchesRule(rule, method, urlObj)) {
        rule.hits = (rule.hits || 0) + 1;
        emit({ status: 0, category: 'blocked', outcome: 'blocked by you', error: `Blocked by rule: ${rule.host || rule.url}` });
        throw new Error(`Connection refused (blocked by user rule: ${rule.host || rule.url})`);
      }
    }

    // 2. Endpoint Mocks (replace mode)
    let jsonPatchMock = null;
    for (const mock of this.mocks) {
      if (!urlMatchesRule(mock, method, urlObj)) continue;
      if (mock.bodyContains && (!req.body || !String(req.body).includes(mock.bodyContains))) continue;
      if (mock.mode === 'json-patch') {
        jsonPatchMock = mock;
        break;
      }
      mock.hits = (mock.hits || 0) + 1;
      if (mock.delayMs > 0) await new Promise((r) => setTimeout(r, Math.min(mock.delayMs, 30000)));
      const status = Number(mock.status || 200);
      const headers = { 'Content-Type': 'application/json', ...(mock.headers || {}) };
      const bodyText = mock.body ?? '';
      emit({
        status,
        category: 'mocked',
        outcome: `mocked${mock.name ? ` (${mock.name})` : ''}`,
        responseHeaders: headers,
        responseBody: bodyText,
      });
      return { status, headers, bodyText, bodyBytes: new TextEncoder().encode(bodyText) };
    }

    // 3. Offline mode
    if (this.connectivity === 'offline') {
      emit({ status: 0, category: 'refused', outcome: 'offline', error: 'Network is offline' });
      throw new Error('Network is offline (Controls › Network › Connectivity)');
    }

    // 4. Redirect hosts
    let targetUrl = new URL(urlObj.href);
    let redirected = false;
    for (const red of this.redirects) {
      if (red.enabled === false) continue;
      if (hostMatches(red.source, urlObj.hostname, urlObj.port)) {
        red.hits = (red.hits || 0) + 1;
        const dest = String(red.destination || '').trim();
        const destUrl = /^https?:\/\//i.test(dest)
          ? new URL(dest)
          : new URL(`${/^(localhost|127\.0\.0\.1)(:|$)/i.test(dest) ? 'http' : urlObj.protocol.replace(/:$/, '')}://${dest}`);
        targetUrl.protocol = destUrl.protocol;
        targetUrl.hostname = destUrl.hostname;
        targetUrl.port = destUrl.port;
        redirected = true;
        break;
      }
    }

    // 5. Allowed hosts (skipped when redirected by user rule, same as apk-browser-lab)
    if (!redirected && !this.allowAllHosts) {
      const ok = this.allowedHosts.some((pat) => hostMatches(pat, urlObj.hostname, urlObj.port));
      if (!ok) {
        emit({ status: 0, category: 'refused', outcome: 'host not allowed', error: `Host not in allowed list: ${urlObj.hostname}` });
        throw new Error(`Host not allowed by policy: ${urlObj.hostname}`);
      }
    }

    // 6. Execute via Local Relay (CORS-free) or direct fetch
    const useRelay = Boolean(this.relayOrigin);
    const fetchUrl = useRelay
      ? `${this.relayOrigin.replace(/\/$/, '')}/?url=${encodeURIComponent(targetUrl.href)}`
      : targetUrl.href;

    const outHeaders = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      if (useRelay && ['cookie', 'user-agent', 'origin', 'referer'].includes(k.toLowerCase())) {
        outHeaders[`x-mlab-${k.toLowerCase()}`] = v;
      } else {
        outHeaders[k] = v;
      }
    }

    try {
      const resp = await this.fetchImpl(fetchUrl, {
        method,
        headers: outHeaders,
        body: ['GET', 'HEAD'].includes(method) ? undefined : req.body,
        signal: req.timeoutMs ? AbortSignal.timeout(req.timeoutMs) : undefined,
      });

      const relayErrCode = resp.headers.get('x-mlab-relay-error-code');
      if (useRelay && resp.status === 502 && relayErrCode) {
        const relayErrMsg = resp.headers.get('x-mlab-relay-error') || relayErrCode;
        emit({ status: 502, category: 'error', outcome: `relay error (${relayErrCode})`, error: relayErrMsg });
        throw new Error(`Relay upstream error (${relayErrCode}): ${relayErrMsg}`);
      }

      const respHeaders = {};
      resp.headers.forEach((v, k) => { respHeaders[k] = v; });
      const buf = new Uint8Array(await resp.arrayBuffer());
      let bodyText = new TextDecoder('utf-8').decode(buf);
      let bodyBytes = buf;
      let outcome = useRelay ? 'via relay' : (redirected ? 'redirected' : 'direct');

      if (jsonPatchMock) {
        jsonPatchMock.hits = (jsonPatchMock.hits || 0) + 1;
        try {
          const merged = applyJsonMergePatch(JSON.parse(bodyText), JSON.parse(jsonPatchMock.body || '{}'));
          bodyText = JSON.stringify(merged);
          bodyBytes = new TextEncoder().encode(bodyText);
          outcome = `json-patch (${jsonPatchMock.name || 'mock'})`;
        } catch { /* leave original body if non-JSON */ }
      }

      const category = jsonPatchMock ? 'mocked' : (resp.status >= 400 ? 'fail' : resp.status >= 300 ? 'redirect' : 'ok');
      emit({
        status: resp.status,
        category,
        outcome,
        responseHeaders: respHeaders,
        responseBody: bodyText,
      });
      return { status: resp.status, headers: respHeaders, bodyText, bodyBytes };
    } catch (err) {
      if (!err.message?.startsWith('Relay upstream error')) {
        emit({ status: 0, category: 'error', outcome: useRelay ? 'relay failed' : 'fetch failed', error: err.message || String(err) });
      }
      throw err;
    }
  }
}

export function exportHar12(entries, { includeBodies = false } = {}) {
  return {
    log: {
      version: '1.2',
      creator: { name: 'Micronaut Browser Lab', version: '0.1.0' },
      entries: entries.map((e) => ({
        startedDateTime: new Date(e.at || Date.now()).toISOString(),
        time: e.durationMs || 0,
        request: {
          method: e.method || 'GET',
          url: e.url || `http://127.0.0.1${e.path || '/'}`,
          httpVersion: 'HTTP/1.1',
          headers: Object.entries(e.requestHeaders || {}).map(([name, value]) => ({ name, value: String(value) })),
          queryString: [],
          headersSize: -1,
          bodySize: e.requestBody ? e.requestBody.length : 0,
          ...(includeBodies && e.requestBody ? { postData: { mimeType: 'application/json', text: e.requestBody } } : {}),
        },
        response: {
          status: e.status || 0,
          statusText: e.outcome || '',
          httpVersion: 'HTTP/1.1',
          headers: Object.entries(e.responseHeaders || {}).map(([name, value]) => ({ name, value: String(value) })),
          content: {
            size: e.responseBody ? e.responseBody.length : 0,
            mimeType: (e.responseHeaders?.['Content-Type'] || e.responseHeaders?.['content-type'] || 'application/octet-stream'),
            ...(includeBodies && e.responseBody ? { text: e.responseBody } : {}),
          },
          redirectURL: '',
          headersSize: -1,
          bodySize: e.responseBody ? e.responseBody.length : 0,
        },
        cache: {},
        timings: { send: 0, wait: e.durationMs || 0, receive: 0 },
        _labDirection: e.direction || 'inbound',
        _labOutcome: e.outcome || '',
      })),
    },
  };
}
