// End-to-End Tests:
// 1. Real 14MB Micronaut 4 Shadow JAR running inside our JS JVM Engine + micronaut-lab-relay exposing it on 127.0.0.1:<port>.
// 2. RelayServiceClient multi-version Local Java download, inspect, upload jarAnalysis, and WS start (javaMajor + autoDownload).
// 3. JAR-aware Runtime Planner (auto-download for ServiceLoader / Java 25, thin JAR routing, auto-recovery, offline guidance).
// 4. Diagnostics report & compact summary with JAR analysis and installed local JDK versions.
// 5. Post-merge live integration with src/zip/jar-analyzer.js + relay /local-java/inspect & /local-java/upload.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngineSession } from '../src/worker.js';
import {
  RelayServiceClient,
  findCompatibleInstalledJdk,
  normalizeLocalJavaStatus,
  parseJavaMajor,
} from '../src/relay-client.js';
import {
  planJarExecution,
  isRecoverableBrowserVmError,
  buildOfflineLocalJavaGuidance,
  buildDownloadReason,
  mergeJarAnalyses,
} from '../src/ui/runtime-planner.js';
import { buildDiagnosticsReport, buildCompactSummary } from '../src/diagnostics.js';

const require = createRequire(import.meta.url);
const { createRelay } = require('../relay/src/relay.cjs');
const { wsFrame, wsDecoder } = require('../relay/src/service-bridge.cjs');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tasksFatJar = resolve(root, 'fixtures/jars/micronaut-tasks-demo-all.jar');
const tasksThinJar = resolve(root, 'fixtures/jars/micronaut-tasks-demo-thin.jar');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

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

