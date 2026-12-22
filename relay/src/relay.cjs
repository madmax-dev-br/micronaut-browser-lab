#!/usr/bin/env node
'use strict';
// Micronaut Browser Lab Relay: local companion service on 127.0.0.1:8788 (modeled on apk-lab-relay).
//
// 1. Inbound Service Bridge (ws://127.0.0.1:8788/service):
//    While a Micronaut Browser Lab page has a JAR running, exposes its Micronaut HTTP service directly on this
//    machine at http://127.0.0.1:<servicePort> (default 8080, or the port configured by the JAR / Controls).
//    Any tool on this machine (curl, browser, Postman, frontend app) can call it as a real local Micronaut server!
// 2. Outbound CORS-free HTTP Relay (http://127.0.0.1:8788/?url=...):
//    Lets outbound HttpClient calls made by the Micronaut JAR reach any server without browser CORS errors.
// 3. Status Page (http://127.0.0.1:8788/):
//    Live dashboard showing the exposed machine URL, routes, and recent inbound/outbound requests.
//
// Security: listens on 127.0.0.1 only, enforces an explicit Origin allowlist on HTTP and WebSocket upgrades,
// protects the status page against DNS rebinding, and stores nothing on disk.

const http = require('node:http');
const https = require('node:https');
const { createServiceBridge } = require('./service-bridge.cjs');

const VERSION = '0.1.0';
const RELAY_NAME = 'micronaut-lab-relay';
const DEFAULT_PORT = 8788;
const DEFAULT_SERVICE_PORT = 8080;
const RECENT_LIMIT = 50;
const MAX_BODY = 32 * 1024 * 1024;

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
      <h2>Relay Control Address</h2>
      <div class="url" style="color:var(--ink)">http://127.0.0.1:${port}</div>
      <p class="muted" style="margin:8px 0 0">Listening on loopback only. Allowed browser lab origins can expose services on this machine and relay outbound HTTP without CORS.</p>
    </section>
  </div>
  <section class="card" style="margin-bottom:16px">
    <h2>Registered Routes</h2>
    <div id="routes"><p class="muted">No active routes.</p></div>
  </section>
  <section class="card">
    <h2>Recent Requests (Machine → Browser JAR &amp; Outbound Relay)</h2>
    <div id="recent"><p class="muted">No traffic yet.</p></div>
  </section>
</main>
<script>
async function refresh() {
  try {
    const s = await (await fetch('/status.json', { cache: 'no-store' })).json();
    const b = s.bridge || {};
    const pill = document.getElementById('bridge-pill');
    if (b.active) {
      pill.textContent = 'Exposed · ' + b.serviceUrl;
      pill.className = 'pill ok';
      const firstGet = (b.routes || []).find(r => r.httpMethod === 'GET' && !r.uri.includes('{'));
      const samplePath = firstGet ? firstGet.uri : '/health';
      document.getElementById('svc-info').innerHTML =
        '<div class="url"><a href="' + b.serviceUrl + samplePath + '" target="_blank" style="color:inherit">' + b.serviceUrl + '</a></div>' +
        '<p class="muted" style="margin:6px 0 0">App: <b>' + (b.appName || '-') + '</b> · ' + (b.routes || []).length + ' routes</p>' +
        '<pre>curl -i ' + b.serviceUrl + samplePath + '</pre>';
    } else if (b.connected) {
      pill.textContent = 'Lab connected (idle)';
      pill.className = 'pill';
      document.getElementById('svc-info').innerHTML = '<p class="muted">Lab page connected. Start a Micronaut JAR to bind the HTTP port.</p>';
    } else {
      pill.textContent = 'Waiting for lab page…';
      pill.className = 'pill';
      document.getElementById('svc-info').innerHTML = '<p class="muted">Open Micronaut Browser Lab and run a JAR.</p>';
    }
    const routesEl = document.getElementById('routes');
    if (b.routes && b.routes.length) {
      routesEl.innerHTML = '<table><thead><tr><th>Method</th><th>URI</th></tr></thead><tbody>' +
        b.routes.map(r => '<tr><td>' + r.httpMethod + '</td><td>' + r.uri + '</td></tr>').join('') +
        '</tbody></table>';
    } else {
      routesEl.innerHTML = '<p class="muted">No active routes.</p>';
    }
    const all = [
      ...(b.recent || []).map(x => ({ ...x, dir: 'INBOUND' })),
      ...(s.recentOutbound || []).map(x => ({ ...x, dir: 'OUTBOUND' })),
    ].sort((a, b2) => b2.at - a.at).slice(0, 30);
    const recEl = document.getElementById('recent');
    if (all.length) {
      recEl.innerHTML = '<table><thead><tr><th>Time</th><th>Dir</th><th>Method</th><th>Target</th><th>Status</th><th>Time (ms)</th></tr></thead><tbody>' +
        all.map(x => '<tr><td>' + new Date(x.at).toTimeString().slice(0, 8) + '</td><td>' + x.dir + '</td><td>' + x.method + '</td><td>' + (x.path || x.target || '') + '</td><td class="s' + Math.floor((x.status || 0) / 100) + '">' + (x.status || '-') + '</td><td>' + (x.durationMs ?? '-') + '</td></tr>').join('') +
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
} = {}) {
  const allowed = new Set(origins.map((o) => o.replace(/\/$/, '')));
  const recentOutbound = [];
  const noteOutbound = (item) => {
    recentOutbound.push({ at: Date.now(), ...item });
    if (recentOutbound.length > RECENT_LIMIT) recentOutbound.splice(0, recentOutbound.length - RECENT_LIMIT);
  };

  const bridge = createServiceBridge({ defaultServicePort, strictPort, requestTimeoutMs: timeoutMs });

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

  const server = http.createServer((req, res) => {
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

    // Origin check for /hello and outbound relay
    if (!isOriginAllowed(origin)) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end(`Origin not allowed: ${origin || '(missing)'}`);
    }
    setCors(origin, res);

    if (url.pathname === '/hello') {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        relay: RELAY_NAME,
        version: VERSION,
        features: ['outbound-http', 'service-bridge'],
        defaultServicePort,
        bridge: bridge.status(),
      }));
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
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  });

  server.bridge = bridge;
  server.closeAll = async () => {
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
    console.log(`[${RELAY_NAME} v${VERSION}]`);
    console.log(`  Status page:    http://127.0.0.1:${addr.port}/`);
    console.log(`  Service bridge: ws://127.0.0.1:${addr.port}/service (default exposed port :${opts.defaultServicePort})`);
    console.log(`  Waiting for Micronaut Browser Lab page…`);
  });
  const shutdown = () => {
    server.closeAll().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createRelay, VERSION, RELAY_NAME, DEFAULT_PORT, DEFAULT_SERVICE_PORT, DEFAULT_ORIGINS };
