// Micronaut Browser Lab UI Controller.

import { MicronautWorkerClient } from '../worker-client.js';
import { RelayServiceClient, DEFAULT_RELAY_ORIGIN } from '../relay-client.js';
import { defaultConfig, exportConfigBundle, validateConfigBundle } from '../config-bundle.js';
import { buildDiagnosticsReport, buildCompactSummary, formatBytes } from '../diagnostics.js';
import { exportHar12 } from '../network-policy.js';

const $ = (id) => document.getElementById(id);
const STORAGE_KEY = 'mlab-config-v1';
const LEVEL_RANK = { V: 0, D: 1, I: 2, W: 3, E: 4 };

const state = {
  config: loadSavedConfig(),
  running: false,
  loading: false,
  jarBytes: null,
  jarFileName: null,
  jarSummary: null,
  appName: null,
  port: 8080,
  profiles: [],
  properties: {},
  routes: [],
  beans: [],
  memory: null,
  stubbedApis: [],
  lastError: null,
  trace: [],
  logs: [],
  network: [],
  relay: { connected: false, bridgeOpen: false, relayOrigin: DEFAULT_RELAY_ORIGIN, serviceUrl: null, servicePort: null, replaced: false },
  lastResponse: null,
  resTab: 'body',
  activeDock: null,
  codeEntries: null,
  activeCodeItem: null,
  examples: [],
};

function loadSavedConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultConfig();
    const res = validateConfigBundle({ schema: 'micronaut-browser-lab-config-v1', config: JSON.parse(raw) });
    return res.ok ? res.config : defaultConfig();
  } catch {
    return defaultConfig();
  }
}

function saveConfig() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state.config)); } catch { /* ignore */ }
}

// ---- Worker & Relay Clients ----

const workerUrl = new URL('../worker.js', import.meta.url);
const workerClient = new MicronautWorkerClient(workerUrl, {
  onEvent(ev) {
    if (ev.type === 'progress') {
      $('operation-panel').hidden = false;
      $('operation-message').textContent = ev.detail || 'Working…';
      $('operation-progress').value = ev.value ?? 0.5;
    } else if (ev.type === 'trace') {
      state.trace.push({ at: ev.at || Date.now(), message: ev.message });
      if (state.trace.length > 2000) state.trace.shift();
      renderTrace();
    } else if (ev.type === 'log') {
      state.logs.push(ev.entry);
      if (state.logs.length > 3000) state.logs.shift();
      renderLogs();
    } else if (ev.type === 'network') {
      state.network.push(ev.entry);
      if (state.network.length > 1000) state.network.shift();
      renderNetwork();
    }
  },
});

const relayClient = new RelayServiceClient({
  onStatus(info) {
    state.relay = info;
    renderRelayStatus();
    if (state.running) {
      pushConfigToWorker();
    }
  },
  async onInboundRequest(req) {
    if (!state.running) {
      return {
        status: 503,
        statusText: 'Service Unavailable',
        headers: { 'Content-Type': 'application/json' },
        bodyText: JSON.stringify({ error: 'SERVICE_NOT_RUNNING', message: 'No Micronaut JAR is running in the browser lab.' }),
      };
    }
    const res = await workerClient.call('handleRequest', req);
    if (res.memory) { state.memory = res.memory; renderMemory(); }
    if (res.stubbedApis) state.stubbedApis = res.stubbedApis;
    if (res.methodOverrides) updateOverrideHits(res.methodOverrides);
    return res;
  },
});

function updateOverrideHits(workerOverrides) {
  const byTarget = new Map(workerOverrides.map((o) => [o.target, o.hits || 0]));
  for (const ov of state.config.debugging.methodOverrides) {
    if (byTarget.has(ov.target)) ov.hits = byTarget.get(ov.target);
  }
  renderRuleLists();
}

// ---- JAR Load & Run ----

async function loadJarBytes(bytes, fileName) {
  state.jarBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  state.jarFileName = fileName;
  await startCurrentJar();
}