test('RelayServiceClient: multi-version downloadLocalJava polling, inspectLocalJavaJar, and startLocalJavaJar javaMajor/autoDownload', async (t) => {
  let statusPollCount = 0;
  let lastDownloadBody = null;
  let lastStartMsg = null;
  const mockJarAnalysis = {
    fileName: 'spi-java25-app.jar',
    sizeBytes: 64,
    totalClasses: 240,
    appClassesCount: 12,
    mainClass: 'demo.spi.Application',
    hasMicronautRuntime: true,
    hasNetty: true,
    isFatJar: true,
    minClassMajor: 65,
    maxClassMajor: 69,
    requiredJavaMajor: 25,
    recommendedJavaMajor: 25,
    hasServiceLoader: true,
    usesServiceLoaderBytecode: true,
    serviceFiles: ['demo.spi.GreetingProvider'],
    serviceFilesCount: 1,
    serviceProvidersCount: 2,
    recommendedEngine: 'local-java',
    reasons: ['Bytecode targets Java 25', 'Uses java.util.ServiceLoader (1 META-INF/services descriptor)'],
    summary: 'Runnable fat JAR targeting Java 25 with ServiceLoader',
    jdkReadyForJar: false,
    needsDownload: true,
    downloadMajor: 25,
    selectedJdk: null,
  };

  let jdkState = {
    available: true,
    localInstalled: true,
    downloading: false,
    progress: 1,
    detail: 'OpenJDK 21.0.5 installed',
    version: '21.0.5',
    major: 21,
    defaultMajor: 21,
    supportedMajors: [17, 21, 25],
    downloadingVersion: null,
    source: 'local-jdk',
    agentReady: true,
    running: false,
    error: null,
    installedVersions: [
      { major: 21, version: '21.0.5', source: 'local-jdk', localInstalled: true, javaBin: 'jdk-21/bin/java', javacBin: 'jdk-21/bin/javac' },
    ],
  };

  const mockRelay = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      res.setHeader('Content-Type', 'application/json');

      if (url.pathname === '/hello' && req.method === 'GET') {
        return res.end(JSON.stringify({
          relay: 'micronaut-lab-relay',
          version: '0.3.0',
          features: ['outbound-http', 'service-bridge', 'local-java'],
          defaultServicePort: 8080,
          localJava: jdkState,
        }));
      }

      if (url.pathname === '/local-java/status' && req.method === 'GET') {
        if (jdkState.downloading) {
          statusPollCount++;
          if (statusPollCount === 1) {
            jdkState = { ...jdkState, progress: 0.6, detail: 'Extracting OpenJDK 25…' };
          } else {
            jdkState = {
              ...jdkState,
              downloading: false,
              downloadingVersion: null,
              progress: 1,
              detail: 'OpenJDK 25.0.1 ready',
              installedVersions: [
                ...jdkState.installedVersions,
                { major: 25, version: '25.0.1', source: 'local-jdk', localInstalled: true, javaBin: 'jdk-25/bin/java', javacBin: 'jdk-25/bin/javac' },
              ],
            };
          }
        }
        return res.end(JSON.stringify(jdkState));
      }

      if (url.pathname === '/local-java/download' && req.method === 'POST') {
        lastDownloadBody = JSON.parse(rawBody.toString('utf8') || '{}');
        const reqMajor = Number(lastDownloadBody.version) || 21;
        if (![17, 21, 25].includes(reqMajor)) {
          res.statusCode = 400;
          return res.end(JSON.stringify({ ok: false, error: `Unsupported JDK ${reqMajor}`, supportedMajors: [17, 21, 25] }));
        }
        jdkState = {
          ...jdkState,
          downloading: true,
          downloadingVersion: reqMajor,
          progress: 0.15,
          detail: `Downloading Adoptium Temurin OpenJDK ${reqMajor}…`,
        };
        return res.end(JSON.stringify({ ok: true, version: reqMajor, started: true, status: jdkState }));
      }

      if (url.pathname === '/local-java/inspect' && req.method === 'POST') {
        return res.end(JSON.stringify({ ok: true, jarAnalysis: mockJarAnalysis, localJava: jdkState }));
      }

      if (url.pathname === '/local-java/upload' && req.method === 'POST') {
        return res.end(JSON.stringify({
          ok: true,
          uploadId: 'upl-test-25',
          sizeBytes: rawBody.length,
          fileName: req.headers['x-file-name'] || 'app.jar',
          jarSummary: {
            fileName: 'spi-java25-app.jar',
            sizeBytes: rawBody.length,
            totalClasses: 240,
            appClassesCount: 12,
            isFatJar: true,
            mainClass: 'demo.spi.Application',
          },
          jarAnalysis: mockJarAnalysis,
        }));
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
  });

  mockRelay.on('upgrade', (req, socket, head) => {
    const secKey = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(secKey + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const sendJson = (obj) => {
      if (!socket.destroyed) socket.write(wsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
    };
    const decode = wsDecoder();
    const onData = (chunk) => {
      for (const f of decode(chunk)) {
        if (f.opcode === 0x8) { socket.end(wsFrame(0x8, Buffer.alloc(0))); return; }
        if (f.opcode !== 0x1) continue;
        const msg = JSON.parse(f.payload.toString('utf8'));
        if (msg.t === 'start') {
          lastStartMsg = msg;
          sendJson({ t: 'progress', phase: 'jdk-download', value: 0.5, detail: 'Verifying OpenJDK 25…', downloadingVersion: 25 });
          sendJson({
            t: 'ready',
            appName: 'spi-java25-app',
            port: 18080,
            serviceUrl: 'http://127.0.0.1:18080',
            javaVersion: '25.0.1',
            javaMajor: 25,
            javaSource: 'local-jdk',
            routes: [{ httpMethod: 'GET', uri: '/spi/greet' }],
            beans: [],
            jarAnalysis: { ...mockJarAnalysis, jdkReadyForJar: true, needsDownload: false },
          });
        } else if (msg.t === 'stop') {
          sendJson({ t: 'stopped', code: 0, signal: null });
        }
      }
    };
    socket.on('data', onData);
    if (head?.length) onData(head);
  });

  const port = await listen(mockRelay);
  t.after(() => new Promise((r) => { mockRelay.closeAllConnections?.(); mockRelay.close(r); }));

  const progressEvents = [];
  const wsProgressEvents = [];
  const surfacedAnalyses = [];
  const client = new RelayServiceClient({
    onLocalJarAnalysis: (a) => surfacedAnalyses.push(a),
    onLocalProgress: (p) => wsProgressEvents.push(p),
  });
  client.relayOrigin = `http://127.0.0.1:${port}`;
  client.autoExpose = false;
  t.after(() => client.destroy());

  // 1. Download Java 25 while Java 21 is already installed (must NOT return early on available=true!)
  const downloaded = await client.downloadLocalJava({
    version: 25,
    pollIntervalMs: 15,
    onProgress: (st) => progressEvents.push({
      downloading: st.downloading,
      downloadingVersion: st.downloadingVersion,
      progress: st.progress,
      majors: st.installedVersions.map((v) => v.major),
    }),
  });
  assert.deepEqual(lastDownloadBody, { version: 25 });
  assert.equal(downloaded.downloading, false);
  assert.deepEqual(downloaded.installedVersions.map((v) => v.major), [21, 25]);
  assert.ok(progressEvents.some((e) => e.downloading && e.downloadingVersion === 25));

  // 2. Inspect JAR via /local-java/inspect
  const inspected = await client.inspectLocalJavaJar({ bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]), fileName: 'spi-java25-app.jar' });
  assert.equal(inspected.jarAnalysis.recommendedJavaMajor, 25);
  assert.equal(inspected.jarAnalysis.hasServiceLoader, true);

  // 3. Start JAR via startLocalJavaJar forwarding javaMajor & autoDownload and surfacing upload jarAnalysis
  let callbackAnalysis = null;
  const ready = await client.startLocalJavaJar({
    bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
    fileName: 'spi-java25-app.jar',
    javaMajor: 25,
    autoDownload: true,
    onJarAnalysis: (a) => { callbackAnalysis = a; },
  });
  assert.equal(lastStartMsg.t, 'start');
  assert.equal(lastStartMsg.javaMajor, 25);
  assert.equal(lastStartMsg.autoDownload, true);
  assert.equal(callbackAnalysis?.recommendedJavaMajor, 25);
  assert.ok(surfacedAnalyses.length >= 2);
  assert.equal(ready.javaMajor, 25);
  assert.equal(ready.javaVersion, '25.0.1');
  assert.equal(ready.jarAnalysis.jdkReadyForJar, true);
  assert.ok(wsProgressEvents.some((p) => p.phase === 'jdk-download' && p.downloadingVersion === 25));
  client.stopLocalJava();

  // 4. Error handling: unsupported version (400) & no faked success if target major wasn't installed
  await assert.rejects(
    () => client.downloadLocalJava({ version: 99, pollIntervalMs: 10 }),
    (err) => err.httpStatus === 400 && Array.isArray(err.supportedMajors) && err.supportedMajors.includes(25),
  );

  // 5. Backward compatibility with older relay (no installedVersions, 404 on /local-java/inspect)
  const legacyRelay = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/local-java/status' || url.pathname === '/local-java/download') {
      res.setHeader('Content-Type', 'application/json');
      const st = {
        available: true,
        localInstalled: true,
        downloading: false,
        progress: 1,
        detail: 'OpenJDK 21 installed',
        version: '21.0.13.1',
        source: 'local-jdk',
        agentReady: true,
      };
      return res.end(JSON.stringify(url.pathname === '/local-java/download' ? { ok: true, status: st } : st));
    }
    res.statusCode = 404;
    res.end('Not found');
  });
  const legacyPort = await listen(legacyRelay);
  t.after(() => new Promise((r) => { legacyRelay.closeAllConnections?.(); legacyRelay.close(r); }));

  const legacyClient = new RelayServiceClient();
  legacyClient.relayOrigin = `http://127.0.0.1:${legacyPort}`;
  legacyClient.autoExpose = false;
  t.after(() => legacyClient.destroy());

  assert.equal(await legacyClient.inspectLocalJavaJar({ bytes: new Uint8Array([1, 2, 3]) }), null);
  const legacyDl = await legacyClient.downloadLocalJava({ version: 21, pollIntervalMs: 10 });
  assert.equal(legacyDl.available, true);
  assert.equal(legacyDl.installedVersions[0].major, 21);

  const legacyNorm = normalizeLocalJavaStatus({
    available: true,
    localInstalled: true,
    downloading: false,
    version: '21.0.13.1',
    source: 'local-jdk',
  });
  assert.equal(legacyNorm.major, 21);
  assert.deepEqual(legacyNorm.supportedMajors, [17, 21, 25]);
  assert.equal(legacyNorm.installedVersions.length, 1);
  assert.equal(legacyNorm.installedVersions[0].major, 21);
  assert.equal(findCompatibleInstalledJdk(legacyNorm, { minMajor: 21, preferredMajor: 21 })?.major, 21);
  assert.equal(findCompatibleInstalledJdk(legacyNorm, { minMajor: 25, preferredMajor: 25 }), null);
  assert.equal(parseJavaMajor('1.8.0_402'), 8);
});

