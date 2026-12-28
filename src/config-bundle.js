// Versioned Configuration Export / Import bundle (exact apk-browser-lab contract: invalid input changes nothing).

export const CONFIG_SCHEMA = 'micronaut-browser-lab-config-v1';

export const EXECUTION_ENGINES = ['auto', 'local-java', 'browser-js'];
export const CLASS_MOCK_MODES = ['stub', 'spy', 'source'];

export function defaultConfig() {
  return {
    service: {
      portOverride: '',
      profiles: '',
      propertiesText: '',
      envText: '',
    },
    network: {
      connectivity: 'online',
      allowAllHosts: true,
      allowedHosts: '',
      relayOrigin: 'http://127.0.0.1:8788',
      autoExposeOnMachine: true,
      redirects: [],
      mocks: [],
      blocked: [],
    },
    execution: {
      engine: 'auto',
      tolerantMode: 'off',
      maxInstructions: 25_000_000,
      maxHeapObjects: 500_000,
    },
    debugging: {
      methodOverrides: [],
      classMocks: [],
    },
  };
}

export function parseKeyValueLines(text) {
  const out = {};
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

export function exportConfigBundle(cfg) {
  return {
    schema: CONFIG_SCHEMA,
    exportedAt: new Date().toISOString(),
    config: structuredClone(cfg),
  };
}

function validateClassMockEntry(item, index) {
  if (!item || typeof item !== 'object') {
    return { ok: false, error: `Invalid classMocks[${index}]: must be an object.` };
  }
  const className = typeof item.className === 'string' ? item.className.trim() : '';
  if (!className) {
    return { ok: false, error: `Invalid classMocks[${index}]: missing className.` };
  }
  const mode = item.mode === undefined ? 'stub' : item.mode;
  if (!CLASS_MOCK_MODES.includes(mode)) {
    return { ok: false, error: `Invalid classMocks[${index}].mode '${mode}' (expected one of ${CLASS_MOCK_MODES.join(', ')}).` };
  }
  const rawMethods = item.methods === undefined ? [] : item.methods;
  if (!Array.isArray(rawMethods)) {
    return { ok: false, error: `Invalid classMocks[${index}].methods: must be an array.` };
  }
  const methods = [];
  for (let mi = 0; mi < rawMethods.length; mi++) {
    const m = rawMethods[mi];
    if (!m || typeof m !== 'object') {
      return { ok: false, error: `Invalid classMocks[${index}].methods[${mi}]: must be an object.` };
    }
    const mName = typeof m.name === 'string' ? m.name.trim() : '';
    if (!mName) {
      return { ok: false, error: `Invalid classMocks[${index}].methods[${mi}]: missing method name.` };
    }
    const entry = { name: mName };
    if (m.descriptor !== undefined && m.descriptor !== null && String(m.descriptor).trim() !== '') {
      entry.descriptor = String(m.descriptor).trim();
    }
    if (m.returnJson !== undefined) entry.returnJson = m.returnJson;
    if (m.throwClass !== undefined && m.throwClass !== null && String(m.throwClass).trim() !== '') {
      entry.throwClass = String(m.throwClass).trim();
    }
    if (m.throwMessage !== undefined && m.throwMessage !== null) {
      entry.throwMessage = String(m.throwMessage);
    }
    methods.push(entry);
  }
  const normalized = {
    id: item.id !== undefined && String(item.id).trim() ? String(item.id).trim() : `cm-${index + 1}`,
    enabled: item.enabled !== false,
    className,
    mode,
    methods,
    hits: Number.isFinite(Number(item.hits)) && Number(item.hits) >= 0 ? Math.trunc(Number(item.hits)) : 0,
  };
  if (typeof item.javaSource === 'string') {
    normalized.javaSource = item.javaSource;
  }
  return { ok: true, value: normalized };
}

export function validateConfigBundle(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch (e) { return { ok: false, error: `Invalid JSON: ${e.message}` }; }
  }
  if (!obj || typeof obj !== 'object') return { ok: false, error: 'Configuration must be a JSON object.' };
  if (obj.schema !== CONFIG_SCHEMA) return { ok: false, error: `Unsupported schema '${obj.schema}' (expected '${CONFIG_SCHEMA}').` };
  const c = obj.config;
  if (!c || typeof c !== 'object') return { ok: false, error: 'Missing config object.' };

  const merged = defaultConfig();
  if (c.service && typeof c.service === 'object') {
    if (c.service.portOverride !== undefined && c.service.portOverride !== '') {
      const p = Number(c.service.portOverride);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return { ok: false, error: `Invalid service portOverride: ${c.service.portOverride}` };
      merged.service.portOverride = String(p);
    }
    if (typeof c.service.profiles === 'string') merged.service.profiles = c.service.profiles;
    if (typeof c.service.propertiesText === 'string') merged.service.propertiesText = c.service.propertiesText;
    if (typeof c.service.envText === 'string') merged.service.envText = c.service.envText;
  }
  if (c.network && typeof c.network === 'object') {
    if (['online', 'offline'].includes(c.network.connectivity)) merged.network.connectivity = c.network.connectivity;
    if (typeof c.network.allowAllHosts === 'boolean') merged.network.allowAllHosts = c.network.allowAllHosts;
    if (typeof c.network.allowedHosts === 'string') merged.network.allowedHosts = c.network.allowedHosts;
    if (typeof c.network.relayOrigin === 'string') merged.network.relayOrigin = c.network.relayOrigin;
    if (typeof c.network.autoExposeOnMachine === 'boolean') merged.network.autoExposeOnMachine = c.network.autoExposeOnMachine;
    if (Array.isArray(c.network.redirects)) merged.network.redirects = c.network.redirects;
    if (Array.isArray(c.network.mocks)) merged.network.mocks = c.network.mocks;
    if (Array.isArray(c.network.blocked)) merged.network.blocked = c.network.blocked;
  }
  if (c.execution && typeof c.execution === 'object') {
    if (c.execution.engine !== undefined) {
      if (!EXECUTION_ENGINES.includes(c.execution.engine)) {
        return { ok: false, error: `Invalid execution engine '${c.execution.engine}' (expected one of ${EXECUTION_ENGINES.join(', ')}).` };
      }
      merged.execution.engine = c.execution.engine;
    }
    if (['off', 'void', 'primitives', 'all'].includes(c.execution.tolerantMode)) merged.execution.tolerantMode = c.execution.tolerantMode;
    if (Number.isFinite(Number(c.execution.maxInstructions)) && Number(c.execution.maxInstructions) >= 10000) {
      merged.execution.maxInstructions = Math.trunc(Number(c.execution.maxInstructions));
    }
    if (Number.isFinite(Number(c.execution.maxHeapObjects)) && Number(c.execution.maxHeapObjects) >= 1000) {
      merged.execution.maxHeapObjects = Math.trunc(Number(c.execution.maxHeapObjects));
    }
  }
  if (c.debugging && typeof c.debugging === 'object') {
    if (Array.isArray(c.debugging.methodOverrides)) merged.debugging.methodOverrides = c.debugging.methodOverrides;
    if (c.debugging.classMocks !== undefined) {
      if (!Array.isArray(c.debugging.classMocks)) {
        return { ok: false, error: 'debugging.classMocks must be an array.' };
      }
      const validatedMocks = [];
      for (let i = 0; i < c.debugging.classMocks.length; i++) {
        const res = validateClassMockEntry(c.debugging.classMocks[i], i);
        if (!res.ok) return res;
        validatedMocks.push(res.value);
      }
      merged.debugging.classMocks = validatedMocks;
    }
  }
  return { ok: true, config: merged };
}