async function loadJarFromUrl(url, fileName) {
  setStatus('loading', `Downloading ${fileName}…`);
  $('operation-panel').hidden = false;
  $('operation-message').textContent = `Fetching ${fileName}…`;
  $('operation-progress').value = 0.05;
  try {
    const resp = await fetch(url, { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} while fetching ${url}`);
    const buf = new Uint8Array(await resp.arrayBuffer());
    await loadJarBytes(buf, fileName);
  } catch (err) {
    $('operation-panel').hidden = true;
    showError(err);
  }
}

async function startCurrentJar() {
  if (!state.jarBytes) return;
  if (state.loading) {
    workerClient.terminate();
  }
  state.loading = true;
  state.running = false;
  state.lastError = null;
  state.trace = [];
  state.logs = [];
  state.network = [];
  state.stubbedApis = [];
  state.codeEntries = null;
  $('error-panel').hidden = true;
  $('operation-panel').hidden = false;
  $('operation-message').textContent = `Starting ${state.jarFileName}…`;
  $('operation-progress').value = 0.1;
  setStatus('loading', `Starting ${state.jarFileName} in Web Worker…`);
  renderTrace();
  renderLogs();
  renderNetwork();

  try {
    const cfg = buildWorkerConfig();
    const copy = state.jarBytes.slice();
    const res = await workerClient.call('loadAndRun', {
      bytes: copy,
      fileName: state.jarFileName,
      config: cfg,
    }, [copy.buffer]);

    state.loading = false;
    state.running = true;
    state.jarSummary = res.jarSummary;
    state.appName = res.appName;
    state.port = res.port;
    state.profiles = res.profiles || [];
    state.properties = res.properties || {};
    state.routes = res.routes || [];
    state.beans = res.beans || [];
    state.memory = res.memory;
    state.stubbedApis = res.stubbedApis || [];

    $('operation-panel').hidden = true;
    $('empty-preview').hidden = true;
    $('workbench').hidden = false;
    $('btn-restart').disabled = false;
    $('btn-stop').disabled = false;
    $('svc-restart').disabled = false;

    $('preview-name').textContent = `${state.appName} (${state.jarFileName})`;
    $('runtime-badge').className = 'runtime-badge running';
    $('runtime-badge').innerHTML = `<span></span> Running · :${state.port}`;
    setStatus('ok', `${state.appName} running on virtual port :${state.port} (booted in ${res.bootMs}ms)`);

    renderMemory();
    renderEndpoints();
    renderBeans();
    renderControlsSummary();
    refreshCodeList();

    // Notify local relay to bind the real HTTP port on the machine!
    relayClient.setService({
      appName: state.appName,
      port: state.port,
      routes: state.routes,
    });
    renderRelayStatus();

    // Select first GET route automatically in the tester
    const firstGet = state.routes.find((r) => r.httpMethod === 'GET' && !r.uri.includes('{')) || state.routes[0];
    if (firstGet) selectEndpoint(firstGet, false);
  } catch (err) {
    state.loading = false;
    state.running = false;
    $('operation-panel').hidden = true;
    relayClient.setService(null);
    showError(err);
  }
}

function stopService() {
  workerClient.terminate();
  state.running = false;
  state.loading = false;
  relayClient.setService(null);
  $('workbench').hidden = true;
  $('empty-preview').hidden = false;
  $('btn-stop').disabled = true;
  $('runtime-badge').className = 'runtime-badge';
  $('runtime-badge').innerHTML = '<span></span> Inactive';
  $('preview-name').textContent = 'Micronaut Service Workbench';
  setStatus('idle', 'Service stopped');
  renderRelayStatus();
}

function buildWorkerConfig() {
  return {
    ...state.config,
    relayConnectedOrigin: state.relay.connected ? state.relay.relayOrigin : null,
  };
}

function pushConfigToWorker() {
  if (!state.running) return;
  workerClient.call('updateConfig', buildWorkerConfig()).catch(() => {});
}

// ---- HTTP Tester ----

function samplePathForRoute(route) {
  let uri = route.uri;
  uri = uri.replace(/\{\+?([^:}]+)(?::[^}]+)?\}/g, (_m, name) => {
    const p = route.params.find((x) => x.name === name);
    if (name === 'op') return 'add';
    if (name === 'limit') return '50';
    if (name === 'name') return 'Micronaut';
    if (p && (p.type === 'J' || p.type === 'I' || p.type === 'Ljava/lang/Long;' || p.type === 'Ljava/lang/Integer;')) return '1';
    return '1';
  });
  // Append sample query params for required query parameters
  const reqQueries = route.params.filter((p) => p.source === 'query' && !p.type.startsWith('Ljava/util/Optional;') && p.defaultValue === null);
  if (reqQueries.length) {
    const qs = reqQueries.map((q) => `${encodeURIComponent(q.name)}=${q.name === 'a' ? '10' : q.name === 'b' ? '3' : 'test'}`).join('&');
    uri += `?${qs}`;
  }
  return uri;
}

function sampleBodyForRoute(route) {
  const bodyParam = route.params.find((p) => p.source === 'body');
  if (!bodyParam) return '';
  if (bodyParam.type.includes('CreateTaskRequest')) {
    return JSON.stringify({ title: 'Run real Micronaut JAR from browser', priority: 'high' }, null, 2);
  }
  if (bodyParam.type.includes('UpdateTaskRequest')) {
    return JSON.stringify({ title: 'Updated task title', done: true, priority: 'medium' }, null, 2);
  }
  if (bodyParam.type.includes('StatsInput')) {
    return JSON.stringify({ values: [10, 20, 30, 42.5] }, null, 2);
  }
  return JSON.stringify({}, null, 2);
}

function selectEndpoint(route, autoFocus = true) {
  $('tester-method').value = route.httpMethod;
  $('tester-path').value = samplePathForRoute(route);
  $('tester-body').value = sampleBodyForRoute(route);
  $('tester-route-label').textContent = `${route.controller}.${route.methodName}()`;
  for (const el of document.querySelectorAll('.ep-row')) {
    el.classList.toggle('is-active', el.dataset.key === `${route.httpMethod} ${route.uri}`);
  }
  if (autoFocus) $('tester-path').focus();
}

function parseTesterHeaders() {
  const out = {};
  for (const raw of $('tester-headers').value.split('\n')) {
    const idx = raw.indexOf(':');
    if (idx > 0) out[raw.slice(0, idx).trim()] = raw.slice(idx + 1).trim();
  }
  return out;
}

async function sendTesterRequest(e) {
  if (e) e.preventDefault();
  if (!state.running) return;
  const method = $('tester-method').value;
  const rawPath = $('tester-path').value.trim() || '/';
  const qIdx = rawPath.indexOf('?');
  const path = qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath;
  const query = qIdx >= 0 ? rawPath.slice(qIdx + 1) : '';
  const headers = parseTesterHeaders();
  const bodyText = ['GET', 'HEAD'].includes(method) ? null : ($('tester-body').value || null);
  if (bodyText && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = 'application/json';
  }

  $('tester-send').disabled = true;
  try {
    const res = await workerClient.call('handleRequest', { method, path, query, headers, bodyText, source: 'ui' });
    state.lastResponse = res;
    if (res.memory) { state.memory = res.memory; renderMemory(); }
    if (res.stubbedApis) state.stubbedApis = res.stubbedApis;
    if (res.methodOverrides) updateOverrideHits(res.methodOverrides);
    renderTesterResponse();
  } catch (err) {
    state.lastError = err;
    showError(err);
  } finally {
    $('tester-send').disabled = false;
  }
}

function renderTesterResponse() {
  const r = state.lastResponse;
  if (!r) return;
  const pill = $('res-status');
  pill.textContent = `${r.status} ${r.statusText || ''}`.trim();
  pill.className = `status-pill s${Math.floor(r.status / 100)}`;
  $('res-meta').textContent = `${r.durationMs ?? 0} ms · ${(r.bodyText || '').length} B${r.route ? ` · ${r.route}` : ''}`;

  if (state.resTab === 'headers') {
    const lines = Object.entries(r.headers || {}).map(([k, v]) => `${k}: ${v}`);
    $('res-output').textContent = lines.length ? lines.join('\n') : '(no response headers)';
  } else {
    let txt = r.bodyText ?? '';
    if (txt && (r.contentType || '').includes('json')) {
      try { txt = JSON.stringify(JSON.parse(txt), null, 2); } catch { /* keep raw */ }
    }
    $('res-output').textContent = txt || '(empty body)';
  }
}

// ---- Rendering helpers ----

function setStatus(kind, text) {
  const dot = $('status-dot');
  dot.className = kind === 'ok' ? 'ok' : kind === 'error' ? 'error' : '';
  $('status-text').textContent = text;
}

function renderMemory() {
  const m = state.memory;
  const el = $('memory-meter');
  if (!m) { el.hidden = true; return; }
  el.hidden = false;
  el.textContent = `Heap: ${m.heapObjects.toLocaleString()} / ${m.maxHeapObjects.toLocaleString()} objs (~${formatBytes(m.estimatedHeapBytes)}) · ${m.loadedClasses} classes`;
}

function renderEndpoints() {
  const list = $('endpoints-list');
  $('endpoints-count').textContent = `${state.routes.length} routes`;
  list.innerHTML = '';
  for (const r of state.routes) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ep-row';
    btn.dataset.key = `${r.httpMethod} ${r.uri}`;
    btn.innerHTML = `<span class="method-pill m-${r.httpMethod}">${r.httpMethod}</span><div style="min-width:0;flex:1"><div class="ep-uri">${esc(r.uri)}</div><span class="ep-meta">${esc(r.controller.split('.').pop())}.${esc(r.methodName)}()</span></div>`;
    btn.addEventListener('click', () => selectEndpoint(r));
    list.appendChild(btn);
  }
}

function renderBeans() {
  $('dock-count-beans').textContent = String(state.beans.length);
  $('beans-rows').innerHTML = state.beans.map((b) =>
    `<tr><td>${esc(b.className)}</td><td>${esc(b.annotations.join(' '))}</td></tr>`
  ).join('') || '<tr><td colspan="2" class="cp-note">No beans discovered.</td></tr>';

  const propEntries = Object.entries(state.properties || {});
  $('props-rows').innerHTML = propEntries.map(([k, v]) =>
    `<tr><td>${esc(k)}</td><td>${esc(String(v))}</td></tr>`
  ).join('') || '<tr><td colspan="2" class="cp-note">No configuration properties.</td></tr>';
}

function renderRelayStatus() {
  const r = state.relay;
  const sum = $('cp-sum-relay');
  const note = $('relay-note');
  const chip = $('exposed-chip');
  const banner = $('exposure-banner');
  const openBtn = $('btn-open-service');
  const dashLink = $('relay-status-link');

  dashLink.hidden = !r.connected;
  dashLink.href = `${r.relayOrigin}/`;

  if (r.replaced) {
    sum.textContent = 'replaced';
    note.innerHTML = 'Another browser tab took over the machine bridge. Click <b>Connect relay</b> to reclaim it.';
    chip.hidden = true;
    banner.classList.remove('is-exposed');
    openBtn.hidden = true;
    return;
  }

  if (r.serviceUrl && state.running) {
    const firstGet = state.routes.find((rt) => rt.httpMethod === 'GET' && !rt.uri.includes('{'));
    const samplePath = firstGet ? firstGet.uri : '/health';
    const fullUrl = `${r.serviceUrl}${samplePath}`;
    sum.textContent = `:${r.servicePort}`;
    note.innerHTML = `Connected to <code>${esc(r.relayOrigin)}</code> (v${esc(r.version)}). Service exposed on machine at <code>${esc(r.serviceUrl)}</code>.`;
    chip.hidden = false;
    chip.textContent = `Exposed · ${r.serviceUrl.replace(/^http:\/\//, '')}`;
    chip.href = fullUrl;
    banner.classList.add('is-exposed');
    $('exposure-title').textContent = `Exposed on this machine at ${r.serviceUrl}`;
    $('exposure-detail').innerHTML = `<code>curl -i ${esc(fullUrl)}</code> · calls hit the Micronaut JAR running in this browser tab!`;
    openBtn.hidden = false;
    openBtn.href = fullUrl;
  } else if (r.connected) {
    sum.textContent = 'connected';
    note.innerHTML = `Relay found at <code>${esc(r.relayOrigin)}</code> (v${esc(r.version)}). ${state.running ? 'Toggle "Expose service on machine" to bind a local port.' : 'Run a Micronaut JAR to expose it on this machine.'}`;
    chip.hidden = true;
    banner.classList.remove('is-exposed');
    $('exposure-title').textContent = `Virtual EmbeddedServer running on port :${state.port}`;
    $('exposure-detail').innerHTML = '<span>Relay connected — enable "Expose service on machine" in Controls › Relay to bind a local port.</span>';
    openBtn.hidden = true;
  } else {
    sum.textContent = 'offline';
    note.innerHTML = `Relay not found at <code>${esc(r.relayOrigin)}</code>. Run <code>npm run relay</code> (or <code>make start</code>) in the repo to expose the Micronaut service on <code>127.0.0.1</code>.`;
    chip.hidden = true;
    banner.classList.remove('is-exposed');
    $('exposure-title').textContent = `Running inside Web Worker (virtual port :${state.port})`;
    $('exposure-detail').innerHTML = '<span>Start <code>npm run relay</code> to expose <code>http://127.0.0.1:' + state.port + '</code> directly on your machine.</span>';
    openBtn.hidden = true;
  }
}

function renderTrace() {
  $('dock-count-trace').textContent = String(state.trace.length);
  $('trace-output').textContent = state.trace.length
    ? state.trace.map((t) => `${new Date(t.at).toISOString().slice(11, 23)}  ${t.message}`).join('\n')
    : 'The execution trace will appear here.';
}

function renderLogs() {
  $('dock-count-logs').textContent = String(state.logs.length);
  const filter = $('log-filter').value.trim().toLowerCase();
  const minRank = LEVEL_RANK[$('log-level').value] ?? 0;
  const container = $('log-lines');
  const filtered = state.logs.filter((l) => {
    if ((LEVEL_RANK[l.level] ?? 2) < minRank) return false;
    if (!filter) return true;
    return (l.logger || '').toLowerCase().includes(filter) || (l.message || '').toLowerCase().includes(filter);
  });
  container.innerHTML = filtered.map((l) =>
    `<div class="log-row"><span>${new Date(l.at).toISOString().slice(11, 23)}</span><span class="lvl lvl-${l.level}">${l.level}</span><span class="logger" title="${esc(l.logger)}">${esc(l.logger)}</span><span>${esc(l.message)}</span></div>`
  ).join('') || '<p class="cp-note">No matching log lines.</p>';
  if ($('log-autoscroll').checked) container.scrollTop = container.scrollHeight;
}

function renderNetwork() {
  $('dock-count-network').textContent = String(state.network.length);
  const q = $('net-filter').value.trim().toLowerCase();
  const cat = $('net-cat').value;
  const filtered = state.network.filter((e) => {
    if (cat === 'inbound' && e.direction !== 'inbound') return false;
    if (cat === 'outbound' && e.direction !== 'outbound') return false;
    if (['ok', 'fail', 'mocked', 'blocked', 'error'].includes(cat) && e.category !== cat) return false;
    if (!q) return true;
    return `${e.method} ${e.url} ${e.path} ${e.outcome}`.toLowerCase().includes(q);
  });
  const tbody = $('net-rows');
  tbody.innerHTML = '';
  for (const e of filtered.slice().reverse()) {
    const tr = document.createElement('tr');
    const dirTag = e.direction === 'inbound' ? '<span class="dir-pill in">IN</span>' : '<span class="dir-pill out">OUT</span>';
    const actions = e.direction === 'outbound'
      ? `<button type="button" class="cp-button" data-act="mock">Mock</button> <button type="button" class="cp-button" data-act="block">Block</button>`
      : `<button type="button" class="cp-button" data-act="replay">Load</button>`;
    tr.innerHTML = `<td>${new Date(e.at).toISOString().slice(11, 19)}</td><td>${dirTag}</td><td>${esc(e.method)}</td><td title="${esc(e.url)}">${esc(e.direction === 'inbound' ? e.path : e.url)}</td><td>${e.status || '—'}</td><td>${esc(e.outcome || '')}</td><td>${e.durationMs ?? '-'}</td><td>${actions}</td>`;
    tr.querySelector('[data-act="mock"]')?.addEventListener('click', () => openRuleModal('mock', { method: e.method, url: e.url, status: 200, body: '{"mocked":true}' }));
    tr.querySelector('[data-act="block"]')?.addEventListener('click', () => {
      state.config.network.blocked.push({ kind: 'endpoint', method: e.method, url: e.url, enabled: true, hits: 0 });
      onConfigMutated();
    });
    tr.querySelector('[data-act="replay"]')?.addEventListener('click', () => {
      $('tester-method').value = e.method;
      $('tester-path').value = e.path;
      $('tester-body').value = e.requestBody || '';
    });
    tbody.appendChild(tr);
  }
}

// ---- Code Browser ----

async function refreshCodeList() {
  if (!state.jarBytes) return;
  try {
    const includeLibraries = $('code-show-libs').checked;
    const res = await workerClient.call('listCode', { includeLibraries });
    state.codeEntries = res;
    $('dock-count-code').textContent = String(res.classes.length);
    $('code-stats').textContent = `${res.classes.length} shown (${res.totalClasses} total classes in JAR)`;
    renderCodeTree();
  } catch { /* ignore */ }
}

function renderCodeTree() {
  const tree = $('code-tree');
  tree.innerHTML = '';
  if (!state.codeEntries) return;
  const filter = $('code-filter').value.trim().toLowerCase();
  const items = [
    ...state.codeEntries.resources.map((name) => ({ kind: 'resource', name, label: name })),
    ...state.codeEntries.classes.map((name) => ({ kind: 'class', name, label: `${name.replace(/\//g, '.')}.class` })),
  ].filter((x) => !filter || x.label.toLowerCase().includes(filter));

  for (const item of items.slice(0, 400)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'code-entry' + (state.activeCodeItem === item.name ? ' is-active' : '');
    btn.textContent = item.label;
    btn.title = item.label;
    btn.addEventListener('click', async () => {
      state.activeCodeItem = item.name;
      renderCodeTree();
      $('code-view').textContent = 'Disassembling…';
      try {
        const res = await workerClient.call('inspectCode', { kind: item.kind, name: item.name });
        $('code-view').textContent = res.text;
      } catch (err) {
        $('code-view').textContent = `Error: ${err.message}`;
      }
    });
    tree.appendChild(btn);
  }
}

// ---- Examples Catalog ----

async function loadExamplesCatalog() {
  try {
    const resp = await fetch('./fixtures/catalog.json', { cache: 'no-store' });
    if (!resp.ok) return;
    const data = await resp.json();
    state.examples = data.examples || [];
    $('dock-count-examples').textContent = String(state.examples.length);
    const grid = $('examples-grid');
    grid.innerHTML = '';
    for (const ex of state.examples) {
      const card = document.createElement('div');
      card.className = 'example-card';
      card.innerHTML = `<h4><span>${esc(ex.title)}</span><span class="quiet-badge">${esc(ex.badge || 'Micronaut 4')}</span></h4><p>${esc(ex.description)}</p><div class="example-tags">${(ex.tags || []).map((t) => `<span>${esc(t)}</span>`).join('')}</div><div class="cp-row" style="margin-top:6px"><button type="button" class="cp-button primary">Run JAR</button><span class="cp-note" style="margin:auto 0 auto auto">${esc(ex.fileName)}</span></div>`;
      card.querySelector('button').addEventListener('click', () => {
        closeDock();
        loadJarFromUrl(ex.url, ex.fileName);
      });
      grid.appendChild(card);
    }
  } catch { /* catalog optional */ }
}

// ---- Controls, Rules, Export/Import ----

function syncInputsFromConfig() {
  const c = state.config;
  $('svc-port').value = c.service.portOverride;
  $('svc-profiles').value = c.service.profiles;
  $('svc-props').value = c.service.propertiesText;
  $('svc-env').value = c.service.envText;

  $('net-relay').value = c.network.relayOrigin;
  $('net-auto-expose').checked = c.network.autoExposeOnMachine;
  $('net-connectivity').value = c.network.connectivity;
  $('net-allow-all').checked = c.network.allowAllHosts;
  $('net-allowed-hosts').value = c.network.allowedHosts;

  $('exec-tolerant').value = c.execution.tolerantMode;
  $('exec-budget').value = c.execution.maxInstructions;
  $('exec-heap').value = c.execution.maxHeapObjects;

  renderRuleLists();
  renderControlsSummary();
}

function renderControlsSummary() {
  const c = state.config;
  const portLabel = c.service.portOverride ? `:${c.service.portOverride}` : (state.running ? `:${state.port}` : 'port auto');
  $('cp-sum-service').textContent = portLabel;
  const activeNet = c.network.mocks.filter((x) => x.enabled !== false).length + c.network.blocked.filter((x) => x.enabled !== false).length + c.network.redirects.filter((x) => x.enabled !== false).length;
  $('cp-sum-network').textContent = c.network.connectivity === 'offline' ? 'offline' : (activeNet ? `${activeNet} rules` : 'online');
  $('cp-sum-exec').textContent = c.execution.tolerantMode === 'off' ? 'strict' : `tolerant:${c.execution.tolerantMode}`;
  const ovCount = c.debugging.methodOverrides.filter((x) => x.enabled !== false).length;
  $('cp-sum-debug').textContent = `${ovCount} overrides`;
  $('controls-summary').textContent = `${portLabel} · ${c.execution.tolerantMode === 'off' ? 'strict' : c.execution.tolerantMode}`;

  const modChip = $('app-modified-chip');
  modChip.hidden = ovCount === 0;
  modChip.textContent = `App modified · ${ovCount}`;
}

function renderRuleLists() {
  const renderList = (elId, sumId, list, labelFn) => {
    const active = list.filter((x) => x.enabled !== false).length;
    $(sumId).textContent = `${active} active`;
    const ul = $(elId);
    ul.innerHTML = '';
    list.forEach((item, idx) => {
      const li = document.createElement('li');
      li.className = 'rule-item';
      li.innerHTML = `<input type="checkbox" ${item.enabled !== false ? 'checked' : ''} aria-label="Toggle rule"><span class="rule-item-main" title="${esc(labelFn(item))}">${esc(labelFn(item))}</span><span class="rule-item-hits">${item.hits || 0}</span><button type="button" aria-label="Remove">×</button>`;
      li.querySelector('input').addEventListener('change', (ev) => {
        item.enabled = ev.target.checked;
        onConfigMutated();
      });
      li.querySelector('button').addEventListener('click', () => {
        list.splice(idx, 1);
        onConfigMutated();
      });
      ul.appendChild(li);
    });
  };
  renderList('hm-list', 'hm-summary', state.config.network.redirects, (r) => `${r.source} → ${r.destination}`);
  renderList('em-list', 'em-summary', state.config.network.mocks, (m) => `${m.method || '*'} ${m.url} → ${m.status || 200}${m.mode === 'json-patch' ? ' (patch)' : ''}`);
  renderList('bc-list', 'bc-summary', state.config.network.blocked, (b) => b.kind === 'host' ? `HOST ${b.host}` : `${b.method || '*'} ${b.url}`);
  renderList('ov-list', 'ov-summary', state.config.debugging.methodOverrides, (o) => `${o.target} → ${o.throwClass ? `throw ${o.throwClass}` : JSON.stringify(o.value)}`);
}

function onConfigMutated() {
  saveConfig();
  renderRuleLists();
  renderControlsSummary();
  pushConfigToWorker();
  relayClient.configure({
    relayOrigin: state.config.network.relayOrigin,
    autoExpose: state.config.network.autoExposeOnMachine,
  });
}

// ---- Rule Modal ----

function openRuleModal(kind, preset = {}) {
  const modal = $('rule-modal');
  const form = $('rule-modal-form');
  const titles = { mock: 'Add endpoint mock', block: 'Add blocked call', redirect: 'Add host redirect', override: 'Add method return override' };
  $('rule-modal-title').textContent = titles[kind];

  if (kind === 'mock') {
    form.innerHTML = `<div class="modal-grid">
      <div class="modal-field"><label>Method</label><select name="method"><option>*</option><option>GET</option><option>POST</option><option>PUT</option><option>DELETE</option></select></div>
      <div class="modal-field"><label>Mode</label><select name="mode"><option value="replace">Replace response</option><option value="json-patch">JSON Merge Patch</option></select></div>
      <div class="modal-field modal-wide"><label>URL or path pattern (* supported)</label><input name="url" required placeholder="https://api.example.invalid/v1/status" value="${esc(preset.url || '')}"></div>
      <div class="modal-field"><label>Status</label><input name="status" type="number" min="200" max="599" value="${preset.status || 200}"></div>
      <div class="modal-field"><label>Name (optional)</label><input name="name" placeholder="Mock upstream OK"></div>
      <div class="modal-field modal-wide"><label>Response Body (JSON / text)</label><textarea name="body" rows="6">${esc(preset.body || '{"status":"ok","source":"lab-mock"}')}</textarea></div>
    </div><div class="modal-actions"><button type="button" class="cp-button" data-cancel>Cancel</button><button type="submit" class="cp-button primary">Save mock</button></div>`;
    if (preset.method) form.querySelector('[name=method]').value = preset.method;
  } else if (kind === 'block') {
    form.innerHTML = `<div class="modal-grid">
      <div class="modal-field"><label>Rule type</label><select name="kind"><option value="endpoint">Endpoint (method + URL)</option><option value="host">Whole host</option></select></div>
      <div class="modal-field"><label>Method</label><select name="method"><option>*</option><option>GET</option><option>POST</option><option>PUT</option><option>DELETE</option></select></div>
      <div class="modal-field modal-wide"><label>URL pattern or host</label><input name="url" required placeholder="https://api.example.invalid/* or api.example.invalid"></div>
    </div><div class="modal-actions"><button type="button" class="cp-button" data-cancel>Cancel</button><button type="submit" class="cp-button primary">Save block</button></div>`;
  } else if (kind === 'redirect') {
    form.innerHTML = `<div class="modal-grid">
      <div class="modal-field modal-wide"><label>Source host</label><input name="source" required placeholder="api.example.invalid"></div>
      <div class="modal-field modal-wide"><label>Destination host[:port]</label><input name="destination" required placeholder="http://127.0.0.1:9000"></div>
    </div><div class="modal-actions"><button type="button" class="cp-button" data-cancel>Cancel</button><button type="submit" class="cp-button primary">Save redirect</button></div>`;
  } else if (kind === 'override') {
    form.innerHTML = `<div class="modal-grid">
      <div class="modal-field modal-wide"><label>Target (<code>package.Class#method</code>)</label><input name="target" required placeholder="lab.demo.tasks.service.TaskService#getGreeting"></div>
      <div class="modal-field modal-wide"><label>Return value (constant string / number / boolean)</label><input name="value" placeholder="Overridden Greeting!"></div>
      <div class="modal-field modal-wide"><label>Or throw exception class (optional)</label><input name="throwClass" placeholder="java.lang.IllegalStateException"></div>
    </div><div class="modal-actions"><button type="button" class="cp-button" data-cancel>Cancel</button><button type="submit" class="cp-button primary">Save override</button></div>`;
  }

  form.querySelector('[data-cancel]')?.addEventListener('click', () => { modal.hidden = true; });
  form.onsubmit = (ev) => {
    ev.preventDefault();
    const fd = new FormData(form);
    if (kind === 'mock') {
      state.config.network.mocks.push({
        method: fd.get('method'),
        mode: fd.get('mode'),
        url: String(fd.get('url')).trim(),
        status: parseInt(String(fd.get('status')), 10) || 200,
        name: String(fd.get('name') || '').trim(),
        body: String(fd.get('body') || ''),
        enabled: true,
        hits: 0,
      });
    } else if (kind === 'block') {
      const k = fd.get('kind');
      const u = String(fd.get('url')).trim();
      state.config.network.blocked.push({
        kind: k,
        method: fd.get('method'),
        url: k === 'endpoint' ? u : '',
        host: k === 'host' ? u : '',
        enabled: true,
        hits: 0,
      });
    } else if (kind === 'redirect') {
      state.config.network.redirects.push({
        source: String(fd.get('source')).trim(),
        destination: String(fd.get('destination')).trim(),
        enabled: true,
        hits: 0,
      });
    } else if (kind === 'override') {
      const throwClass = String(fd.get('throwClass') || '').trim();
      state.config.debugging.methodOverrides.push({
        target: String(fd.get('target')).trim(),
        value: String(fd.get('value') || ''),
        throwClass: throwClass || null,
        enabled: true,
        hits: 0,
      });
    }
    modal.hidden = true;
    onConfigMutated();
  };
  modal.hidden = false;
}

// ---- Diagnostics & Errors ----

function diagnosticsPayload() {
  const netStats = {
    inbound: state.network.filter((e) => e.direction === 'inbound').length,
    outbound: state.network.filter((e) => e.direction === 'outbound').length,
    mocked: state.network.filter((e) => e.category === 'mocked').length,
    blocked: state.network.filter((e) => e.category === 'blocked').length,
  };
  return {
    jarSummary: state.jarSummary,
    status: state.running ? 'running' : state.lastError ? 'error' : 'inactive',
    appName: state.appName,
    port: state.port,
    profiles: state.profiles,
    tolerantMode: state.config.execution.tolerantMode,
    memory: state.memory,
    beans: state.beans,
    routes: state.routes,
    stubbedApis: state.stubbedApis,
    methodOverrides: state.config.debugging.methodOverrides,
    networkStats: netStats,
    relayState: state.relay,
    lastError: state.lastError,
    recentTrace: state.trace,
    recentLogs: state.logs,
  };
}

function showError(err) {
  state.lastError = err;
  setStatus('error', err?.message || 'Execution error');
  $('error-title').textContent = err?.name === 'UnsatisfiedApiError' ? 'Unimplemented API encountered' : 'Execution failed';
  $('error-message').textContent = err?.message || String(err);
  const detail = buildDiagnosticsReport(diagnosticsPayload());
  $('error-detail').textContent = detail;
  $('error-detail').hidden = false;
  $('error-panel').hidden = false;
}

async function copyDiagnostics() {
  const report = buildDiagnosticsReport(diagnosticsPayload());
  await copyText(report, 'Diagnostics copied to clipboard');
}

function openSummary() {
  $('summary-text').textContent = buildCompactSummary(diagnosticsPayload());
  $('summary-overlay').hidden = false;
}

// ---- Tool Dock ----

const DOCK_TITLES = {
  trace: 'Execution log',
  logs: 'Console (SLF4J / stdout)',
  network: 'Network (Inbound & Outbound)',
  beans: 'Beans & Config',
  code: 'Code Browser (Bytecode & Resources)',
  examples: 'Examples (Real Micronaut 4 JARs)',
};

function openDock(pane) {
  if (state.activeDock === pane) {
    closeDock();
    return;
  }
  state.activeDock = pane;
  $('tool-dock-panel').hidden = false;
  $('dock-title').textContent = DOCK_TITLES[pane] || pane;
  for (const id of Object.keys(DOCK_TITLES)) {
    $(`pane-${id}`).hidden = id !== pane;
  }
  for (const btn of document.querySelectorAll('.dock-btn')) {
    btn.classList.toggle('is-active', btn.dataset.pane === pane);
  }
  if (pane === 'code' && !state.codeEntries && state.jarBytes) refreshCodeList();
}

function closeDock() {
  state.activeDock = null;
  $('tool-dock-panel').hidden = true;
  for (const btn of document.querySelectorAll('.dock-btn')) btn.classList.remove('is-active');
}

// ---- Utilities ----

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function copyText(text, toastMsg) {
  try {
    await navigator.clipboard.writeText(text);
    setStatus('ok', toastMsg);
  } catch {
    setStatus('ok', toastMsg);
  }
}

function downloadFile(name, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---- Wire DOM Events ----

$('theme-toggle').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('mlab-theme', next); } catch { /* ignore */ }
});

// Drag & drop + file picker
const dz = $('drop-zone');
dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragging'); });
dz.addEventListener('dragleave', () => dz.classList.remove('dragging'));
dz.addEventListener('drop', async (e) => {
  e.preventDefault();
  dz.classList.remove('dragging');
  const file = e.dataTransfer?.files?.[0];
  if (file) await loadJarBytes(new Uint8Array(await file.arrayBuffer()), file.name);
});
$('jar-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (file) await loadJarBytes(new Uint8Array(await file.arrayBuffer()), file.name);
  e.target.value = '';
});

