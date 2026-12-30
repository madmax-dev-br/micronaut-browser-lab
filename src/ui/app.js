// Micronaut Browser Lab UI Controller.
// Supports Dual-Engine execution (JAR-aware multi-version Local OpenJDK 17/21/25 + JDWP via companion relay OR Browser JS Bytecode VM in Web Worker),
// DI Class Mocking (stub / spy / custom Java source), Code Browser (Java decompiler + Bytecode + Info), and Unified Debugger.

import { MicronautWorkerClient } from '../worker-client.js';
import {
  RelayServiceClient,
  DEFAULT_RELAY_ORIGIN,
  DEFAULT_JAVA_MAJOR,
  DEFAULT_SUPPORTED_JAVA_MAJORS,
  findCompatibleInstalledJdk,
  normalizeLocalJavaStatus,
  parseJavaMajor,
} from '../relay-client.js';
import { analyzeJarForRuntime } from '../zip/jar-analyzer.js';
import { defaultConfig, exportConfigBundle, validateConfigBundle } from '../config-bundle.js';
import { buildDiagnosticsReport, buildCompactSummary, formatBytes } from '../diagnostics.js';
import { exportHar12 } from '../network-policy.js';
import { createCodeBrowser, createCodeBrowserApi, toDotted } from './code-browser.js';
import { createDebuggerController } from './debugger-controller.js';
import { createDebuggerUi } from './debugger-ui.js';
import {
  normalizeJarAnalysis,
  mergeJarAnalyses,
  describeJarRequirements,
  buildDownloadReason,
  planJarExecution,
  isRecoverableBrowserVmError,
  buildOfflineLocalJavaGuidance,
} from './runtime-planner.js';

const $ = (id) => document.getElementById(id);
const STORAGE_KEY = 'mlab-config-v1';
const LEVEL_RANK = { V: 0, D: 1, I: 2, W: 3, E: 4 };

function normalizeConfig(cfg) {
  const base = defaultConfig();
  const merged = {
    service: { ...base.service, ...(cfg?.service || {}) },
    network: { ...base.network, ...(cfg?.network || {}) },
    execution: { engine: 'auto', ...base.execution, ...(cfg?.execution || {}) },
    debugging: { classMocks: [], ...base.debugging, ...(cfg?.debugging || {}) },
  };
  if (!['auto', 'local-java', 'browser-js'].includes(merged.execution.engine)) {
    merged.execution.engine = 'auto';
  }
  if (!Array.isArray(merged.debugging.classMocks)) merged.debugging.classMocks = [];
  if (!Array.isArray(merged.debugging.methodOverrides)) merged.debugging.methodOverrides = [];
  return merged;
}

function loadSavedConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return normalizeConfig(defaultConfig());
    const parsed = JSON.parse(raw);
    const res = validateConfigBundle({ schema: 'micronaut-browser-lab-config-v1', config: parsed });
    const base = res.ok ? res.config : defaultConfig();
    return normalizeConfig({
      ...base,
      execution: {
        ...base.execution,
        ...(base.execution?.engine === undefined && parsed?.execution?.engine !== undefined ? { engine: parsed.execution.engine } : {}),
      },
      debugging: {
        ...base.debugging,
        ...(base.debugging?.classMocks === undefined && Array.isArray(parsed?.debugging?.classMocks) ? { classMocks: parsed.debugging.classMocks } : {}),
      },
    });
  } catch {
    return normalizeConfig(defaultConfig());
  }
}

function saveConfig() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state.config)); } catch { /* ignore */ }
}

const state = {
  config: loadSavedConfig(),
  running: false,
  loading: false,
  activeEngine: null, // 'local-java' | 'browser-js' | null
  javaVersion: null,
  javaMajor: null,
  localServiceUrl: null,
  jarBytes: null,
  jarFileName: null,
  jarSummary: null,
  jarAnalysis: null,
  appName: null,
  port: 8080,
  profiles: [],
  properties: {},
  routes: [],
  beans: [],
  discoveredClasses: [],
  memory: null,
  stubbedApis: [],
  lastError: null,
  trace: [],
  logs: [],
  network: [],
  relay: { connected: false, bridgeOpen: false, relayOrigin: DEFAULT_RELAY_ORIGIN, serviceUrl: null, servicePort: null, replaced: false },
  localJava: null,
  downloadingJdk: false,
  downloadingJdkVersion: null,
  downloadingJdkReason: null,
  wsJdkDownloading: false,
  pausedInfo: null,
  lastAutoOpenedPauseKey: null,
  lastResponse: null,
  resTab: 'body',
  activeDock: null,
  examples: [],
};

// ---- Worker & Relay Clients ----

const workerUrl = new URL('../worker.js', import.meta.url);
const workerClient = new MicronautWorkerClient(workerUrl, {
  onEvent(ev) {
    if (!ev) return;
    if (ev.type === 'progress') {
      if (state.loading) {
        $('operation-panel').hidden = false;
        $('operation-message').textContent = ev.detail || 'Working…';
        $('operation-progress').value = ev.value ?? 0.5;
      }
    } else if (ev.type === 'trace') {
      pushTrace({ at: ev.at || Date.now(), message: ev.message });
    } else if (ev.type === 'log') {
      pushLog(ev.entry);
    } else if (ev.type === 'network') {
      pushNetwork(ev.entry);
    } else if (ev.type === 'mock_hit' || ev.type === 'mock-hit') {
      handleMockHit(ev);
    }
  },
});