test('Runtime Planner: JAR-aware selection, auto-download planning, thin JAR routing, error recovery & offline guidance', () => {
  const serviceLoaderFatJar = {
    fileName: 'service-loader-app.jar',
    sizeBytes: 12_000_000,
    totalClasses: 4200,
    appClassesCount: 18,
    mainClass: 'demo.app.Application',
    hasMainClass: true,
    isFatJar: true,
    hasMicronautRuntime: true,
    hasNetty: true,
    maxClassMajor: 65,
    requiredJavaMajor: 21,
    recommendedJavaMajor: 21,
    hasServiceLoader: true,
    appUsesServiceLoader: true,
    serviceFiles: ['demo.app.Spi'],
    serviceProvidersCount: 2,
    localJavaReasons: ['Uses java.util.ServiceLoader (1 META-INF/services descriptor)'],
    recommendedEngine: 'local-java',
  };

  // 1. Auto mode + ServiceLoader fat JAR + relay connected + NO JDK installed -> auto-download Java 21
  const planDownload21 = planJarExecution({
    enginePreference: 'auto',
    jarAnalysis: serviceLoaderFatJar,
    relayConnected: true,
    localJava: { available: false, installedVersions: [] },
  });
  assert.equal(planDownload21.engine, 'local-java');
  assert.equal(planDownload21.needsDownload, true);
  assert.equal(planDownload21.targetJavaMajor, 21);
  assert.match(planDownload21.downloadReason, /Java 21/);
  assert.match(planDownload21.downloadReason, /ServiceLoader/);

  // 2. Auto mode + Java 25 fat JAR + relay connected + ONLY Java 21 installed -> auto-download Java 25
  const java25FatJar = {
    ...serviceLoaderFatJar,
    fileName: 'java25-app.jar',
    maxClassMajor: 69,
    requiredJavaMajor: 25,
    recommendedJavaMajor: 25,
    localJavaReasons: ['Bytecode targets Java 25'],
  };
  const planDownload25 = planJarExecution({
    enginePreference: 'auto',
    jarAnalysis: java25FatJar,
    relayConnected: true,
    localJava: {
      available: true,
      installedVersions: [{ major: 21, version: '21.0.13.1', source: 'local-jdk', localInstalled: true }],
    },
  });
  assert.equal(planDownload25.engine, 'local-java');
  assert.equal(planDownload25.needsDownload, true);
  assert.equal(planDownload25.targetJavaMajor, 25);
  assert.match(planDownload25.downloadReason, /OpenJDK 25/);

  // 3. Auto mode + ServiceLoader fat JAR + relay connected + Java 21 installed -> reuse Java 21 without downloading
  const planReuse21 = planJarExecution({
    enginePreference: 'auto',
    jarAnalysis: serviceLoaderFatJar,
    relayConnected: true,
    localJava: {
      available: true,
      installedVersions: [{ major: 21, version: '21.0.13.1', source: 'local-jdk', localInstalled: true }],
    },
  });
  assert.equal(planReuse21.engine, 'local-java');
  assert.equal(planReuse21.needsDownload, false);
  assert.equal(planReuse21.compatibleJdk.major, 21);

  // 4. Auto mode + thin JAR + relay connected + Java 21 installed -> selects browser-js!
  const thinJarAnalysis = {
    fileName: 'micronaut-tasks-demo-thin.jar',
    sizeBytes: 40_000,
    totalClasses: 14,
    appClassesCount: 14,
    mainClass: null,
    hasMainClass: false,
    isFatJar: false,
    hasMicronautRuntime: false,
    hasNetty: false,
    maxClassMajor: 65,
    requiredJavaMajor: 21,
    recommendedJavaMajor: 21,
    hasServiceLoader: false,
    serviceFiles: [],
    serviceProvidersCount: 0,
    localJavaReasons: [],
    recommendedEngine: 'browser-js',
  };
  const planThin = planJarExecution({
    enginePreference: 'auto',
    jarAnalysis: thinJarAnalysis,
    relayConnected: true,
    localJava: {
      available: true,
      installedVersions: [{ major: 21, version: '21.0.13.1', source: 'local-jdk', localInstalled: true }],
    },
  });
  assert.equal(planThin.engine, 'browser-js');
  assert.equal(planThin.needsDownload, false);
  assert.match(planThin.reason, /Main-Class|thin/i);

  // 5. Auto mode + Java 25 fat JAR + relay offline -> flags exceedsBrowserVmJava & builds actionable guidance
  const planOffline25 = planJarExecution({
    enginePreference: 'auto',
    jarAnalysis: java25FatJar,
    relayConnected: false,
    localJava: null,
  });
  assert.equal(planOffline25.engine, 'browser-js');
  assert.equal(planOffline25.exceedsBrowserVmJava, true);

  const guidance = buildOfflineLocalJavaGuidance({
    error: new Error('Unimplemented class in Micronaut Browser Lab: java.util.ServiceLoader'),
    jarAnalysis: serviceLoaderFatJar,
    relayOrigin: 'http://127.0.0.1:8788',
  });
  assert.match(guidance, /OpenJDK 21/);
  assert.match(guidance, /ServiceLoader/);
  assert.match(guidance, /make start/);
  assert.match(guidance, /npm run relay/);

  // 6. Error recovery detection & analysis merging
  const slErr = Object.assign(new Error('Unimplemented class: java.util.ServiceLoader'), { name: 'UnsatisfiedApiError' });
  assert.equal(isRecoverableBrowserVmError(slErr), true);
  assert.equal(isRecoverableBrowserVmError(new Error('Unimplemented method java/nio/channels/SocketChannel.open()')), true);
  assert.equal(isRecoverableBrowserVmError(new Error('Invalid JSON payload')), false);

  const merged = mergeJarAnalyses(serviceLoaderFatJar, {
    reasons: ['Netty transport detected'],
    jdkReadyForJar: true,
    selectedJdk: { major: 21, version: '21.0.13.1', source: 'local-jdk', localInstalled: true },
  });
  assert.equal(merged.jdkReadyForJar, true);
  assert.ok(merged.localJavaReasons.length >= 2);
  assert.match(buildDownloadReason(merged, 21), /ServiceLoader/);
});

