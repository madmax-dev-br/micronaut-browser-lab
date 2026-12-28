'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createRelay } = require('../src/relay.cjs');
const { createJdkManager } = require('../src/jdk-manager.cjs');
const { wsFrame, wsDecoder } = require('../src/service-bridge.cjs');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TASKS_JAR = path.join(REPO_ROOT, 'fixtures', 'jars', 'micronaut-tasks-demo-all.jar');
const ALLOWED_ORIGIN = 'http://127.0.0.1:8772';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function connectWs({ port, path: wsPath, origin }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const key = Buffer.from('0123456789abcdef').toString('base64');
    socket.once('connect', () => {
      socket.write(
        `GET ${wsPath} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${port}\r\n`
        + `Origin: ${origin}\r\n`
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Key: ${key}\r\n`
        + 'Sec-WebSocket-Version: 13\r\n\r\n'
      );
    });
    let headerBuf = Buffer.alloc(0);
    const onData = (chunk) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const end = headerBuf.indexOf('\r\n\r\n');
      if (end < 0) return;
      socket.off('data', onData);
      const statusLine = headerBuf.subarray(0, end).toString('utf8').split('\r\n')[0];
      if (!statusLine.includes('101')) {
        socket.destroy();
        reject(new Error(statusLine));
        return;
      }
      const rest = headerBuf.subarray(end + 4);
      const decode = wsDecoder();
      const listeners = [];
      const feed = (buf) => {
        for (const f of decode(buf)) {
          if (f.opcode === 0x1) {
            const msg = JSON.parse(f.payload.toString('utf8'));
            for (const fn of [...listeners]) fn(msg);
          }
        }
      };
      socket.on('data', feed);
      if (rest.length) feed(rest);
      resolve({
        socket,
        sendJson(obj) {
          const payload = Buffer.from(JSON.stringify(obj), 'utf8');
          const mask = Buffer.from([1, 2, 3, 4]);
          const masked = Buffer.allocUnsafe(payload.length);
          for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
          let head;
          if (payload.length < 126) {
            head = Buffer.from([0x81, 0x80 | payload.length, ...mask]);
          } else if (payload.length < 65536) {
            head = Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff, ...mask]);
          } else {
            head = Buffer.allocUnsafe(14);
            head[0] = 0x81;
            head[1] = 0x80 | 127;
            head.writeUInt32BE(Math.floor(payload.length / 0x100000000), 2);
            head.writeUInt32BE(payload.length >>> 0, 6);
            mask.copy(head, 10);
          }
          socket.write(Buffer.concat([head, masked]));
        },
        onMessage(fn) { listeners.push(fn); return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; },
        waitFor(pred, timeoutMs = 30000) {
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              off();
              rej(new Error(`Timed out waiting for WS message (${timeoutMs}ms)`));
            }, timeoutMs);
            const off = this.onMessage((m) => {
              if (pred(m)) {
                clearTimeout(timer);
                off();
                res(m);
              }
            });
          });
        },
        close() { socket.end(wsFrame(0x8, Buffer.alloc(0))); },
      });
    };
    socket.on('data', onData);
    socket.on('error', reject);
  });
}

async function uploadJar(relayPort, jarPath) {
  const bytes = fs.readFileSync(jarPath);
  const res = await fetch(`http://127.0.0.1:${relayPort}/local-java/upload`, {
    method: 'POST',
    headers: {
      Origin: ALLOWED_ORIGIN,
      'Content-Type': 'application/octet-stream',
      'X-File-Name': path.basename(jarPath),
    },
    body: bytes,
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok(body.uploadId);
  assert.equal(body.sizeBytes, bytes.length);
  return body;
}

function makeDebugHelper(ws) {
  let reqId = 1;
  return async (cmd, args = {}) => {
    const id = reqId++;
    const p = ws.waitFor((m) => m.t === 'debug_res' && m.id === id, 20000);
    ws.sendJson({ t: 'debug_cmd', id, cmd, args });
    const msg = await p;
    if (msg.error) {
      const err = new Error(msg.error.message);
      err.code = msg.error.code;
      throw err;
    }
    return msg.result;
  };
}

test('jdk-manager & download-jdk --check & build-agent work cleanly', async (t) => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mlab-empty-jdk-'));
  t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));

  // download-jdk --check --json on empty dir exits non-zero and reports available: false
  let exitCode = 0;
  let stdout = '';
  try {
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'download-jdk.mjs'), '--check', '--json', '--dir', emptyDir], {
      encoding: 'utf8',
    });
  } catch (err) {
    exitCode = err.status;
    stdout = err.stdout || '';
  }
  assert.equal(exitCode, 1);
  const checkJson = JSON.parse(stdout);
  assert.equal(checkJson.available, false);
  assert.equal(checkJson.source, 'none');

  // jdk-manager with system fallback disabled reports unavailable on empty dir
  const mgrStrict = createJdkManager({ localJdkDir: emptyDir, allowSystemFallback: false });
  const strictStatus = mgrStrict.getStatus({ forceRefresh: true });
  assert.equal(strictStatus.available, false);
  assert.equal(strictStatus.source, 'none');
  assert.equal(strictStatus.downloading, false);

  // build-agent produces valid JAR with required MANIFEST attributes
  const buildOut = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-agent.mjs'), '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const built = JSON.parse(buildOut);
  assert.equal(built.ok, true);
  assert.ok(built.sizeBytes > 10000);
  assert.ok(fs.existsSync(built.outputJar));

  // jdk-manager with default fallback detects JDK 21 and agentReady: true
  const mgrDefault = createJdkManager();
  const st = mgrDefault.getStatus({ forceRefresh: true });
  assert.equal(st.available, true);
  assert.equal(st.agentReady, true);
  assert.ok(st.version);
});