const relayClient = new RelayServiceClient({
  onStatus(info) {
    state.relay = info;
    if (info.localJava !== undefined) state.localJava = info.localJava;
    renderRelayStatus();
    renderLocalJavaStatus();
    if (state.running && state.activeEngine === 'browser-js') {
      pushConfigToWorker();
    }
  },
  onLocalJavaStatus(lj) {
    state.localJava = lj ? normalizeLocalJavaStatus(lj) : null;
    renderLocalJavaStatus();
  },
  onLocalJarAnalysis(analysis) {
    if (analysis) {
      state.jarAnalysis = mergeJarAnalyses(state.jarAnalysis, analysis);
      renderLocalJavaStatus();
    }
  },
  onLocalProgress(ev) {
    if (ev?.phase === 'jdk-download') {
      state.wsJdkDownloading = true;
      state.downloadingJdkVersion = parseJavaMajor(ev.downloadingVersion) || state.downloadingJdkVersion || DEFAULT_JAVA_MAJOR;
      if (state.localJava) {
        state.localJava = {
          ...state.localJava,
          downloading: true,
          downloadingVersion: state.downloadingJdkVersion,
          progress: typeof ev.value === 'number' ? ev.value : state.localJava.progress,
          detail: ev.detail || state.localJava.detail,
        };
      }
      renderLocalJavaStatus();
    } else if (state.wsJdkDownloading) {
      state.wsJdkDownloading = false;
      renderLocalJavaStatus();
    }
    if (state.loading) {
      $('operation-panel').hidden = false;
      $('operation-message').textContent = ev.detail || 'Starting Local Java…';
      if (typeof ev.value === 'number') $('operation-progress').value = ev.value;
    }
  },
  onLocalLog(entry) {
    pushLog(entry);
  },
  onLocalTrace(entry) {
    pushTrace(entry);
  },
  onLocalNetwork(entry) {
    pushNetwork(entry);
  },
  onLocalMockHit(hit) {
    handleMockHit(hit);
  },
  onLocalDebugEvent(ev) {
    debuggerController.handleEvent(ev);
  },
  onLocalError(err) {
    showError(err);
  },
  onLocalStopped(info) {
    if (state.activeEngine === 'local-java' && state.running) {
      state.running = false;
      state.localServiceUrl = null;
      debuggerController.onJarStopped();
      $('btn-stop').disabled = true;
      $('runtime-badge').className = 'runtime-badge';
      $('runtime-badge').innerHTML = '<span></span> Stopped';
      setStatus('idle', `Local Java process exited (code=${info?.code ?? 0})`);
      renderRelayStatus();
    }
  },
  async onInboundRequest(req) {
    if (!state.running || state.activeEngine !== 'browser-js') {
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
    if (res.classMocks) updateClassMockHits(res.classMocks);
    return res;
  },
});

// ---- Code Browser & Unified Debugger ----

const codeBrowser = createCodeBrowser({
  root: $('pane-code'),
  vm: workerClient,
  trace: (msg) => pushTrace({ at: Date.now(), message: msg }),
  isVisible: () => state.activeDock === 'code',
  onEnsureVisible: () => { if (state.activeDock !== 'code') openDock('code', true); },
});
const codeBrowserApi = createCodeBrowserApi(codeBrowser);

const debuggerController = createDebuggerController({
  workerClient,
  relayClient,
  getActiveEngine: () => state.activeEngine,
  getJarName: () => state.jarFileName,
  trace: (msg) => pushTrace({ at: Date.now(), message: msg }),
});

// Wire Worker direct onDebugEvent callback (matching browser-vm's worker-client.js contract)
workerClient.onDebugEvent = (ev) => debuggerController.handleEvent(ev);

const debuggerUi = createDebuggerUi({
  root: $('pane-code'),
  api: codeBrowserApi,
  controller: debuggerController,
  isVisible: () => state.activeDock === 'code',
  onEnsureVisible: () => { if (state.activeDock !== 'code') openDock('code', true); },
  page: { paused: updatePausedIndicators },
});

function updatePausedIndicators(info) {
  state.pausedInfo = info;
  const chip = $('paused-chip');
  const banner = $('paused-banner');
  const badge = $('dock-paused-badge');

  if (!info) {
    chip.hidden = true;
    banner.hidden = true;
    badge.hidden = true;
    state.lastAutoOpenedPauseKey = null;
    return;
  }

  const engLabel = info.engine === 'local-java' ? 'Local Java · JDWP' : 'Browser JS VM';
  chip.hidden = false;
  chip.textContent = `Paused · ${info.where}`;
  chip.title = `Paused in debugger (${info.reason}) — click to inspect`;

  banner.hidden = false;
  $('paused-banner-detail').textContent = `${info.where} · ${info.reason} · thread ${info.thread} · ${engLabel}`;

  const pauseKey = `${info.where}|${info.reason}|${debuggerController.paused?.seq ?? ''}`;
  if (state.activeDock !== 'code' && state.lastAutoOpenedPauseKey !== pauseKey) {
    state.lastAutoOpenedPauseKey = pauseKey;
    openDock('code', true);
  }
  badge.hidden = state.activeDock === 'code';
}

function pushTrace(entry) {
  state.trace.push({ at: entry?.at || Date.now(), message: entry?.message ?? String(entry) });
  if (state.trace.length > 2000) state.trace.shift();
  renderTrace();
}

function pushLog(entry) {
  if (!entry) return;
  state.logs.push(entry);
  if (state.logs.length > 3000) state.logs.shift();
  renderLogs();
}

function pushNetwork(entry) {
  if (!entry) return;
  state.network.push(entry);
  if (state.network.length > 1000) state.network.shift();
  renderNetwork();
}

function updateOverrideHits(workerOverrides) {
  if (!Array.isArray(workerOverrides)) return;
  const byTarget = new Map(workerOverrides.map((o) => [o.target, o.hits || 0]));
  for (const ov of state.config.debugging.methodOverrides) {
    if (byTarget.has(ov.target)) ov.hits = byTarget.get(ov.target);
  }
  renderRuleLists();
}

function updateClassMockHits(stats) {
  if (!Array.isArray(stats)) return;
  const byId = new Map();
  const byClass = new Map();
  for (const item of stats) {
    if (item.id) byId.set(item.id, item.hits || 0);
    if (item.className) byClass.set(item.className, item.hits || 0);
  }
  for (const cm of state.config.debugging.classMocks) {
    if (cm.id && byId.has(cm.id)) cm.hits = byId.get(cm.id);
    else if (byClass.has(cm.className)) cm.hits = byClass.get(cm.className);
  }
  renderRuleLists();
}

function handleMockHit(hit) {
  if (!hit) return;
  if (hit.kind === 'class-mock' || hit.kind === 'classMock') {
    const cm = state.config.debugging.classMocks.find((m) => (hit.id && m.id === hit.id) || m.className === hit.target || m.className === hit.className);
    if (cm) cm.hits = hit.hits ?? ((cm.hits || 0) + 1);
  } else if (hit.kind === 'method-override' || hit.kind === 'methodOverride') {
    const ov = state.config.debugging.methodOverrides.find((o) => o.target === hit.target);
    if (ov) ov.hits = hit.hits ?? ((ov.hits || 0) + 1);
  } else {
    const cm = state.config.debugging.classMocks.find((m) => (hit.id && m.id === hit.id) || m.className === hit.target);
    if (cm) cm.hits = hit.hits ?? ((cm.hits || 0) + 1);
    const ov = state.config.debugging.methodOverrides.find((o) => o.target === hit.target);
    if (ov) ov.hits = hit.hits ?? ((ov.hits || 0) + 1);
  }
  renderRuleLists();
}

// ---- Local Java Status, JAR Requirements & On-Demand Multi-Version Download ----

function syncJdkVersionSelect(lj, preferredMajor = null) {
  const sel = $('jdk-download-version');
  if (!sel) return DEFAULT_JAVA_MAJOR;
  const supported = Array.isArray(lj?.supportedMajors) && lj.supportedMajors.length
    ? lj.supportedMajors
    : DEFAULT_SUPPORTED_JAVA_MAJORS;
  const installedSet = new Set((lj?.installedVersions || []).map((v) => v.major));
  const currentVal = parseJavaMajor(sel.value);
  const desired = (preferredMajor && supported.includes(preferredMajor))
    ? preferredMajor
    : (supported.includes(currentVal) ? currentVal : (lj?.defaultMajor || DEFAULT_JAVA_MAJOR));

  const desiredKey = supported.map((m) => `${m}:${installedSet.has(m) ? 1 : 0}`).join(',');
  if (sel.dataset.key !== desiredKey) {
    sel.innerHTML = supported.map((m) => {
      const label = installedSet.has(m) ? `Java ${m} (installed)` : `Java ${m} (LTS)`;
      return `<option value="${m}">${label}</option>`;
    }).join('');
    sel.dataset.key = desiredKey;
  }
  sel.value = String(desired);
  return parseJavaMajor(sel.value) || DEFAULT_JAVA_MAJOR;
}

function renderJarRequirementsBox(lj) {
  const box = $('jar-req-box');
  if (!box) return;
  const a = state.jarAnalysis;
  if (!a) {
    box.hidden = true;
    return;
  }

  box.hidden = false;
  const enginePill = $('jar-req-engine');
  const tagsEl = $('jar-req-tags');
  const detailEl = $('jar-req-detail');

  if (a.recommendedEngine === 'local-java') {
    enginePill.className = 'jar-req-pill is-local-java';
    enginePill.textContent = `rec: Local Java ${a.recommendedJavaMajor}`;
  } else {
    enginePill.className = 'jar-req-pill is-browser-js';
    enginePill.textContent = 'rec: Browser JS VM';
  }

  const tags = [];
  if (a.requiredJavaMajor) {
    const cls = a.requiredJavaMajor > 21 ? 'jar-req-tag is-accent' : 'jar-req-tag';
    tags.push(`<span class="${cls}">Java ${a.requiredJavaMajor} bytecode</span>`);
  }
  if (a.canRunOnLocalJava) {
    tags.push('<span class="jar-req-tag is-ok">fat JAR</span>');
  } else if (a.isFatJar) {
    tags.push('<span class="jar-req-tag is-accent">fat JAR · no Main-Class</span>');
  } else {
    tags.push('<span class="jar-req-tag">thin JAR</span>');
  }
  if (a.hasServiceLoader) {
    const svcSuffix = a.serviceFilesCount > 0 ? ` (${a.serviceFilesCount})` : '';
    tags.push(`<span class="jar-req-tag is-accent">ServiceLoader${svcSuffix}</span>`);
  }
  if (a.hasNetty) {
    tags.push('<span class="jar-req-tag">Netty</span>');
  }
  if (a.hasMicronautRuntime) {
    tags.push('<span class="jar-req-tag">Micronaut runtime</span>');
  }
  tagsEl.innerHTML = tags.join('');

  const compat = state.relay.connected
    ? findCompatibleInstalledJdk(lj, { minMajor: a.requiredJavaMajor || 0, preferredMajor: a.recommendedJavaMajor })
    : null;
  if (a.recommendedEngine === 'local-java' && state.relay.connected && !compat) {
    detailEl.textContent = `Needs OpenJDK ${a.recommendedJavaMajor} — Auto mode will download it automatically into .local-jdk/.`;
  } else if (a.recommendedEngine === 'local-java' && !state.relay.connected) {
    detailEl.innerHTML = `Needs Local OpenJDK ${a.recommendedJavaMajor}. Start <code>make start</code> or <code>npm run relay</code> to auto-download.`;
  } else if (a.summary) {
    detailEl.textContent = a.summary;
  } else {
    detailEl.textContent = describeJarRequirements(a);
  }
}

function renderLocalJavaStatus({ preferMajor = null } = {}) {
  const badge = $('local-java-badge');
  const note = $('local-java-status');
  const prog = $('local-java-progress');
  const dlBtn = $('btn-download-jdk');
  const verSel = $('jdk-download-version');
  const versionsEl = $('local-java-versions');
  const lj = normalizeLocalJavaStatus(state.localJava);

  renderJarRequirementsBox(lj);

  const jarNeededMajor = (state.jarAnalysis?.recommendedEngine === 'local-java')
    ? state.jarAnalysis.recommendedJavaMajor
    : null;
  const compatForJar = (jarNeededMajor && state.relay.connected)
    ? findCompatibleInstalledJdk(lj, {
      minMajor: state.jarAnalysis?.requiredJavaMajor || 0,
      preferredMajor: jarNeededMajor,
    })
    : null;
  const selectedMajor = syncJdkVersionSelect(
    lj,
    preferMajor || (jarNeededMajor && !compatForJar ? jarNeededMajor : null),
  );

  if (!state.relay.connected) {
    badge.className = 'local-java-badge';
    badge.textContent = 'relay offline';
    versionsEl.hidden = true;
    const neededText = jarNeededMajor ? `OpenJDK ${jarNeededMajor}` : 'OpenJDK 17 / 21 / 25';
    note.innerHTML = `Start the local relay (<code>npm run relay</code> or <code>make start</code>) to auto-download and run ${esc(neededText)}.`;
    prog.hidden = true;
    verSel.disabled = true;
    dlBtn.disabled = true;
    dlBtn.hidden = false;
    dlBtn.className = 'cp-button primary sm';
    dlBtn.textContent = `Download Java ${selectedMajor}`;
    return;
  }

  const installed = lj?.installedVersions || [];
  const isBusy = state.downloadingJdk || state.wsJdkDownloading || Boolean(lj?.downloading);
  const dlVer = state.downloadingJdkVersion || lj?.downloadingVersion || selectedMajor;

  // Render installed / downloading / needed version chips
  const chips = [];
  for (const v of installed) {
    const src = v.localInstalled ? 'local' : (v.source || 'system');
    chips.push(`<span class="jdk-ver-chip is-installed" title="OpenJDK ${esc(v.version || v.major)} (${esc(v.source || src)})">JDK ${v.major} · ${esc(src)}</span>`);
  }
  if (isBusy && !installed.some((v) => v.major === dlVer)) {
    chips.push(`<span class="jdk-ver-chip is-downloading">JDK ${dlVer} · downloading…</span>`);
  } else if (jarNeededMajor && !compatForJar) {
    chips.push(`<span class="jdk-ver-chip is-needed">JDK ${jarNeededMajor} · needed</span>`);
  }
  versionsEl.innerHTML = chips.join('');
  versionsEl.hidden = chips.length === 0;

  if (isBusy) {
    badge.className = 'local-java-badge is-busy';
    badge.textContent = `downloading JDK ${dlVer}…`;
    const baseDetail = lj?.detail || `Downloading Adoptium Temurin OpenJDK ${dlVer} into .local-jdk/…`;
    note.textContent = state.downloadingJdkReason && !baseDetail.includes(state.downloadingJdkReason)
      ? `${state.downloadingJdkReason} (${baseDetail})`
      : baseDetail;
    prog.hidden = false;
    prog.value = typeof lj?.progress === 'number' ? lj.progress : 0.1;
    verSel.disabled = true;
    dlBtn.disabled = true;
    dlBtn.hidden = false;
    dlBtn.className = 'cp-button primary sm';
    dlBtn.textContent = `Downloading JDK ${dlVer}…`;
    return;
  }

  verSel.disabled = false;
  dlBtn.hidden = false;
  dlBtn.disabled = false;
  prog.hidden = true;

  const selectedInstalled = installed.some((v) => v.major === selectedMajor);
  if (selectedInstalled) {
    dlBtn.className = 'cp-button sm';
    dlBtn.textContent = `Reinstall Java ${selectedMajor}`;
  } else {
    dlBtn.className = 'cp-button primary sm';
    dlBtn.textContent = `Download Java ${selectedMajor}`;
  }

  if (installed.length > 0) {
    if (jarNeededMajor && !compatForJar) {
      badge.className = 'local-java-badge is-missing';
      badge.textContent = `needs JDK ${jarNeededMajor}`;
      note.textContent = `Installed: ${installed.map((v) => `OpenJDK ${v.version || v.major}`).join(', ')}. Loaded JAR requires OpenJDK ${jarNeededMajor}.`;
    } else {
      badge.className = 'local-java-badge is-ready';
      badge.textContent = installed.length === 1
        ? `JDK ${installed[0].version || installed[0].major}`
        : `${installed.length} JDKs ready`;
      const summaryList = installed.map((v) => `OpenJDK ${v.version || v.major} (${v.source || '.local-jdk'})`).join(', ');
      note.textContent = `${summaryList}${lj?.agentReady ? ' · agent ready' : ''}.`;
    }
    return;
  }

  badge.className = 'local-java-badge is-missing';
  badge.textContent = 'not installed';
  note.innerHTML = lj?.error
    ? esc(lj.error)
    : `No local JDK installed in <code>.local-jdk/</code> yet. Click <b>Download Java ${selectedMajor}</b> or run a JAR in Auto mode to install Adoptium Temurin OpenJDK ${selectedMajor}.`;
}

async function triggerLocalJavaDownload({ version = null, force = false, showOpPanel = false, reason = null } = {}) {
  const targetMajor = parseJavaMajor(version)
    || parseJavaMajor($('jdk-download-version')?.value)
    || state.jarAnalysis?.recommendedJavaMajor
    || state.localJava?.defaultMajor
    || DEFAULT_JAVA_MAJOR;

  if (state.downloadingJdk) return state.localJava;
  state.downloadingJdk = true;
  state.downloadingJdkVersion = targetMajor;
  state.downloadingJdkReason = reason || null;
  renderLocalJavaStatus({ preferMajor: targetMajor });

  const startText = reason || `Downloading project-local OpenJDK ${targetMajor} into .local-jdk/…`;
  if (showOpPanel) {
    $('operation-panel').hidden = false;
    $('operation-message').textContent = startText;
    $('operation-progress').value = 0.05;
  }
  setStatus('loading', startText);
  pushTrace({ at: Date.now(), message: startText });

  try {
    const finalStatus = await relayClient.downloadLocalJava({
      version: targetMajor,
      force,
      onProgress(st) {
        state.localJava = st;
        renderLocalJavaStatus({ preferMajor: targetMajor });
        if (showOpPanel) {
          const pct = typeof st.progress === 'number' ? Math.round(st.progress * 100) : null;
          const detail = st.detail || `Downloading OpenJDK ${targetMajor}…`;
          $('operation-message').textContent = reason
            ? `${reason}${pct !== null && pct > 0 ? ` (${pct}%)` : ''}`
            : detail;
          if (typeof st.progress === 'number') $('operation-progress').value = st.progress;
        }
      },
    });
    state.localJava = finalStatus;
    const installedEntry = (finalStatus?.installedVersions || []).find((v) => v.major === targetMajor);
    const label = installedEntry?.version || finalStatus?.version || String(targetMajor);
    const doneMsg = `Local OpenJDK ${label} installed and ready.`;
    setStatus('ok', doneMsg);
    pushTrace({ at: Date.now(), message: doneMsg });
    return finalStatus;
  } catch (err) {
    setStatus('error', `OpenJDK ${targetMajor} download failed: ${err?.message || err}`);
    throw err;
  } finally {
    state.downloadingJdk = false;
    state.downloadingJdkVersion = null;
    state.downloadingJdkReason = null;
    if (showOpPanel) $('operation-panel').hidden = true;
    renderLocalJavaStatus();
  }
}

// ---- Dual-Engine Resolution & JAR Load/Run ----

function resolveExecutionEngine() {
  const plan = planJarExecution({
    enginePreference: state.config.execution.engine || 'auto',
    jarAnalysis: state.jarAnalysis,
    relayConnected: state.relay.connected,
    localJava: state.localJava,
  });
  return plan.engine;
}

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

async function loadJarIntoWorkerForInspection(bytes, fileName) {
  const copy = bytes.slice();
  if (typeof workerClient.loadJarForInspection === 'function') {
    return workerClient.loadJarForInspection({ bytes: copy, fileName });
  }
  try {
    return await workerClient.call('loadJarForInspection', { bytes: copy, fileName }, [copy.buffer]);
  } catch {
    return null;
  }
}

async function startCurrentJar({ engineOverride = null } = {}) {
  if (!state.jarBytes) return;
  if (state.loading) {
    workerClient.terminate();
    relayClient.stopLocalJava();
  }

  state.loading = true;
  state.running = false;
  state.lastError = null;
  state.jarAnalysis = null;
  state.wsJdkDownloading = false;
  state.trace = [];
  state.logs = [];
  state.network = [];
  state.stubbedApis = [];
  state.discoveredClasses = [];
  const wasAttached = debuggerController.attached;
  debuggerController.onJarStopped();
  codeBrowser.reset();

  $('error-panel').hidden = true;
  $('operation-panel').hidden = false;
  $('operation-message').textContent = `Analyzing ${state.jarFileName}…`;
  $('operation-progress').value = 0.05;
  renderTrace();
  renderLogs();
  renderNetwork();

  try {
    // 1. Analyze JAR runtime requirements BEFORE picking an engine or Java version
    try {
      const rawAnalysis = analyzeJarForRuntime(state.jarBytes, state.jarFileName);
      state.jarAnalysis = normalizeJarAnalysis(rawAnalysis);
    } catch (analysisErr) {
      state.jarAnalysis = null;
      pushTrace({ at: Date.now(), message: `JAR analysis warning: ${analysisErr?.message || analysisErr}` });
    }

    if (state.jarAnalysis) {
      pushTrace({
        at: Date.now(),
        message: `JAR analysis: ${describeJarRequirements(state.jarAnalysis)} -> recommended=${state.jarAnalysis.recommendedEngine} (OpenJDK ${state.jarAnalysis.recommendedJavaMajor})`,
      });
      if (state.jarAnalysis.localJavaReasons?.length) {
        pushTrace({
          at: Date.now(),
          message: `JAR Local Java signals: ${state.jarAnalysis.localJavaReasons.join('; ')}`,
        });
      }
      renderLocalJavaStatus({
        preferMajor: state.jarAnalysis.recommendedEngine === 'local-java'
          ? state.jarAnalysis.recommendedJavaMajor
          : null,
      });
    }

    const effectiveEnginePref = engineOverride || state.config.execution.engine || 'auto';

    // Ensure relay & installed JDK status are fresh when Local Java may be selected
    if ((effectiveEnginePref === 'local-java' || (effectiveEnginePref === 'auto' && state.jarAnalysis?.recommendedEngine === 'local-java')) && !state.relay.connected) {
      await relayClient.probeNow({ manual: effectiveEnginePref === 'local-java' });
    }
    if (state.relay.connected && (!state.localJava || !Array.isArray(state.localJava.installedVersions))) {
      await relayClient.checkLocalJava();
    }

    const plan = planJarExecution({
      enginePreference: effectiveEnginePref,
      jarAnalysis: state.jarAnalysis,
      relayConnected: state.relay.connected,
      localJava: state.localJava,
    });
    pushTrace({ at: Date.now(), message: plan.reason });

    const cfg = buildWorkerConfig();

    const bootOnLocalJava = async ({ targetMajor, downloadReason }) => {
      if (!state.relay.connected) {
        await relayClient.probeNow({ manual: true });
      }
      if (!state.relay.connected) {
        throw new Error(buildOfflineLocalJavaGuidance({
          error: new Error(`Local Java engine requires the local relay at ${state.config.network.relayOrigin}.`),
          jarAnalysis: state.jarAnalysis,
          relayOrigin: state.config.network.relayOrigin,
        }));
      }

      await relayClient.checkLocalJava();
      const minMajor = state.jarAnalysis?.requiredJavaMajor || 0;
      const desiredMajor = parseJavaMajor(targetMajor)
        || state.jarAnalysis?.recommendedJavaMajor
        || state.localJava?.defaultMajor
        || DEFAULT_JAVA_MAJOR;

      let compatJdk = findCompatibleInstalledJdk(state.localJava, {
        minMajor,
        preferredMajor: desiredMajor,
      });

      if (!compatJdk) {
        const dlReason = downloadReason || buildDownloadReason(state.jarAnalysis, desiredMajor);
        await triggerLocalJavaDownload({
          version: desiredMajor,
          showOpPanel: true,
          reason: dlReason,
        });
        compatJdk = findCompatibleInstalledJdk(state.localJava, {
          minMajor,
          preferredMajor: desiredMajor,
        });
      }

      if (!compatJdk && !state.localJava?.available) {
        throw new Error(`Local OpenJDK ${desiredMajor} is still unavailable after download. Switch to Browser JS VM or check relay logs.`);
      }

      const runMajor = compatJdk?.major || desiredMajor;
      const runLabel = compatJdk?.version || String(runMajor);

      // Release Browser JS VM service bridge so Local Java tap proxy owns the port cleanly
      relayClient.setService(null);
      workerClient.terminate();

      setStatus('loading', `Starting ${state.jarFileName} on Local OpenJDK ${runLabel}…`);
      $('operation-panel').hidden = false;
      $('operation-message').textContent = `Starting ${state.jarFileName} on Local OpenJDK ${runLabel}…`;
      $('operation-progress').value = 0.2;

      const savedBps = debuggerController.storedFor(state.jarFileName);
      const wantDebug = savedBps.length > 0 || wasAttached;

      // Load JAR into Web Worker strictly for Code Browser decompilation/search/bytecode inspection
      const inspectPromise = loadJarIntoWorkerForInspection(state.jarBytes, state.jarFileName)
        .catch((err) => { pushTrace({ at: Date.now(), message: `Code inspection preload warning: ${err?.message || err}` }); return null; });

      const started = await relayClient.startLocalJavaJar({
        bytes: state.jarBytes,
        fileName: state.jarFileName,
        config: cfg,
        debugAttach: wantDebug,
        breakpoints: savedBps,
        javaMajor: runMajor,
        autoDownload: true,
        onJarAnalysis(relayAnalysis) {
          state.jarAnalysis = mergeJarAnalyses(state.jarAnalysis, relayAnalysis);
          renderLocalJavaStatus();
        },
      });

      const inspectSummary = await inspectPromise;
      if (started.jarAnalysis || inspectSummary?.jarAnalysis) {
        state.jarAnalysis = mergeJarAnalyses(
          mergeJarAnalyses(state.jarAnalysis, inspectSummary?.jarAnalysis),
          started.jarAnalysis,
        );
      }

      state.activeEngine = 'local-java';
      state.javaVersion = started.javaVersion || compatJdk?.version || state.localJava?.version || String(runMajor);
      state.javaMajor = parseJavaMajor(started.javaMajor || started.javaVersion) || runMajor;
      state.localServiceUrl = started.serviceUrl || `http://127.0.0.1:${started.port || 8080}`;
      state.jarSummary = started.jarSummary || inspectSummary?.jarSummary || {
        fileName: state.jarFileName,
        sizeBytes: state.jarBytes.length,
        totalClasses: state.jarAnalysis?.totalClasses || 0,
        appClassesCount: state.jarAnalysis?.appClassesCount || 0,
        isFatJar: Boolean(state.jarAnalysis?.isFatJar),
        mainClass: state.jarAnalysis?.mainClass || null,
      };
      state.appName = started.appName || state.jarFileName.replace(/\.jar$/i, '');
      state.port = started.port || 8080;
      state.profiles = started.profiles || [];
      state.properties = started.properties || {};
      state.routes = started.routes || [];
      state.beans = started.beans || [];
      state.memory = started.memory || null;
      if (started.mockStats) updateClassMockHits(started.mockStats);

      await debuggerController.onJarStarted(state.jarFileName, {
        engine: 'local-java',
        alreadyAttached: wantDebug,
      });

      // Refresh local JDK status in case relay downloaded/built anything during start
      relayClient.checkLocalJava().catch(() => {});
      return started;
    };

    const bootOnBrowserJs = async () => {
      relayClient.stopLocalJava();
      setStatus('loading', `Starting ${state.jarFileName} in Browser Web Worker…`);
      $('operation-panel').hidden = false;
      $('operation-message').textContent = `Starting ${state.jarFileName} in Browser Web Worker…`;
      $('operation-progress').value = 0.15;

      const copy = state.jarBytes.slice();
      const started = await workerClient.call('loadAndRun', {
        bytes: copy,
        fileName: state.jarFileName,
        config: cfg,
      }, [copy.buffer]);

      if (started.jarAnalysis) {
        state.jarAnalysis = mergeJarAnalyses(state.jarAnalysis, started.jarAnalysis);
      }

      state.activeEngine = 'browser-js';
      state.javaVersion = null;
      state.javaMajor = null;
      state.localServiceUrl = null;
      state.jarSummary = started.jarSummary;
      state.appName = started.appName;
      state.port = started.port;
      state.profiles = started.profiles || [];
      state.properties = started.properties || {};
      state.routes = started.routes || [];
      state.beans = started.beans || [];
      state.memory = started.memory;
      state.stubbedApis = started.stubbedApis || [];
      if (started.classMocks) updateClassMockHits(started.classMocks);

      await debuggerController.onJarStarted(state.jarFileName, {
        engine: 'browser-js',
        alreadyAttached: false,
      });

      // Notify local relay to bind the real HTTP port on the machine for Browser JS VM
      relayClient.setService({
        appName: state.appName,
        port: state.port,
        routes: state.routes,
      });
      return started;
    };

    let res;
    if (plan.engine === 'local-java') {
      res = await bootOnLocalJava({
        targetMajor: plan.targetJavaMajor,
        downloadReason: plan.downloadReason,
      });
    } else if (plan.exceedsBrowserVmJava && !state.relay.connected) {
      const reqVer = state.jarAnalysis?.requiredJavaMajor || plan.targetJavaMajor;
      const err = new Error(
        `JAR requires Java ${reqVer} bytecode (classfile major ${state.jarAnalysis?.maxClassMajor || '?'}) `
        + `which exceeds Browser JS VM's Java 21 limit.`
      );
      err.name = 'UnsupportedClassVersionError';
      throw err;
    } else {
      try {
        res = await bootOnBrowserJs();
      } catch (vmErr) {
        const recoverable = isRecoverableBrowserVmError(vmErr);
        const canAutoRecover = effectiveEnginePref === 'auto'
          && recoverable
          && state.relay.connected
          && (!state.jarAnalysis || state.jarAnalysis.canRunOnLocalJava);

        if (canAutoRecover) {
          const targetMajor = state.jarAnalysis?.recommendedJavaMajor || DEFAULT_JAVA_MAJOR;
          const recoveryReason = buildDownloadReason(
            state.jarAnalysis,
            targetMajor,
            `Browser JS VM hit missing JDK API (${vmErr?.message || 'unimplemented API'})`,
          );
          pushTrace({
            at: Date.now(),
            message: `Auto recovery: Browser JS VM failed (${vmErr?.message || vmErr}) — downloading/using Local OpenJDK ${targetMajor} instead.`,
          });
          setStatus('loading', `Browser JS VM hit an unimplemented JDK API — switching to Local OpenJDK ${targetMajor}…`);
          res = await bootOnLocalJava({
            targetMajor,
            downloadReason: recoveryReason,
          });
        } else {
          throw vmErr;
        }
      }
    }

    state.loading = false;
    state.running = true;

    $('operation-panel').hidden = true;
    $('empty-preview').hidden = true;
    $('workbench').hidden = false;
    $('btn-restart').disabled = false;
    $('btn-stop').disabled = false;
    $('svc-restart').disabled = false;

    $('preview-name').textContent = `${state.appName} (${state.jarFileName})`;
    $('runtime-badge').className = 'runtime-badge running';
    $('runtime-badge').innerHTML = `<span></span> Running · :${state.port}`;

    renderEngineLabel();
    const bootLabel = res.bootMs !== undefined ? ` (booted in ${res.bootMs}ms)` : '';
    const engineSummary = state.activeEngine === 'local-java'
      ? `Local OpenJDK ${state.javaVersion || state.javaMajor || DEFAULT_JAVA_MAJOR} at ${state.localServiceUrl}`
      : `Browser Web Worker on virtual port :${state.port}`;
    setStatus('ok', `${state.appName} running on ${engineSummary}${bootLabel}`);

    renderMemory();
    renderEndpoints();
    renderBeans();
    renderControlsSummary();
    renderRelayStatus();
    renderLocalJavaStatus();

    const totalClasses = state.jarSummary?.appClassesCount ?? state.jarSummary?.totalClasses;
    $('dock-count-code').textContent = totalClasses ? String(totalClasses) : 'ready';

    await codeBrowser.attach({ fileName: state.jarFileName });
    populateBeanClassDatalist();

    const firstGet = state.routes.find((r) => r.httpMethod === 'GET' && !r.uri.includes('{')) || state.routes[0];
    if (firstGet) selectEndpoint(firstGet, false);
  } catch (err) {
    state.loading = false;
    state.running = false;
    state.activeEngine = null;
    state.wsJdkDownloading = false;
    $('operation-panel').hidden = true;
    relayClient.setService(null);
    relayClient.stopLocalJava();
    debuggerController.onJarStopped();
    renderEngineLabel();
    renderLocalJavaStatus();
    showError(err);
  }
}

function stopService() {
  workerClient.terminate();
  relayClient.stopLocalJava();
  relayClient.setService(null);
  debuggerController.onJarStopped();
  codeBrowser.reset();
  state.running = false;
  state.loading = false;
  state.activeEngine = null;
  state.localServiceUrl = null;
  state.javaVersion = null;
  state.javaMajor = null;
  $('workbench').hidden = true;
  $('empty-preview').hidden = false;
  $('btn-stop').disabled = true;
  $('runtime-badge').className = 'runtime-badge';
  $('runtime-badge').innerHTML = '<span></span> Inactive';
  $('preview-name').textContent = 'Micronaut Service Workbench';
  $('dock-count-code').textContent = '—';
  renderEngineLabel();
  setStatus('idle', 'Service stopped');
  renderRelayStatus();
}

function renderEngineLabel() {
  const el = $('execution-engine');
  if (state.activeEngine === 'local-java') {
    el.textContent = `Local OpenJDK ${state.javaVersion || state.javaMajor || DEFAULT_JAVA_MAJOR} · JDWP`;
    el.classList.add('is-local-java');
  } else {
    el.textContent = 'JVM Bytecode VM · Web Worker';
    el.classList.remove('is-local-java');
  }
}

function buildWorkerConfig() {
  return {
    ...state.config,
    relayConnectedOrigin: state.relay.connected ? state.relay.relayOrigin : null,
  };
}

function pushConfigToWorker() {
  if (!state.running) return;
  if (state.activeEngine === 'local-java') {
    relayClient.updateLocalJavaMocks(
      state.config.debugging.classMocks || [],
      state.config.debugging.methodOverrides || []
    );
    relayClient.updateLocalJavaNetwork(state.config.network || {});
    return;
  }
  if (typeof workerClient.updateClassMocks === 'function') {
    workerClient.updateClassMocks(state.config.debugging.classMocks || []).catch(() => {});
  }
  if (typeof workerClient.updateMethodOverrides === 'function') {
    workerClient.updateMethodOverrides(state.config.debugging.methodOverrides || []).catch(() => {});
  }
  workerClient.call('updateConfig', buildWorkerConfig()).catch(() => {});
}

// ---- Autocomplete Datalist for Class Mocks ----

async function populateBeanClassDatalist() {
  const names = new Set();
  for (const b of state.beans || []) {
    if (b.className) names.add(b.className);
    for (const iface of b.interfaces || []) names.add(toDotted(iface));
  }
  try {
    let classes = [];
    if (typeof workerClient.codeService === 'function') {
      const search = await workerClient.codeService('search', { query: '', kinds: ['class'], limit: 300, includeLibraries: false });
      classes = (search?.results || []).map((r) => r.name || toDotted(r.descriptor));
      if (!classes.length) {
        const walkPkg = async (pkg, depth = 0) => {
          if (depth > 8 || classes.length >= 300) return;
          const node = await workerClient.codeService('class-tree', { package: pkg, includeLibraries: false });
          for (const c of node?.classes || []) classes.push(c.className || toDotted(c.descriptor || c.name));
          for (const p of node?.packages || []) await walkPkg(p.path, depth + 1);
        };
        await walkPkg('');
      }
    }
    if (!classes.length && typeof workerClient.call === 'function') {
      const listed = await workerClient.call('listCode', { includeLibraries: false });
      classes = (listed?.classes || []).map((c) => c.replaceAll('/', '.'));
    }
    state.discoveredClasses = classes;
    for (const c of classes) if (c) names.add(c);
  } catch { /* optional */ }

  const dl = $('bean-classes-datalist');
  dl.innerHTML = [...names].sort().map((n) => `<option value="${esc(n)}"></option>`).join('');
}

// ---- HTTP Tester ----

function samplePathForRoute(route) {
  let uri = route.uri || '/';
  const params = Array.isArray(route.params) ? route.params : [];
  uri = uri.replace(/\{\+?([^:}]+)(?::[^}]+)?\}/g, (_m, name) => {
    const p = params.find((x) => x.name === name);
    if (name === 'op') return 'add';
    if (name === 'limit') return '50';
    if (name === 'name') return 'Micronaut';
    if (p && (p.type === 'J' || p.type === 'I' || p.type === 'Ljava/lang/Long;' || p.type === 'Ljava/lang/Integer;')) return '1';
    return '1';
  });
  const reqQueries = params.filter((p) => p.source === 'query' && !String(p.type || '').startsWith('Ljava/util/Optional;') && p.defaultValue === null);
  if (reqQueries.length) {
    const qs = reqQueries.map((q) => `${encodeURIComponent(q.name)}=${q.name === 'a' ? '10' : q.name === 'b' ? '3' : 'test'}`).join('&');
    uri += `?${qs}`;
  }
  return uri;
}

