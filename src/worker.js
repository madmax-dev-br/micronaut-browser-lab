// Micronaut Browser Lab Web Worker & reusable engine session (runs identically in browser Worker and Node tests).
// Zero Node-only imports, zero process.* references.

import { JarArchive, isLibraryPackage } from './zip/jar-reader.js';
import { parseClassFile, disassembleClass } from './jvm/classfile.js';
import { Jvm } from './jvm/vm.js';
import { registerStdlib } from './jvm/stdlib/index.js';
import { MicronautRuntime } from './micronaut/runtime.js';
import { NetworkPolicy } from './network-policy.js';
import { parseKeyValueLines } from './config-bundle.js';

export function createEngineSession({ onEvent = () => {}, fetchImpl = undefined } = {}) {
  let jar = null;
  let vm = null;
  let runtime = null;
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

  async function loadAndRun({ bytes, fileName = 'app.jar', config = {} }) {
    cancelled = false;
    currentConfig = config;
    const t0 = performance.now();

    onEvent({ type: 'progress', phase: 'reading', value: 0.1, detail: `Indexing JAR archive (${fileName})…` });
    jar = new JarArchive(bytes, fileName);
    const summary = jar.summary();
    const tRead = Math.round(performance.now() - t0);
    onEvent({ type: 'trace', at: Date.now(), message: `JAR opened: ${fileName} (${summary.totalClasses} classes, ${summary.appClassesCount} app classes, Main-Class=${summary.mainClass || 'auto'}) in ${tRead}ms` });

    onEvent({ type: 'progress', phase: 'vm', value: 0.35, detail: 'Initializing JVM & JDK 21 standard library…' });
    applyConfigToPolicy(config);

    const execCfg = config.execution || {};
    const svcCfg = config.service || {};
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
    vm.setMethodOverrides(config.debugging?.methodOverrides || []);

    registerStdlib(vm);

    runtime = new MicronautRuntime(vm, {
      profiles,
      properties: customProps,
      portOverride,
    });
    runtime.registerHostClasses();
    vm.micronautRuntime = runtime;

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
      jarSummary: summary,
      appName: runtime.appName,
      port: runtime.port,
      profiles: runtime.profiles,
      properties: runtime.properties.toObject(),
      routes: runtime.router.describeRoutes(),
      beans: runtime.describeBeans(),
      memory: vm.memoryStats(),
      stubbedApis: [...vm.stubbedApis.values()],
      bootMs: totalMs,
    };
  }

  async function handleRequest(req) {
    if (!runtime || !runtime.started) {
      throw new Error('Micronaut service is not running');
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

  function cancel() {
    cancelled = true;
  }

  function getState() {
    return {
      running: Boolean(runtime?.started),
      appName: runtime?.appName || null,
      port: runtime?.port || 8080,
      memory: vm?.memoryStats() || null,
      stubbedApis: vm ? [...vm.stubbedApis.values()] : [],
      routes: runtime ? runtime.router.describeRoutes() : [],
      beans: runtime ? runtime.describeBeans() : [],
    };
  }

  return { loadAndRun, handleRequest, updateConfig, listCodeEntries, inspectCode, cancel, getState };
}

// ---- Web Worker Message Loop ----
if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof window === 'undefined') {
  const session = createEngineSession({
    onEvent: (ev) => self.postMessage({ kind: 'event', event: ev }),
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
        case 'handleRequest':
          result = await session.handleRequest(payload);
          break;
        case 'updateConfig':
          session.updateConfig(payload);
          result = { ok: true };
          break;
        case 'listCode':
          result = session.listCodeEntries(payload || {});
          break;
        case 'inspectCode':
          result = session.inspectCode(payload);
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
          message: err?.message || String(err),
          stack: err?.stack || '',
          javaStack: err?.javaStack || null,
        },
      });
    }
  };
}