test('Diagnostics report and compact summary include JAR analysis and multi-version Local Java runners', () => {
  const payload = {
    status: 'running',
    engine: 'local-java',
    javaVersion: '21.0.13.1',
    appName: 'spi-demo',
    port: 8080,
    jarSummary: {
      fileName: 'spi-demo-all.jar',
      sizeBytes: 1024 * 1024,
      totalClasses: 500,
      appClassesCount: 10,
      isFatJar: true,
      mainClass: 'demo.Application',
    },
    jarAnalysis: {
      fileName: 'spi-demo-all.jar',
      isFatJar: true,
      mainClass: 'demo.Application',
      maxClassMajor: 65,
      requiredJavaMajor: 21,
      recommendedJavaMajor: 21,
      recommendedEngine: 'local-java',
      hasServiceLoader: true,
      serviceFiles: ['demo.Spi'],
      serviceFilesCount: 1,
      serviceProvidersCount: 2,
      hasMicronautRuntime: true,
      hasNetty: true,
      localJavaReasons: ['Uses java.util.ServiceLoader (1 META-INF/services descriptor)'],
    },
    localJava: {
      available: true,
      supportedMajors: [17, 21, 25],
      installedVersions: [
        { major: 21, version: '21.0.13.1', source: 'local-jdk', localInstalled: true },
        { major: 25, version: '25.0.1', source: 'local-jdk', localInstalled: true },
      ],
    },
    relayState: { connected: true, relayOrigin: 'http://127.0.0.1:8788', serviceUrl: 'http://127.0.0.1:8080' },
  };

  const full = buildDiagnosticsReport(payload);
  assert.match(full, /JAR Analysis: runnable fat JAR · bytecode=Java 21 \(class major 65\) · recommended=local-java \(OpenJDK 21\)/);
  assert.match(full, /ServiceLoader=yes \(1 service file, 2 providers\)/);
  assert.match(full, /Local Java Runners: installed=\[JDK 21 \(21\.0\.13\.1, local-jdk\), JDK 25 \(25\.0\.1, local-jdk\)\] · supported=\[17, 21, 25\]/);

  const compact = buildCompactSummary(payload);
  assert.match(compact, /JAR ANALYSIS: Java 21 \(fat, ServiceLoader\) -> rec=local-java \(JDK 21\)/);
  assert.match(compact, /LOCAL JDKS: JDK 21\(local-jdk\), JDK 25\(local-jdk\)/);
});