function sampleBodyForRoute(route) {
  const params = Array.isArray(route.params) ? route.params : [];
  const bodyParam = params.find((p) => p.source === 'body');
  if (!bodyParam) return '';
  if (String(bodyParam.type || '').includes('CreateTaskRequest')) {
    return JSON.stringify({ title: 'Run real Micronaut JAR from browser', priority: 'high' }, null, 2);
  }
  if (String(bodyParam.type || '').includes('UpdateTaskRequest')) {
    return JSON.stringify({ title: 'Updated task title', done: true, priority: 'medium' }, null, 2);
  }
  if (String(bodyParam.type || '').includes('StatsInput')) {
    return JSON.stringify({ values: [10, 20, 30, 42.5] }, null, 2);
  }
  return JSON.stringify({}, null, 2);
}

function selectEndpoint(route, autoFocus = true) {
  $('tester-method').value = route.httpMethod || 'GET';
  $('tester-path').value = samplePathForRoute(route);
  $('tester-body').value = sampleBodyForRoute(route);
  $('tester-route-label').textContent = route.controller ? `${route.controller}.${route.methodName || ''}()` : route.uri;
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
    let res;
    if (state.activeEngine === 'local-java') {
      res = await relayClient.sendLocalJavaRequest({ method, path, query, headers, bodyText });
    } else {
      res = await workerClient.call('handleRequest', { method, path, query, headers, bodyText, source: 'ui' });
    }
    state.lastResponse = res;
    if (res.memory) { state.memory = res.memory; renderMemory(); }
    if (res.stubbedApis) state.stubbedApis = res.stubbedApis;
    if (res.methodOverrides) updateOverrideHits(res.methodOverrides);
    if (res.classMocks) updateClassMockHits(res.classMocks);
    renderTesterResponse();
  } catch (err) {
    if (err?.code === 'debugger-paused') {
      setStatus('idle', 'Execution is paused in the debugger — resume (F8) to continue.');
      return;
    }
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
    const ct = r.contentType || r.headers?.['content-type'] || r.headers?.['Content-Type'] || '';
    if (txt && ct.includes('json')) {
      try { txt = JSON.stringify(JSON.parse(txt), null, 2); } catch { /* keep raw */ }
    }
    $('res-output').textContent = txt || '(empty body)';
  }
}

