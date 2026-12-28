// Structured Diagnostics & Compact Summary builder (modeled on apk-browser-lab).

import { formatJavaStack } from './jvm/runtime-types.js';

export function buildDiagnosticsReport({
  jarSummary = null,
  status = 'inactive',
  engine = 'browser-js',
  javaVersion = null,
  appName = null,
  port = 8080,
  profiles = [],
  tolerantMode = 'off',
  memory = null,
  beans = [],
  routes = [],
  stubbedApis = [],
  methodOverrides = [],
  classMocks = [],
  debuggerState = null,
  networkStats = {},
  relayState = null,
  lastError = null,
  recentTrace = [],
  recentLogs = [],
}) {
  const lines = [];
  lines.push('=== Micronaut Browser Lab Diagnostics ===');
  lines.push(`Timestamp: ${new Date().toISOString()}`);
  lines.push(`Status: ${status}`);
  lines.push(`Engine: ${engine || 'browser-js'}${javaVersion ? ` (Java ${javaVersion})` : ''}`);
  if (jarSummary) {
    lines.push(`JAR: ${jarSummary.fileName} (${formatBytes(jarSummary.sizeBytes)}, ${jarSummary.totalClasses} classes, ${jarSummary.appClassesCount} app classes, fatJar=${jarSummary.isFatJar})`);
    lines.push(`Main-Class: ${jarSummary.mainClass || '(none)'}`);
  }
  lines.push(`Service: ${appName || '(none)'} · virtual port ${port} · profiles=[${profiles.join(', ')}]`);
  lines.push(`Execution: engine=${engine || 'browser-js'} · tolerantMode=${tolerantMode}`);
  if (debuggerState) {
    const bpCount = Array.isArray(debuggerState.breakpoints)
      ? debuggerState.breakpoints.length
      : (Number(debuggerState.breakpointCount) || 0);
    const heldCount = Array.isArray(debuggerState.held)
      ? debuggerState.held.length
      : Array.isArray(debuggerState.stops) && debuggerState.stops.length
        ? debuggerState.stops.length
        : (debuggerState.held ? 1 : 0);
    const inPlace = Boolean(debuggerState.inPlace ?? (debuggerState.channel && debuggerState.paused));
    lines.push(
      `Debugger: ${debuggerState.attached ? 'attached' : 'detached'}`
      + ` (engine=${debuggerState.engine || engine || 'browser-js'}, paused=${Boolean(debuggerState.paused)}, held=${heldCount}, inPlace=${inPlace}, breakpoints=${bpCount})`
    );
  }
  if (relayState) {
    lines.push(`Local Relay: ${relayState.connected ? `connected (${relayState.relayOrigin})` : 'disconnected'}`);
    lines.push(`Machine Endpoint: ${relayState.serviceUrl || 'not exposed'}`);
  }
  if (memory) {
    if (Number.isFinite(memory.heapObjects)) {
      const maxObjs = Number.isFinite(memory.maxHeapObjects) ? memory.maxHeapObjects.toLocaleString() : '?';
      const est = Number.isFinite(memory.estimatedHeapBytes) ? formatBytes(memory.estimatedHeapBytes) : '0 B';
      const loaded = memory.loadedClasses ?? 0;
      const insns = Number.isFinite(memory.instructions) ? memory.instructions.toLocaleString() : '0';
      lines.push(`Memory: ${memory.heapObjects.toLocaleString()} / ${maxObjs} objects (~${est}), ${loaded} loaded classes, ${insns} instructions`);
    } else if (Number.isFinite(memory.usedHeapBytes) || Number.isFinite(memory.maxHeapBytes)) {
      const used = formatBytes(memory.usedHeapBytes || 0);
      const max = Number.isFinite(memory.maxHeapBytes) ? formatBytes(memory.maxHeapBytes) : 'unbounded';
      const loaded = memory.loadedClasses !== undefined ? `, ${memory.loadedClasses} loaded classes` : '';
      lines.push(`Memory: ${used} / ${max} heap${loaded}`);
    }
  }

  if (lastError) {
    lines.push('');
    lines.push('--- Error ---');
    lines.push(`${lastError.name || 'Error'}: ${lastError.message}`);
    if (lastError.javaStack?.length) {
      lines.push(formatJavaStack(lastError.javaStack));
    } else if (lastError.stack) {
      lines.push(lastError.stack);
    }
  }

  if (stubbedApis.length) {
    lines.push('');
    lines.push(`--- Tolerant Stubs Executed (${stubbedApis.length}) ---`);
    for (const s of stubbedApis) {
      lines.push(`  [${s.count}x] ${s.symbol} -> ${String(s.returnValue)}`);
    }
  }

  const activeClassMocks = (classMocks || []).filter((m) => m && m.enabled !== false);
  if (activeClassMocks.length) {
    lines.push('');
    lines.push(`--- Active DI Class Mocks (${activeClassMocks.length}) ---`);
    for (const m of activeClassMocks) {
      const mCount = Array.isArray(m.methods) ? m.methods.length : (Number(m.methodCount) || 0);
      const mode = m.mode || 'stub';
      const note = m.unsupportedReason ? ` [UNSUPPORTED: ${m.unsupportedReason}]` : '';
      lines.push(`  [${mode}] ${m.className} (${mCount} method rule${mCount === 1 ? '' : 's'}, hits=${m.hits || 0})${note}`);
    }
  }

  const activeOverrides = methodOverrides.filter((o) => o.enabled !== false);
  if (activeOverrides.length) {
    lines.push('');
    lines.push(`--- Active Method Return Overrides (${activeOverrides.length}) ---`);
    for (const o of activeOverrides) {
      lines.push(`  ${o.target} -> ${o.throwClass ? `throws ${o.throwClass}` : JSON.stringify(o.value)} (hits=${o.hits || 0})`);
    }
  }

  if (routes.length) {
    lines.push('');
    lines.push(`--- Registered HTTP Routes (${routes.length}) ---`);
    for (const r of routes) {
      lines.push(`  ${r.httpMethod.padEnd(6)} ${r.uri}  ->  ${r.controller}.${r.methodName}()`);
    }
  }

  if (beans.length) {
    lines.push('');
    lines.push(`--- Micronaut Beans (${beans.length}) ---`);
    for (const b of beans) {
      const mockTag = b.mockMode ? ` [MOCK:${b.mockMode}]` : '';
      lines.push(`  ${b.className} ${(b.annotations || []).join(' ')}${mockTag}`.trimEnd());
    }
  }

  lines.push('');
  lines.push(`--- Network Summary ---`);
  lines.push(`  Inbound: ${networkStats.inbound || 0} · Outbound: ${networkStats.outbound || 0} · Mocked: ${networkStats.mocked || 0} · Blocked: ${networkStats.blocked || 0}`);

  if (recentTrace.length) {
    lines.push('');
    lines.push(`--- Recent Execution Trace (last ${Math.min(recentTrace.length, 20)}) ---`);
    for (const t of recentTrace.slice(-20)) {
      lines.push(`  ${new Date(t.at).toISOString().slice(11, 23)} ${t.message}`);
    }
  }

  if (recentLogs.length) {
    lines.push('');
    lines.push(`--- Recent Application Logs (last ${Math.min(recentLogs.length, 20)}) ---`);
    for (const l of recentLogs.slice(-20)) {
      lines.push(`  ${new Date(l.at).toISOString().slice(11, 23)} [${l.level}] ${l.logger}: ${l.message}`);
    }
  }

  return lines.join('\n');
}

