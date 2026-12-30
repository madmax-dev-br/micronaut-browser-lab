'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const { createRelay } = require('../src/relay.cjs');
const { createJdkManager, listLocalJdks, SUPPORTED_MAJORS, DEFAULT_MAJOR } = require('../src/jdk-manager.cjs');
const {
  createJavaRunner,
  inspectJarBuffer,
  classMajorToJavaRelease,
  recommendJavaMajor,
  parseLogLine,
} = require('../src/java-runner.cjs');
const { wsFrame, wsDecoder } = require('../src/service-bridge.cjs');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const ALLOWED_ORIGIN = 'http://127.0.0.1:8772';
const TASKS_JAR = path.join(REPO_ROOT, 'fixtures', 'jars', 'micronaut-tasks-demo-all.jar');
const TASKS_THIN_JAR = path.join(REPO_ROOT, 'fixtures', 'jars', 'micronaut-tasks-demo-thin.jar');

// ---- Zero-dep synthetic ZIP & JVM classfile builders for unit tests ----

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const [name, contentRaw] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(contentRaw) ? contentRaw : Buffer.from(String(contentRaw), 'utf8');
    const compBuf = zlib.deflateRawSync(dataBuf);
    const crc = crc32(dataBuf);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compBuf.length, 18);
    lh.writeUInt32LE(dataBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, compBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(dataBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lh.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

// Build a valid minimal JVM classfile with custom major version & CONSTANT_Utf8 entries
function buildClassBytes(majorVersion, utf8Entries = []) {
  const parts = [];
  const head = Buffer.alloc(10);
  head.writeUInt32BE(0xcafebabe, 0);
  head.writeUInt16BE(0, 4); // minor
  head.writeUInt16BE(majorVersion, 6);
  head.writeUInt16BE(utf8Entries.length + 1, 8); // constant_pool_count
  parts.push(head);
  for (const s of utf8Entries) {
    const raw = Buffer.from(s, 'utf8');
    const ent = Buffer.alloc(3 + raw.length);
    ent.writeUInt8(1, 0); // CONSTANT_Utf8
    ent.writeUInt16BE(raw.length, 1);
    raw.copy(ent, 3);
    parts.push(ent);
  }
  return Buffer.concat(parts);
}

// Create a fake executable JDK directory (unix shell scripts echoing java/javac -version)
function createFakeJdkDir(targetDir, versionString, { layout = 'direct' } = {}) {
  const home = layout === 'mac' ? path.join(targetDir, `jdk-${versionString}`, 'Contents', 'Home') : targetDir;
  const binDir = path.join(home, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const javaBin = path.join(binDir, 'java');
  const javacBin = path.join(binDir, 'javac');
  fs.writeFileSync(
    javaBin,
    `#!/bin/sh\necho 'openjdk version "${versionString}" 2026-01-01 LTS' >&2\nexit 0\n`,
    { mode: 0o755 }
  );
  fs.writeFileSync(
    javacBin,
    `#!/bin/sh\necho 'javac ${versionString}'\nexit 0\n`,
    { mode: 0o755 }
  );
  if (layout === 'mac') {
    const major = parseInt(versionString.match(/^(\d+)/)[1], 10);
    fs.writeFileSync(
      path.join(targetDir, 'jdk-meta.json'),
      JSON.stringify({
        vendor: 'Synthetic',
        version: versionString,
        major,
        relativeHome: path.relative(targetDir, home),
      }, null, 2),
      'utf8'
    );
  }
  return { home, javaBin, javacBin };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function connectWs({ port, path: wsPath, origin }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const key = Buffer.from('fedcba9876543210').toString('base64');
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
          const mask = Buffer.from([5, 6, 7, 8]);
          const masked = Buffer.allocUnsafe(payload.length);
          for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
          const head = payload.length < 126
            ? Buffer.from([0x81, 0x80 | payload.length, ...mask])
            : Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff, ...mask]);
          socket.write(Buffer.concat([head, masked]));
        },
        onMessage(fn) {
          listeners.push(fn);
          return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); };
        },
        waitFor(pred, timeoutMs = 30000) {
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              off();
              rej(new Error(`Timed out waiting for WS message (${timeoutMs}ms)`));
            }, timeoutMs);
            const off = this.onMessage((m) => {
              if (pred(m)) { clearTimeout(timer); off(); res(m); }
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

// ============================================================================
// (a) Synthetic JAR inspection tests (Java 17 / 21 / 25, thin vs fat, ServiceLoader)
// ============================================================================

test('inspectJarBuffer classifies thin JAR, fat Java 17/21/25 JARs, multi-release JARs, and ServiceLoader', () => {
  assert.equal(classMajorToJavaRelease(52), 8);
  assert.equal(classMajorToJavaRelease(61), 17);
  assert.equal(classMajorToJavaRelease(65), 21);
  assert.equal(classMajorToJavaRelease(69), 25);
  assert.equal(recommendJavaMajor(61), 21);
  assert.equal(recommendJavaMajor(65), 21);
  assert.equal(recommendJavaMajor(69), 25);

  // 1. Thin JAR (no Main-Class, no Micronaut runtime) -> browser-js
  const thinBuf = buildZipBuffer({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\n',
    'dev/synthetic/AppController.class': buildClassBytes(61, ['dev/synthetic/AppController']),
  });
  const thin = inspectJarBuffer(thinBuf, 'thin-app.jar');
  assert.equal(thin.isFatJar, false);
  assert.equal(thin.hasMainClass, false);
  assert.equal(thin.mainClass, null);
  assert.equal(thin.maxClassMajor, 61);
  assert.equal(thin.requiredJavaMajor, 17);
  assert.equal(thin.recommendedJavaMajor, 21);
  assert.equal(thin.hasServiceLoader, false);
  assert.equal(thin.recommendedEngine, 'browser-js');

  // 2. Fat Java 17 Micronaut JAR with META-INF/services + ServiceLoader bytecode + META-INF/versions/25/ (must NOT skew base maxClassMajor!)
  const fat17Buf = buildZipBuffer({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nMain-Class: dev.synthetic.Application\r\n',
    'dev/synthetic/Application.class': buildClassBytes(61, ['dev/synthetic/Application', 'java/util/ServiceLoader']),
    'io/micronaut/runtime/Micronaut.class': buildClassBytes(61, ['io/micronaut/runtime/Micronaut']),
    'io/netty/bootstrap/ServerBootstrap.class': buildClassBytes(55, ['io/netty/bootstrap/ServerBootstrap']),
    'META-INF/versions/25/dev/synthetic/VirtualHelper.class': buildClassBytes(69, ['dev/synthetic/VirtualHelper']),
    'META-INF/services/dev.synthetic.Spi': '# comment line\n\ndev.synthetic.AlphaImpl\ndev.synthetic.BetaImpl # inline\n',
  });
  const fat17 = inspectJarBuffer(fat17Buf, 'fat-java17.jar');
  assert.equal(fat17.isFatJar, true);
  assert.equal(fat17.hasMainClass, true);
  assert.equal(fat17.mainClass, 'dev.synthetic.Application');
  assert.equal(fat17.hasMicronautRuntime, true);
  assert.equal(fat17.hasNetty, true);
  assert.equal(fat17.minClassMajor, 55);
  assert.equal(fat17.maxClassMajor, 61); // META-INF/versions/25 excluded!
  assert.equal(fat17.requiredJavaMajor, 17);
  assert.equal(fat17.recommendedJavaMajor, 21);
  assert.deepEqual(fat17.multiReleaseVersions, [25]);
  assert.equal(fat17.hasServiceLoader, true);
  assert.equal(fat17.usesServiceLoaderBytecode, true);
  assert.deepEqual(fat17.serviceFiles, ['dev.synthetic.Spi']);
  assert.equal(fat17.serviceProvidersCount, 2);
  assert.ok(fat17.detectedApis.includes('java.util.ServiceLoader'));
  assert.equal(fat17.recommendedEngine, 'local-java');
  assert.ok(fat17.reasons.length >= 2);

  // 3. Fat Java 25 JAR (classfile major 69) -> recommends Local Java 25!
  const fat25Buf = buildZipBuffer({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nMain-Class: dev.synthetic.App25\r\n',
    'dev/synthetic/App25.class': buildClassBytes(69, ['dev/synthetic/App25', 'io/micronaut/core/io/service/SoftServiceLoader']),
    'io/micronaut/runtime/Micronaut.class': buildClassBytes(65, ['io/micronaut/runtime/Micronaut']),
  });
  const fat25 = inspectJarBuffer(fat25Buf, 'fat-java25.jar');
  assert.equal(fat25.maxClassMajor, 69);
  assert.equal(fat25.requiredJavaMajor, 25);
  assert.equal(fat25.recommendedJavaMajor, 25);
  assert.equal(fat25.hasServiceLoader, true);
  assert.equal(fat25.recommendedEngine, 'local-java');
  assert.ok(fat25.reasons.some((r) => r.includes('Java 25')));
});

// Build a synthetic classfile with CONSTANT_Class, CONSTANT_NameAndType, and CONSTANT_String entries
// (mirroring real javac classfiles where string literals must not trigger API detection)
function buildStructuredClassBytes(majorVersion, { classes = [], descriptors = [], strings = [] } = {}) {
  const utf8Map = new Map();
  const cpEntries = [];
  const addUtf8 = (s) => {
    if (utf8Map.has(s)) return utf8Map.get(s);
    const raw = Buffer.from(s, 'utf8');
    const ent = Buffer.alloc(3 + raw.length);
    ent.writeUInt8(1, 0); // CONSTANT_Utf8
    ent.writeUInt16BE(raw.length, 1);
    raw.copy(ent, 3);
    cpEntries.push(ent);
    const idx = cpEntries.length;
    utf8Map.set(s, idx);
    return idx;
  };
  for (const cls of classes) {
    const nameIdx = addUtf8(cls);
    const ent = Buffer.alloc(3);
    ent.writeUInt8(7, 0); // CONSTANT_Class
    ent.writeUInt16BE(nameIdx, 1);
    cpEntries.push(ent);
  }
  for (const desc of descriptors) {
    const nameIdx = addUtf8('syntheticMethod');
    const descIdx = addUtf8(desc);
    const ent = Buffer.alloc(5);
    ent.writeUInt8(12, 0); // CONSTANT_NameAndType
    ent.writeUInt16BE(nameIdx, 1);
    ent.writeUInt16BE(descIdx, 3);
    cpEntries.push(ent);
  }
  for (const str of strings) {
    const strIdx = addUtf8(str);
    const ent = Buffer.alloc(3);
    ent.writeUInt8(8, 0); // CONSTANT_String
    ent.writeUInt16BE(strIdx, 1);
    cpEntries.push(ent);
  }
  const head = Buffer.alloc(10);
  head.writeUInt32BE(0xcafebabe, 0);
  head.writeUInt16BE(0, 4);
  head.writeUInt16BE(majorVersion, 6);
  head.writeUInt16BE(cpEntries.length + 1, 8);
  return Buffer.concat([head, ...cpEntries]);
}

test('Analyzer parity: normalized serviceFiles, expanded detectedApis, and thin >100-class isFatJar classification', () => {
  // 1. >100-class thin app JAR with 0 library classes and no Main-Class must NOT be mislabeled as fat
  const thinManyEntries = {
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\n',
  };
  for (let i = 0; i < 140; i++) {
    thinManyEntries[`dev/synthetic/model/Entity${i}.class`] = buildClassBytes(65, [`dev/synthetic/model/Entity${i}`]);
  }
  const thinMany = inspectJarBuffer(buildZipBuffer(thinManyEntries), 'thin-many-classes.jar');
  assert.equal(thinMany.totalClasses, 140);
  assert.equal(thinMany.appClassesCount, 140);
  assert.equal(thinMany.isFatJar, false);
  assert.equal(thinMany.hasMainClass, false);
  assert.equal(thinMany.recommendedEngine, 'browser-js');
  assert.match(thinMany.summary, /^Thin JAR /);

  // 2. Non-Micronaut JAR with >= 50 library classes OR io/netty/ is classified as fat
  const libFatEntries = {
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nMain-Class: dev.synthetic.Main\r\n',
    'dev/synthetic/Main.class': buildClassBytes(65, ['dev/synthetic/Main']),
  };
  for (let i = 0; i < 50; i++) {
    libFatEntries[`com/fasterxml/jackson/Lib${i}.class`] = buildClassBytes(61, [`com/fasterxml/jackson/Lib${i}`]);
  }
  const libFat = inspectJarBuffer(buildZipBuffer(libFatEntries), 'lib-fat.jar');
  assert.equal(libFat.totalClasses, 51);
  assert.equal(libFat.appClassesCount, 1);
  assert.equal(libFat.isFatJar, true);

  const nettyFat = inspectJarBuffer(buildZipBuffer({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nMain-Class: dev.synthetic.NettyMain\r\n',
    'dev/synthetic/NettyMain.class': buildClassBytes(65, ['dev/synthetic/NettyMain']),
    'io/netty/channel/Channel.class': buildClassBytes(61, ['io/netty/channel/Channel']),
  }), 'netty-fat.jar');
  assert.equal(nettyFat.hasNetty, true);
  assert.equal(nettyFat.isFatJar, true);

  // 3. Expanded detectedApis + normalized sorted serviceFiles (ignoring nested subpaths)
  const apiJarBuf = buildZipBuffer({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nMain-Class: dev.synthetic.ApiRunner\r\n',
    'dev/synthetic/ApiRunner.class': buildStructuredClassBytes(65, {
      classes: [
        'dev/synthetic/ApiRunner',
        'java/lang/ProcessBuilder',
        'java/lang/management/ManagementFactory',
        'java/net/SocketAddress', // must NOT match exact java.net.Socket!
        'javax/crypto/Cipher',
        'io/micronaut/data/annotation/Repository',
        'io/micronaut/security/annotation/Secured',
        'org/hibernate/Session',
      ],
      descriptors: [
        '(Ljavax/sql/DataSource;[Ljava/nio/channels/SocketChannel;)V',
        '()Ljava/lang/instrument/Instrumentation;',
      ],
      strings: [
        'java/net/Socket', // string literal must NOT trigger java.net.Socket in structured classfile!
      ],
    }),
    'META-INF/services/dev.synthetic.ZetaSpi': 'dev.synthetic.ZetaImpl\n',
    'META-INF/services/dev.synthetic.AlphaSpi': 'dev.synthetic.AlphaImpl\n',
    'META-INF/services/nested/ignored.Spi': 'dev.synthetic.IgnoredImpl\n',
  });
  const apiAnalysis = inspectJarBuffer(apiJarBuf, 'api-parity.jar');
  assert.deepEqual(apiAnalysis.serviceFiles, ['dev.synthetic.AlphaSpi', 'dev.synthetic.ZetaSpi']);
  assert.equal(apiAnalysis.serviceFilesCount, 2);
  assert.equal(apiAnalysis.serviceProvidersCount, 2);
  assert.deepEqual(apiAnalysis.detectedApis, [
    'io.micronaut.data',
    'io.micronaut.security',
    'jakarta.persistence',
    'java.lang.ProcessBuilder',
    'java.lang.management',
    'java.nio.channels',
    'java.sql',
    'javax.crypto',
  ]);
  assert.equal(apiAnalysis.detectedApis.includes('java.net.Socket'), false);

  // Exact java.net.Socket / ServerSocket / DatagramSocket match works when referenced as a class
  const socketJarBuf = buildZipBuffer({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\n',
    'dev/synthetic/SocketClient.class': buildStructuredClassBytes(65, {
      classes: ['dev/synthetic/SocketClient', 'java/net/Socket'],
    }),
  });
  assert.deepEqual(inspectJarBuffer(socketJarBuf, 'socket.jar').detectedApis, ['java.net.Socket']);
});

test('startSession preflight rejects no-Main-Class JAR without spawning Java or leaking temp paths', async (t) => {
  const noMainJarBuf = buildZipBuffer({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\n',
    'dev/synthetic/DtoRecord.class': buildClassBytes(65, ['dev/synthetic/DtoRecord']),
  });

  // 1. Direct javaRunner check: ensureRuntime/resolveRuntime must never be called and upload must be cleaned up
  let runtimeCalls = 0;
  const spyJdkManager = {
    resolveMatchingRuntime() { return null; },
    recommendDownloadMajor() { return 21; },
    async ensureRuntime() {
      runtimeCalls++;
      throw new Error('ensureRuntime should not be called when Main-Class is missing');
    },
    resolveRuntime() {
      runtimeCalls++;
      throw new Error('resolveRuntime should not be called when Main-Class is missing');
    },
  };
  const runner = createJavaRunner({ jdkManager: spyJdkManager, defaultServicePort: 0 });
  t.after(() => runner.close());

  const stored = runner.storeUpload(noMainJarBuf, 'synthetic-dto-lib.jar');
  assert.equal(stored.jarAnalysis.hasMainClass, false);

  let caughtErr = null;
  try {
    await runner.startSession({
      uploadId: stored.uploadId,
      fileName: stored.fileName,
    });
  } catch (err) {
    caughtErr = err;
  }
  assert.ok(caughtErr, 'Expected startSession to reject JAR without Main-Class');
  assert.equal(runtimeCalls, 0, 'Preflight must reject before resolving/downloading JDK or spawning java');
  assert.match(caughtErr.message, /synthetic-dto-lib\.jar/);
  assert.match(caughtErr.message, /Main-Class/);
  assert.match(caughtErr.message, /Browser JS VM/);
  assert.equal(caughtErr.message.includes(stored.uploadId), false, 'Error must not leak uploadId');
  assert.equal(caughtErr.message.includes('mlab-jar-'), false, 'Error must not leak temp dir prefix');
  assert.equal(caughtErr.message.includes(os.tmpdir()), false, 'Error must not leak OS temp directory');
  assert.equal(runner.inspectUpload(stored.uploadId), null, 'Rejected upload must be cleaned up immediately');

  // 2. End-to-end over Relay HTTP upload + WS /local-java start
  const relay = createRelay({ origins: [ALLOWED_ORIGIN], defaultServicePort: 0, jdkManager: {
    ...spyJdkManager,
    getStatus() {
      return {
        available: false,
        localInstalled: false,
        downloading: false,
        downloadingVersion: null,
        progress: 0,
        detail: '',
        version: null,
        major: 0,
        source: 'none',
        javaBin: null,
        javacBin: null,
        agentReady: false,
        error: null,
        defaultMajor: 21,
        supportedMajors: [17, 21, 25],
        installedVersions: [],
      };
    },
  } });
  const rPort = await listen(relay);
  t.after(() => relay.closeAll());

  const upRes = await fetch(`http://127.0.0.1:${rPort}/local-java/upload`, {
    method: 'POST',
    headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'thin-lib.jar' },
    body: noMainJarBuf,
  });
  assert.equal(upRes.status, 200);
  const uploaded = await upRes.json();

  const ws = await connectWs({ port: rPort, path: '/local-java', origin: ALLOWED_ORIGIN });
  t.after(() => ws.close());

  const errP = ws.waitFor((m) => m.t === 'error' || m.t === 'ready', 5000);
  ws.sendJson({ t: 'start', uploadId: uploaded.uploadId, fileName: uploaded.fileName });
  const msg = await errP;
  assert.equal(msg.t, 'error');
  assert.match(msg.error.message, /thin-lib\.jar/);
  assert.match(msg.error.message, /Main-Class/);
  assert.equal(msg.error.message.includes(uploaded.uploadId), false);
  assert.equal(msg.error.message.includes(os.tmpdir()), false);
  assert.equal(runtimeCalls, 0);
});

test('parseLogLine supports ISO-8601 and HH:mm:ss.SSS Logback timestamps and preserves levels, threads, and loggers', () => {
  // 1. ISO-8601 UTC with T and Z (WARN)
  const isoWarn = parseLogLine('2026-12-29T21:25:01.123Z [main] WARN  dev.synthetic.CacheService - Eviction threshold exceeded', 'stdout');
  assert.equal(isoWarn.level, 'W');
  assert.equal(isoWarn.thread, 'main');
  assert.equal(isoWarn.logger, 'dev.synthetic.CacheService');
  assert.equal(isoWarn.message, 'Eviction threshold exceeded');

  // 2. ISO-8601 space separator with timezone offset (ERROR)
  const isoOffsetErr = parseLogLine('2026-12-29 21:25:01.123-03:00 [pool-1-thread-2] ERROR dev.synthetic.Worker - Job failed with exit code 1', 'stdout');
  assert.equal(isoOffsetErr.level, 'E');
  assert.equal(isoOffsetErr.thread, 'pool-1-thread-2');
  assert.equal(isoOffsetErr.logger, 'dev.synthetic.Worker');
  assert.equal(isoOffsetErr.message, 'Job failed with exit code 1');

  // 3. ISO-8601 comma milliseconds and level-before-thread format
  const isoCommaErr = parseLogLine('2026-12-29 21:25:01,456 ERROR [default-nio-1] dev.synthetic.Controller : Unhandled exception', 'stdout');
  assert.equal(isoCommaErr.level, 'E');
  assert.equal(isoCommaErr.thread, 'default-nio-1');
  assert.equal(isoCommaErr.logger, 'dev.synthetic.Controller');
  assert.equal(isoCommaErr.message, 'Unhandled exception');

  // 4. ISO-8601 without thread bracket and with microsecond precision
  const isoNoThread = parseLogLine('2026-12-29T21:25:01.123456+00:00 WARN  dev.synthetic.Scheduler - Slow cycle', 'stdout');
  assert.equal(isoNoThread.level, 'W');
  assert.equal(isoNoThread.thread, 'main');
  assert.equal(isoNoThread.logger, 'dev.synthetic.Scheduler');
  assert.equal(isoNoThread.message, 'Slow cycle');

  // 5. Classic HH:mm:ss.SSS format remains supported
  const classicInfo = parseLogLine('21:25:01.123 [main] INFO  io.micronaut.runtime.Micronaut - Startup completed in 250ms.', 'stdout');
  assert.equal(classicInfo.level, 'I');
  assert.equal(classicInfo.thread, 'main');
  assert.equal(classicInfo.logger, 'io.micronaut.runtime.Micronaut');
  assert.equal(classicInfo.message, 'Startup completed in 250ms.');

  // 6. Plain non-Logback stdout/stderr lines fall back cleanly
  const plainOut = parseLogLine('Plain diagnostic output', 'stdout');
  assert.equal(plainOut.level, 'I');
  assert.equal(plainOut.logger, 'java.stdout');
  assert.equal(plainOut.message, 'Plain diagnostic output');

  const plainErr = parseLogLine('java.lang.IllegalStateException: synthetic error', 'stderr');
  assert.equal(plainErr.level, 'E');
  assert.equal(plainErr.logger, 'java.stderr');
  assert.equal(plainErr.message, 'java.lang.IllegalStateException: synthetic error');
});

// ============================================================================
// (b) Multi-version jdk-manager, download-jdk CLI, /local-java/inspect & /download
// ============================================================================

test('Multi-version jdk-manager & download-jdk CLI handle legacy root + jdk-17/jdk-21/jdk-25 & on-demand download', async (t) => {
  if (process.platform === 'win32') return; // shell-script fake JDKs are POSIX-only

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mlab-multi-jdk-'));
  const fakeJdkBase = path.join(tmpRoot, '.local-jdk');
  fs.mkdirSync(fakeJdkBase, { recursive: true });
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  // 1. Legacy root .local-jdk/ with OpenJDK 21 + versioned .local-jdk/jdk-17/
  createFakeJdkDir(fakeJdkBase, '21.0.13.1', { layout: 'mac' });
  createFakeJdkDir(path.join(fakeJdkBase, 'jdk-17'), '17.0.21.1', { layout: 'mac' });

  const discovered = listLocalJdks(fakeJdkBase);
  assert.deepEqual(discovered.map((d) => d.major), [17, 21]);
  assert.equal(discovered.find((d) => d.major === 17).layout, 'versioned');
  assert.equal(discovered.find((d) => d.major === 21).layout, 'legacy-root');

  // Verify scripts/download-jdk.mjs --list --json and --check --version <M>
  const listOut = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'download-jdk.mjs'), '--list', '--json', '--dir', fakeJdkBase],
    { encoding: 'utf8' }
  );
  const listJson = JSON.parse(listOut);
  assert.deepEqual(listJson.supportedMajors, SUPPORTED_MAJORS);
  assert.equal(listJson.defaultMajor, DEFAULT_MAJOR);
  assert.deepEqual(listJson.installedVersions.map((v) => v.major), [17, 21]);

  const check17Out = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'download-jdk.mjs'), '--check', '--version', '17', '--json', '--dir', fakeJdkBase],
    { encoding: 'utf8' }
  );
  const check17 = JSON.parse(check17Out);
  assert.equal(check17.available, true);
  assert.equal(check17.major, 17);

  // --check --version 25 should exit 1 (not installed yet)
  let check25Status = 0;
  let check25Out = '';
  try {
    execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'download-jdk.mjs'), '--check', '--version', '25', '--json', '--dir', fakeJdkBase],
      { encoding: 'utf8' }
    );
  } catch (err) {
    check25Status = err.status;
    check25Out = err.stdout || '';
  }
  assert.equal(check25Status, 1);
  assert.equal(JSON.parse(check25Out).available, false);

  // --check --version 99 should reject unsupported version with exit 1
  let badVerStatus = 0;
  let badVerOut = '';
  try {
    execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'download-jdk.mjs'), '--check', '--version', '99', '--json', '--dir', fakeJdkBase],
      { encoding: 'utf8' }
    );
  } catch (err) {
    badVerStatus = err.status;
    badVerOut = err.stdout || '';
  }
  assert.equal(badVerStatus, 1);
  assert.match(JSON.parse(badVerOut).error, /Unsupported OpenJDK major version/);

  // 2. Fake download script that installs OpenJDK <requestedMajor> into <dir>/jdk-<major>/ and streams progress JSON
  const fakeDownloader = path.join(tmpRoot, 'fake-download-jdk.mjs');
  fs.writeFileSync(
    fakeDownloader,
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const vIdx = args.indexOf('--version');
const dIdx = args.indexOf('--dir');
const major = vIdx >= 0 ? args[vIdx + 1] : '21';
const dir = dIdx >= 0 ? args[dIdx + 1] : '.';
const target = path.join(dir, 'jdk-' + major);
const binDir = path.join(target, 'bin');
fs.mkdirSync(binDir, { recursive: true });
console.log(JSON.stringify({ t: 'progress', version: Number(major), phase: 'downloading', progress: 0.3, detail: 'Fetching synthetic OpenJDK ' + major }));
await new Promise(r => setTimeout(r, 80));
fs.writeFileSync(path.join(binDir, 'java'), '#!/bin/sh\\necho \\'openjdk version "' + major + '.0.1" 2026-01-01 LTS\\' >&2\\nexit 0\\n', { mode: 0o755 });
fs.writeFileSync(path.join(binDir, 'javac'), '#!/bin/sh\\necho \\'javac ' + major + '.0.1\\'\\nexit 0\\n', { mode: 0o755 });
console.log(JSON.stringify({ t: 'progress', version: Number(major), phase: 'ready', progress: 1, detail: 'Installed synthetic OpenJDK ' + major }));
console.log(JSON.stringify({ t: 'done', version: Number(major) }));
`,
    'utf8'
  );

  // Fake agent JAR (already present & valid size > 1024 bytes so ensureAgentBuilt doesn't invoke fake javac)
  const fakeAgentPath = path.join(tmpRoot, 'fake-agent.jar');
  fs.writeFileSync(
    fakeAgentPath,
    buildZipBuffer({
      'dev/micronautlab/agent/MicronautLabAgent.class': buildClassBytes(61, ['dev/micronautlab/agent/MicronautLabAgent']),
      'padding.bin': crypto.randomBytes(2048),
    })
  );

  const mgr = createJdkManager({
    localJdkDir: fakeJdkBase,
    agentJarPath: fakeAgentPath,
    allowSystemFallback: false,
    downloadScriptPath: fakeDownloader,
  });

  // Resolution checks before JDK 25 is installed
  assert.equal(mgr.resolveMatchingRuntime({ minMajor: 17, preferredMajor: 21 }).major, 21);
  assert.equal(mgr.resolveMatchingRuntime({ exactMajor: 17 }).major, 17);
  assert.equal(mgr.resolveMatchingRuntime({ minMajor: 25, preferredMajor: 25 }), null);

  // Start relay with this multi-version manager
  const relay = createRelay({ origins: [ALLOWED_ORIGIN], defaultServicePort: 0, jdkManager: mgr });
  const rPort = await listen(relay);
  t.after(() => relay.closeAll());

  // GET /local-java/status exposes multi-version fields + preserves existing fields
  const stRes = await fetch(`http://127.0.0.1:${rPort}/local-java/status`, { headers: { Origin: ALLOWED_ORIGIN } });
  assert.equal(stRes.status, 200);
  const st = await stRes.json();
  assert.equal(st.available, true);
  assert.equal(st.localInstalled, true);
  assert.equal(st.major, 21);
  assert.equal(st.defaultMajor, 21);
  assert.deepEqual(st.supportedMajors, [17, 21, 25]);
  assert.equal(st.downloadingVersion, null);
  assert.deepEqual(st.installedVersions.map((v) => v.major), [17, 21]);
  assert.ok(st.javaBin);
  assert.ok(st.javacBin);

  // POST /local-java/inspect on a Java 25 fat JAR reports needsDownload: true, downloadMajor: 25!
  const fat25Buf = buildZipBuffer({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nMain-Class: dev.synthetic.App25\r\n',
    'dev/synthetic/App25.class': buildClassBytes(69, ['dev/synthetic/App25', 'java/util/ServiceLoader']),
    'io/micronaut/runtime/Micronaut.class': buildClassBytes(65, ['io/micronaut/runtime/Micronaut']),
  });
  const inspRes = await fetch(`http://127.0.0.1:${rPort}/local-java/inspect`, {
    method: 'POST',
    headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'app25.jar' },
    body: fat25Buf,
  });
  assert.equal(inspRes.status, 200);
  const insp = await inspRes.json();
  assert.equal(insp.ok, true);
  assert.equal(insp.jarAnalysis.requiredJavaMajor, 25);
  assert.equal(insp.jarAnalysis.recommendedJavaMajor, 25);
  assert.equal(insp.jarAnalysis.recommendedEngine, 'local-java');
  assert.equal(insp.jarAnalysis.jdkReadyForJar, false);
  assert.equal(insp.jarAnalysis.needsDownload, true);
  assert.equal(insp.jarAnalysis.downloadMajor, 25);

  // POST /local-java/download rejects unsupported major (e.g. 11) with HTTP 400
  const badDl = await fetch(`http://127.0.0.1:${rPort}/local-java/download`, {
    method: 'POST',
    headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: 11 }),
  });
  assert.equal(badDl.status, 400);
  const badDlJson = await badDl.json();
  assert.equal(badDlJson.ok, false);
  assert.deepEqual(badDlJson.supportedMajors, [17, 21, 25]);

  // POST /local-java/download with { version: 25 } triggers download into .local-jdk/jdk-25/!
  const dlRes = await fetch(`http://127.0.0.1:${rPort}/local-java/download`, {
    method: 'POST',
    headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: 25 }),
  });
  assert.equal(dlRes.status, 200);
  const dlJson = await dlRes.json();
  assert.equal(dlJson.ok, true);
  assert.equal(dlJson.version, 25);
  assert.equal(dlJson.started, true);
  assert.equal(dlJson.status.downloading, true);
  assert.equal(dlJson.status.downloadingVersion, 25);

  // Attempting to start a DIFFERENT version (17) while 25 is downloading returns HTTP 409!
  const conflictRes = await fetch(`http://127.0.0.1:${rPort}/local-java/download`, {
    method: 'POST',
    headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: 17, force: true }),
  });
  assert.equal(conflictRes.status, 409);

  // Poll until JDK 25 download completes
  let finalSt = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 40));
    finalSt = await (await fetch(`http://127.0.0.1:${rPort}/local-java/status`, { headers: { Origin: ALLOWED_ORIGIN } })).json();
    if (!finalSt.downloading) break;
  }
  assert.equal(finalSt.downloading, false);
  assert.equal(finalSt.downloadingVersion, null);
  assert.deepEqual(finalSt.installedVersions.map((v) => v.major), [17, 21, 25]);

  // Re-inspecting app25.jar now reports jdkReadyForJar: true, needsDownload: false, selectedJdk.major === 25!
  const inspAfter = await (await fetch(`http://127.0.0.1:${rPort}/local-java/inspect`, {
    method: 'POST',
    headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'app25.jar' },
    body: fat25Buf,
  })).json();
  assert.equal(inspAfter.jarAnalysis.jdkReadyForJar, true);
  assert.equal(inspAfter.jarAnalysis.needsDownload, false);
  assert.equal(inspAfter.jarAnalysis.selectedJdk.major, 25);

  // Also test ensureRuntime autoDownload when empty dir downloads version 21 automatically
  const emptyDir = path.join(tmpRoot, 'empty-auto');
  fs.mkdirSync(emptyDir, { recursive: true });
  const autoMgr = createJdkManager({
    localJdkDir: emptyDir,
    agentJarPath: fakeAgentPath,
    allowSystemFallback: false,
    downloadScriptPath: fakeDownloader,
  });
  await assert.rejects(
    () => autoMgr.ensureRuntime({ minMajor: 21, preferredMajor: 21, autoDownload: false }),
    /autoDownload: true/
  );
  const progressEvents = [];
  const ensured = await autoMgr.ensureRuntime({
    minMajor: 21,
    preferredMajor: 21,
    autoDownload: true,
    onProgress: (ev) => progressEvents.push(ev),
  });
  assert.equal(ensured.major, 21);
  assert.equal(ensured.downloaded, true);
  assert.ok(progressEvents.length >= 2);
});