// ---- Rendering Helpers ----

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
  if (typeof m.usedHeapBytes === 'number' && typeof m.maxHeapBytes === 'number') {
    el.textContent = `JVM Heap: ${formatBytes(m.usedHeapBytes)} / ${formatBytes(m.maxHeapBytes)}${m.loadedClasses ? ` · ${m.loadedClasses} classes` : ''}`;
  } else if (typeof m.heapObjects === 'number') {
    el.textContent = `Heap: ${m.heapObjects.toLocaleString()} / ${(m.maxHeapObjects || 0).toLocaleString()} objs (~${formatBytes(m.estimatedHeapBytes || 0)}) · ${m.loadedClasses || 0} classes`;
  } else {
    el.hidden = true;
  }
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
    const shortCtrl = r.controller ? r.controller.split('.').pop() : '';
    btn.innerHTML = `<span class="method-pill m-${esc(r.httpMethod)}">${esc(r.httpMethod)}</span><div style="min-width:0;flex:1"><div class="ep-uri">${esc(r.uri)}</div><span class="ep-meta">${esc(shortCtrl)}${r.methodName ? `.${esc(r.methodName)}()` : ''}</span></div>`;
    btn.addEventListener('click', () => selectEndpoint(r));
    list.appendChild(btn);
  }
}