test('E2E (post-merge): Real JAR analyzer + planJarExecution + relay /local-java/inspect on built Micronaut fat & thin fixtures', async (t) => {
  const analyzerPath = resolve(root, 'src/zip/jar-analyzer.js');
  if (!existsSync(analyzerPath)) {
    t.skip('Awaiting merged src/zip/jar-analyzer.js from @browser-vm branch');
    return;
  }
  if (!existsSync(tasksFatJar) || !existsSync(tasksThinJar)) {
    t.skip('Fixture JARs not built yet (run npm run build:fixtures)');
    return;
  }

  const { analyzeJarForRuntime } = await import('../src/zip/jar-analyzer.js');
  const fatBytes = readFileSync(tasksFatJar);
  const thinBytes = readFileSync(tasksThinJar);
  const fatAnalysis = analyzeJarForRuntime(fatBytes, 'micronaut-tasks-demo-all.jar');
  const thinAnalysis = analyzeJarForRuntime(thinBytes, 'micronaut-tasks-demo-thin.jar');

  assert.equal(fatAnalysis.isFatJar, true);
  assert.equal(fatAnalysis.recommendedEngine, 'local-java');
  assert.ok(fatAnalysis.recommendedJavaMajor >= 21);

  assert.equal(thinAnalysis.isFatJar, false);
  assert.equal(thinAnalysis.recommendedEngine, 'browser-js');

  const fatPlan = planJarExecution({
    enginePreference: 'auto',
    jarAnalysis: fatAnalysis,
    relayConnected: true,
    localJava: { available: false, installedVersions: [] },
  });
  assert.equal(fatPlan.engine, 'local-java');
  assert.equal(fatPlan.needsDownload, true);
  assert.equal(fatPlan.targetJavaMajor, fatAnalysis.recommendedJavaMajor);

  const thinPlan = planJarExecution({
    enginePreference: 'auto',
    jarAnalysis: thinAnalysis,
    relayConnected: true,
    localJava: {
      available: true,
      installedVersions: [{ major: 21, version: '21.0.13.1', source: 'local-jdk', localInstalled: true }],
    },
  });
  assert.equal(thinPlan.engine, 'browser-js');
  assert.equal(thinPlan.needsDownload, false);

  // Also verify real relay /local-java/status and /local-java/inspect endpoints
  const labOrigin = 'http://127.0.0.1:8772';
  const relay = createRelay({ origins: [labOrigin], defaultServicePort: 0 });
  const relayPort = await listen(relay);
  t.after(() => relay.closeAll());

  const stResp = await fetch(`http://127.0.0.1:${relayPort}/local-java/status`, {
    headers: { Origin: labOrigin },
  });
  assert.equal(stResp.status, 200);
  const stJson = await stResp.json();
  assert.ok(Array.isArray(stJson.installedVersions));
  assert.ok(Array.isArray(stJson.supportedMajors));

  const inspResp = await fetch(`http://127.0.0.1:${relayPort}/local-java/inspect`, {
    method: 'POST',
    headers: {
      Origin: labOrigin,
      'Content-Type': 'application/octet-stream',
      'X-File-Name': 'micronaut-tasks-demo-all.jar',
    },
    body: fatBytes,
  });
  assert.equal(inspResp.status, 200);
  const inspJson = await inspResp.json();
  assert.equal(inspJson.ok, true);
  assert.equal(inspJson.jarAnalysis.isFatJar, true);
  assert.equal(inspJson.jarAnalysis.recommendedEngine, 'local-java');
});