// Demo buttons
const runTasksDemo = () => loadJarFromUrl('./fixtures/jars/micronaut-tasks-demo-all.jar', 'micronaut-tasks-demo-all.jar');
const runCalcDemo = () => loadJarFromUrl('./fixtures/jars/micronaut-calculator-demo-all.jar', 'micronaut-calculator-demo-all.jar');
$('demo-tasks-btn').addEventListener('click', runTasksDemo);
$('empty-demo-btn').addEventListener('click', runTasksDemo);
$('demo-calc-btn').addEventListener('click', runCalcDemo);
$('empty-calc-btn').addEventListener('click', runCalcDemo);
$('open-examples-nav').addEventListener('click', () => openDock('examples'));

// Stage buttons
$('btn-restart').addEventListener('click', () => startCurrentJar());
$('svc-restart').addEventListener('click', () => startCurrentJar());
$('btn-stop').addEventListener('click', () => stopService());
$('cancel-operation').addEventListener('click', () => {
  workerClient.call('cancel').catch(() => {});
  workerClient.terminate();
  state.loading = false;
  $('operation-panel').hidden = true;
  setStatus('idle', 'Operation cancelled');
});
$('btn-copy-diag').addEventListener('click', copyDiagnostics);
$('trace-copy-diag').addEventListener('click', copyDiagnostics);
$('error-copy').addEventListener('click', copyDiagnostics);
$('btn-summary').addEventListener('click', openSummary);
$('trace-show-summary').addEventListener('click', openSummary);
$('error-summary').addEventListener('click', openSummary);
$('summary-copy').addEventListener('click', copyDiagnostics);
$('summary-close').addEventListener('click', () => { $('summary-overlay').hidden = true; });
$('error-close').addEventListener('click', () => { $('error-panel').hidden = true; });

