// Unified Dual-Engine Debugger Controller (modeled on apk-browser-lab's src/debugger-controller.js).
// Routes all debugger commands seamlessly to EITHER:
//   - Local Java JDWP session (relayClient.sendLocalJavaDebug), OR
//   - Browser JS VM Web Worker session (workerClient.debugAttach / workerClient.debug).
// Persists user breakpoints per JAR filename in localStorage ('mlab.debugger.breakpoints.v1', wrapped in try/catch),
// re-arms them on JAR start/attach, tracks attached/paused/held/engine/threads/frames/breakpoints state, and supports waitForPause(ms).
// DOM-free; zero external deps; browser-safe.

import { canonicalMethodKey, ownerOfMethodKey, toDotted } from './code-browser.js';

export const DEBUG_STORE_KEY = 'mlab.debugger.breakpoints.v1';
export const DEBUG_CONTROLLER_LIMITS = Object.freeze({
  breakpointsPerOwner: 200,
  logs: 200,
  storedJars: 50,
});

const fail = (code, message) => Object.assign(new Error(message), { code });
const COMMANDS = new Set([
  'pause', 'resume', 'step', 'run-to', 'threads', 'frames', 'locals',
  'evaluate', 'set-local', 'inspect', 'field', 'state', 'return', 'invoke',
]);

export function cleanBreakpointSpec(spec = {}) {
  const out = {};
  const s = spec && typeof spec === 'object' ? spec : {};
  const fields = [
    'type', 'className', 'line', 'method', 'methodName', 'signature', 'pc',
    'exceptionClass', 'caught', 'uncaught', 'field', 'access',
    'condition', 'hitCondition', 'logMessage', 'suspend', 'thread', 'enabled',
  ];
  for (const key of fields) {
    if (s[key] === undefined || s[key] === null || s[key] === '') continue;
    out[key] = (typeof s[key] === 'number' || typeof s[key] === 'boolean')
      ? s[key]
      : String(s[key]).slice(0, 1000);
  }
  if (out.line !== undefined) out.line = Number(out.line);
  if (out.pc !== undefined) out.pc = Number(out.pc);
  if (out.method && (out.method.includes('->') || out.method.includes('#'))) {
    out.method = canonicalMethodKey(out.method);
    if (!out.className) {
      const owner = ownerOfMethodKey(out.method);
      if (owner) out.className = toDotted(owner);
    }
  }
  if (!out.type) {
    out.type = (out.exceptionClass !== undefined || s.type === 'exception') ? 'exception'
      : out.field !== undefined ? 'field'
      : out.pc !== undefined ? 'location'
      : out.line !== undefined ? 'line'
      : undefined;
  }
  if (out.type === undefined) delete out.type;
  return out;
}