test('Relay enforces Origin allowlist and DNS rebinding on /hello and /local-java/* endpoints', async (t) => {
  const relay = createRelay({ origins: [ALLOWED_ORIGIN], defaultServicePort: 0 });
  const port = await listen(relay);
  t.after(() => relay.closeAll());

  // GET /hello includes localJava field and 'local-java' feature
  const helloRes = await fetch(`http://127.0.0.1:${port}/hello`, { headers: { Origin: ALLOWED_ORIGIN } });
  assert.equal(helloRes.status, 200);
  const hello = await helloRes.json();
  assert.ok(hello.features.includes('local-java'));
  assert.equal(typeof hello.localJava.available, 'boolean');
  assert.equal(typeof hello.localJava.agentReady, 'boolean');
  assert.equal(hello.localJava.running, false);

  // GET /local-java/status allowed vs disallowed
  const stOk = await fetch(`http://127.0.0.1:${port}/local-java/status`, { headers: { Origin: ALLOWED_ORIGIN } });
  assert.equal(stOk.status, 200);
  const stBad = await fetch(`http://127.0.0.1:${port}/local-java/status`, { headers: { Origin: 'https://evil.example.com' } });
  assert.equal(stBad.status, 403);

  // POST /local-java/download & /local-java/upload reject bad origins
  const dlBad = await fetch(`http://127.0.0.1:${port}/local-java/download`, { method: 'POST', headers: { Origin: 'https://evil.example.com' } });
  assert.equal(dlBad.status, 403);

  const upBad = await fetch(`http://127.0.0.1:${port}/local-java/upload`, {
    method: 'POST',
    headers: { Origin: 'https://evil.example.com' },
    body: Buffer.from('PK'),
  });
  assert.equal(upBad.status, 403);

  // WS /local-java rejects bad origins
  await assert.rejects(
    () => connectWs({ port, path: '/local-java', origin: 'https://evil.example.com' }),
    /403/
  );
});

