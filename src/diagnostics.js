// Structured Diagnostics & Compact Summary builder (modeled on apk-browser-lab).

import { formatJavaStack } from './jvm/runtime-types.js';

export function buildDiagnosticsReport({
  jarSummary = null,
  status = 'inactive',
  appName = null,
  port = 8080,
  profiles = [],
  tolerantMode = 'off',
  memory = null,
  beans = [],
  routes = [],
  stubbedApis = [],
  methodOverrides = [],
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
  if (jarSummary) {
    lines.push(`JAR: ${jarSummary.fileName} (${formatBytes(jarSummary.sizeBytes)}, ${jarSummary.totalClasses} classes, ${jarSummary.appClassesCount} app classes, fatJar=${jarSummary.isFatJar})`);
    lines.push(`Main-Class: ${jarSummary.mainClass || '(none)'}`);
  }
  lines.push(`Service: ${appName || '(none)'} · virtual port ${port} · profiles=[${profiles.join(', ')}]`);
  lines.push(`Execution: tolerantMode=${tolerantMode}`);
  if (relayState) {
    lines.push(`Local Relay: ${relayState.connected ? `connected (${relayState.relayOrigin})` : 'disconnected'}`);
    lines.push(`Machine Endpoint: ${relayState.serviceUrl || 'not exposed'}`);
  }
  if (memory) {
    lines.push(`Memory: ${memory.heapObjects.toLocaleString()} / ${memory.maxHeapObjects.toLocaleString()} objects (~${formatBytes(memory.estimatedHeapBytes)}), ${memory.loadedClasses} loaded classes, ${memory.instructions.toLocaleString()} instructions`);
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
      lines.push(`  ${b.className} ${b.annotations.join(' ')}`);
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
  if (data.jarSummary) out.push(`JAR: ${data.jarSummary.fileName} (${data.jarSummary.appClassesCount} app classes)`);
  out.push(`SERVICE: ${data.appName || '-'} · port ${data.port} · exposed=${data.relayState?.serviceUrl || 'none'}`);
  out.push(`ROUTES: ${data.routes?.length || 0} · BEANS: ${data.beans?.length || 0} · TOLERANT: ${data.tolerantMode}`);
  if (data.memory) {
    out.push(`MEMORY: ${data.memory.heapObjects}/${data.memory.maxHeapObjects} objs (~${formatBytes(data.memory.estimatedHeapBytes)})`);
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
