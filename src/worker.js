// Micronaut Browser Lab Web Worker & reusable engine session (runs identically in browser Worker and Node tests).
// Zero Node-only imports, zero process.* references.

import { JarArchive, isLibraryPackage } from './zip/jar-reader.js';
import { analyzeJarForRuntime } from './zip/jar-analyzer.js';
import { parseClassFile, disassembleClass } from './jvm/classfile.js';
import { Jvm } from './jvm/vm.js';
import { registerStdlib } from './jvm/stdlib/index.js';
import { createCodeService, runCodeService } from './jvm/code-service.js';
import { JavaDebugger, DebuggerError } from './jvm/debugger.js';
import { SharedDebugChannel } from './jvm/debug-channel.js';
import { MicronautRuntime } from './micronaut/runtime.js';
import { NetworkPolicy } from './network-policy.js';
import { parseKeyValueLines } from './config-bundle.js';

export function createEngineSession({ onEvent = () => {}, fetchImpl = undefined, postRaw = null } = {}) {
  let jar = null;
  let lastJarAnalysis = null;
  let vm = null;
  let runtime = null;
  let codeSvc = null;
  let dbg = null;
  let debugChannel = null;
  let policy = new NetworkPolicy({
    fetchImpl,
    onNetworkEvent: (ev) => onEvent({ type: 'network', entry: ev }),
  });
  let cancelled = false;
  let currentConfig = {};

  function applyConfigToPolicy(cfg) {
    const net = cfg?.network || {};
    const hosts = String(net.allowedHosts || '').split(',').map((s) => s.trim()).filter(Boolean);
    policy.update({
      connectivity: net.connectivity || 'online',
      allowAllHosts: net.allowAllHosts ?? true,
      allowedHosts: hosts,
      relayOrigin: cfg?.relayConnectedOrigin || null,
      redirects: net.redirects || [],
      mocks: net.mocks || [],
      blocked: net.blocked || [],
    });
  }

  function ensureCodeService() {
    if (!jar) {
      throw Object.assign(new Error('No JAR loaded'), { code: 'no-jar' });
    }
    if (!codeSvc || codeSvc.jar !== jar) {
      codeSvc = createCodeService({ jar, vm });
    }
    return codeSvc;
  }

  function detachExistingDebugger() {
    if (dbg) {
      try { dbg.detach(); } catch { /* ignore */ }
      dbg = null;
    }
    if (debugChannel) {
      try { debugChannel.close(); } catch { /* ignore */ }
      debugChannel = null;
    }
  }

  /**
   * Opens a JarArchive in the Worker for Code Service inspection ONLY (Java decompiler,
   * bytecode disassembly, search, files) without starting the JS JVM — used when executing
   * the JAR on Local Java (OpenJDK 21).
   */
  async function loadJarForInspection({ bytes, fileName = 'app.jar' }) {
    detachExistingDebugger();
    cancelled = false;
    vm = null;
    runtime = null;
    jar = new JarArchive(bytes, fileName);
    codeSvc = createCodeService({ jar });
    const summary = jar.summary();
    const jarAnalysis = analyzeJarForRuntime(jar, fileName);
    lastJarAnalysis = jarAnalysis;
    return {
      jarSummary: summary,
      jarAnalysis,
      fileName,
      inspectionOnly: true,
    };
  }

  function analyzeJar({ bytes, fileName = 'app.jar' }) {
    const analysis = analyzeJarForRuntime(bytes, fileName);
    return analysis;
  }

  async function loadAndRun({ bytes, fileName = 'app.jar', config = {}, debugAttach: attachOpts = null, breakpoints = null }) {
    detachExistingDebugger();
    cancelled = false;
    currentConfig = config || {};
    const t0 = performance.now();

    onEvent({ type: 'progress', phase: 'reading', value: 0.1, detail: `Indexing JAR archive (${fileName})…` });
    jar = new JarArchive(bytes, fileName);
    const summary = jar.summary();
    const jarAnalysis = analyzeJarForRuntime(jar, fileName);
    lastJarAnalysis = jarAnalysis;
    const tRead = Math.round(performance.now() - t0);
    onEvent({ type: 'trace', at: Date.now(), message: `JAR opened: ${fileName} (${summary.totalClasses} classes, ${summary.appClassesCount} app classes, Main-Class=${summary.mainClass || 'auto'}, Java ${jarAnalysis.requiredJavaMajor ?? '?'}) in ${tRead}ms` });

    onEvent({ type: 'progress', phase: 'vm', value: 0.35, detail: 'Initializing JVM & JDK 21 standard library…' });
    applyConfigToPolicy(currentConfig);

    const execCfg = currentConfig.execution || {};
    const svcCfg = currentConfig.service || {};
    const profiles = String(svcCfg.profiles || '').split(',').map((s) => s.trim()).filter(Boolean);
    const customProps = parseKeyValueLines(svcCfg.propertiesText || '');
    const customEnv = parseKeyValueLines(svcCfg.envText || '');
    const portOverride = svcCfg.portOverride ? parseInt(String(svcCfg.portOverride), 10) : undefined;

    vm = new Jvm({
      jar,
      tolerantMode: execCfg.tolerantMode || 'off',
      maxInstructions: execCfg.maxInstructions || 25_000_000,
      maxHeapObjects: execCfg.maxHeapObjects || 500_000,
      isCancelled: () => cancelled,
      networkHandler: (req) => policy.execute(req),
      onLog: (entry) => onEvent({ type: 'log', entry }),
      onTrace: (entry) => onEvent({ type: 'trace', ...entry }),
    });
    vm.setEnvVars(customEnv);
    vm.setSystemProperties(customProps);
    vm.setMethodOverrides(currentConfig.debugging?.methodOverrides || []);

    registerStdlib(vm);

    codeSvc = createCodeService({ jar, vm });

    runtime = new MicronautRuntime(vm, {
      profiles,
      properties: customProps,
      portOverride,
      classMocks: currentConfig.debugging?.classMocks || [],
      onMockHit: (ev) => onEvent({ type: 'mock_hit', ...ev }),
    });
    runtime.registerHostClasses();
    vm.micronautRuntime = runtime;

    // Optional early debugger attach & startup breakpoints
    if (attachOpts || (Array.isArray(breakpoints) && breakpoints.length)) {
      debugAttach(typeof attachOpts === 'object' && attachOpts !== null ? attachOpts : {});
      if (Array.isArray(breakpoints)) {
        for (const bp of breakpoints) {
          try { dbg.setBreakpoint(bp); } catch { /* skip invalid startup bp */ }
        }
      }
    }

    onEvent({ type: 'progress', phase: 'boot', value: 0.65, detail: 'Executing Main-Class bytecode & Micronaut DI container…' });

    const mainClass = summary.mainClass ? summary.mainClass.replace(/\./g, '/') : null;
    if (mainClass && jar.has(`${mainClass}.class`)) {
      const argsArr = vm.newArray('Ljava/lang/String;', 0);
      vm.trace(`Invoking ${summary.mainClass}.main(String[])`);
      await vm.invoke(mainClass, 'main', '([Ljava/lang/String;)V', null, [argsArr], true);
      if (!runtime.started) {
        await runtime.boot(mainClass, argsArr);
      }
    } else {
      // Thin JAR without Main-Class: boot Micronaut runtime directly from discovered beans
      vm.trace('No Main-Class in MANIFEST.MF — booting Micronaut runtime from discovered beans');
      await runtime.boot(null, null);
    }

    const totalMs = Math.round(performance.now() - t0);
    onEvent({ type: 'progress', phase: 'ready', value: 1, detail: `Ready in ${totalMs}ms` });

    return {
      engine: 'browser-js',
      javaVersion: vm.systemProperties.get('java.version') || '21.0.12-lab',
      jarSummary: summary,
      jarAnalysis,
      appName: runtime.appName,
      port: runtime.port,
      profiles: runtime.profiles,
      properties: runtime.properties.toObject(),
      routes: runtime.router.describeRoutes(),
      beans: runtime.describeBeans(),
      memory: vm.memoryStats(),
      stubbedApis: [...vm.stubbedApis.values()],
      mockStats: runtime.getClassMockStats(),
      classMocks: runtime.getClassMockStats(),
      bootMs: totalMs,
    };
  }

  async function handleRequest(req) {
    if (!runtime || !runtime.started) {
      throw new Error('Micronaut service is not running');
    }
    if (dbg?.attached && dbg.held.size > 0) {
      throw new DebuggerError('debugger-paused', 'VM is paused in the debugger; resume execution before sending another HTTP request.');
    }
    const res = await runtime.handleHttpRequest(req);
    onEvent({
      type: 'network',
      entry: {
        id: `in-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        direction: 'inbound',
        source: req.source || 'ui',
        at: Date.now(),
        method: (req.method || 'GET').toUpperCase(),
        url: `http://127.0.0.1:${runtime.port}${req.path}${req.query ? '?' + req.query : ''}`,
        host: `127.0.0.1:${runtime.port}`,
        path: `${req.path}${req.query ? '?' + req.query : ''}`,
        status: res.status,
        category: res.status >= 400 ? 'fail' : res.status >= 300 ? 'redirect' : 'ok',
        outcome: req.source === 'machine' ? 'via relay (machine)' : 'lab tester',
        route: res.route,
        durationMs: res.durationMs,
        requestHeaders: req.headers || {},
        requestBody: req.bodyText || null,
        responseHeaders: res.headers,
        responseBody: res.bodyText,
      },
    });
    return {
      ...res,
      memory: vm.memoryStats(),
      stubbedApis: [...vm.stubbedApis.values()],
      methodOverrides: [...vm.methodOverrides.values()],
      mockStats: runtime.getClassMockStats(),
      classMocks: runtime.getClassMockStats(),
    };
  }

  function updateConfig(config) {
    currentConfig = { ...currentConfig, ...config };
    applyConfigToPolicy(currentConfig);
    if (vm) {
      if (config.execution?.tolerantMode) vm.tolerantMode = config.execution.tolerantMode;
      if (config.execution?.maxInstructions) vm.maxInstructions = config.execution.maxInstructions;
      if (config.execution?.maxHeapObjects) vm.maxHeapObjects = config.execution.maxHeapObjects;
      if (config.debugging?.methodOverrides) vm.setMethodOverrides(config.debugging.methodOverrides);
    }
    if (runtime && config.debugging?.classMocks) {
      runtime.setClassMocks(config.debugging.classMocks);
    }
  }

  function updateClassMocks(classMocks) {
    currentConfig = {
      ...currentConfig,
      debugging: { ...(currentConfig.debugging || {}), classMocks: Array.isArray(classMocks) ? classMocks : [] },
    };
    const mockStats = runtime ? runtime.setClassMocks(currentConfig.debugging.classMocks) : [];
    return { ok: true, mockStats, classMocks: mockStats };
  }

  function updateMethodOverrides(methodOverrides) {
    const list = Array.isArray(methodOverrides) ? methodOverrides : [];
    currentConfig = {
      ...currentConfig,
      debugging: { ...(currentConfig.debugging || {}), methodOverrides: list },
    };
    if (vm) vm.setMethodOverrides(list);
    return { ok: true, methodOverrides: vm ? [...vm.methodOverrides.values()] : [] };
  }

  // ---- Debugger API ----

  function debugAttach({ suspend = 'all', channel = null } = {}) {
    if (!vm) {
      throw new DebuggerError('no-vm', 'No Browser JS JVM is running.');
    }
    if (dbg && dbg.attached) {
      if (channel && !dbg.channel && typeof postRaw === 'function') {
        debugChannel = new SharedDebugChannel(channel, postRaw);
        dbg.channel = debugChannel;
      }
      return dbg.state();
    }
    if (channel && typeof postRaw === 'function') {
      debugChannel = new SharedDebugChannel(channel, postRaw);
    }
    dbg = new JavaDebugger(vm, {
      suspend,
      channel: debugChannel,
      onEvent: (ev) => onEvent({ type: 'debug-event', event: ev }),
      codeService: (op, args) => runCodeService(ensureCodeService(), op, args),
    });
    return dbg.attach();
  }

  async function debug(cmd, args = {}) {
    const command = String(cmd ?? '').replace(/^debug-/, '');
    if (command === 'attach') return debugAttach(args);
    if (command === 'state' && (!dbg || !dbg.attached)) {
      return {
        attached: false,
        engine: 'browser-js',
        paused: false,
        held: [],
        inPlace: false,
        channel: false,
        breakpoints: [],
        stops: [],
      };
    }
    if (command === 'detach' && (!dbg || !dbg.attached)) {
      return { detached: true };
    }
    if (!dbg || !dbg.attached) {
      throw new DebuggerError('not-attached', 'Debugger is not attached.');
    }
    const out = dbg.execute(command, args);
    const res = out && typeof out.then === 'function' ? await out : out;
    if (command === 'detach') {
      if (debugChannel) {
        try { debugChannel.close(); } catch { /* ignore */ }
        debugChannel = null;
      }
      dbg = null;
    }
    return res;
  }

  // ---- Code Service & Legacy Code Inspection ----

  function codeService(op, args = {}) {
    return runCodeService(ensureCodeService(), op, args);
  }

  function listCodeEntries({ includeLibraries = false } = {}) {
    if (!jar) return { classes: [], resources: [] };
    const classes = includeLibraries
      ? jar.classNames.slice(0, 2000)
      : jar.classNames.filter((c) => !isLibraryPackage(c));
    const resources = jar.resourceNames.filter((r) =>
      r === 'META-INF/MANIFEST.MF'
      || r.endsWith('.yml') || r.endsWith('.yaml') || r.endsWith('.properties')
      || r.endsWith('.xml') || r.endsWith('.json')
      || (r.startsWith('META-INF/micronaut/') && !isLibraryPackage(r.split('/').pop().replace(/\./g, '/')))
    );
    return { classes, resources, totalClasses: jar.classNames.length };
  }

  function inspectCode({ kind, name }) {
    if (!jar) throw new Error('No JAR loaded');
    if (kind === 'resource') {
      const text = jar.readText(name);
      return { name, kind: 'resource', text: text ?? '(binary or not found)' };
    }
    const bytes = jar.readClassBytes(name);
    if (!bytes) throw new Error(`Class not found in JAR: ${name}`);
    const cf = parseClassFile(bytes);
    return {
      name,
      kind: 'class',
      text: disassembleClass(cf),
      methods: cf.methods.map((m) => ({ name: m.name, descriptor: m.descriptor, target: `${name.replace(/\//g, '.')}#${m.name}` })),
    };
  }

  function stop() {
    cancelled = true;
    detachExistingDebugger();
    if (runtime) runtime.started = false;
    return { stopped: true };
  }

  function cancel() {
    cancelled = true;
  }

  function getState() {
    return {
      running: Boolean(runtime?.started),
      engine: 'browser-js',
      javaVersion: vm?.systemProperties?.get('java.version') || null,
      jarAnalysis: lastJarAnalysis,
      appName: runtime?.appName || null,
      port: runtime?.port || 8080,
      memory: vm?.memoryStats() || null,
      stubbedApis: vm ? [...vm.stubbedApis.values()] : [],
      mockStats: runtime ? runtime.getClassMockStats() : [],
      classMocks: runtime ? runtime.getClassMockStats() : [],
      debuggerState: dbg?.attached ? dbg.state() : { attached: false, engine: 'browser-js', paused: false, held: [], inPlace: false, channel: false, breakpoints: [], stops: [] },
      routes: runtime ? runtime.router.describeRoutes() : [],
      beans: runtime ? runtime.describeBeans() : [],
    };
  }

  return {
    loadAndRun,
    loadJarForInspection,
    analyzeJar,
    handleRequest,
    updateConfig,
    updateClassMocks,
    updateMethodOverrides,
    debugAttach,
    debug,
    codeService,
    listCodeEntries,
    inspectCode,
    stop,
    cancel,
    getState,
    get vm() { return vm; },
    get runtime() { return runtime; },
    get jar() { return jar; },
    get debugger() { return dbg; },
  };
}