function renderBeans() {
  $('dock-count-beans').textContent = String(state.beans.length);
  const tbody = $('beans-rows');
  tbody.innerHTML = '';
  if (!state.beans.length) {
    tbody.innerHTML = '<tr><td colspan="3" class="cp-note">No beans discovered.</td></tr>';
  } else {
    for (const b of state.beans) {
      const tr = document.createElement('tr');
      const anns = Array.isArray(b.annotations) ? b.annotations.join(' ') : '';
      const existingIdx = state.config.debugging.classMocks.findIndex((cm) => cm.className === b.className);
      const mockLabel = existingIdx >= 0 ? 'Edit mock' : 'Mock bean';
      tr.innerHTML = `<td>${esc(b.className)}</td><td>${esc(anns)}</td><td style="white-space:nowrap"><button type="button" class="cp-button sm" data-act="mock-bean">${mockLabel}</button> <button type="button" class="cp-button sm" data-act="view-code">Code</button></td>`;
      tr.querySelector('[data-act="mock-bean"]').addEventListener('click', () => {
        const idx = state.config.debugging.classMocks.findIndex((cm) => cm.className === b.className);
        if (idx >= 0) openClassMockModal(idx);
        else openClassMockModal(-1, { className: b.className });
      });
      tr.querySelector('[data-act="view-code"]').addEventListener('click', () => {
        openDock('code', true);
        codeBrowserApi.open(b.className).catch(() => {});
      });
      tbody.appendChild(tr);
    }
  }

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

  if (state.running && state.activeEngine === 'local-java') {
    const svcUrl = state.localServiceUrl || `http://127.0.0.1:${state.port}`;
    const firstGet = state.routes.find((rt) => rt.httpMethod === 'GET' && !rt.uri.includes('{'));
    const samplePath = firstGet ? firstGet.uri : '/health';
    const fullUrl = `${svcUrl}${samplePath}`;
    const verLabel = state.javaVersion || state.javaMajor || DEFAULT_JAVA_MAJOR;
    sum.textContent = `JDK ${state.javaMajor || DEFAULT_JAVA_MAJOR} :${state.port}`;
    note.innerHTML = `Connected to <code>${esc(r.relayOrigin)}</code> (v${esc(r.version)}). Local OpenJDK ${esc(verLabel)} running at <code>${esc(svcUrl)}</code>.`;
    chip.hidden = false;
    chip.textContent = `Local Java ${state.javaMajor || DEFAULT_JAVA_MAJOR} · ${svcUrl.replace(/^http:\/\//, '')}`;
    chip.href = fullUrl;
    banner.classList.add('is-exposed');
    $('exposure-title').textContent = `Local OpenJDK ${verLabel} running at ${svcUrl}`;
    $('exposure-detail').innerHTML = `<code>curl -i ${esc(fullUrl)}</code> · real Micronaut JVM process with JDWP debugger &amp; DI class mocking agent.`;
    openBtn.hidden = false;
    openBtn.href = fullUrl;
    return;
  }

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
    $('exposure-detail').innerHTML = `<code>curl -i ${esc(fullUrl)}</code> · calls hit the Micronaut JAR running in this browser Web Worker.`;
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
    note.innerHTML = `Relay not found at <code>${esc(r.relayOrigin)}</code>. Run <code>npm run relay</code> (or <code>make start</code>) to expose services on <code>127.0.0.1</code> and enable auto-downloaded Local OpenJDK runners.`;
    chip.hidden = true;
    banner.classList.remove('is-exposed');
    $('exposure-title').textContent = `Running inside Web Worker (virtual port :${state.port})`;
    $('exposure-detail').innerHTML = '<span>Start <code>npm run relay</code> to expose <code>http://127.0.0.1:' + state.port + '</code> directly on your machine or run on Local Java.</span>';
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
    `<div class="log-row"><span>${new Date(l.at || Date.now()).toISOString().slice(11, 23)}</span><span class="lvl lvl-${esc(l.level || 'I')}">${esc(l.level || 'I')}</span><span class="logger" title="${esc(l.logger || '')}">${esc(l.logger || '')}</span><span>${esc(l.message || '')}</span></div>`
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
      ? `<button type="button" class="cp-button sm" data-act="mock">Mock</button> <button type="button" class="cp-button sm" data-act="block">Block</button>`
      : `<button type="button" class="cp-button sm" data-act="replay">Load</button>`;
    tr.innerHTML = `<td>${new Date(e.at || Date.now()).toISOString().slice(11, 19)}</td><td>${dirTag}</td><td>${esc(e.method)}</td><td title="${esc(e.url || '')}">${esc(e.direction === 'inbound' ? (e.path || e.url) : (e.url || e.path))}</td><td>${e.status || '—'}</td><td>${esc(e.outcome || '')}</td><td>${e.durationMs ?? '-'}</td><td>${actions}</td>`;
    tr.querySelector('[data-act="mock"]')?.addEventListener('click', () => openRuleModal('mock', { method: e.method, url: e.url, status: 200, body: '{"mocked":true}' }));
    tr.querySelector('[data-act="block"]')?.addEventListener('click', () => {
      state.config.network.blocked.push({ kind: 'endpoint', method: e.method, url: e.url, enabled: true, hits: 0 });
      onConfigMutated();
    });
    tr.querySelector('[data-act="replay"]')?.addEventListener('click', () => {
      $('tester-method').value = e.method;
      $('tester-path').value = e.path || '/';
      $('tester-body').value = e.requestBody || '';
    });
    tbody.appendChild(tr);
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

  $('exec-engine').value = c.execution.engine || 'auto';
  $('exec-tolerant').value = c.execution.tolerantMode;
  $('exec-budget').value = c.execution.maxInstructions;
  $('exec-heap').value = c.execution.maxHeapObjects;

  renderRuleLists();
  renderControlsSummary();
  renderLocalJavaStatus();
}