export function buildCompactSummary(data) {
  const out = [];
  out.push(`MICRONAUT BROWSER LAB · ${String(data.status || 'inactive').toUpperCase()}`);
  out.push(`ENGINE: ${data.engine || 'browser-js'}${data.javaVersion ? ` (Java ${data.javaVersion})` : ''}`);
  if (data.jarSummary) out.push(`JAR: ${data.jarSummary.fileName} (${data.jarSummary.appClassesCount} app classes)`);
  out.push(`SERVICE: ${data.appName || '-'} · port ${data.port} · exposed=${data.relayState?.serviceUrl || 'none'}`);
  out.push(`ROUTES: ${data.routes?.length || 0} · BEANS: ${data.beans?.length || 0} · TOLERANT: ${data.tolerantMode}`);
  if (data.memory) {
    if (Number.isFinite(data.memory.heapObjects)) {
      out.push(`MEMORY: ${data.memory.heapObjects}/${data.memory.maxHeapObjects ?? '?'} objs (~${formatBytes(data.memory.estimatedHeapBytes || 0)})`);
    } else if (Number.isFinite(data.memory.usedHeapBytes) || Number.isFinite(data.memory.maxHeapBytes)) {
      const used = formatBytes(data.memory.usedHeapBytes || 0);
      const max = Number.isFinite(data.memory.maxHeapBytes) ? formatBytes(data.memory.maxHeapBytes) : 'unbounded';
      out.push(`MEMORY: ${used} / ${max} heap${data.memory.loadedClasses !== undefined ? ` (${data.memory.loadedClasses} classes)` : ''}`);
    }
  }
  const activeMocks = (data.classMocks || []).filter((m) => m && m.enabled !== false);
  if (activeMocks.length) {
    const preview = activeMocks.slice(0, 3).map((m) => {
      const mCount = Array.isArray(m.methods) ? m.methods.length : (Number(m.methodCount) || 0);
      return `${m.className}[${m.mode || 'stub'}:${mCount}m,hits=${m.hits || 0}]`;
    }).join(', ');
    out.push(`CLASS MOCKS: ${activeMocks.length} (${preview}${activeMocks.length > 3 ? ', …' : ''})`);
  }
  if (data.debuggerState?.attached) {
    const bpCount = Array.isArray(data.debuggerState.breakpoints)
      ? data.debuggerState.breakpoints.length
      : (Number(data.debuggerState.breakpointCount) || 0);
    out.push(`DEBUGGER: attached (${data.debuggerState.paused ? 'paused' : 'running'}, breakpoints=${bpCount})`);
  }
  if (data.stubbedApis?.length) out.push(`STUBS RAN: ${data.stubbedApis.length} (${data.stubbedApis.slice(0, 3).map((s) => s.symbol).join(', ')})`);
  if (data.lastError) {
    out.push('');
    out.push(`ERROR: ${data.lastError.name}: ${data.lastError.message}`);
    if (data.lastError.javaStack?.length) out.push(formatJavaStack(data.lastError.javaStack.slice(0, 8)));
  }
  return out.join('\n');
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}
