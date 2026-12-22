// Versioned Configuration Export / Import bundle (exact apk-browser-lab contract: invalid input changes nothing).

export const CONFIG_SCHEMA = 'micronaut-browser-lab-config-v1';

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
      tolerantMode: 'off',
      maxInstructions: 25_000_000,
      maxHeapObjects: 500_000,
    },
    debugging: {
      methodOverrides: [],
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
  }
  return { ok: true, config: merged };
}