$('btn-copy-curl').addEventListener('click', () => {
  const base = state.relay.serviceUrl || `http://127.0.0.1:${state.port}`;
  const method = $('tester-method').value;
  const path = $('tester-path').value.trim() || '/health';
  const body = ['GET', 'HEAD'].includes(method) ? '' : $('tester-body').value.trim();
  const cmd = body
    ? `curl -i -X ${method} -H 'Content-Type: application/json' -d '${body.replace(/'/g, "'\\''")}' '${base}${path}'`
    : `curl -i -X ${method} '${base}${path}'`;
  copyText(cmd, 'curl command copied to clipboard');
});

// HTTP Tester
$('tester-form').addEventListener('submit', sendTesterRequest);
$('res-tab-body').addEventListener('click', () => {
  state.resTab = 'body';
  $('res-tab-body').setAttribute('aria-pressed', 'true');
  $('res-tab-headers').setAttribute('aria-pressed', 'false');
  renderTesterResponse();
});
$('res-tab-headers').addEventListener('click', () => {
  state.resTab = 'headers';
  $('res-tab-headers').setAttribute('aria-pressed', 'true');
  $('res-tab-body').setAttribute('aria-pressed', 'false');
  renderTesterResponse();
});

// Controls binding
const bindInput = (id, setter) => {
  const el = $(id);
  const evName = el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input';
  el.addEventListener(evName, () => { setter(el); onConfigMutated(); });
};
bindInput('svc-port', (el) => { state.config.service.portOverride = el.value.trim(); });
bindInput('svc-profiles', (el) => { state.config.service.profiles = el.value; });
bindInput('svc-props', (el) => { state.config.service.propertiesText = el.value; });
bindInput('svc-env', (el) => { state.config.service.envText = el.value; });
bindInput('net-relay', (el) => { state.config.network.relayOrigin = el.value.trim(); });
bindInput('net-auto-expose', (el) => { state.config.network.autoExposeOnMachine = el.checked; });
bindInput('net-connectivity', (el) => { state.config.network.connectivity = el.value; });
bindInput('net-allow-all', (el) => { state.config.network.allowAllHosts = el.checked; });
bindInput('net-allowed-hosts', (el) => { state.config.network.allowedHosts = el.value; });
bindInput('exec-tolerant', (el) => { state.config.execution.tolerantMode = el.value; });
bindInput('exec-budget', (el) => { state.config.execution.maxInstructions = parseInt(el.value, 10) || 25000000; });
bindInput('exec-heap', (el) => { state.config.execution.maxHeapObjects = parseInt(el.value, 10) || 500000; });