function renderControlsSummary() {
  const c = state.config;
  const portLabel = c.service.portOverride ? `:${c.service.portOverride}` : (state.running ? `:${state.port}` : 'port auto');
  $('cp-sum-service').textContent = portLabel;
  const activeNet = c.network.mocks.filter((x) => x.enabled !== false).length
    + c.network.blocked.filter((x) => x.enabled !== false).length
    + c.network.redirects.filter((x) => x.enabled !== false).length;
  $('cp-sum-network').textContent = c.network.connectivity === 'offline' ? 'offline' : (activeNet ? `${activeNet} rules` : 'online');

  const engShort = c.execution.engine === 'local-java' ? 'local-java'
    : c.execution.engine === 'browser-js' ? 'browser-js'
    : 'auto';
  $('cp-sum-exec').textContent = c.execution.tolerantMode === 'off' ? engShort : `${engShort} · ${c.execution.tolerantMode}`;

  const cmCount = c.debugging.classMocks.filter((x) => x.enabled !== false).length;
  const ovCount = c.debugging.methodOverrides.filter((x) => x.enabled !== false).length;
  const totalMods = cmCount + ovCount;
  $('cp-sum-debug').textContent = totalMods ? `${cmCount} mocks · ${ovCount} ov` : '0 active';
  $('controls-summary').textContent = `${portLabel} · ${engShort}`;

  const modChip = $('app-modified-chip');
  modChip.hidden = totalMods === 0;
  modChip.textContent = `App modified · ${totalMods}`;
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

  // Class Mocks (DI injection) list with mode pill, method summary, hits, Edit & Delete
  const cmList = state.config.debugging.classMocks;
  const activeCm = cmList.filter((x) => x.enabled !== false).length;
  $('cm-summary').textContent = `${activeCm} active`;
  const ul = $('cm-list');
  ul.innerHTML = '';
  cmList.forEach((cm, idx) => {
    const mode = ['stub', 'spy', 'source'].includes(cm.mode) ? cm.mode : 'stub';
    const shortName = String(cm.className || '').split('.').pop() || cm.className;
    const summary = mode === 'source'
      ? 'custom Java source'
      : `${(cm.methods || []).length} method rule${(cm.methods || []).length === 1 ? '' : 's'}`;
    const li = document.createElement('li');
    li.className = 'rule-item';
    li.innerHTML = `<input type="checkbox" ${cm.enabled !== false ? 'checked' : ''} aria-label="Toggle class mock"><span class="mode-pill mode-${mode}">${mode}</span><div class="rule-item-main" title="${esc(cm.className)} (${mode})">${esc(shortName)}<span class="rule-item-sub">${esc(summary)}</span></div><span class="rule-item-hits" title="Hits">${cm.hits || 0}</span><button type="button" data-act="edit" title="Edit class mock">Edit</button><button type="button" data-act="del" aria-label="Remove">×</button>`;
    li.querySelector('input').addEventListener('change', (ev) => {
      cm.enabled = ev.target.checked;
      onConfigMutated();
    });
    li.querySelector('[data-act="edit"]').addEventListener('click', () => openClassMockModal(idx));
    li.querySelector('[data-act="del"]').addEventListener('click', () => {
      cmList.splice(idx, 1);
      onConfigMutated();
      renderBeans();
    });
    ul.appendChild(li);
  });
}

function onConfigMutated() {
  saveConfig();
  renderRuleLists();
  renderControlsSummary();
  renderLocalJavaStatus();
  pushConfigToWorker();
  relayClient.configure({
    relayOrigin: state.config.network.relayOrigin,
    autoExpose: state.config.network.autoExposeOnMachine,
  });
}

// ---- Class Mock (DI Injection) Modal ----

function defaultJavaMockTemplate(fqcn) {
  const clean = String(fqcn || 'com.example.MyService').trim();
  const dot = clean.lastIndexOf('.');
  const pkg = dot > 0 ? clean.slice(0, dot) : '';
  const cls = dot > 0 ? clean.slice(dot + 1) : clean;
  const mockCls = `${cls}LabMock`;
  return `${pkg ? `package ${pkg};\n\n` : ''}// Compiled in-process via Local OpenJDK and injected in place of ${clean}\npublic class ${mockCls} extends ${cls} {\n    // Override methods here or implement the target interface\n}\n`;
}