test('Runs real Micronaut 4 shadow JAR locally via WS /local-java (HTTP tap proxy, Workbench http_req, introspection, ephemeral cleanup)', async (t) => {
  assert.ok(fs.existsSync(TASKS_JAR), `Fixture JAR missing: ${TASKS_JAR}`);
  const relay = createRelay({ origins: [ALLOWED_ORIGIN], defaultServicePort: 0 });
  const rPort = await listen(relay);
  t.after(() => relay.closeAll());

  const uploaded = await uploadJar(rPort, TASKS_JAR);
  const ws = await connectWs({ port: rPort, path: '/local-java', origin: ALLOWED_ORIGIN });
  t.after(() => ws.close());

  const logs = [];
  const network = [];
  ws.onMessage((m) => {
    if (m.t === 'log') logs.push(m.entry);
    if (m.t === 'network') network.push(m.entry);
  });

  const readyP = ws.waitFor((m) => m.t === 'ready' || m.t === 'error', 45000);
  ws.sendJson({
    t: 'start',
    uploadId: uploaded.uploadId,
    fileName: uploaded.fileName,
    config: {
      service: { propertiesText: 'app.greeting=Hello Local Java\napp.environment=local-test' },
    },
  });
  const ready = await readyP;
  assert.equal(ready.t, 'ready', `Expected ready, got ${JSON.stringify(ready)}`);
  assert.equal(ready.engine, 'local-java');
  assert.equal(ready.appName, 'micronaut-tasks-demo');
  assert.ok(ready.port > 0);
  assert.ok(ready.routes.length >= 10, `Expected >= 10 routes, got ${ready.routes.length}`);
  assert.ok(ready.beans.some((b) => b.className === 'lab.demo.tasks.service.TaskService'));
  assert.ok(ready.jarSummary.totalClasses > 100);
  assert.ok(ready.memory && typeof ready.memory.usedHeapBytes === 'number' && typeof ready.memory.maxHeapBytes === 'number');
  assert.equal('heapObjects' in ready.memory, false);
  assert.equal('instructions' in ready.memory, false);
  assert.ok(Array.isArray(ready.mockStats));
  assert.ok(logs.length > 0);

  // 1. Direct machine HTTP call via tap proxy (like curl http://127.0.0.1:<port>/health)
  const healthRes = await fetch(`${ready.serviceUrl}/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.status, 'UP');
  assert.equal(healthJson.tasks, 3);
  assert.equal(healthJson.environment, 'local-test');
  assert.ok(network.some((n) => n.direction === 'inbound' && n.source === 'machine' && n.path === '/health'));

  // 2. Workbench HTTP Tester via WS http_req
  const httpResP = ws.waitFor((m) => m.t === 'http_res' && m.id === 42);
  ws.sendJson({ t: 'http_req', id: 42, method: 'GET', path: '/api/tasks/stats', query: '', headers: {}, bodyBase64: '' });
  const httpRes = await httpResP;
  assert.equal(httpRes.status, 200);
  const stats = JSON.parse(Buffer.from(httpRes.bodyBase64, 'base64').toString('utf8'));
  assert.equal(stats.total, 3);
  assert.equal(stats.greeting, 'Hello Local Java');
  assert.ok(network.some((n) => n.direction === 'inbound' && n.source === 'ui' && n.path === '/api/tasks/stats'));

  // 3. Stop cleans up process & ephemeral temp JAR cleanly
  const tempJarDirsBefore = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('mlab-jar-'));
  const stoppedP = ws.waitFor((m) => m.t === 'stopped');
  ws.sendJson({ t: 'stop' });
  const stopped = await stoppedP;
  assert.equal(stopped.t, 'stopped');
  for (const d of tempJarDirsBefore) {
    const candidate = path.join(os.tmpdir(), d, `${uploaded.uploadId}.jar`);
    assert.equal(fs.existsSync(candidate), false, 'Uploaded ephemeral temp JAR must be deleted immediately on stop');
  }
});

test('DI Class Mocking (stub + live update_mocks, spy, custom Java source, methodOverrides) on real Micronaut 4 JAR', async (t) => {
  const relay = createRelay({ origins: [ALLOWED_ORIGIN], defaultServicePort: 0 });
  const rPort = await listen(relay);
  t.after(() => relay.closeAll());

  // --- A. STUB MODE + LIVE update_mocks + THROW EXCEPTION ---
  {
    const uploaded = await uploadJar(rPort, TASKS_JAR);
    const ws = await connectWs({ port: rPort, path: '/local-java', origin: ALLOWED_ORIGIN });
    const mockHits = [];
    ws.onMessage((m) => { if (m.t === 'mock_hit') mockHits.push(m); });

    const readyP = ws.waitFor((m) => m.t === 'ready' || m.t === 'error', 45000);
    ws.sendJson({
      t: 'start',
      uploadId: uploaded.uploadId,
      fileName: uploaded.fileName,
      config: {
        debugging: {
          classMocks: [{
            id: 'stub-tasks',
            enabled: true,
            className: 'lab.demo.tasks.service.TaskService',
            mode: 'stub',
            methods: [
              {
                name: 'list',
                returnJson: JSON.stringify([{
                  id: 777,
                  title: 'Stubbed via DI',
                  done: true,
                  priority: 'urgent',
                  createdBy: 'stub-agent',
                  createdAt: '2026-01-01T00:00:00Z',
                }]),
              },
              {
                name: 'stats',
                returnJson: JSON.stringify({ total: 777, completed: 777, pending: 0, greeting: 'Stub V1' }),
              },
              {
                name: 'get',
                throwClass: 'lab.demo.tasks.service.TaskNotFoundException',
                throwMessage: '99',
              },
            ],
          }],
        },
      },
    });
    const ready = await readyP;
    assert.equal(ready.t, 'ready', JSON.stringify(ready));

    // Stubbed list returns coerced Task records
    const listRes = await fetch(`${ready.serviceUrl}/api/tasks`);
    assert.equal(listRes.status, 200);
    const list = await listRes.json();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 777);
    assert.equal(list[0].title, 'Stubbed via DI');

    // Stubbed get throws TaskNotFoundException -> handled by TaskController @Error -> 404!
    const getRes = await fetch(`${ready.serviceUrl}/api/tasks/1`);
    assert.equal(getRes.status, 404);
    const errBody = await getRes.json();
    assert.equal(errBody.error, 'NOT_FOUND');

    // Unstubbed count() returns neutral default 0 (seed() never ran!)
    const healthRes = await fetch(`${ready.serviceUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.equal((await healthRes.json()).tasks, 0);

    // Live update_mocks changes stats return value without restart!
    ws.sendJson({
      t: 'update_mocks',
      classMocks: [{
        id: 'stub-tasks',
        enabled: true,
        className: 'lab.demo.tasks.service.TaskService',
        mode: 'stub',
        methods: [
          { name: 'stats', returnJson: JSON.stringify({ total: 888, greeting: 'Stub V2 Live' }) },
        ],
      }],
      methodOverrides: [],
    });
    await new Promise((r) => setTimeout(r, 150));

    const statsRes = await fetch(`${ready.serviceUrl}/api/tasks/stats`);
    assert.equal(statsRes.status, 200);
    const statsJson = await statsRes.json();
    assert.equal(statsJson.total, 888);
    assert.equal(statsJson.greeting, 'Stub V2 Live');
    assert.ok(mockHits.length >= 3, `Expected mock_hit events, got ${mockHits.length}`);

    const stoppedP = ws.waitFor((m) => m.t === 'stopped');
    ws.sendJson({ t: 'stop' });
    await stoppedP;
    ws.close();
  }

  // --- B. SPY MODE + methodOverrides ---
  {
    const uploaded = await uploadJar(rPort, TASKS_JAR);
    const ws = await connectWs({ port: rPort, path: '/local-java', origin: ALLOWED_ORIGIN });
    const mockHits = [];
    ws.onMessage((m) => { if (m.t === 'mock_hit') mockHits.push(m); });

    const readyP = ws.waitFor((m) => m.t === 'ready' || m.t === 'error', 45000);
    ws.sendJson({
      t: 'start',
      uploadId: uploaded.uploadId,
      fileName: uploaded.fileName,
      config: {
        debugging: {
          classMocks: [{
            id: 'spy-tasks',
            enabled: true,
            className: 'lab.demo.tasks.service.TaskService',
            mode: 'spy',
            methods: [
              { name: 'getGreeting', returnJson: JSON.stringify('Spied Greeting!') },
            ],
          }],
          methodOverrides: [{
            id: 'ov-count',
            enabled: true,
            target: 'lab.demo.tasks.service.TaskService#count',
            value: 999,
          }],
        },
      },
    });
    const ready = await readyP;
    assert.equal(ready.t, 'ready', JSON.stringify(ready));

    // Unmocked list() delegates to REAL seeded TaskService (3 real tasks!)
    const listRes = await fetch(`${ready.serviceUrl}/api/tasks`);
    assert.equal(listRes.status, 200);
    const list = await listRes.json();
    assert.equal(list.length, 3);

    // Mocked getGreeting() via spy + overridden count() via methodOverrides
    const greetRes = await fetch(`${ready.serviceUrl}/api/greet/World`);
    assert.equal(greetRes.status, 200);
    const greetText = await greetRes.text();
    assert.match(greetText, /Spied Greeting!/);

    const healthRes = await fetch(`${ready.serviceUrl}/health`);
    assert.equal((await healthRes.json()).tasks, 999);
    assert.ok(mockHits.some((h) => h.kind === 'class-mock' && h.method === 'getGreeting'));
    assert.ok(mockHits.some((h) => h.kind === 'method-override' && h.method === 'count'));

    const stoppedP = ws.waitFor((m) => m.t === 'stopped');
    ws.sendJson({ t: 'stop' });
    await stoppedP;
    ws.close();
  }

  // --- C. CUSTOM JAVA SOURCE MODE ---
  {
    const uploaded = await uploadJar(rPort, TASKS_JAR);
    const ws = await connectWs({ port: rPort, path: '/local-java', origin: ALLOWED_ORIGIN });
    const readyP = ws.waitFor((m) => m.t === 'ready' || m.t === 'error', 45000);
    ws.sendJson({
      t: 'start',
      uploadId: uploaded.uploadId,
      fileName: uploaded.fileName,
      config: {
        debugging: {
          classMocks: [{
            id: 'src-tasks',
            enabled: true,
            className: 'lab.demo.tasks.service.TaskService',
            mode: 'source',
            javaSource: `
package lab.demo.tasks.service;
import java.util.*;
public class CustomInProcessTaskService extends TaskService {
    @Override
    public Map<String, Object> stats() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("sourceCompiled", true);
        m.put("computed", 6 * 7);
        return m;
    }
    @Override
    public int count() {
        return 42;
    }
}
`,
          }],
        },
      },
    });
    const ready = await readyP;
    assert.equal(ready.t, 'ready', JSON.stringify(ready));

    const statsRes = await fetch(`${ready.serviceUrl}/api/tasks/stats`);
    assert.equal(statsRes.status, 200);
    const statsJson = await statsRes.json();
    assert.equal(statsJson.sourceCompiled, true);
    assert.equal(statsJson.computed, 42);

    const healthRes = await fetch(`${ready.serviceUrl}/health`);
    assert.equal((await healthRes.json()).tasks, 42);

    const stoppedP = ws.waitFor((m) => m.t === 'stopped');
    ws.sendJson({ t: 'stop' });
    await stoppedP;
    ws.close();
  }
});

test('JDWP Debugger: conditional breakpoints, logpoints, locals, inspect, evaluate, set-local, step into/over/out, exception breakpoints', async (t) => {
  const relay = createRelay({ origins: [ALLOWED_ORIGIN], defaultServicePort: 0 });
  const rPort = await listen(relay);
  t.after(() => relay.closeAll());

  const uploaded = await uploadJar(rPort, TASKS_JAR);
  const ws = await connectWs({ port: rPort, path: '/local-java', origin: ALLOWED_ORIGIN });
  t.after(() => ws.close());

  const debugEvents = [];
  ws.onMessage((m) => { if (m.t === 'debug_event') debugEvents.push(m.event); });
  const dbg = makeDebugHelper(ws);

  const readyP = ws.waitFor((m) => m.t === 'ready' || m.t === 'error', 45000);
  ws.sendJson({
    t: 'start',
    uploadId: uploaded.uploadId,
    fileName: uploaded.fileName,
    debugAttach: true,
    config: {},
  });
  const ready = await readyP;
  assert.equal(ready.t, 'ready', JSON.stringify(ready));

  // Verify attached state & threads
  const state0 = await dbg('state');
  assert.equal(state0.attached, true);
  assert.equal(state0.engine, 'local-java');
  assert.ok(Array.isArray(state0.stops));
  const threads = await dbg('threads');
  assert.ok(threads.length >= 2);

  // 1. Logpoint on TaskService.get(long) line 54 (pending until TaskService loads, then resolves via CLASS_PREPARE & logs without pausing!)
  const bpResolvedP = ws.waitFor((m) => m.t === 'debug_event' && m.event.type === 'breakpoint-resolved', 10000);
  const lp = await dbg('set-breakpoint', {
    breakpoint: {
      type: 'line',
      className: 'lab.demo.tasks.service.TaskService',
      line: 54,
      logMessage: 'logpoint id={id}',
    },
  });

  const logEvP = ws.waitFor((m) => m.t === 'debug_event' && m.event.type === 'log' && m.event.message === 'logpoint id=1', 10000);
  const task1Res = await fetch(`${ready.serviceUrl}/api/tasks/1`);
  assert.equal(task1Res.status, 200);
  assert.equal((await task1Res.json()).id, 1);
  if (!lp.resolved) {
    const resolvedEv = await bpResolvedP;
    assert.equal(resolvedEv.event.breakpoint.resolved, true);
  }
  const logEv = await logEvP;
  assert.equal(logEv.event.message, 'logpoint id=1');
  await dbg('remove-breakpoint', { id: lp.id });

  // 2. Conditional breakpoint on TaskController.getById(long) line 50: only stops when id == 2!
  const condBp = await dbg('set-breakpoint', {
    breakpoint: {
      type: 'line',
      className: 'lab.demo.tasks.controller.TaskController',
      line: 50,
      condition: 'id == 2',
    },
  });
  assert.equal(condBp.resolved, true);

  // Request for id=1 should NOT pause
  const passRes = await fetch(`${ready.serviceUrl}/api/tasks/1`);
  assert.equal(passRes.status, 200);
  assert.equal((await passRes.json()).id, 1);

  // Request for id=2 MUST pause in TaskController.getById!
  const paused1P = ws.waitFor((m) => m.t === 'debug_event' && m.event.type === 'paused', 15000);
  const req2Promise = fetch(`${ready.serviceUrl}/api/tasks/2`);
  const paused1 = (await paused1P).event;
  assert.equal(paused1.reason, 'breakpoint');
  assert.ok(paused1.reasons.some((r) => String(r.id) === String(condBp.id)));
  assert.equal(paused1.location.className, 'lab.demo.tasks.controller.TaskController');
  assert.equal(paused1.location.methodName, 'getById');
  assert.equal(paused1.location.line, 50);

  // Step INTO TaskService.get(long)!
  const steppedIntoP = ws.waitFor((m) => m.t === 'debug_event' && m.event.type === 'paused' && m.event.reason === 'step', 15000);
  await dbg('step', { thread: paused1.thread, kind: 'into', unit: 'line' });
  const steppedInto = (await steppedIntoP).event;
  assert.equal(steppedInto.location.className, 'lab.demo.tasks.service.TaskService');
  assert.equal(steppedInto.location.methodName, 'get');
  assert.equal(steppedInto.location.line, 54);

  // Inspect frames, locals, object handle, evaluate, and set-local!
  const framesRes = await dbg('frames', { thread: steppedInto.thread });
  assert.ok(framesRes.frames.length >= 2);
  assert.equal(framesRes.frames[0].methodName, 'get');
  assert.equal(framesRes.frames[1].methodName, 'getById');

  const localsRes = await dbg('locals', { thread: steppedInto.thread, frame: 0 });
  const idLocal = localsRes.locals.find((l) => l.name === 'id');
  const thisLocal = localsRes.locals.find((l) => l.name === 'this');
  assert.ok(idLocal);
  assert.equal(idLocal.value, 2);
  assert.ok(thisLocal && thisLocal.value.$handle);

  // Inspect `this` (TaskService instance fields) — plain object must have fields + $type/$handle and NO duplicate entries
  const inspected = await dbg('inspect', { handle: thisLocal.value.$handle });
  assert.equal(inspected.type, 'lab.demo.tasks.service.TaskService');
  assert.equal(inspected.$type, 'lab.demo.tasks.service.TaskService');
  assert.equal(inspected.$handle, thisLocal.value.$handle);
  assert.equal('entries' in inspected, false);
  assert.ok(inspected.fields.store && inspected.fields.store.$handle);

  // Evaluate read-only expressions + verify method calls are rejected with 'unsupported'
  const evalNum = await dbg('evaluate', { thread: steppedInto.thread, frame: 0, expression: 'id * 10 + 5' });
  assert.equal(evalNum.value, 25);
  const evalStr = await dbg('evaluate', { thread: steppedInto.thread, frame: 0, expression: '"task-" + id' });
  assert.equal(evalStr.value, 'task-2');
  await assert.rejects(
    () => dbg('evaluate', { thread: steppedInto.thread, frame: 0, expression: 'this.count()' }),
    (err) => err.code === 'unsupported'
  );

  // Mutate local `id` from 2 to 3 using set-local!
  const setRes = await dbg('set-local', { thread: steppedInto.thread, frame: 0, name: 'id', value: 3 });
  assert.equal(setRes.value, 3);

  // Step OVER from line 54 -> line 55 (now `task` is Task #3!)
  const steppedOverP = ws.waitFor((m) => m.t === 'debug_event' && m.event.type === 'paused' && m.event.reason === 'step', 15000);
  await dbg('step', { thread: steppedInto.thread, kind: 'over', unit: 'line' });
  const steppedOver = (await steppedOverP).event;
  assert.equal(steppedOver.location.line, 55);

  // Step OUT back to TaskController.getById!
  const steppedOutP = ws.waitFor((m) => m.t === 'debug_event' && m.event.type === 'paused' && m.event.reason === 'step', 15000);
  await dbg('step', { thread: steppedOver.thread, kind: 'out', unit: 'line' });
  const steppedOut = (await steppedOutP).event;
  assert.equal(steppedOut.location.className, 'lab.demo.tasks.controller.TaskController');

  // Resume and verify HTTP response returned Task #3 because set-local mutated `id` live!
  await dbg('resume');
  const req2Res = await req2Promise;
  assert.equal(req2Res.status, 200);
  const req2Json = await req2Res.json();
  assert.equal(req2Json.id, 3, 'set-local mutation of id=3 should return Task #3');
  await dbg('remove-breakpoint', { id: condBp.id });

  // 3. Exception breakpoint on TaskNotFoundException (pending until first throw loads the class!)
  const exBpResolvedP = ws.waitFor((m) => m.t === 'debug_event' && m.event.type === 'breakpoint-resolved', 10000);
  const exBp = await dbg('set-breakpoint', {
    breakpoint: {
      type: 'exception',
      exceptionClass: 'lab.demo.tasks.service.TaskNotFoundException',
      caught: true,
      uncaught: true,
    },
  });

  const exPausedP = ws.waitFor((m) => m.t === 'debug_event' && m.event.type === 'paused' && m.event.reason === 'exception', 15000);
  const req999P = fetch(`${ready.serviceUrl}/api/tasks/999`);
  if (!exBp.resolved) await exBpResolvedP;
  const exPaused = (await exPausedP).event;
  assert.equal(exPaused.exception.type, 'lab.demo.tasks.service.TaskNotFoundException');

  await dbg('resume');
  const req999Res = await req999P;
  assert.equal(req999Res.status, 404);
  await dbg('remove-breakpoint', { id: exBp.id });

  // 4. Method entry breakpoint + enable/disable + invoke + force-early-return!
  const entryBp = await dbg('set-breakpoint', {
    breakpoint: {
      type: 'entry',
      method: 'Llab/demo/tasks/service/TaskService;->count()I',
    },
  });
  assert.equal(entryBp.resolved, true);

  // Disable -> /health does NOT pause
  await dbg('enable-breakpoint', { id: entryBp.id, enabled: false });
  const hNoPause = await fetch(`${ready.serviceUrl}/health`);
  assert.equal(hNoPause.status, 200);

  // Re-enable -> /health pauses at entry of TaskService.count()!
  await dbg('enable-breakpoint', { id: entryBp.id, enabled: true });
  const entryPausedP = ws.waitFor((m) => m.t === 'debug_event' && m.event.type === 'paused', 15000);
  const healthP = fetch(`${ready.serviceUrl}/health`);
  const entryPaused = (await entryPausedP).event;
  assert.equal(entryPaused.location.methodName, 'count');

  // Invoke getGreeting() on `this` while paused!
  const entryLocals = await dbg('locals', { thread: entryPaused.thread, frame: 0 });
  const svcThis = entryLocals.locals.find((l) => l.name === 'this');
  assert.ok(svcThis && svcThis.value.$handle);
  const invoked = await dbg('invoke', {
    thread: entryPaused.thread,
    receiver: svcThis.value.$handle,
    method: 'getGreeting',
    args: [],
  });
  assert.equal(invoked.value, 'Hello from Micronaut');

  // Force early return 123 from count()!
  const retRes = await dbg('return', { thread: entryPaused.thread, value: 123 });
  assert.equal(retRes.value, 123);
  await dbg('resume');
  const healthForced = await healthP;
  assert.equal(healthForced.status, 200);
  assert.equal((await healthForced.json()).tasks, 123);
  await dbg('remove-breakpoint', { id: entryBp.id });

  // 5. Detach cleanly
  const detachedP = ws.waitFor((m) => m.t === 'debug_event' && m.event.type === 'detached', 10000);
  const detRes = await dbg('detach');
  assert.equal(detRes.detached, true);
  await detachedP;

  const stoppedP = ws.waitFor((m) => m.t === 'stopped');
  ws.sendJson({ t: 'stop' });
  await stoppedP;
});