// ---- Web Worker Message Loop ----
if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof window === 'undefined') {
  const postRaw = (msg) => self.postMessage(msg);
  const session = createEngineSession({
    onEvent: (ev) => self.postMessage({ kind: 'event', event: ev }),
    postRaw,
  });

  self.onmessage = async (e) => {
    const msg = e.data;
    if (!msg || !msg.id) return;
    const { id, action, payload } = msg;
    try {
      let result;
      switch (action) {
        case 'loadAndRun':
          result = await session.loadAndRun(payload);
          break;
        case 'loadJarForInspection':
          result = await session.loadJarForInspection(payload);
          break;
        case 'analyzeJar':
          result = session.analyzeJar(payload);
          break;
        case 'handleRequest':
          result = await session.handleRequest(payload);
          break;
        case 'updateConfig':
          session.updateConfig(payload);
          result = { ok: true };
          break;
        case 'updateClassMocks':
          result = session.updateClassMocks(payload?.classMocks ?? payload);
          break;
        case 'updateMethodOverrides':
          result = session.updateMethodOverrides(payload?.methodOverrides ?? payload);
          break;
        case 'debugAttach':
          result = session.debugAttach(payload || {});
          break;
        case 'debug':
          result = await session.debug(payload?.cmd ?? payload?.name, payload?.args || {});
          break;
        case 'codeService':
          result = session.codeService(payload?.op, payload?.args || {});
          break;
        case 'listCode':
          result = session.listCodeEntries(payload || {});
          break;
        case 'inspectCode':
          result = session.inspectCode(payload);
          break;
        case 'stop':
          result = session.stop();
          break;
        case 'cancel':
          session.cancel();
          result = { ok: true };
          break;
        case 'getState':
          result = session.getState();
          break;
        default:
          throw new Error(`Unknown worker action: ${action}`);
      }
      self.postMessage({ kind: 'reply', id, ok: true, result });
    } catch (err) {
      self.postMessage({
        kind: 'reply',
        id,
        ok: false,
        error: {
          name: err?.name || 'Error',
          code: err?.code || undefined,
          message: err?.message || String(err),
          stack: err?.stack || '',
          javaStack: err?.javaStack || null,
        },
      });
    }
  };
}
