#!/usr/bin/env node
// Oracle comparison: runs the EXACT SAME compiled Micronaut 4 shadow JAR on:
//   (A) Real OpenJDK 21 (`java -jar fixtures/jars/micronaut-tasks-demo-all.jar`)
//   (B) Micronaut Browser Lab JVM Engine + Local Relay on 127.0.0.1
// and asserts identical HTTP statuses, @ServerFilter headers, and JSON payloads!

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngineSession } from '../src/worker.js';

const require = createRequire(import.meta.url);
const { createRelay } = require('../relay/src/relay.cjs');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const jarPath = resolve(root, 'fixtures/jars/micronaut-tasks-demo-all.jar');
const oraclePort = 18081;

async function waitForHealth(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function normalizeDynamic(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(normalizeDynamic);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'uptimeMs') out[k] = '<uptime>';
    else if (k === 'createdAt') out[k] = '<timestamp>';
    else if (k === 'javaVersion' || k === 'javaVendor') out[k] = '<jvm>';
    else out[k] = normalizeDynamic(v);
  }
  return out;
}

async function runScenario(baseUrl) {
  const results = [];
  const call = async (label, method, path, opts = {}) => {
    const r = await fetch(`${baseUrl}${path}`, { method, ...opts });
    const text = await r.text();
    let parsed = text;
    try { parsed = normalizeDynamic(JSON.parse(text)); } catch { /* plain text */ }
    results.push({
      label,
      status: r.status,
      serviceHeader: r.headers.get('x-micronaut-service'),
      pathHeader: r.headers.get('x-request-path'),
      createdBy: r.headers.get('x-created-by'),
      body: parsed,
    });
  };

  await call('health', 'GET', '/health');
  await call('list-initial', 'GET', '/api/tasks');
  await call('list-filtered', 'GET', '/api/tasks?done=false&q=bytecode');
  await call('create', 'POST', '/api/tasks', {
    headers: { 'Content-Type': 'application/json', 'X-Actor': 'oracle-check' },
    body: JSON.stringify({ title: 'Oracle parity task', priority: 'HIGH' }),
  });
  await call('update', 'PUT', '/api/tasks/4', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ done: true }),
  });
  await call('stats', 'GET', '/api/tasks/stats');
  await call('delete', 'DELETE', '/api/tasks/4');
  await call('not-found-error', 'GET', '/api/tasks/4');
  await call('bad-request-error', 'POST', '/api/tasks', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '   ' }),
  });
  await call('greet-shout', 'GET', '/api/greet/Micronaut?shout=true');
  return results;
}

console.log('==> 1/3 Booting real OpenJDK 21 oracle (java -jar micronaut-tasks-demo-all.jar)...');
const javaProc = spawn('java', [`-Dmicronaut.server.port=${oraclePort}`, '-jar', jarPath], {
  stdio: ['ignore', 'ignore', 'ignore'],
});

const relay = createRelay({ origins: ['http://127.0.0.1:8772'], defaultServicePort: 0 });
let ws = null;

try {
  await waitForHealth(`http://127.0.0.1:${oraclePort}/health`);
  const oracleResults = await runScenario(`http://127.0.0.1:${oraclePort}`);
  console.log(`    Oracle ran ${oracleResults.length} HTTP scenarios on OpenJDK 21.`);

  console.log('==> 2/3 Booting EXACT SAME JAR inside Micronaut Browser Lab JVM + Local Relay...');
  const relayPort = await new Promise((r) => relay.listen(0, '127.0.0.1', () => r(relay.address().port)));
  const session = createEngineSession();
  const boot = await session.loadAndRun({
    bytes: readFileSync(jarPath),
    fileName: 'micronaut-tasks-demo-all.jar',
    config: { execution: { tolerantMode: 'off' } },
  });

  ws = new WebSocket(`ws://127.0.0.1:${relayPort}/service`, { headers: { Origin: 'http://127.0.0.1:8772' } });
  const exposed = await new Promise((resolveReady, rejectReady) => {
    ws.addEventListener('error', (e) => rejectReady(new Error(e.message || 'WS error')));
    ws.addEventListener('open', () => ws.send(JSON.stringify({ t: 'hello', v: 1, appName: boot.appName, port: 0, routes: boot.routes })));
    ws.addEventListener('message', async (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.t === 'ready') resolveReady(msg);
      else if (msg.t === 'http_req') {
        const bodyBuf = msg.bodyBase64 ? Buffer.from(msg.bodyBase64, 'base64') : null;
        const res = await session.handleRequest({
          method: msg.method,
          path: msg.path,
          query: msg.query,
          headers: msg.headers,
          bodyText: bodyBuf ? bodyBuf.toString('utf8') : null,
          source: 'machine',
        });
        ws.send(JSON.stringify({
          t: 'http_res',
          id: msg.id,
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
          bodyBase64: Buffer.from(res.bodyBytes).toString('base64'),
        }));
      }
    });
  });

  const labResults = await runScenario(exposed.serviceUrl);
  console.log(`    Lab + Relay ran ${labResults.length} HTTP scenarios at ${exposed.serviceUrl}.`);

  console.log('==> 3/3 Comparing OpenJDK 21 oracle vs Micronaut Browser Lab...');
  for (let i = 0; i < oracleResults.length; i++) {
    assert.deepEqual(labResults[i], oracleResults[i], `Mismatch on scenario '${oracleResults[i].label}'`);
    console.log(`    [MATCH] ${oracleResults[i].label} -> HTTP ${labResults[i].status}`);
  }
  console.log('\nPASS: 100% parity between OpenJDK 21 (java -jar) and Micronaut Browser Lab + Local Relay!');
} finally {
  if (ws) ws.close();
  await relay.closeAll();
  javaProc.kill('SIGTERM');
}
