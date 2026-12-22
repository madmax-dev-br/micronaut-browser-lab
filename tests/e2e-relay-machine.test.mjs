// Full End-to-End Test: Real 14MB Micronaut 4 Shadow JAR running inside our JS JVM Engine +
// micronaut-lab-relay exposing it on a real 127.0.0.1:<port> + real HTTP client hitting it over TCP!

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngineSession } from '../src/worker.js';

const require = createRequire(import.meta.url);
const { createRelay } = require('../relay/src/relay.cjs');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tasksFatJar = resolve(root, 'fixtures/jars/micronaut-tasks-demo-all.jar');

function listen(server) {
  return new Promise((resolvePort) => server.listen(0, '127.0.0.1', () => resolvePort(server.address().port)));
}

test('E2E: Real Micronaut 4 shadow JAR in JS JVM is exposed as a functional HTTP service on 127.0.0.1 via relay', async (t) => {
  // 1. Start a real local upstream HTTP server (to test outbound HttpClient -> relay -> upstream!)
  const upstream = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ upstream: 'alive', path: req.url }));
  });
  const upstreamPort = await listen(upstream);
  t.after(() => new Promise((r) => upstream.close(r)));

  // 2. Start micronaut-lab-relay
  const labOrigin = 'http://127.0.0.1:8772';
  const relay = createRelay({ origins: [labOrigin], defaultServicePort: 0 });
  const relayPort = await listen(relay);
  t.after(() => relay.closeAll());
  const relayOrigin = `http://127.0.0.1:${relayPort}`;

  // 3. Boot real Micronaut 4 shadow JAR in our JVM engine (configured to use the relay for outbound HTTP)
  const session = createEngineSession({
    fetchImpl: (url, init = {}) => fetch(url, {
      ...init,
      headers: { ...(init.headers || {}), Origin: labOrigin },
    }),
  });
  const boot = await session.loadAndRun({
    bytes: readFileSync(tasksFatJar),
    fileName: 'micronaut-tasks-demo-all.jar',
    config: {
      service: {
        propertiesText: `app.upstream-url=http://127.0.0.1:${upstreamPort}/v1/real-upstream`,
      },
      relayConnectedOrigin: relayOrigin,
      execution: { tolerantMode: 'off' },
    },
  });

  // 4. Connect to relay ws://127.0.0.1:<relayPort>/service using Node's native WebSocket!
  const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/service`, {
    headers: { Origin: labOrigin },
  });
  t.after(() => ws.close());

  const exposed = await new Promise((resolveReady, rejectReady) => {
    ws.addEventListener('error', (e) => rejectReady(new Error(e.message || 'WS error')));
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({
        t: 'hello',
        v: 1,
        appName: boot.appName,
        port: 0, // ephemeral free local port
        routes: boot.routes,
      }));
    });
    ws.addEventListener('message', async (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.t === 'ready') {
        resolveReady(msg);
      } else if (msg.t === 'http_req') {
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

  assert.match(exposed.serviceUrl, /^http:\/\/127\.0\.0\.1:\d+$/);

  // 5. Call the exposed Micronaut service directly on the machine over real TCP/HTTP!
  const rHealth = await fetch(`${exposed.serviceUrl}/health`);
  assert.equal(rHealth.status, 200);
  assert.equal(rHealth.headers.get('x-micronaut-service'), 'micronaut-tasks-demo');
  assert.equal((await rHealth.json()).status, 'UP');

  const rCreate = await fetch(`${exposed.serviceUrl}/api/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Actor': 'curl-machine' },
    body: JSON.stringify({ title: 'Called from real TCP socket', priority: 'high' }),
  });
  assert.equal(rCreate.status, 201);
  assert.equal(rCreate.headers.get('x-created-by'), 'curl-machine');
  const created = await rCreate.json();
  assert.equal(created.id, 4);
  assert.equal(created.title, 'Called from real TCP socket');

  const rGet = await fetch(`${exposed.serviceUrl}/api/tasks/4`);
  assert.equal(rGet.status, 200);
  assert.equal((await rGet.json()).createdBy, 'curl-machine');

  // 6. Full round-trip: Machine -> Relay -> Browser JVM Micronaut Controller -> java.net.http.HttpClient -> Relay -> Real Local Upstream Server!
  const rUpstream = await fetch(`${exposed.serviceUrl}/api/upstream`);
  assert.equal(rUpstream.status, 200);
  const upData = await rUpstream.json();
  assert.equal(upData.ok, true);
  assert.equal(upData.upstreamStatus, 200);
  assert.deepEqual(JSON.parse(upData.upstreamBody), { upstream: 'alive', path: '/v1/real-upstream' });
});