function openClassMockModal(editIndex = -1, preset = {}) {
  const modal = $('rule-modal');
  const card = $('rule-modal-card');
  const form = $('rule-modal-form');
  card.classList.add('is-wide');

  const existing = editIndex >= 0 ? state.config.debugging.classMocks[editIndex] : null;
  const initClassName = existing?.className ?? preset.className ?? '';
  const initMode = existing?.mode ?? preset.mode ?? 'stub';
  const initMethods = Array.isArray(existing?.methods) && existing.methods.length
    ? existing.methods.map((m) => ({ ...m }))
    : [{ name: '*', descriptor: '', returnJson: '{}', throwClass: '', throwMessage: '' }];
  const initSource = existing?.javaSource ?? preset.javaSource ?? '';

  $('rule-modal-title').textContent = existing ? 'Edit class mock (DI injection)' : 'Add class mock (DI injection)';

  form.innerHTML = `<div class="modal-grid">
    <div class="modal-field modal-wide">
      <label for="cm-class-name">Target class or interface FQCN</label>
      <input id="cm-class-name" name="className" list="bean-classes-datalist" required spellcheck="false" placeholder="pkg.service.MyBean" value="${esc(initClassName)}">
    </div>
    <div class="modal-field modal-wide">
      <label for="cm-mode">Mock mode</label>
      <select id="cm-mode" name="mode">
        <option value="stub">Stub — replace bean (skips real constructor &amp; broken dependencies)</option>
        <option value="spy">Spy — wrap real bean (intercept configured methods, delegate the rest)</option>
        <option value="source">Custom Java Source — compile &amp; inject via Local Java (OpenJDK)</option>
      </select>
    </div>
    <div id="cm-methods-section" class="modal-field modal-wide">
      <div class="cm-methods-box">
        <div class="cm-methods-head">
          <span>Method stubs</span>
          <button id="cm-add-method-row" type="button" class="cp-button sm">+ Add method rule</button>
        </div>
        <div id="cm-method-rows" style="display:flex;flex-direction:column;gap:6px"></div>
        <p class="cp-note" style="margin:0">Use method name or <code>*</code> for fallback. Return JSON is deserialized into the method's Java return type (primitives, Strings, Lists, Maps, records/POJOs).</p>
      </div>
    </div>
    <div id="cm-source-section" class="modal-field modal-wide" hidden>
      <label for="cm-java-source">Java source code (compiled in-process on Local Java)</label>
      <textarea id="cm-java-source" name="javaSource" rows="10" spellcheck="false"></textarea>
      <p class="cp-note">Note: Custom Java Source compilation requires the Local Java (OpenJDK) engine. In Browser JS VM mode it reports an explicit requirement rather than faking execution.</p>
    </div>
  </div>
  <div class="modal-actions">
    <button type="button" class="cp-button" data-cancel>Cancel</button>
    <button type="submit" class="cp-button primary">${existing ? 'Save changes' : 'Save class mock'}</button>
  </div>`;

  const modeEl = form.querySelector('#cm-mode');
  const classEl = form.querySelector('#cm-class-name');
  const methodsSec = form.querySelector('#cm-methods-section');
  const sourceSec = form.querySelector('#cm-source-section');
  const sourceArea = form.querySelector('#cm-java-source');
  const rowsHost = form.querySelector('#cm-method-rows');

  modeEl.value = initMode;
  sourceArea.value = initSource;

  const syncModeVisibility = () => {
    const isSource = modeEl.value === 'source';
    methodsSec.hidden = isSource;
    sourceSec.hidden = !isSource;
    if (isSource && !sourceArea.value.trim()) {
      sourceArea.value = defaultJavaMockTemplate(classEl.value);
    }
  };
  modeEl.addEventListener('change', syncModeVisibility);
  syncModeVisibility();

  function addMethodRow(m = {}) {
    const isThrow = Boolean(m.throwClass);
    const row = document.createElement('div');
    row.className = 'cm-method-row';
    row.innerHTML = `
      <input type="text" data-f="name" placeholder="methodName or *" value="${esc(m.name || '')}" spellcheck="false" required>
      <input type="text" data-f="descriptor" placeholder="descriptor (optional)" value="${esc(m.descriptor || '')}" spellcheck="false">
      <div style="display:flex;gap:4px">
        <select data-f="action" aria-label="Rule action" style="flex:1">
          <option value="return">Return JSON</option>
          <option value="throw">Throw</option>
        </select>
        <button type="button" class="cp-button sm cm-method-del" title="Remove method rule">×</button>
      </div>
      <div class="cm-method-row-val ${isThrow ? '' : 'is-single'}">
        <input type="text" data-f="returnJson" placeholder='Return JSON value (e.g. "ok", 42, true, {"id":1})' value="${esc(m.returnJson ?? '')}" spellcheck="false" ${isThrow ? 'hidden' : ''}>
        <input type="text" data-f="throwClass" placeholder="Exception class (e.g. java.lang.IllegalStateException)" value="${esc(m.throwClass || '')}" spellcheck="false" ${isThrow ? '' : 'hidden'}>
        <input type="text" data-f="throwMessage" placeholder="Exception message (optional)" value="${esc(m.throwMessage || '')}" spellcheck="false" ${isThrow ? '' : 'hidden'}>
      </div>`;

    const actionSel = row.querySelector('[data-f="action"]');
    const valWrap = row.querySelector('.cm-method-row-val');
    const retIn = row.querySelector('[data-f="returnJson"]');
    const thrCls = row.querySelector('[data-f="throwClass"]');
    const thrMsg = row.querySelector('[data-f="throwMessage"]');
    actionSel.value = isThrow ? 'throw' : 'return';

    actionSel.addEventListener('change', () => {
      const thr = actionSel.value === 'throw';
      retIn.hidden = thr;
      thrCls.hidden = !thr;
      thrMsg.hidden = !thr;
      valWrap.classList.toggle('is-single', !thr);
    });
    row.querySelector('.cm-method-del').addEventListener('click', () => {
      if (rowsHost.children.length > 1) row.remove();
    });
    rowsHost.appendChild(row);
  }

  for (const m of initMethods) addMethodRow(m);
  form.querySelector('#cm-add-method-row').addEventListener('click', () => addMethodRow({ name: '', returnJson: 'null' }));
  form.querySelector('[data-cancel]').addEventListener('click', () => { modal.hidden = true; card.classList.remove('is-wide'); });

  form.onsubmit = (ev) => {
    ev.preventDefault();
    const className = classEl.value.trim();
    if (!className) return;
    const mode = modeEl.value;
    const methods = [];
    if (mode !== 'source') {
      for (const row of rowsHost.querySelectorAll('.cm-method-row')) {
        const name = row.querySelector('[data-f="name"]').value.trim();
        if (!name) continue;
        const descriptor = row.querySelector('[data-f="descriptor"]').value.trim();
        const action = row.querySelector('[data-f="action"]').value;
        const entry = { name };
        if (descriptor) entry.descriptor = descriptor;
        if (action === 'throw') {
          entry.throwClass = row.querySelector('[data-f="throwClass"]').value.trim() || 'java.lang.RuntimeException';
          const msg = row.querySelector('[data-f="throwMessage"]').value.trim();
          if (msg) entry.throwMessage = msg;
        } else {
          entry.returnJson = row.querySelector('[data-f="returnJson"]').value.trim();
        }
        methods.push(entry);
      }
    }
    const mockObj = {
      id: existing?.id || `cm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      enabled: existing ? existing.enabled !== false : true,
      className,
      mode,
      methods,
      ...(mode === 'source' ? { javaSource: sourceArea.value } : {}),
      hits: existing?.hits || 0,
    };
    if (editIndex >= 0) state.config.debugging.classMocks[editIndex] = mockObj;
    else state.config.debugging.classMocks.push(mockObj);

    modal.hidden = true;
    card.classList.remove('is-wide');
    onConfigMutated();
    renderBeans();
  };
  modal.hidden = false;
  classEl.focus();
}

// ---- Standard Rule Modal (Endpoint Mock, Block, Redirect, Method Override) ----

function openRuleModal(kind, preset = {}) {
  const modal = $('rule-modal');
  const card = $('rule-modal-card');
  const form = $('rule-modal-form');
  card.classList.remove('is-wide');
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
      <div class="modal-field modal-wide"><label>Target (<code>package.Class#method</code>)</label><input name="target" required placeholder="pkg.service.MyService#getGreeting"></div>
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
    engine: state.activeEngine || resolveExecutionEngine(),
    javaVersion: state.javaVersion || state.localJava?.version || null,
    jarSummary: state.jarSummary,
    jarAnalysis: state.jarAnalysis,
    status: state.running ? 'running' : state.lastError ? 'error' : 'inactive',
    appName: state.appName,
    port: state.port,
    profiles: state.profiles,
    tolerantMode: state.config.execution.tolerantMode,
    memory: state.memory,
    beans: state.beans,
    routes: state.routes,
    stubbedApis: state.stubbedApis,
    classMocks: state.config.debugging.classMocks,
    methodOverrides: state.config.debugging.methodOverrides,
    debuggerState: debuggerController.state(),
    networkStats: netStats,
    relayState: state.relay,
    localJava: state.localJava,
    lastError: state.lastError,
    recentTrace: state.trace,
    recentLogs: state.logs,
  };
}

function showError(err) {
  state.lastError = err;
  setStatus('error', err?.message || 'Execution error');

  const retryBtn = $('error-retry-local-java');
  const copyRelayBtn = $('error-copy-relay');
  retryBtn.hidden = true;
  copyRelayBtn.hidden = true;

  const recoverable = isRecoverableBrowserVmError(err);
  const analysis = state.jarAnalysis;
  const canRunLocally = !analysis || analysis.canRunOnLocalJava;
  const needsLocalJava = Boolean(
    (analysis?.recommendedEngine === 'local-java' && canRunLocally)
    || (recoverable && canRunLocally),
  );
  const recMajor = analysis?.recommendedJavaMajor || DEFAULT_JAVA_MAJOR;

  let title = err?.name === 'UnsatisfiedApiError'
    ? 'Unimplemented API encountered'
    : err?.name === 'UnsupportedClassVersionError'
      ? `Java ${analysis?.requiredJavaMajor || recMajor} runner required`
      : 'Execution failed';
  let message = err?.message || String(err);

  if (needsLocalJava && !state.relay.connected) {
    if (!message.includes('npm run relay') && !message.includes('make start')) {
      message = buildOfflineLocalJavaGuidance({
        error: err,
        jarAnalysis: analysis,
        relayOrigin: state.config.network.relayOrigin,
      });
    }
    copyRelayBtn.hidden = false;
  } else if (needsLocalJava && state.relay.connected && state.activeEngine !== 'local-java' && state.jarBytes) {
    const compat = findCompatibleInstalledJdk(state.localJava, {
      minMajor: analysis?.requiredJavaMajor || 0,
      preferredMajor: recMajor,
    });
    retryBtn.hidden = false;
    retryBtn.textContent = compat
      ? `Run on Local Java (OpenJDK ${compat.major})`
      : `Download OpenJDK ${recMajor} & Run on Local Java`;
    message = `${message}\n\nLocal relay is connected — click "${retryBtn.textContent}" to run this JAR on a full OpenJDK ${compat?.major || recMajor} runtime.`;
  }

  $('error-title').textContent = title;
  $('error-message').textContent = message;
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
  code: 'Code Browser & Debugger (Java · Bytecode · Info)',
  examples: 'Examples (Real Micronaut 4 JARs)',
};

function openDock(pane, forceOpen = false) {
  if (!forceOpen && state.activeDock === pane) {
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
  if (pane === 'code') {
    $('dock-paused-badge').hidden = true;
    codeBrowser.onShown();
    debuggerUi.onShown();
  } else if (state.pausedInfo) {
    $('dock-paused-badge').hidden = false;
  }
}

function closeDock() {
  state.activeDock = null;
  $('tool-dock-panel').hidden = true;
  for (const btn of document.querySelectorAll('.dock-btn')) btn.classList.remove('is-active');
  if (state.pausedInfo) $('dock-paused-badge').hidden = false;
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

// Stage & Paused controls
$('btn-restart').addEventListener('click', () => startCurrentJar());
$('svc-restart').addEventListener('click', () => startCurrentJar());
$('btn-stop').addEventListener('click', () => stopService());
$('cancel-operation').addEventListener('click', () => {
  workerClient.call('cancel').catch(() => {});
  workerClient.terminate();
  relayClient.stopLocalJava();
  state.loading = false;
  $('operation-panel').hidden = true;
  setStatus('idle', 'Operation cancelled');
});
$('paused-chip').addEventListener('click', () => openDock('code', true));
$('paused-banner-open').addEventListener('click', () => openDock('code', true));
$('paused-banner-resume').addEventListener('click', () => {
  state.pausedInfo?.resume?.();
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
$('error-retry-local-java').addEventListener('click', () => {
  $('error-panel').hidden = true;
  startCurrentJar({ engineOverride: 'local-java' });
});
$('error-copy-relay').addEventListener('click', () => {
  copyText('make start', 'Copied: make start (or run "npm run relay")');
});

$('btn-copy-curl').addEventListener('click', () => {
  const base = state.localServiceUrl || state.relay.serviceUrl || `http://127.0.0.1:${state.port}`;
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
bindInput('exec-engine', (el) => { state.config.execution.engine = el.value; });
bindInput('exec-tolerant', (el) => { state.config.execution.tolerantMode = el.value; });
bindInput('exec-budget', (el) => { state.config.execution.maxInstructions = parseInt(el.value, 10) || 25000000; });
bindInput('exec-heap', (el) => { state.config.execution.maxHeapObjects = parseInt(el.value, 10) || 500000; });

$('jdk-download-version').addEventListener('change', () => {
  renderLocalJavaStatus();
});
$('btn-download-jdk').addEventListener('click', () => {
  const ver = parseJavaMajor($('jdk-download-version')?.value) || DEFAULT_JAVA_MAJOR;
  const alreadyInstalled = Boolean(state.localJava?.installedVersions?.some((v) => v.major === ver));
  triggerLocalJavaDownload({ version: ver, force: alreadyInstalled, showOpPanel: false })
    .catch((err) => showError(err));
});
$('btn-check-jdk').addEventListener('click', async () => {
  await relayClient.probeNow({ manual: true });
  if (state.relay.connected) await relayClient.checkLocalJava();
  renderLocalJavaStatus();
});
$('relay-reconnect').addEventListener('click', () => relayClient.probeNow({ manual: true }));
$('relay-copy-cmd').addEventListener('click', () => copyText('npm run relay', 'Relay command copied: npm run relay'));
$('hm-add').addEventListener('click', () => openRuleModal('redirect'));
$('em-add').addEventListener('click', () => openRuleModal('mock'));
$('bc-add').addEventListener('click', () => openRuleModal('block'));
$('cm-add').addEventListener('click', () => openClassMockModal(-1));
$('ov-add').addEventListener('click', () => openRuleModal('override'));
$('rule-modal-close').addEventListener('click', () => { $('rule-modal').hidden = true; $('rule-modal-card').classList.remove('is-wide'); });
$('controls-reset').addEventListener('click', () => {
  state.config = normalizeConfig(defaultConfig());
  syncInputsFromConfig();
  onConfigMutated();
});

// Controls search filter
$('cp-filter').addEventListener('input', (e) => {
  const q = e.target.value.trim().toLowerCase();
  let matched = 0;
  for (const grp of document.querySelectorAll('.cp-group')) {
    let grpMatch = false;
    for (const item of grp.querySelectorAll('.cp-item, .cp-sub, .local-java-panel')) {
      const text = `${item.textContent} ${item.dataset.keywords || ''}`.toLowerCase();
      const ok = !q || text.includes(q);
      if (item.classList.contains('cp-item') || item.classList.contains('local-java-panel')) item.hidden = !ok;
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
  const rawText = await file.text();
  const res = validateConfigBundle(rawText);
  if (!res.ok) {
    $('cfg-status').textContent = `Import rejected (nothing changed): ${res.error}`;
    return;
  }
  let parsed = null;
  try { parsed = JSON.parse(rawText); } catch { /* ignore */ }
  state.config = normalizeConfig({
    ...res.config,
    execution: {
      ...res.config.execution,
      ...(res.config.execution?.engine === undefined && parsed?.config?.execution?.engine !== undefined ? { engine: parsed.config.execution.engine } : {}),
    },
    debugging: {
      ...res.config.debugging,
      ...(res.config.debugging?.classMocks === undefined && Array.isArray(parsed?.config?.debugging?.classMocks) ? { classMocks: parsed.config.debugging.classMocks } : {}),
    },
  });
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
  const content = state.logs.map((l) => `${new Date(l.at || Date.now()).toISOString()} [${l.level}] ${l.logger}: ${l.message}`).join('\n');
  downloadFile(`${state.appName || 'micronaut-lab'}.log`, content);
});
$('net-filter').addEventListener('input', renderNetwork);
$('net-cat').addEventListener('change', renderNetwork);
$('net-clear').addEventListener('click', () => { state.network = []; renderNetwork(); });
$('net-export-har').addEventListener('click', () => {
  const har = exportHar12(state.network, { includeBodies: true });
  downloadFile(`${state.appName || 'micronaut-lab'}.har`, JSON.stringify(har, null, 2), 'application/json');
});

// Drag handle resize for dock
let resizing = false;
$('tool-dock-handle').addEventListener('pointerdown', (e) => {
  resizing = true;
  e.target.setPointerCapture(e.pointerId);
});
window.addEventListener('pointermove', (e) => {
  if (!resizing) return;
  const h = Math.max(180, Math.min(window.innerHeight * 0.78, window.innerHeight - e.clientY - 40));
  $('tool-dock-panel').style.height = `${h}px`;
});
window.addEventListener('pointerup', () => { resizing = false; });

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('summary-overlay').hidden) $('summary-overlay').hidden = true;
    else if (!$('rule-modal').hidden) { $('rule-modal').hidden = true; $('rule-modal-card').classList.remove('is-wide'); }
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

// Expose stable public APIs
window.micronautLabCodeBrowser = codeBrowserApi;
window.micronautLabDebugger = debuggerController;
window.__micronautLab = {
  state,
  loadJarFromUrl,
  startCurrentJar,
  triggerLocalJavaDownload,
  sendTesterRequest,
  openDock,
  selectEndpoint,
  openClassMockModal,
  codeBrowser: codeBrowserApi,
  debugger: debuggerController,
  relayClient,
};