function defaultStorage() {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

function specSignature(spec) {
  const copy = { ...spec };
  delete copy.enabled;
  return JSON.stringify(copy);
}

export function createDebuggerController({
  workerClient,
  relayClient,
  getActiveEngine = () => null, // 'local-java' | 'browser-js' | null
  getJarName = () => null,
  trace = () => {},
  storage = defaultStorage(),
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  const S = {
    attached: false,
    attaching: null,
    engine: null,
    channel: false,
    breakpoints: new Map(),
    stops: new Map(),
    paused: null,
    threads: [],
    frames: [],
    lastSnapshot: null,
    logs: [],
    seq: 0,
    epoch: 0,
    lastRearm: null,
  };

  const listeners = new Set();
  const eventListeners = new Set();
  const waiters = new Set();

  const notify = () => {
    const snapshot = state();
    for (const fn of [...listeners]) {
      try { fn(snapshot); } catch { /* isolate listener failure */ }
    }
  };

  function activeEngine() {
    return S.engine || getActiveEngine() || null;
  }

  function isSessionAlive() {
    const eng = activeEngine();
    if (eng === 'local-java') return Boolean(relayClient?.localJavaOpen);
    if (eng === 'browser-js') return Boolean(workerClient?.worker);
    return false;
  }

  function needSession() {
    if (!isSessionAlive()) throw fail('no-jar', 'No Micronaut JAR is running.');
  }

  async function dispatchDebug(cmd, args = {}) {
    const eng = activeEngine();
    if (eng === 'local-java') {
      if (!relayClient?.localJavaOpen) throw fail('not-running', 'Local Java session is not connected.');
      return relayClient.sendLocalJavaDebug(cmd, args);
    }
    if (eng === 'browser-js') {
      if (!workerClient?.worker) throw fail('not-running', 'Browser JS VM worker is not running.');
      if (cmd === 'attach' && typeof workerClient.debugAttach === 'function') {
        return workerClient.debugAttach(args);
      }
      if (typeof workerClient.debug === 'function') {
        return workerClient.debug(cmd, args);
      }
      return workerClient.call(`debug-${cmd}`, args);
    }
    throw fail('no-jar', 'No Micronaut JAR is running.');
  }

  const ownerOf = (owner) => ({
    kind: owner?.kind === 'plugin' || owner?.kind === 'mcp' ? owner.kind : 'user',
    id: String(owner?.id ?? 'user'),
    name: String(owner?.name ?? 'You').slice(0, 80),
  });

  // ---- Persistence per JAR filename ----
  function readStore() {
    try {
      const raw = storage?.getItem?.(DEBUG_STORE_KEY);
      const data = raw ? JSON.parse(raw) : {};
      return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch {
      return {};
    }
  }

  function writeStore(data) {
    try { storage?.setItem?.(DEBUG_STORE_KEY, JSON.stringify(data)); } catch { /* ignore */ }
  }

  function persist() {
    const jarName = getJarName();
    if (!jarName) return;
    const data = readStore();
    const list = [...S.breakpoints.values()]
      .filter((bp) => bp.owner.kind === 'user')
      .map((bp) => ({ ...bp.spec, enabled: bp.result?.enabled !== false }));
    if (list.length) data[jarName] = list;
    else delete data[jarName];
    const keys = Object.keys(data);
    if (keys.length > DEBUG_CONTROLLER_LIMITS.storedJars) {
      for (const key of keys.slice(0, keys.length - DEBUG_CONTROLLER_LIMITS.storedJars)) delete data[key];
    }
    writeStore(data);
  }

  function storedFor(jarName = getJarName()) {
    if (!jarName) return [];
    const list = readStore()[jarName];
    return Array.isArray(list) ? list.map(cleanBreakpointSpec) : [];
  }

  // ---- Attach / Detach ----
  async function attach(options = {}) {
    needSession();
    if (S.attached) return state();
    if (S.attaching) return S.attaching;
    const epoch = S.epoch;
    const eng = activeEngine();
    S.attaching = (async () => {
      try {
        const out = await dispatchDebug('attach', {
          suspend: options.suspend === 'thread' ? 'thread' : 'all',
        });
        if (epoch !== S.epoch) return out;
        S.attached = out?.attached !== false;
        S.engine = eng;
        S.channel = Boolean(out?.channel ?? (eng === 'local-java'));
        trace(`Debugger: attached (${eng === 'local-java' ? 'Local Java · JDWP' : `Browser JS VM${S.channel ? ' · in-place SAB' : ' · snapshot fallback'}`})`);
        if (options.rearm !== false && S.attached) {
          S.lastRearm = await rearm();
        }
        notify();
        return state();
      } finally {
        S.attaching = null;
      }
    })();
    return S.attaching;
  }

  async function detach({ forget = false } = {}) {
    if (forget) {
      const jarName = getJarName();
      if (jarName) {
        const data = readStore();
        delete data[jarName];
        writeStore(data);
      }
    }
    if (!S.attached) { notify(); return { detached: false }; }
    let out = { detached: true };
    if (isSessionAlive()) {
      try {
        out = await dispatchDebug('detach', {});
      } catch (err) {
        if (!['no-jar', 'not-running', 'disconnected'].includes(err?.code)) throw err;
      }
    }
    resetSession();
    trace('Debugger: detached (breakpoints removed, threads resumed)');
    notify();
    return out;
  }

  function resetSession() {
    S.attached = false;
    S.breakpoints.clear();
    S.stops.clear();
    S.paused = null;
    S.threads = [];
    S.frames = [];
    S.lastSnapshot = null;
    for (const waiter of [...waiters]) waiter.resolve(null);
  }

  // ---- Breakpoints ----
  const describe = (bp) => ({
    ...bp.result,
    owner: bp.owner.kind === 'user' ? 'user' : `${bp.owner.kind}:${bp.owner.name}`,
    spec: { ...bp.spec },
  });

  async function setBreakpoint(spec, owner = { kind: 'user' }, { keep = true } = {}) {
    needSession();
    const who = ownerOf(owner);
    const clean = cleanBreakpointSpec(spec);
    if ([...S.breakpoints.values()].filter((bp) => bp.owner.id === who.id).length >= DEBUG_CONTROLLER_LIMITS.breakpointsPerOwner) {
      throw fail('limit', `At most ${DEBUG_CONTROLLER_LIMITS.breakpointsPerOwner} breakpoints per owner.`);
    }
    await attach();
    const sig = specSignature(clean);
    const same = [...S.breakpoints.values()].find((bp) => bp.owner.id === who.id && specSignature(bp.spec) === sig);
    if (same) return describe(same);

    const result = await dispatchDebug('set-breakpoint', { breakpoint: clean });
    const id = String(result?.id ?? `bp-${Date.now()}`);
    S.breakpoints.set(id, { id, spec: clean, owner: who, result: { ...result, id } });
    if (who.kind === 'user' && keep) persist();
    notify();
    return describe(S.breakpoints.get(id));
  }

  async function removeBreakpoint(id) {
    const key = String(id);
    const bp = S.breakpoints.get(key);
    if (!bp) throw fail('no-breakpoint', `No breakpoint ${id}`);
    if (S.attached && isSessionAlive()) {
      try {
        await dispatchDebug('remove-breakpoint', { id: bp.id });
      } catch (err) {
        if (!['no-breakpoint', 'not-running', 'disconnected'].includes(err?.code)) throw err;
      }
    }
    S.breakpoints.delete(bp.id);
    if (bp.owner.kind === 'user') persist();
    notify();
    return { removed: bp.id };
  }

  async function enableBreakpoint(id, enabled = true) {
    const bp = S.breakpoints.get(String(id));
    if (!bp) throw fail('no-breakpoint', `No breakpoint ${id}`);
    bp.result = await dispatchDebug('enable-breakpoint', { id: bp.id, enabled: Boolean(enabled) });
    bp.spec.enabled = Boolean(enabled);
    if (bp.owner.kind === 'user') persist();
    notify();
    return describe(bp);
  }

  async function updateBreakpoint(id, changes) {
    const bp = S.breakpoints.get(String(id));
    if (!bp) throw fail('no-breakpoint', `No breakpoint ${id}`);
    const spec = { ...bp.spec };
    for (const key of ['condition', 'hitCondition', 'logMessage', 'suspend']) {
      if (key in (changes ?? {})) {
        if (changes[key] === null || changes[key] === '') delete spec[key];
        else spec[key] = changes[key];
      }
    }
    await removeBreakpoint(bp.id);
    return setBreakpoint(spec, bp.owner);
  }

  function breakpoints() {
    return [...S.breakpoints.values()].map(describe);
  }

  function breakpointAt(key, pc) {
    const ck = canonicalMethodKey(key);
    const numPc = Number(pc);
    return [...S.breakpoints.values()].find((bp) => {
      if (bp.spec.type === 'location' && canonicalMethodKey(bp.spec.method) === ck && Number(bp.spec.pc) === numPc) return true;
      return (bp.result?.locations || []).some((loc) => canonicalMethodKey(loc.method) === ck && Number(loc.pc) === numPc);
    }) ?? null;
  }

  async function toggleAt(key, pc, extra = {}, owner = { kind: 'user' }) {
    const existing = breakpointAt(key, pc);
    if (existing) {
      await removeBreakpoint(existing.id);
      return null;
    }
    const ck = canonicalMethodKey(key);
    return setBreakpoint({
      type: 'location',
      method: ck,
      pc: Number(pc),
      ...(extra.className ? { className: extra.className } : {}),
      ...(extra.signature ? { signature: extra.signature } : {}),
    }, owner);
  }

  // ---- Commands ----
  async function command(name, args = {}) {
    const op = String(name ?? '').replace(/^debug-/, '');
    if (!COMMANDS.has(op)) throw fail('bad-args', `Unknown debugger command: ${op.slice(0, 40)}`);
    needSession();
    if (op === 'state') return state();
    if (!S.attached) {
      if (op === 'pause' || op === 'threads') await attach();
      else throw fail('not-attached', 'The debugger is not attached: set a breakpoint or click Attach first.');
    }
    const result = await dispatchDebug(op, args ?? {});
    if (op === 'threads' && Array.isArray(result)) S.threads = result;
    if (op === 'frames' && Array.isArray(result?.frames)) S.frames = result.frames;
    if (op === 'set-local') notify();
    return result;
  }

  // ---- Events ----
  function handleEvent(event) {
    if (!event || typeof event !== 'object') return;
    S.seq++;
    switch (event.type) {
      case 'paused': {
        const stop = { ...event, seq: S.seq, at: now() };
        if (event.held === false) {
          S.lastSnapshot = stop;
        } else {
          S.stops.set(String(event.thread), stop);
          S.paused = stop;
        }
        if (Array.isArray(event.threads)) S.threads = event.threads;
        if (Array.isArray(event.frames)) S.frames = event.frames;
        for (const bp of S.breakpoints.values()) {
          const hit = (event.reasons ?? []).find((r) => String(r.id) === String(bp.id));
          if (hit) bp.result = { ...bp.result, hits: (bp.result.hits ?? 0) + 1 };
        }
        for (const waiter of [...waiters]) waiter.resolve(stop);
        break;
      }
      case 'resumed':
        if (event.thread === null || event.thread === undefined) {
          S.stops.clear();
        } else {
          S.stops.delete(String(event.thread));
        }
        S.paused = S.stops.size ? [...S.stops.values()].at(-1) : null;
        if (!S.paused) S.frames = [];
        break;
      case 'breakpoint-resolved': {
        const id = String(event.breakpoint?.id ?? '');
        const bp = S.breakpoints.get(id);
        if (bp) bp.result = { ...bp.result, ...event.breakpoint, id };
        break;
      }
      case 'log':
        S.logs.push({ ...event, at: now() });
        if (S.logs.length > DEBUG_CONTROLLER_LIMITS.logs) S.logs.splice(0, S.logs.length - DEBUG_CONTROLLER_LIMITS.logs);
        trace(`DEBUG logpoint: ${event.message ?? ''}`);
        break;
      case 'thread-started':
      case 'thread-ended':
        break;
      case 'detached':
        resetSession();
        break;
      default:
        break;
    }
    for (const fn of [...eventListeners]) {
      try { fn(event); } catch { /* ignore */ }
    }
    notify();
  }

  function waitForPause(ms = 10000, { current = true, after = null } = {}) {
    if (current && S.paused && (after === null || S.paused.seq > after)) {
      return Promise.resolve(S.paused);
    }
    return new Promise((resolve) => {
      const waiter = {
        resolve: (val) => {
          waiters.delete(waiter);
          clearTimer(waiter.timer);
          resolve(val);
        },
      };
      waiter.timer = setTimer(() => waiter.resolve(null), Math.max(0, Math.min(120000, Number(ms) || 0)));
      waiters.add(waiter);
    });
  }

  // ---- Lifecycle ----
  async function onJarStarted(jarFileName = getJarName(), { engine = getActiveEngine(), alreadyAttached = false } = {}) {
    S.epoch++;
    resetSession();
    S.engine = engine;
    S.logs = [];
    const stored = jarFileName ? storedFor(jarFileName) : [];
    if (alreadyAttached && isSessionAlive()) {
      S.attached = true;
      S.channel = engine === 'local-java' || Boolean(workerClient?.debugHeld);
      try {
        const remoteBps = await dispatchDebug('breakpoints', {});
        if (Array.isArray(remoteBps)) {
          for (const rb of remoteBps) {
            const id = String(rb.id);
            const matchedSpec = stored.find((sp) => (
              (sp.type === rb.type)
              && ((sp.method && canonicalMethodKey(sp.method) === canonicalMethodKey(rb.method || rb.where || ''))
                || (sp.className && sp.className === rb.className && sp.line === rb.line)
                || (sp.exceptionClass && sp.exceptionClass === rb.exceptionClass))
            )) || cleanBreakpointSpec(rb);
            S.breakpoints.set(id, { id, spec: matchedSpec, owner: ownerOf({ kind: 'user' }), result: { ...rb, id } });
          }
        }
      } catch { /* ignore sync failure */ }
      if (stored.length) S.lastRearm = await rearm();
      notify();
      return S.lastRearm ?? { rearmed: 0, failed: [] };
    }
    if (!stored.length || !isSessionAlive()) {
      notify();
      return { rearmed: 0, failed: [] };
    }
    await attach({ rearm: true });
    return S.lastRearm ?? { rearmed: 0, failed: [] };
  }

  async function rearm() {
    const jarName = getJarName();
    const stored = jarName ? storedFor(jarName) : [];
    const have = new Set([...S.breakpoints.values()].map((bp) => specSignature(bp.spec)));
    let rearmed = 0;
    const failed = [];
    for (const spec of stored) {
      const { enabled, ...rest } = spec;
      if (have.has(specSignature(rest))) continue;
      try {
        const result = await dispatchDebug('set-breakpoint', { breakpoint: rest });
        const id = String(result?.id ?? `bp-${Date.now()}-${rearmed}`);
        S.breakpoints.set(id, { id, spec: rest, owner: ownerOf({ kind: 'user' }), result: { ...result, id } });
        if (enabled === false) {
          S.breakpoints.get(id).result = await dispatchDebug('enable-breakpoint', { id, enabled: false });
          S.breakpoints.get(id).spec.enabled = false;
        }
        rearmed++;
      } catch (err) {
        failed.push({ where: spec.method ?? spec.className ?? spec.exceptionClass ?? '?', error: String(err?.message ?? err).slice(0, 200) });
      }
    }
    if (rearmed || failed.length) {
      trace(`Debugger: re-armed ${rearmed} saved breakpoint${rearmed === 1 ? '' : 's'} for ${jarName}${failed.length ? ` (${failed.length} failed)` : ''}`);
    }
    return { rearmed, failed };
  }

  function onJarStopped() {
    S.epoch++;
    S.engine = null;
    resetSession();
    notify();
  }

  function state() {
    const held = S.engine === 'browser-js'
      ? Boolean(workerClient?.debugHeld || S.paused)
      : Boolean(S.paused);
    return {
      attached: S.attached,
      engine: activeEngine(),
      channel: S.channel,
      held,
      paused: S.paused ? { ...S.paused } : null,
      stops: [...S.stops.values()].map((s) => ({ ...s })),
      threads: S.threads.slice(),
      frames: S.frames.slice(),
      lastSnapshot: S.lastSnapshot ? { ...S.lastSnapshot } : null,
      breakpoints: breakpoints(),
      logs: S.logs.slice(-20),
    };
  }

  return {
    attach,
    detach,
    setBreakpoint,
    removeBreakpoint,
    enableBreakpoint,
    updateBreakpoint,
    breakpoints,
    breakpointAt,
    toggleAt,
    command,
    handleEvent,
    waitForPause,
    onJarStarted,
    onJarStopped,
    vmAttached: onJarStarted,
    vmEnded: onJarStopped,
    storedFor,
    state,
    get attached() { return S.attached; },
    get paused() { return S.paused; },
    get held() { return S.engine === 'browser-js' ? Boolean(workerClient?.debugHeld || S.paused) : Boolean(S.paused); },
    get engine() { return activeEngine(); },
    get crossOriginIsolated() { return S.channel; },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    onEvent(fn) { eventListeners.add(fn); return () => eventListeners.delete(fn); },
  };
}