// ============================================================================
// (c) REAL compiled local synthetic ServiceLoader JAR executed via relay + agent + JDWP
// ============================================================================

test('Builds and executes a real local synthetic Java JAR using java.util.ServiceLoader + META-INF/services via relay + agent', async (t) => {
  const mgr = createJdkManager();
  const status = mgr.getStatus({ forceRefresh: true });
  assert.equal(status.available, true, 'Requires a real JDK 17+ (local or system) to compile and run synthetic ServiceLoader JAR');
  mgr.ensureAgentBuilt({ targetMajor: status.major });

  // Verify the compiled agent JAR itself targets Java 17 (major 61) so it works on JDK 17, 21, and 25
  const agentAnalysis = inspectJarBuffer(fs.readFileSync(mgr.agentJarPath), 'micronaut-lab-agent.jar');
  assert.equal(agentAnalysis.maxClassMajor, 61, 'micronaut-lab-agent.jar must target Java 17 (major 61) for 17/21/25 compatibility');

  // Compile a real synthetic ServiceLoader HTTP executable JAR with javac --release 17
  const buildRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mlab-sl-jar-'));
  t.after(() => fs.rmSync(buildRoot, { recursive: true, force: true }));

  const srcDir = path.join(buildRoot, 'src', 'dev', 'synthetic', 'spi');
  const clsDir = path.join(buildRoot, 'classes');
  const servicesDir = path.join(clsDir, 'META-INF', 'services');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(servicesDir, { recursive: true });

  fs.writeFileSync(path.join(srcDir, 'GreetingProvider.java'), `
package dev.synthetic.spi;
public interface GreetingProvider {
    String id();
    String message(String name);
}
`, 'utf8');

  fs.writeFileSync(path.join(srcDir, 'AlphaProvider.java'), `
package dev.synthetic.spi;
public class AlphaProvider implements GreetingProvider {
    @Override public String id() { return "alpha"; }
    @Override public String message(String name) { return "alpha:" + name; }
}
`, 'utf8');

  fs.writeFileSync(path.join(srcDir, 'BetaProvider.java'), `
package dev.synthetic.spi;
public class BetaProvider implements GreetingProvider {
    @Override public String id() { return "beta"; }
    @Override public String message(String name) { return "beta:" + name; }
}
`, 'utf8');

  fs.writeFileSync(path.join(srcDir, 'ServiceLoaderHttpApp.java'), `
package dev.synthetic.spi;

import com.sun.net.httpserver.HttpServer;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.ServiceLoader;

public class ServiceLoaderHttpApp {
    public static void main(String[] args) throws Exception {
        List<GreetingProvider> providers = new ArrayList<>();
        for (GreetingProvider p : ServiceLoader.load(GreetingProvider.class)) {
            providers.add(p);
        }
        if (providers.isEmpty()) {
            throw new IllegalStateException("ServiceLoader found zero GreetingProvider implementations");
        }
        int port = Integer.parseInt(System.getProperty("micronaut.server.port", "8080"));
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        server.createContext("/providers", exchange -> {
            StringBuilder json = new StringBuilder();
            json.append("{\\"count\\":").append(providers.size())
                .append(",\\"javaVersion\\":\\"").append(System.getProperty("java.version", "")).append("\\"")
                .append(",\\"items\\":[");
            for (int i = 0; i < providers.size(); i++) {
                if (i > 0) json.append(',');
                GreetingProvider p = providers.get(i);
                json.append("{\\"id\\":\\"").append(p.id())
                    .append("\\",\\"msg\\":\\"").append(p.message("lab")).append("\\"}");
            }
            json.append("]}");
            byte[] body = json.toString().getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            try (OutputStream os = exchange.getResponseBody()) { os.write(body); }
        });
        server.start();
        System.out.println("ServiceLoaderHttpApp started on 127.0.0.1:" + port + " with " + providers.size() + " providers");
    }
}
`, 'utf8');

  const javaFiles = [
    'GreetingProvider.java',
    'AlphaProvider.java',
    'BetaProvider.java',
    'ServiceLoaderHttpApp.java',
  ].map((f) => path.join(srcDir, f));

  execFileSync(status.javacBin, ['--release', '17', '-d', clsDir, ...javaFiles], { stdio: 'pipe' });

  // Write real META-INF/services descriptor with comments & blank lines
  fs.writeFileSync(
    path.join(servicesDir, 'dev.synthetic.spi.GreetingProvider'),
    '# Synthetic ServiceLoader providers\n\ndev.synthetic.spi.AlphaProvider\ndev.synthetic.spi.BetaProvider\n',
    'utf8'
  );

  const jarBin = path.join(path.dirname(status.javacBin), process.platform === 'win32' ? 'jar.exe' : 'jar');
  const synthJarPath = path.join(buildRoot, 'synthetic-serviceloader-app.jar');
  execFileSync(
    fs.existsSync(jarBin) ? jarBin : 'jar',
    ['cfe', synthJarPath, 'dev.synthetic.spi.ServiceLoaderHttpApp', '-C', clsDir, '.'],
    { stdio: 'pipe' }
  );

  // Run through relay: /local-java/upload -> WS /local-java start -> real HTTP + WS http_req!
  const relay = createRelay({ origins: [ALLOWED_ORIGIN], defaultServicePort: 0 });
  const rPort = await listen(relay);
  t.after(() => relay.closeAll());

  const jarBytes = fs.readFileSync(synthJarPath);
  const uploadRes = await fetch(`http://127.0.0.1:${rPort}/local-java/upload`, {
    method: 'POST',
    headers: {
      Origin: ALLOWED_ORIGIN,
      'Content-Type': 'application/octet-stream',
      'X-File-Name': 'synthetic-serviceloader-app.jar',
    },
    body: jarBytes,
  });
  assert.equal(uploadRes.status, 200);
  const uploaded = await uploadRes.json();
  assert.equal(uploaded.ok, true);
  assert.equal(uploaded.jarAnalysis.mainClass, 'dev.synthetic.spi.ServiceLoaderHttpApp');
  assert.equal(uploaded.jarAnalysis.requiredJavaMajor, 17);
  assert.equal(uploaded.jarAnalysis.recommendedJavaMajor, 21);
  assert.equal(uploaded.jarAnalysis.hasServiceLoader, true);
  assert.equal(uploaded.jarAnalysis.usesServiceLoaderBytecode, true);
  assert.deepEqual(uploaded.jarAnalysis.serviceFiles, ['dev.synthetic.spi.GreetingProvider']);
  assert.equal(uploaded.jarAnalysis.serviceProvidersCount, 2);
  assert.equal(uploaded.jarAnalysis.jdkReadyForJar, true);
  assert.equal(uploaded.jarAnalysis.needsDownload, false);

  const ws = await connectWs({ port: rPort, path: '/local-java', origin: ALLOWED_ORIGIN });
  t.after(() => ws.close());

  const readyP = ws.waitFor((m) => m.t === 'ready' || m.t === 'error', 30000);
  ws.sendJson({
    t: 'start',
    uploadId: uploaded.uploadId,
    fileName: uploaded.fileName,
    autoDownload: false,
    config: {},
  });
  const ready = await readyP;
  assert.equal(ready.t, 'ready', `Expected ready, got ${JSON.stringify(ready)}`);
  assert.equal(ready.engine, 'local-java');
  assert.ok(ready.javaMajor >= 17);
  assert.ok(ready.port > 0);
  assert.ok(ready.jarAnalysis && ready.jarAnalysis.hasServiceLoader === true);

  // 1. Direct machine HTTP call to /providers
  const httpRes = await fetch(`${ready.serviceUrl}/providers`);
  assert.equal(httpRes.status, 200);
  const body = await httpRes.json();
  assert.equal(body.count, 2);
  assert.deepEqual(body.items, [
    { id: 'alpha', msg: 'alpha:lab' },
    { id: 'beta', msg: 'beta:lab' },
  ]);

  // 2. Workbench WS http_req call to /providers
  const wsHttpP = ws.waitFor((m) => m.t === 'http_res' && m.id === 'sl-1');
  ws.sendJson({ t: 'http_req', id: 'sl-1', method: 'GET', path: '/providers', query: '', headers: {}, bodyBase64: '' });
  const wsHttp = await wsHttpP;
  assert.equal(wsHttp.status, 200);
  const wsBody = JSON.parse(Buffer.from(wsHttp.bodyBase64, 'base64').toString('utf8'));
  assert.equal(wsBody.count, 2);

  // Also test POST /local-java/inspect with JSON { uploadId } while uploaded
  const inspectById = await fetch(`http://127.0.0.1:${rPort}/local-java/inspect`, {
    method: 'POST',
    headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadId: uploaded.uploadId }),
  });
  assert.equal(inspectById.status, 200);
  const inspectByIdJson = await inspectById.json();
  assert.equal(inspectByIdJson.ok, true);
  assert.equal(inspectByIdJson.jarAnalysis.hasServiceLoader, true);

  const stoppedP = ws.waitFor((m) => m.t === 'stopped');
  ws.sendJson({ t: 'stop' });
  await stoppedP;

  // 3. E2E WS autoDownload: start on a fresh relay with empty .local-jdk and no system fallback!
  //    First verify autoDownload:false errors cleanly; then autoDownload:true streams jdk-download progress,
  //    installs the real JDK into .local-jdk/jdk-21/, and boots the exact same ServiceLoader JAR!
  const propsRes = spawnSync(status.javaBin, ['-XshowSettings:properties', '-version'], { encoding: 'utf8' });
  const propsOut = `${propsRes.stderr || ''}\n${propsRes.stdout || ''}`;
  const jhMatch = propsOut.match(/java\.home\s*=\s*(.+)/);
  const realJdkHome = jhMatch
    ? jhMatch[1].trim()
    : (path.isAbsolute(status.javaBin) ? path.resolve(path.dirname(status.javaBin), '..') : process.env.JAVA_HOME);
  assert.ok(realJdkHome && fs.existsSync(realJdkHome), 'Could not resolve real java.home for autoDownload test');
  const autoJdkDir = path.join(buildRoot, 'auto-local-jdk');
  fs.mkdirSync(autoJdkDir, { recursive: true });
  const symlinkDownloader = path.join(buildRoot, 'symlink-download-jdk.mjs');
  fs.writeFileSync(
    symlinkDownloader,
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const major = args[args.indexOf('--version') + 1] || '21';
const dir = args[args.indexOf('--dir') + 1];
const targetDir = path.join(dir, 'jdk-' + major);
fs.mkdirSync(targetDir, { recursive: true });
console.log(JSON.stringify({ t: 'progress', version: Number(major), phase: 'downloading', progress: 0.4, detail: 'Downloading OpenJDK ' + major + ' runner…' }));
await new Promise(r => setTimeout(r, 50));
const linkDest = path.join(targetDir, 'linked-jdk');
if (!fs.existsSync(linkDest)) fs.symlinkSync(${JSON.stringify(realJdkHome)}, linkDest);
console.log(JSON.stringify({ t: 'progress', version: Number(major), phase: 'ready', progress: 1, detail: 'Installed OpenJDK ' + major }));
console.log(JSON.stringify({ t: 'done', version: Number(major) }));
`,
    'utf8'
  );

  const autoMgr = createJdkManager({
    localJdkDir: autoJdkDir,
    allowSystemFallback: false,
    downloadScriptPath: symlinkDownloader,
  });
  const autoRelay = createRelay({ origins: [ALLOWED_ORIGIN], defaultServicePort: 0, jdkManager: autoMgr });
  const autoPort = await listen(autoRelay);
  t.after(() => autoRelay.closeAll());

  // Upload reports needsDownload: true before download
  const upAuto = await (await fetch(`http://127.0.0.1:${autoPort}/local-java/upload`, {
    method: 'POST',
    headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'synthetic-serviceloader-app.jar' },
    body: jarBytes,
  })).json();
  assert.equal(upAuto.jarAnalysis.jdkReadyForJar, false);
  assert.equal(upAuto.jarAnalysis.needsDownload, true);
  assert.equal(upAuto.jarAnalysis.downloadMajor, 21);

  const autoWs = await connectWs({ port: autoPort, path: '/local-java', origin: ALLOWED_ORIGIN });
  t.after(() => autoWs.close());

  // autoDownload: false fails cleanly with actionable message
  const errP = autoWs.waitFor((m) => m.t === 'error', 10000);
  autoWs.sendJson({ t: 'start', uploadId: upAuto.uploadId, fileName: upAuto.fileName, autoDownload: false });
  const errMsg = await errP;
  assert.match(errMsg.error.message, /autoDownload: true/);

  // Re-upload (previous start failure cleaned up the temp JAR) and start with autoDownload: true!
  const upAuto2 = await (await fetch(`http://127.0.0.1:${autoPort}/local-java/upload`, {
    method: 'POST',
    headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'synthetic-serviceloader-app.jar' },
    body: jarBytes,
  })).json();

  const dlProgress = [];
  autoWs.onMessage((m) => { if (m.t === 'progress' && m.phase === 'jdk-download') dlProgress.push(m); });

  const autoReadyP = autoWs.waitFor((m) => m.t === 'ready' || m.t === 'error', 30000);
  autoWs.sendJson({ t: 'start', uploadId: upAuto2.uploadId, fileName: upAuto2.fileName, autoDownload: true });
  const autoReady = await autoReadyP;
  assert.equal(autoReady.t, 'ready', JSON.stringify(autoReady));
  assert.ok(dlProgress.length >= 1, 'Expected jdk-download progress events over WS');
  assert.equal(autoReady.javaSource, 'local-jdk');
  assert.equal(autoReady.javaMajor, status.major);

  const autoHttp = await fetch(`${autoReady.serviceUrl}/providers`);
  assert.equal(autoHttp.status, 200);
  assert.equal((await autoHttp.json()).count, 2);

  const autoStoppedP = autoWs.waitFor((m) => m.t === 'stopped');
  autoWs.sendJson({ t: 'stop' });
  await autoStoppedP;
});

