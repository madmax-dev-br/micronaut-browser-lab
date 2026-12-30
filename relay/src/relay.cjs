#!/usr/bin/env node
'use strict';
// Micronaut Browser Lab Relay: local companion service on 127.0.0.1:8788.
//
// 1. Inbound Service Bridge (ws://127.0.0.1:8788/service):
//    While a Micronaut Browser Lab page has a JAR running in the Web Worker, exposes its Micronaut HTTP service
//    directly on this machine at http://127.0.0.1:<servicePort>.
// 2. Local OpenJDK LTS Engine (ws://127.0.0.1:8788/local-java + /local-java/*):
//    Manages multi-version project-local OpenJDK LTS runtimes (17 / 21 / 25 in .local-jdk/jdk-<major>/),
//    analyzes uploaded JARs (classfile major, fat/thin, ServiceLoader), executes JARs locally with our
//    DI mocking & introspection agent + JDWP debugger, and exposes the service on 127.0.0.1:<servicePort>.
// 3. Outbound CORS-free HTTP Relay (http://127.0.0.1:8788/?url=...):
//    Lets outbound HttpClient calls made by the Micronaut JAR reach any server without browser CORS errors.
// 4. Status Page (http://127.0.0.1:8788/):
//    Live dashboard showing the exposed machine URL, local Java runtime versions, routes, and recent requests.
//
// Security: listens on 127.0.0.1 only, enforces an explicit Origin allowlist on HTTP and WebSocket upgrades,
// protects the status page against DNS rebinding, and stores no request/response payloads on disk.

const { createHash } = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { createServiceBridge, wsFrame, wsDecoder } = require('./service-bridge.cjs');
const { createJdkManager } = require('./jdk-manager.cjs');
const { createJavaRunner } = require('./java-runner.cjs');

const VERSION = '0.3.0';
const RELAY_NAME = 'micronaut-lab-relay';
const DEFAULT_PORT = 8788;
const DEFAULT_SERVICE_PORT = 8080;
const RECENT_LIMIT = 50;
const MAX_BODY = 32 * 1024 * 1024;
const MAX_JSON_BODY = 64 * 1024;
const MAX_JAR_UPLOAD_BYTES = 256 * 1024 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const DEFAULT_ORIGINS = [
  'http://127.0.0.1:8772',
  'http://localhost:8772',
  'http://127.0.0.1:8765',
  'http://localhost:8765',
  'http://127.0.0.1:8874',
  'http://localhost:8874',
  'https://madmax-dev-br.github.io',
];

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding',
  'upgrade', 'te', 'trailer', 'host', 'content-length', 'expect',
]);
const FROM_BROWSER = new Set(['origin', 'referer', 'cookie', 'accept-encoding', 'user-agent']);
const RESPONSE_DROP = new Set(['transfer-encoding', 'connection', 'keep-alive', 'set-cookie']);

function acceptKey(secKey) {
  return createHash('sha1').update(secKey + WS_GUID).digest('base64');
}