$('relay-reconnect').addEventListener('click', () => relayClient.probeNow({ manual: true }));
$('relay-copy-cmd').addEventListener('click', () => copyText('npm run relay', 'Relay command copied: npm run relay'));
$('hm-add').addEventListener('click', () => openRuleModal('redirect'));
$('em-add').addEventListener('click', () => openRuleModal('mock'));
$('bc-add').addEventListener('click', () => openRuleModal('block'));
$('ov-add').addEventListener('click', () => openRuleModal('override'));
$('rule-modal-close').addEventListener('click', () => { $('rule-modal').hidden = true; });
$('controls-reset').addEventListener('click', () => {
  state.config = defaultConfig();
  syncInputsFromConfig();
  onConfigMutated();
});

// Controls search filter
$('cp-filter').addEventListener('input', (e) => {
  const q = e.target.value.trim().toLowerCase();
  let matched = 0;
  for (const grp of document.querySelectorAll('.cp-group')) {
    let grpMatch = false;
    for (const item of grp.querySelectorAll('.cp-item, .cp-sub')) {
      const text = `${item.textContent} ${item.dataset.keywords || ''}`.toLowerCase();
      const ok = !q || text.includes(q);
      if (item.classList.contains('cp-item')) item.hidden = !ok;
      if (ok) grpMatch = true;
    }
    grp.hidden = Boolean(q && !grpMatch);
    if (q && grpMatch) { grp.open = true; matched++; }
  }
  $('cp-filter-empty').hidden = !q || matched > 0;
  $('cp-filter-status').textContent = q ? `${matched} section(s) match` : '';
});