test('Real Micronaut 4 shadow JAR inspection & live ServiceLoader execution with -javaagent', async (t) => {
  if (!fs.existsSync(TASKS_JAR)) {
    t.skip(`Fixture JAR not present in this workspace: ${TASKS_JAR}`);
    return;
  }

  const relay = createRelay({ origins: [ALLOWED_ORIGIN], defaultServicePort: 0 });
  const rPort = await listen(relay);
  t.after(() => relay.closeAll());

  // 1. Inspect thin JAR (if present) vs shadow JAR
  if (fs.existsSync(TASKS_THIN_JAR)) {
    const thinRes = await fetch(`http://127.0.0.1:${rPort}/local-java/inspect`, {
      method: 'POST',
      headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'micronaut-tasks-demo-thin.jar' },
      body: fs.readFileSync(TASKS_THIN_JAR),
    });
    assert.equal(thinRes.status, 200);
    const thin = (await thinRes.json()).jarAnalysis;
    assert.equal(thin.isFatJar, false);
    assert.equal(thin.recommendedEngine, 'browser-js');
  }

  // 2. Upload real Micronaut 4 shadow JAR and check jarAnalysis
  const upRes = await fetch(`http://127.0.0.1:${rPort}/local-java/upload`, {
    method: 'POST',
    headers: { Origin: ALLOWED_ORIGIN, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'micronaut-tasks-demo-all.jar' },
    body: fs.readFileSync(TASKS_JAR),
  });
  assert.equal(upRes.status, 200);
  const uploaded = await upRes.json();
  assert.equal(uploaded.jarAnalysis.isFatJar, true);
  assert.equal(uploaded.jarAnalysis.hasMicronautRuntime, true);
  assert.equal(uploaded.jarAnalysis.hasNetty, true);
  assert.equal(uploaded.jarAnalysis.hasServiceLoader, true);
  assert.ok(uploaded.jarAnalysis.serviceFilesCount >= 10);
  assert.equal(uploaded.jarAnalysis.maxClassMajor, 65);
  assert.equal(uploaded.jarAnalysis.requiredJavaMajor, 21);
  assert.equal(uploaded.jarAnalysis.recommendedJavaMajor, 21);
  assert.equal(uploaded.jarAnalysis.recommendedEngine, 'local-java');
  assert.equal(uploaded.jarAnalysis.jdkReadyForJar, true);

  // 3. Boot Micronaut 4 shadow JAR with a source DI bean that directly calls java.util.ServiceLoader.load(...)
  //    proving zero ServiceLoader/classloader conflict with -javaagent:micronaut-lab-agent.jar
  const ws = await connectWs({ port: rPort, path: '/local-java', origin: ALLOWED_ORIGIN });
  t.after(() => ws.close());

  const readyP = ws.waitFor((m) => m.t === 'ready' || m.t === 'error', 45000);
  ws.sendJson({
    t: 'start',
    uploadId: uploaded.uploadId,
    fileName: uploaded.fileName,
    config: {
      debugging: {
        classMocks: [{
          id: 'sl-probe',
          enabled: true,
          className: 'lab.demo.tasks.service.TaskService',
          mode: 'source',
          javaSource: `
package lab.demo.tasks.service;
import io.micronaut.context.ApplicationContextConfigurer;
import java.util.*;
public class ServiceLoaderProbeTaskService extends TaskService {
    @Override
    public Map<String, Object> stats() {
        List<String> loaded = new ArrayList<>();
        for (ApplicationContextConfigurer cfg : ServiceLoader.load(ApplicationContextConfigurer.class)) {
            loaded.add(cfg.getClass().getName());
        }
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("serviceLoaderCount", loaded.size());
        m.put("serviceLoaderClasses", loaded);
        return m;
    }
}
`,
        }],
      },
    },
  });
  const ready = await readyP;
  assert.equal(ready.t, 'ready', JSON.stringify(ready));
  assert.equal(ready.javaMajor, 21);

  const statsRes = await fetch(`${ready.serviceUrl}/api/tasks/stats`);
  assert.equal(statsRes.status, 200);
  const stats = await statsRes.json();
  assert.ok(stats.serviceLoaderCount >= 1);
  assert.ok(stats.serviceLoaderClasses.includes('dev.micronautlab.agent.MicronautLabConfigurer'));

  const stoppedP = ws.waitFor((m) => m.t === 'stopped');
  ws.sendJson({ t: 'stop' });
  await stoppedP;
});