function safeDecodeHeader(raw, fallback = 'app.jar') {
  if (!raw) return fallback;
  try { return decodeURIComponent(String(raw)); } catch { return String(raw); }
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let tooBig = false;
    req.on('data', (c) => {
      if (tooBig) return;
      total += c.length;
      if (total > maxBytes) {
        tooBig = true;
        chunks.length = 0;
        if (!settled) {
          settled = true;
          const err = new Error(`Request body exceeds ${maxBytes} byte limit`);
          err.statusCode = 413;
          reject(err);
        }
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function statusPageHtml({ port }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Micronaut Lab Relay · :${port}</title>
<style>
  :root{--bg:#0b0c0e;--surface:#141518;--line:#26282e;--ink:#f1f2f4;--soft:#b4b8c2;--muted:#7e838f;--ok:#6cbf94;--ok-bg:#14221a;--amber:#c9a060;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--sans:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
  *{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 var(--sans);padding:28px 24px}
  main{max-width:920px;margin:0 auto}
  header{display:flex;align-items:center;justify-content:space-between;gap:12px;border-bottom:1px solid var(--line);padding-bottom:16px;margin-bottom:20px}
  h1{font-size:18px;margin:0;display:flex;align-items:center;gap:10px}
  .pill{font:12px var(--mono);padding:3px 9px;border-radius:999px;border:1px solid var(--line);color:var(--soft)}
  .pill.ok{color:var(--ok);background:var(--ok-bg);border-color:rgba(108,191,148,.3)}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px;margin-bottom:20px}
  .card{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:16px}
  .card h2{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:0 0 10px}
  .url{font:600 15px var(--mono);color:var(--ok);word-break:break-all}
  .muted{color:var(--muted);font-size:12px}
  pre,code{font-family:var(--mono);font-size:12px}
  pre{background:#0e0f12;border:1px solid var(--line);border-radius:8px;padding:10px 12px;overflow:auto;margin:8px 0 0;color:var(--soft)}
  table{width:100%;border-collapse:collapse;font:12px var(--mono)}
  th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line)}
  th{color:var(--muted);font-weight:500}
  .s2{color:var(--ok)}.s4,.s5{color:#e8988f}
</style>
</head>
<body>
<main>
  <header>
    <h1>Micronaut Lab Relay <span class="pill" id="ver">v${VERSION}</span></h1>
    <span class="pill" id="bridge-pill">Waiting for lab page…</span>
  </header>
  <div class="grid">
    <section class="card">
      <h2>Exposed Micronaut Service</h2>
      <div id="svc-info"><p class="muted">Open Micronaut Browser Lab and run a JAR. This relay will bind the local HTTP port automatically.</p></div>
    </section>
    <section class="card">
      <h2>Local Java (OpenJDK 17 / 21 / 25 + JDWP)</h2>
      <div id="java-info"><p class="muted">Checking local OpenJDK runtimes…</p></div>
    </section>
    <section class="card">
      <h2>Relay Control Address</h2>
      <div class="url" style="color:var(--ink)">http://127.0.0.1:${port}</div>
      <p class="muted" style="margin:8px 0 0">Listening on loopback only. Allowed browser lab origins can expose services on this machine, run local OpenJDK + JDWP, and relay outbound HTTP without CORS.</p>
    </section>
  </div>
  <section class="card" style="margin-bottom:16px">
    <h2>Registered Routes</h2>
    <div id="routes"><p class="muted">No active routes.</p></div>
  </section>
  <section class="card">
    <h2>Recent Requests</h2>
    <div id="recent"><p class="muted">No traffic yet.</p></div>
  </section>
</main>
<script>
function esc(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
async function refresh() {
  try {
    const s = await (await fetch('/status.json', { cache: 'no-store' })).json();
    const b = s.bridge || {};
    const lj = s.localJava || {};
    const ljSess = lj.session || null;
    const pill = document.getElementById('bridge-pill');

    const activeSvc = (ljSess && ljSess.running)
      ? { serviceUrl: ljSess.serviceUrl, appName: ljSess.appName, routes: ljSess.routes || [], mode: 'Local Java ' + (ljSess.javaMajor || '') }
      : (b.active ? { serviceUrl: b.serviceUrl, appName: b.appName, routes: b.routes || [], mode: 'Browser VM' } : null);

    if (activeSvc) {
      pill.textContent = activeSvc.mode.trim() + ' · ' + activeSvc.serviceUrl;
      pill.className = 'pill ok';
      const firstGet = (activeSvc.routes || []).find(r => r.httpMethod === 'GET' && !r.uri.includes('{'));
      const samplePath = firstGet ? firstGet.uri : '/health';
      const fullUrl = esc(activeSvc.serviceUrl + samplePath);
      document.getElementById('svc-info').innerHTML =
        '<div class="url"><a href="' + fullUrl + '" target="_blank" style="color:inherit">' + esc(activeSvc.serviceUrl) + '</a></div>' +
        '<p class="muted" style="margin:6px 0 0">App: <b>' + esc(activeSvc.appName || '-') + '</b> · ' + esc(activeSvc.mode) + ' · ' + (activeSvc.routes || []).length + ' routes</p>' +
        '<pre>curl -i ' + fullUrl + '</pre>';
    } else if (b.connected) {
      pill.textContent = 'Lab connected (idle)';
      pill.className = 'pill';
      document.getElementById('svc-info').innerHTML = '<p class="muted">Lab page connected. Start a Micronaut JAR to bind the HTTP port.</p>';
    } else {
      pill.textContent = 'Waiting for lab page…';
      pill.className = 'pill';
      document.getElementById('svc-info').innerHTML = '<p class="muted">Open Micronaut Browser Lab and run a JAR.</p>';
    }

    const javaEl = document.getElementById('java-info');
    const installedList = Array.isArray(lj.installedVersions) ? lj.installedVersions : [];
    const installedText = installedList.map(v => 'Java ' + v.major + ' (' + v.source + ')').join(', ');
    if (lj.downloading) {
      const dlVer = lj.downloadingVersion ? 'Java ' + lj.downloadingVersion + ' ' : '';
      javaEl.innerHTML = '<div class="url" style="color:var(--amber)">Downloading ' + esc(dlVer) + Math.round((lj.progress || 0) * 100) + '%</div><p class="muted">' + esc(lj.detail || '') + '</p>';
    } else if (lj.available) {
      javaEl.innerHTML = '<div class="url">OpenJDK ' + esc(lj.version || '21') + '</div><p class="muted">Installed: <b>' + esc(installedText || lj.source) + '</b> · Agent: ' + (lj.agentReady ? 'ready' : 'will build on start') + '</p>';
    } else {
      javaEl.innerHTML = '<p class="muted">Not installed. Click <b>Download local Java</b> in the lab UI or run <code>node scripts/download-jdk.mjs</code>.</p>';
    }

    const routesEl = document.getElementById('routes');
    const routeList = activeSvc ? activeSvc.routes : [];
    if (routeList && routeList.length) {
      routesEl.innerHTML = '<table><thead><tr><th>Method</th><th>URI</th></tr></thead><tbody>' +
        routeList.map(r => '<tr><td>' + esc(r.httpMethod) + '</td><td>' + esc(r.uri) + '</td></tr>').join('') +
        '</tbody></table>';
    } else {
      routesEl.innerHTML = '<p class="muted">No active routes.</p>';
    }

    const all = [
      ...(b.recent || []).map(x => ({ ...x, dir: 'INBOUND' })),
      ...((ljSess && ljSess.recent) || []).map(x => ({ ...x, dir: 'LOCAL-JAVA' })),
      ...(s.recentOutbound || []).map(x => ({ ...x, dir: 'OUTBOUND' })),
    ].sort((a, b2) => b2.at - a.at).slice(0, 30);
    const recEl = document.getElementById('recent');
    if (all.length) {
      recEl.innerHTML = '<table><thead><tr><th>Time</th><th>Dir</th><th>Method</th><th>Target</th><th>Status</th><th>Time (ms)</th></tr></thead><tbody>' +
        all.map(x => '<tr><td>' + esc(new Date(x.at).toTimeString().slice(0, 8)) + '</td><td>' + esc(x.dir) + '</td><td>' + esc(x.method) + '</td><td>' + esc(x.path || x.target || '') + '</td><td class="s' + Math.floor((Number(x.status) || 0) / 100) + '">' + esc(x.status || '-') + '</td><td>' + esc(x.durationMs ?? '-') + '</td></tr>').join('') +
        '</tbody></table>';
    } else {
      recEl.innerHTML = '<p class="muted">No traffic yet.</p>';
    }
  } catch {}
}
refresh();
setInterval(refresh, 1500);
</script>
</body>
</html>`;
}

function forwardOutbound(targetUrlStr, req, res, { timeoutMs = 30000, onDone = () => {} } = {}) {
  const startedAt = Date.now();
  let targetUrl;
  try {
    targetUrl = new URL(targetUrlStr);
    if (!['http:', 'https:'].includes(targetUrl.protocol)) throw new Error('Only http/https allowed');
  } catch (err) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end(`Invalid target URL: ${err.message}`);
    return;
  }

  const outHeaders = {};
  for (const [rawKey, rawVal] of Object.entries(req.headers)) {
    const lk = rawKey.toLowerCase();
    if (HOP_BY_HOP.has(lk)) continue;
    if (lk.startsWith('x-mlab-')) {
      outHeaders[lk.slice('x-mlab-'.length)] = rawVal;
    } else if (!FROM_BROWSER.has(lk)) {
      outHeaders[lk] = rawVal;
    }
  }

  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size <= MAX_BODY) chunks.push(c);
  });
  req.on('end', () => {
    const body = chunks.length ? Buffer.concat(chunks) : null;
    const lib = targetUrl.protocol === 'https:' ? https : http;
    const upReq = lib.request(targetUrl, {
      method: req.method,
      headers: body ? { ...outHeaders, 'content-length': String(body.length) } : outHeaders,
      timeout: timeoutMs,
    }, (upRes) => {
      res.statusCode = upRes.statusCode || 200;
      const setCookies = [];
      for (const [k, v] of Object.entries(upRes.headers)) {
        const lk = k.toLowerCase();
        if (lk === 'set-cookie') {
          if (Array.isArray(v)) setCookies.push(...v);
          else if (v) setCookies.push(String(v));
          continue;
        }
        if (RESPONSE_DROP.has(lk) || lk.startsWith('access-control-')) continue;
        res.setHeader(k, v);
      }
      if (setCookies.length) {
        res.setHeader('x-mlab-set-cookie', JSON.stringify(setCookies));
      }
      res.setHeader('Access-Control-Expose-Headers', '*');
      upRes.pipe(res);
      upRes.on('end', () => {
        onDone({ method: req.method, target: `${targetUrl.origin}${targetUrl.pathname}`, status: upRes.statusCode, durationMs: Date.now() - startedAt });
      });
    });

    upReq.on('timeout', () => {
      upReq.destroy(Object.assign(new Error('Upstream timeout'), { code: 'ETIMEDOUT' }));
    });
    upReq.on('error', (err) => {
      if (res.headersSent) return;
      res.statusCode = 502;
      res.setHeader('x-mlab-relay-error-code', String(err.code || 'UPSTREAM_ERROR'));
      res.setHeader('x-mlab-relay-error', String(err.message || err));
      res.setHeader('Access-Control-Expose-Headers', 'x-mlab-relay-error-code, x-mlab-relay-error');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(`Relay error (${err.code || 'UPSTREAM_ERROR'}): ${err.message}`);
      onDone({ method: req.method, target: `${targetUrl.origin}${targetUrl.pathname}`, status: 502, durationMs: Date.now() - startedAt });
    });

    if (body) upReq.write(body);
    upReq.end();
  });
}

function createRelay({
  origins = DEFAULT_ORIGINS,
  port = DEFAULT_PORT,
  defaultServicePort = DEFAULT_SERVICE_PORT,
  strictPort = false,
  timeoutMs = 30000,
  jdkManager: customJdkManager = null,
  localJdkDir = undefined,
  allowSystemFallback = true,
} = {}) {
  const allowed = new Set(origins.map((o) => o.replace(/\/$/, '')));
  const recentOutbound = [];
  const noteOutbound = (item) => {
    recentOutbound.push({ at: Date.now(), ...item });
    if (recentOutbound.length > RECENT_LIMIT) recentOutbound.splice(0, recentOutbound.length - RECENT_LIMIT);
  };

  const bridge = createServiceBridge({ defaultServicePort, strictPort, requestTimeoutMs: timeoutMs });
  const jdkManager = customJdkManager || createJdkManager({ localJdkDir, allowSystemFallback });
  const javaRunner = createJavaRunner({ jdkManager, defaultServicePort, strictPort, requestTimeoutMs: timeoutMs });

  let activeLocalJavaWs = null; // { socket, sendJson }

  function localJavaStatus() {
    const st = jdkManager.getStatus();
    return {
      available: st.available,
      localInstalled: st.localInstalled,
      downloading: st.downloading,
      downloadingVersion: st.downloadingVersion ?? null,
      progress: st.progress,
      detail: st.detail,
      version: st.version,
      major: st.major || 0,
      source: st.source,
      javaBin: st.javaBin || null,
      javacBin: st.javacBin || null,
      agentReady: st.agentReady,
      running: javaRunner.isRunning(),
      error: st.error || null,
      session: javaRunner.getSessionInfo(),
      defaultMajor: st.defaultMajor ?? 21,
      supportedMajors: Array.isArray(st.supportedMajors) ? st.supportedMajors : [17, 21, 25],
      installedVersions: Array.isArray(st.installedVersions) ? st.installedVersions : [],
    };
  }

  function handleLocalJavaWsUpgrade(req, socket, head) {
    const secKey = req.headers['sec-websocket-key'];
    if (!secKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${acceptKey(secKey)}\r\n\r\n`
    );

    const sendJson = (obj) => {
      if (!socket.destroyed) socket.write(wsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
    };

    if (activeLocalJavaWs) {
      try { activeLocalJavaWs.sendJson({ t: 'stopped', code: 0, signal: 'REPLACED' }); } catch { /* ignore */ }
      try { activeLocalJavaWs.socket.end(wsFrame(0x8, Buffer.alloc(0))); } catch { /* ignore */ }
    }

    const wsSess = { socket, sendJson };
    activeLocalJavaWs = wsSess;

    const decode = wsDecoder();
    const processChunk = (chunk) => {
      let frames;
      try { frames = decode(chunk); } catch {
        socket.destroy();
        return;
      }
      for (const f of frames) {
        if (f.opcode === 0x8) {
          socket.end(wsFrame(0x8, Buffer.alloc(0)));
          return;
        }
        if (f.opcode === 0x9) {
          socket.write(wsFrame(0xa, f.payload));
          continue;
        }
        if (f.opcode === 0x1) {
          let msg;
          try { msg = JSON.parse(f.payload.toString('utf8')); } catch { continue; }
          onLocalJavaWsMessage(wsSess, msg);
        }
      }
    };

    socket.on('data', processChunk);
    if (head && head.length) processChunk(head);

    const onDisconnect = () => {
      if (activeLocalJavaWs === wsSess) {
        activeLocalJavaWs = null;
        javaRunner.stopSession({ deleteJar: true }).catch(() => {});
      }
    };
    socket.on('close', onDisconnect);
    socket.on('error', onDisconnect);
  }

  async function onLocalJavaWsMessage(wsSess, msg) {
    if (activeLocalJavaWs !== wsSess) return;

    if (msg.t === 'start') {
      try {
        await javaRunner.startSession({
          uploadId: msg.uploadId,
          fileName: msg.fileName,
          config: msg.config || {},
          debugAttach: Boolean(msg.debugAttach),
          breakpoints: Array.isArray(msg.breakpoints) ? msg.breakpoints : [],
          javaMajor: msg.javaMajor ?? null,
          autoDownload: Boolean(msg.autoDownload),
          onEvent: (ev) => {
            if (activeLocalJavaWs === wsSess) wsSess.sendJson(ev);
          },
        });
      } catch (err) {
        if (activeLocalJavaWs === wsSess) {
          wsSess.sendJson({
            t: 'error',
            error: {
              name: err?.name || 'LocalJavaError',
              message: err?.message || String(err),
              stack: err?.stack || '',
              javaStack: err?.javaStack || null,
            },
          });
        }
      }
      return;
    }

    if (msg.t === 'stop') {
      await javaRunner.stopSession({ deleteJar: true }).catch(() => {});
      if (activeLocalJavaWs === wsSess) {
        wsSess.sendJson({ t: 'stopped', code: 0, signal: null });
      }
      return;
    }

    if (msg.t === 'http_req') {
      try {
        const res = await javaRunner.handleHttpRequest(msg);
        if (activeLocalJavaWs === wsSess) {
          wsSess.sendJson({
            t: 'http_res',
            id: msg.id,
            status: res.status,
            statusText: res.statusText,
            headers: res.headers,
            bodyBase64: res.bodyBase64,
            durationMs: res.durationMs,
          });
        }
      } catch (err) {
        if (activeLocalJavaWs === wsSess) {
          const payload = JSON.stringify({ error: 'LOCAL_JAVA_HTTP_ERROR', message: err?.message || String(err) });
          wsSess.sendJson({
            t: 'http_res',
            id: msg.id,
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'Content-Type': 'application/json' },
            bodyBase64: Buffer.from(payload, 'utf8').toString('base64'),
            durationMs: 0,
          });
        }
      }
      return;
    }

    if (msg.t === 'debug_cmd') {
      try {
        const result = await javaRunner.handleDebugCommand(msg.cmd, msg.args || {});
        if (activeLocalJavaWs === wsSess) {
          wsSess.sendJson({ t: 'debug_res', id: msg.id, result });
        }
      } catch (err) {
        if (activeLocalJavaWs === wsSess) {
          wsSess.sendJson({
            t: 'debug_res',
            id: msg.id,
            error: {
              code: err?.code || 'debug-error',
              message: err?.message || String(err),
            },
          });
        }
      }
      return;
    }

    if (msg.t === 'update_mocks') {
      javaRunner.updateMocks(msg.classMocks, msg.methodOverrides);
      return;
    }

    if (msg.t === 'update_network') {
      javaRunner.updateNetwork(msg.network);
    }
  }

  const isOriginAllowed = (origin) => {
    if (!origin) return false;
    const clean = origin.replace(/\/$/, '');
    return allowed.has(clean);
  };

  const setCors = (origin, res) => {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Expose-Headers', '*');
  };

  const sendJson = (res, statusCode, obj) => {
    res.statusCode = statusCode;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(obj));
  };

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin || '';
    const url = new URL(req.url || '/', 'http://relay.invalid');

    // Status page & /status.json (loopback host check protects against DNS rebinding)
    if ((url.pathname === '/' && !url.searchParams.has('url')) || url.pathname === '/status.json') {
      const host = String(req.headers.host || '').replace(/:\d+$/, '');
      if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') {
        res.statusCode = 403;
        return res.end('Forbidden host');
      }
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Frame-Options', 'DENY');
      if (url.pathname === '/status.json') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({
          relay: RELAY_NAME,
          version: VERSION,
          port: server.address()?.port || port,
          bridge: bridge.status(),
          localJava: localJavaStatus(),
          recentOutbound,
        }));
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(statusPageHtml({ port: server.address()?.port || port }));
    }

    // CORS preflight
    if (req.method === 'OPTIONS') {
      if (!isOriginAllowed(origin)) {
        res.statusCode = 403;
        return res.end('Origin not allowed');
      }
      setCors(origin, res);
      res.statusCode = 204;
      return res.end();
    }

    // Origin check for /hello, /local-java/*, and outbound relay
    if (!isOriginAllowed(origin)) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end(`Origin not allowed: ${origin || '(missing)'}`);
    }
    setCors(origin, res);

    if (url.pathname === '/hello') {
      const lj = localJavaStatus();
      return sendJson(res, 200, {
        relay: RELAY_NAME,
        version: VERSION,
        features: ['outbound-http', 'service-bridge', 'local-java', 'local-java-multi-version', 'jar-inspect'],
        defaultServicePort,
        bridge: bridge.status(),
        localJava: lj,
      });
    }

    if (url.pathname === '/local-java/status' && req.method === 'GET') {
      return sendJson(res, 200, localJavaStatus());
    }

    if (url.pathname === '/local-java/download' && req.method === 'POST') {
      let body = {};
      try {
        const raw = await readRequestBody(req, MAX_JSON_BODY);
        if (raw.length > 0) {
          const parsed = JSON.parse(raw.toString('utf8'));
          if (parsed && typeof parsed === 'object') body = parsed;
        }
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { ok: false, error: `Invalid JSON body: ${err.message}` });
      }

      const queryForce = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
      const queryVersion = url.searchParams.get('version');
      const force = body.force !== undefined ? Boolean(body.force) : queryForce;
      const version = body.version !== undefined && body.version !== null
        ? body.version
        : (queryVersion !== null && queryVersion !== '' ? Number(queryVersion) : undefined);

      try {
        const result = jdkManager.startDownload({ version, force });
        return sendJson(res, 200, {
          ok: true,
          version: result.version,
          started: result.started,
          status: localJavaStatus(),
        });
      } catch (err) {
        const code = err.statusCode || 400;
        return sendJson(res, code, {
          ok: false,
          error: err.message,
          supportedMajors: err.supportedMajors || jdkManager.supportedMajors || [17, 21, 25],
          status: localJavaStatus(),
        });
      }
    }

    if (url.pathname === '/local-java/inspect' && req.method === 'POST') {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (ct.includes('application/json')) {
        try {
          const raw = await readRequestBody(req, MAX_JSON_BODY);
          const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : {};
          if (!parsed || !parsed.uploadId) {
            return sendJson(res, 400, { ok: false, error: 'Missing uploadId in JSON body' });
          }
          const jarAnalysis = javaRunner.inspectUpload(String(parsed.uploadId));
          if (!jarAnalysis) {
            return sendJson(res, 404, { ok: false, error: `Upload '${parsed.uploadId}' not found` });
          }
          return sendJson(res, 200, { ok: true, jarAnalysis, localJava: localJavaStatus() });
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        }
      }

      const fileName = safeDecodeHeader(req.headers['x-file-name'], 'app.jar');
      try {
        const buf = await readRequestBody(req, MAX_JAR_UPLOAD_BYTES);
        if (buf.length === 0) {
          return sendJson(res, 400, { ok: false, error: 'Empty JAR body for inspection' });
        }
        const jarAnalysis = javaRunner.inspectBuffer(buf, fileName);
        return sendJson(res, 200, { ok: true, jarAnalysis, localJava: localJavaStatus() });
      } catch (err) {
        return sendJson(res, err.statusCode || 500, { ok: false, error: err.message });
      }
    }

    if (url.pathname === '/local-java/upload' && req.method === 'POST') {
      const fileName = safeDecodeHeader(req.headers['x-file-name'], 'app.jar');
      try {
        const buf = await readRequestBody(req, MAX_JAR_UPLOAD_BYTES);
        if (buf.length === 0) {
          return sendJson(res, 400, { ok: false, error: 'Empty JAR upload body' });
        }
        const info = javaRunner.storeUpload(buf, fileName);
        return sendJson(res, 200, { ok: true, ...info });
      } catch (err) {
        return sendJson(res, err.statusCode || 500, { ok: false, error: err.message });
      }
    }

    if (url.pathname === '/' && url.searchParams.has('url')) {
      return forwardOutbound(url.searchParams.get('url'), req, res, { timeoutMs, onDone: noteOutbound });
    }

    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not found');
  });

  server.on('upgrade', (req, socket, head) => {
    const origin = req.headers.origin || '';
    const url = new URL(req.url || '/', 'http://relay.invalid');
    if (!isOriginAllowed(origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    if (url.pathname === '/service') {
      bridge.handleUpgrade(req, socket, head);
      return;
    }
    if (url.pathname === '/local-java') {
      handleLocalJavaWsUpgrade(req, socket, head);
      return;
    }
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  });

  server.bridge = bridge;
  server.jdkManager = jdkManager;
  server.javaRunner = javaRunner;
  server.closeAll = async () => {
    if (activeLocalJavaWs) {
      try { activeLocalJavaWs.socket.destroy(); } catch { /* ignore */ }
      activeLocalJavaWs = null;
    }
    await javaRunner.close();
    await bridge.close();
    await new Promise((resolve) => server.close(() => resolve()));
  };

  return server;
}

function parseCliArgs(argv) {
  const opts = {
    port: parseInt(process.env.RELAY_PORT || String(DEFAULT_PORT), 10) || DEFAULT_PORT,
    defaultServicePort: parseInt(process.env.RELAY_SERVICE_PORT || String(DEFAULT_SERVICE_PORT), 10) || DEFAULT_SERVICE_PORT,
    origins: [...DEFAULT_ORIGINS],
    strictPort: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) opts.port = parseInt(argv[++i], 10);
    else if (a === '--service-port' && argv[i + 1]) opts.defaultServicePort = parseInt(argv[++i], 10);
    else if (a === '--origin' && argv[i + 1]) opts.origins.push(argv[++i]);
    else if (a === '--strict-port') opts.strictPort = true;
    else if (a === '--version') { console.log(`${RELAY_NAME} ${VERSION}`); process.exit(0); }
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: node relay/src/relay.cjs [options]
  --port <n>          Relay control port on 127.0.0.1 (default ${DEFAULT_PORT})
  --service-port <n>  Default exposed Micronaut port (default ${DEFAULT_SERVICE_PORT})
  --origin <url>      Additional allowed lab page origin (repeatable)
  --strict-port       Fail instead of picking next free port if busy
  --version, --help`);
      process.exit(0);
    }
  }
  return opts;
}

if (require.main === module) {
  const opts = parseCliArgs(process.argv.slice(2));
  const server = createRelay(opts);
  server.listen(opts.port, '127.0.0.1', () => {
    const addr = server.address();
    const lj = server.jdkManager.getStatus();
    const installedSummary = lj.installedVersions && lj.installedVersions.length
      ? lj.installedVersions.map((v) => `OpenJDK ${v.major} (${v.version}, ${v.source})`).join(', ')
      : 'not installed';
    console.log(`[${RELAY_NAME} v${VERSION}]`);
    console.log(`  Status page:    http://127.0.0.1:${addr.port}/`);
    console.log(`  Service bridge: ws://127.0.0.1:${addr.port}/service (default exposed port :${opts.defaultServicePort})`);
    console.log(`  Local Java:     ws://127.0.0.1:${addr.port}/local-java (${installedSummary})`);
    console.log(`  Waiting for Micronaut Browser Lab page…`);
  });
  const shutdown = () => {
    server.closeAll().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createRelay, VERSION, RELAY_NAME, DEFAULT_PORT, DEFAULT_SERVICE_PORT, DEFAULT_ORIGINS };