// Configuration Export / Import
$('cfg-export').addEventListener('click', () => {
  const bundle = exportConfigBundle(state.config);
  downloadFile('micronaut-lab-config.json', JSON.stringify(bundle, null, 2), 'application/json');
  $('cfg-status').textContent = 'Exported micronaut-lab-config.json';
});
$('cfg-import').addEventListener('click', () => $('cfg-import-file').click());
$('cfg-import-file').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const res = validateConfigBundle(await file.text());
  if (!res.ok) {
    $('cfg-status').textContent = `Import rejected (nothing changed): ${res.error}`;
    return;
  }
  state.config = res.config;
  syncInputsFromConfig();
  onConfigMutated();
  $('cfg-status').textContent = `Imported ${file.name}`;
});

// Tool Dock events & resizing
for (const btn of document.querySelectorAll('.dock-btn')) {
  btn.addEventListener('click', () => openDock(btn.dataset.pane));
}
$('dock-hide').addEventListener('click', closeDock);
$('trace-clear').addEventListener('click', () => { state.trace = []; renderTrace(); });
$('log-filter').addEventListener('input', renderLogs);
$('log-level').addEventListener('change', renderLogs);
$('log-clear').addEventListener('click', () => { state.logs = []; renderLogs(); });
$('log-save').addEventListener('click', () => {
  const content = state.logs.map((l) => `${new Date(l.at).toISOString()} [${l.level}] ${l.logger}: ${l.message}`).join('\n');
  downloadFile(`${state.appName || 'micronaut-lab'}.log`, content);
});
$('net-filter').addEventListener('input', renderNetwork);
$('net-cat').addEventListener('change', renderNetwork);
$('net-clear').addEventListener('click', () => { state.network = []; renderNetwork(); });
$('net-export-har').addEventListener('click', () => {
  const har = exportHar12(state.network, { includeBodies: true });
  downloadFile(`${state.appName || 'micronaut-lab'}.har`, JSON.stringify(har, null, 2), 'application/json');
});
$('code-filter').addEventListener('input', renderCodeTree);
$('code-show-libs').addEventListener('change', refreshCodeList);

// Drag handle resize for dock
let resizing = false;
$('tool-dock-handle').addEventListener('pointerdown', (e) => {
  resizing = true;
  e.target.setPointerCapture(e.pointerId);
});
window.addEventListener('pointermove', (e) => {
  if (!resizing) return;
  const h = Math.max(150, Math.min(window.innerHeight * 0.72, window.innerHeight - e.clientY - 40));
  $('tool-dock-panel').style.height = `${h}px`;
});
window.addEventListener('pointerup', () => { resizing = false; });

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('summary-overlay').hidden) $('summary-overlay').hidden = true;
    else if (!$('rule-modal').hidden) $('rule-modal').hidden = true;
    else if (state.activeDock) closeDock();
  }
});

// ---- Boot UI ----
syncInputsFromConfig();
loadExamplesCatalog();
relayClient.configure({
  relayOrigin: state.config.network.relayOrigin,
  autoExpose: state.config.network.autoExposeOnMachine,
});
relayClient.startAutoDiscovery();

// Expose clean hook for automated Playwright / Chrome DevTools verification
window.__micronautLab = {
  state,
  loadJarFromUrl,
  sendTesterRequest,
  openDock,
  selectEndpoint,
};
