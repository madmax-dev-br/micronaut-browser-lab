'use strict';
// Local Java Runner for Micronaut Browser Lab Relay.
// Inspects JAR bytecode & runtime requirements, selects or auto-downloads the matching OpenJDK LTS (17 / 21 / 25),
// spawns the JAR with:
//   -javaagent:relay/assets/micronaut-lab-agent.jar (DI mocking + runtime introspection + outbound hook)
//   -agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:<jdwpPort>
// Runs an in-memory HTTP tap proxy on 127.0.0.1:<servicePort> forwarding to the app's internal loopback port.
// Security: loopback-only (127.0.0.1), uploaded JARs stored only in private ephemeral temp dir deleted immediately
// on stop/exit, zero HTTP request/response payloads persisted on disk.

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { JdwpClient } = require('./jdwp-client.cjs');

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const RECENT_LIMIT = 50;
const MAX_REPORTED_SERVICE_FILES = 60;

const LIBRARY_PREFIXES = [
  'io/micronaut/', 'io/netty/', 'com/fasterxml/', 'org/slf4j/', 'ch/qos/',
  'reactor/', 'org/reactivestreams/', 'jakarta/', 'javax/', 'java/', 'sun/',
  'jdk/', 'org/yaml/', 'org/apache/', 'kotlin/', 'kotlinx/', 'org/intellij/',
  'org/jetbrains/', 'com/google/', 'META-INF/',
];

const NOTABLE_API_MATCHERS = [
  {
    id: 'java.util.ServiceLoader',
    exact: ['java/util/ServiceLoader'],
    isServiceLoader: true,
  },
  {
    id: 'io.micronaut.core.io.service.SoftServiceLoader',
    exact: ['io/micronaut/core/io/service/SoftServiceLoader'],
    isServiceLoader: true,
  },
  {
    id: 'java.sql',
    prefixes: ['java/sql/', 'javax/sql/'],
  },
  {
    id: 'java.nio.channels',
    prefixes: ['java/nio/channels/'],
  },
  {
    id: 'java.lang.reflect.Proxy',
    exact: ['java/lang/reflect/Proxy'],
  },
  {
    id: 'javax.net.ssl',
    prefixes: ['javax/net/ssl/'],
  },
  {
    id: 'java.net.Socket',
    exact: ['java/net/Socket', 'java/net/ServerSocket', 'java/net/DatagramSocket'],
  },
  {
    id: 'java.lang.ProcessBuilder',
    exact: ['java/lang/ProcessBuilder'],
  },
  {
    id: 'javax.crypto',
    prefixes: ['javax/crypto/'],
  },
  {
    id: 'java.lang.management',
    prefixes: ['java/lang/management/', 'java/lang/instrument/'],
  },
  {
    id: 'io.micronaut.data',
    prefixes: ['io/micronaut/data/'],
  },
  {
    id: 'io.micronaut.security',
    prefixes: ['io/micronaut/security/'],
  },
  {
    id: 'jakarta.persistence',
    prefixes: ['jakarta/persistence/', 'javax/persistence/', 'org/hibernate/'],
  },
];

function classMajorToJavaRelease(major) {
  const m = Number(major);
  if (!Number.isFinite(m) || m < 45) return null;
  return m - 44;
}

function recommendJavaMajor(maxMajorOrRelease) {
  if (maxMajorOrRelease === null || maxMajorOrRelease === undefined) return 21;
  const n = Number(maxMajorOrRelease);
  if (!Number.isFinite(n) || n <= 0) return 21;
  const release = n >= 45 ? (n - 44) : n;
  if (release <= 21) return 21;
  if (release <= 25) return 25;
  return release;
}

function parseKeyValueLines(text) {
  const out = {};
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function isTcpPortOpen(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, host);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => { sock.destroy(); resolve(false); });
  });
}

async function waitForTcpPort(host, port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isTcpPortOpen(host, port)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

function listenWithFallback(server, preferredPort, { strictPort = false, maxAttempts = 20 } = {}) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryListen = (port) => {
      const onErr = (err) => {
        server.off('listening', onListening);
        if ((err.code === 'EADDRINUSE' || err.code === 'EACCES') && !strictPort && port !== 0 && attempt < maxAttempts) {
          attempt++;
          tryListen(port + 1);
          return;
        }
        reject(err);
      };
      const onListening = () => {
        server.off('error', onErr);
        resolve(server.address().port);
      };
      server.once('error', onErr);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    };
    tryListen(preferredPort);
  });
}

function matchInternalClassName(internalName, detectedApisSet) {
  if (!internalName) return false;
  let foundServiceLoader = false;
  for (const m of NOTABLE_API_MATCHERS) {
    let matched = false;
    if (m.exact && m.exact.includes(internalName)) {
      matched = true;
    } else if (m.prefixes) {
      for (const prefix of m.prefixes) {
        if (internalName.startsWith(prefix)) {
          matched = true;
          break;
        }
      }
    }
    if (matched) {
      detectedApisSet.add(m.id);
      if (m.isServiceLoader) foundServiceLoader = true;
    }
  }
  return foundServiceLoader;
}

function matchDescriptorClassNames(desc, detectedApisSet) {
  if (!desc || !desc.includes('L')) return false;
  let foundServiceLoader = false;
  let idx = 0;
  while (idx < desc.length) {
    const start = desc.indexOf('L', idx);
    if (start < 0) break;
    const end = desc.indexOf(';', start + 1);
    if (end < 0) break;
    const internalName = desc.slice(start + 1, end);
    if (matchInternalClassName(internalName, detectedApisSet)) {
      foundServiceLoader = true;
    }
    idx = end + 1;
  }
  return foundServiceLoader;
}

// Parse classfile constant-pool entries to detect API references cleanly without false positives,
// matching src/zip/jar-analyzer.js semantics for real classfiles while also supporting minimal
// synthetic constant-pool-only class buffers used in unit tests.
function scanClassConstantPool(data, detectedApisSet) {
  let foundServiceLoader = false;
  if (!data || data.length < 10 || data.readUInt32BE(0) !== 0xcafebabe) return foundServiceLoader;
  const cpCount = data.readUInt16BE(8);
  let off = 10;
  const utf8 = new Array(cpCount);
  const classNameIndices = [];
  const descriptorIndices = [];

  for (let idx = 1; idx < cpCount && off < data.length; idx++) {
    const tag = data[off++];
    switch (tag) {
      case 1: { // CONSTANT_Utf8
        if (off + 2 > data.length) { idx = cpCount; break; }
        const len = data.readUInt16BE(off);
        off += 2;
        if (off + len > data.length) { idx = cpCount; break; }
        utf8[idx] = data.subarray(off, off + len).toString('utf8');
        off += len;
        break;
      }
      case 3: // Integer
      case 4: // Float
      case 9: // Fieldref
      case 10: // Methodref
      case 11: // InterfaceMethodref
      case 17: // Dynamic
      case 18: // InvokeDynamic
        off += 4;
        break;
      case 12: // NameAndType
        if (off + 4 > data.length) { idx = cpCount; break; }
        descriptorIndices.push(data.readUInt16BE(off + 2));
        off += 4;
        break;
      case 5: // Long
      case 6: // Double
        off += 8;
        idx++; // occupies 2 constant pool slots
        break;
      case 7: // Class
        if (off + 2 > data.length) { idx = cpCount; break; }
        classNameIndices.push(data.readUInt16BE(off));
        off += 2;
        break;
      case 16: // MethodType
        if (off + 2 > data.length) { idx = cpCount; break; }
        descriptorIndices.push(data.readUInt16BE(off));
        off += 2;
        break;
      case 8: // String
      case 19: // Module
      case 20: // Package
        off += 2;
        break;
      case 15: // MethodHandle
        off += 3;
        break;
      default:
        idx = cpCount;
        break;
    }
  }

  if (classNameIndices.length > 0 || descriptorIndices.length > 0) {
    for (let i = 0; i < classNameIndices.length; i++) {
      const name = utf8[classNameIndices[i]];
      if (!name) continue;
      if (name.startsWith('[')) {
        if (matchDescriptorClassNames(name, detectedApisSet)) foundServiceLoader = true;
      } else if (matchInternalClassName(name, detectedApisSet)) {
        foundServiceLoader = true;
      }
    }
    for (let i = 0; i < descriptorIndices.length; i++) {
      const desc = utf8[descriptorIndices[i]];
      if (desc && matchDescriptorClassNames(desc, detectedApisSet)) {
        foundServiceLoader = true;
      }
    }
  } else {
    for (let i = 1; i < utf8.length; i++) {
      const s = utf8[i];
      if (!s) continue;
      if (s.startsWith('[') || (s.includes('L') && s.includes(';'))) {
        if (matchDescriptorClassNames(s, detectedApisSet)) foundServiceLoader = true;
      } else if (matchInternalClassName(s, detectedApisSet)) {
        foundServiceLoader = true;
      }
    }
  }

  return foundServiceLoader;
}

function inflateEntry(buf, localOff, compSize, method) {
  if (localOff + 30 > buf.length) return null;
  if (buf.readUInt32LE(localOff) !== 0x04034b50) return null;
  const lNameLen = buf.readUInt16LE(localOff + 26);
  const lExtraLen = buf.readUInt16LE(localOff + 28);
  const dataStart = localOff + 30 + lNameLen + lExtraLen;
  if (dataStart + compSize > buf.length) return null;
  const raw = buf.subarray(dataStart, dataStart + compSize);
  if (method === 0) return raw;
  if (method === 8) return zlib.inflateRawSync(raw);
  return null;
}

function parseManifestMainClass(manifestText) {
  // Unfold JAR manifest continuation lines (CRLF/LF followed by single space)
  const unfolded = String(manifestText || '').replace(/\r?\n /g, '');
  const m = unfolded.match(/^Main-Class:\s*(.+)$/m);
  return m ? m[1].trim() : null;
}

function countServiceProviders(serviceText) {
  let count = 0;
  for (const rawLine of String(serviceText || '').split(/\r?\n/)) {
    const hash = rawLine.indexOf('#');
    const clean = (hash >= 0 ? rawLine.slice(0, hash) : rawLine).trim();
    if (clean.length > 0) count++;
  }
  return count;
}

function enrichAnalysisWithJdk(analysis, jdkManager) {
  if (!jdkManager || typeof jdkManager.resolveMatchingRuntime !== 'function') {
    return {
      ...analysis,
      jdkReadyForJar: false,
      needsDownload: false,
      downloadMajor: null,
      selectedJdk: null,
    };
  }
  const minMajor = analysis.requiredJavaMajor || 17;
  const preferredMajor = analysis.recommendedJavaMajor || 21;
  const matched = jdkManager.resolveMatchingRuntime({ minMajor, preferredMajor, forceRefresh: false });
  const jdkReadyForJar = Boolean(matched);
  const needsDownload = !jdkReadyForJar;
  const downloadMajor = needsDownload
    ? jdkManager.recommendDownloadMajor({ minMajor, preferredMajor })
    : null;
  const selectedJdk = matched
    ? {
        major: matched.major,
        version: matched.version,
        source: matched.source,
        localInstalled: matched.source === 'local-jdk',
      }
    : null;
  return {
    ...analysis,
    jdkReadyForJar,
    needsDownload,
    downloadMajor,
    selectedJdk,
  };
}

// Comprehensive zero-dep ZIP central directory & bytecode analyzer for JAR runtime requirements.
function inspectJarBuffer(buf, fileName = 'app.jar', { jdkManager = null } = {}) {
  const emptyAnalysis = () => enrichAnalysisWithJdk({
    fileName,
    sizeBytes: buf.length,
    totalClasses: 0,
    appClassesCount: 0,
    mainClass: null,
    hasMainClass: false,
    hasMicronautRuntime: false,
    hasNetty: false,
    isFatJar: false,
    minClassMajor: null,
    maxClassMajor: null,
    javaRelease: null,
    requiredJavaMajor: null,
    recommendedJavaMajor: 21,
    hasServiceLoader: false,
    usesServiceLoaderBytecode: false,
    appUsesServiceLoader: false,
    serviceFiles: [],
    serviceFilesCount: 0,
    serviceProvidersCount: 0,
    detectedApis: [],
    multiReleaseVersions: [],
    recommendedEngine: 'browser-js',
    reasons: ['Archive has no valid ZIP central directory or classes'],
    localJavaReasons: [],
    summary: `${fileName}: empty or invalid JAR archive`,
  }, jdkManager);

  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  let eocdOff = -1;
  const minOff = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff < 0) return emptyAnalysis();

  const cdCount = buf.readUInt16LE(eocdOff + 10);
  let cdOff = buf.readUInt32LE(eocdOff + 16);

  let totalClasses = 0;
  let appClassesCount = 0;
  let mainClass = null;
  let hasMicronautRuntime = false;
  let hasNetty = false;
  let minClassMajor = null;
  let maxClassMajor = null;
  let usesServiceLoaderBytecode = false;
  const serviceFilesSet = new Set();
  let serviceProvidersCount = 0;
  const detectedApisSet = new Set();
  const multiReleaseSet = new Set();

  for (let i = 0; i < cdCount && cdOff + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(cdOff) !== 0x02014b50) break;
    const method = buf.readUInt16LE(cdOff + 10);
    const compSize = buf.readUInt32LE(cdOff + 20);
    const nameLen = buf.readUInt16LE(cdOff + 28);
    const extraLen = buf.readUInt16LE(cdOff + 30);
    const commentLen = buf.readUInt16LE(cdOff + 32);
    const localOff = buf.readUInt32LE(cdOff + 42);
    const name = buf.subarray(cdOff + 46, cdOff + 46 + nameLen).toString('utf8');
    cdOff += 46 + nameLen + extraLen + commentLen;

    // Track multi-release JAR version folders separately so optional newer classes don't skew base requirements
    if (name.startsWith('META-INF/versions/')) {
      const m = name.match(/^META-INF\/versions\/(\d+)\//);
      if (m) multiReleaseSet.add(parseInt(m[1], 10));
      continue;
    }

    if (name === 'META-INF/MANIFEST.MF') {
      try {
        const data = inflateEntry(buf, localOff, compSize, method);
        if (data) mainClass = parseManifestMainClass(data.toString('utf8'));
      } catch { /* ignore malformed manifest */ }
      continue;
    }

    if (name.startsWith('META-INF/services/') && !name.endsWith('/')) {
      const svc = name.slice('META-INF/services/'.length);
      if (svc && !svc.includes('/')) {
        serviceFilesSet.add(svc);
        try {
          const data = inflateEntry(buf, localOff, compSize, method);
          if (data) serviceProvidersCount += countServiceProviders(data.toString('utf8'));
        } catch { /* ignore unreadable service descriptor */ }
      }
      continue;
    }

    if (name.endsWith('.class') && !name.endsWith('module-info.class')) {
      totalClasses++;
      if (name.startsWith('io/micronaut/')) hasMicronautRuntime = true;
      if (name.startsWith('io/netty/')) hasNetty = true;
      const isLibrary = LIBRARY_PREFIXES.some((p) => name.startsWith(p));
      if (!isLibrary) appClassesCount++;

      try {
        const data = inflateEntry(buf, localOff, compSize, method);
        if (data && data.length >= 8 && data.readUInt32BE(0) === 0xcafebabe) {
          const maj = data.readUInt16BE(6);
          if (minClassMajor === null || maj < minClassMajor) minClassMajor = maj;
          if (maxClassMajor === null || maj > maxClassMajor) maxClassMajor = maj;
          if (!isLibrary) {
            if (scanClassConstantPool(data, detectedApisSet)) {
              usesServiceLoaderBytecode = true;
            }
          }
        }
      } catch { /* ignore malformed class entry */ }
    }
  }

  const serviceFilesAll = [...serviceFilesSet].sort();
  const hasMainClass = Boolean(mainClass);
  const isFatJar = hasMicronautRuntime || hasNetty || (totalClasses - appClassesCount) >= 50;
  const requiredJavaMajor = classMajorToJavaRelease(maxClassMajor);
  const recommendedJavaMajor = recommendJavaMajor(requiredJavaMajor);
  const hasServiceLoader = usesServiceLoaderBytecode || serviceFilesAll.length > 0;
  const detectedApis = [...detectedApisSet].sort();
  const multiReleaseVersions = [...multiReleaseSet].sort((a, b) => a - b);

  const localJavaReasons = [];
  if (hasMainClass && isFatJar) {
    if (usesServiceLoaderBytecode) {
      localJavaReasons.push('Application bytecode uses ServiceLoader / SoftServiceLoader');
    }
    if (serviceFilesAll.length > 0) {
      localJavaReasons.push(`Bundles ${serviceFilesAll.length} META-INF/services descriptor${serviceFilesAll.length === 1 ? '' : 's'} (${serviceProvidersCount} provider${serviceProvidersCount === 1 ? '' : 's'})`);
    }
    if (hasNetty) {
      localJavaReasons.push('Bundles Netty HTTP runtime (io.netty.*)');
    }
    if (requiredJavaMajor && requiredJavaMajor > 21) {
      localJavaReasons.push(`Contains Java ${requiredJavaMajor} bytecode (classfile major ${maxClassMajor})`);
    }
    for (const api of detectedApis) {
      if (api !== 'java.util.ServiceLoader' && api !== 'io.micronaut.core.io.service.SoftServiceLoader') {
        localJavaReasons.push(`References JDK/framework API ${api}`);
      }
    }
  }

  let recommendedEngine = 'browser-js';
  const reasons = [];
  if (!hasMainClass || !isFatJar) {
    recommendedEngine = 'browser-js';
    if (!hasMainClass) reasons.push('Thin/library JAR without Manifest Main-Class (use Browser JS VM)');
    if (!isFatJar) reasons.push('Thin JAR without embedded Micronaut runtime dependencies (use Browser JS VM)');
  } else if (localJavaReasons.length > 0 || hasMicronautRuntime) {
    recommendedEngine = 'local-java';
    reasons.push(...localJavaReasons);
    if (reasons.length === 0) {
      reasons.push(`Runnable fat Micronaut JAR (${totalClasses} classes, Main-Class: ${mainClass})`);
    }
  } else {
    recommendedEngine = 'browser-js';
    reasons.push(`Compact JAR (${totalClasses} classes) compatible with Browser JS VM`);
  }

  const javaLabel = requiredJavaMajor ? `Java ${requiredJavaMajor}` : 'Java';
  const kindLabel = isFatJar ? (hasMicronautRuntime ? 'Fat Micronaut JAR' : 'Fat JAR') : 'Thin JAR';
  const slLabel = hasServiceLoader ? ', ServiceLoader' : '';
  const targetLabel = recommendedEngine === 'local-java'
    ? `Local Java ${recommendedJavaMajor}`
    : 'Browser JS VM';
  const summary = `${kindLabel} (${javaLabel}${slLabel}) -> ${targetLabel}`;

  const analysis = {
    fileName,
    sizeBytes: buf.length,
    totalClasses,
    appClassesCount,
    mainClass,
    hasMainClass,
    hasMicronautRuntime,
    hasNetty,
    isFatJar,
    minClassMajor,
    maxClassMajor,
    javaRelease: requiredJavaMajor,
    requiredJavaMajor,
    recommendedJavaMajor,
    hasServiceLoader,
    usesServiceLoaderBytecode,
    appUsesServiceLoader: usesServiceLoaderBytecode,
    serviceFiles: serviceFilesAll.slice(0, MAX_REPORTED_SERVICE_FILES),
    serviceFilesCount: serviceFilesAll.length,
    serviceProvidersCount,
    detectedApis,
    multiReleaseVersions,
    recommendedEngine,
    reasons,
    localJavaReasons,
    summary,
  };

  return enrichAnalysisWithJdk(analysis, jdkManager);
}

function parseLogLine(line, stream) {
  const trimmed = String(line || '').replace(/\r$/, '').replace(/\x1b\[[0-9;]*m/g, '');
  const m = trimmed.match(
    /^(?:(?:\d{4}-\d{2}-\d{2}[T\s])?\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?\s+)?(?:(TRACE|DEBUG|INFO|WARN|ERROR)\s+\[([^\]]+)\]|(?:\[([^\]]+)\]\s+)?(TRACE|DEBUG|INFO|WARN|ERROR))\s+(\S+)\s+(?:--?|:)\s+(.*)$/
  );
  if (m) {
    const lvlMap = { TRACE: 'V', DEBUG: 'D', INFO: 'I', WARN: 'W', ERROR: 'E' };
    const rawLevel = m[1] || m[4];
    const thread = m[2] || m[3] || 'main';
    return {
      at: Date.now(),
      level: lvlMap[rawLevel] || 'I',
      logger: m[5],
      thread,
      message: m[6],
    };
  }
  return {
    at: Date.now(),
    level: stream === 'stderr' ? 'E' : 'I',
    logger: stream === 'stderr' ? 'java.stderr' : 'java.stdout',
    message: trimmed,
  };
}

function createJavaRunner({
  jdkManager,
  defaultServicePort = 8080,
  strictPort = false,
  requestTimeoutMs = 30000,
} = {}) {
  let tempDir = null;
  const uploads = new Map(); // uploadId -> { path, fileName, sizeBytes, jarSummary, jarAnalysis, createdAt }
  let active = null;
  const recent = [];

  const recordTraffic = (entry) => {
    recent.push({ at: Date.now(), ...entry });
    if (recent.length > RECENT_LIMIT) recent.splice(0, recent.length - RECENT_LIMIT);
  };

  function ensureTempDir() {
    if (!tempDir || !fs.existsSync(tempDir)) {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mlab-jar-'));
      try { fs.chmodSync(tempDir, 0o700); } catch { /* Windows */ }
    }
    return tempDir;
  }

  function inspectBuffer(buffer, rawFileName = 'app.jar') {
    const cleanName = path.basename(String(rawFileName || 'app.jar').replace(/[^a-zA-Z0-9._-]/g, '_')) || 'app.jar';
    return inspectJarBuffer(buffer, cleanName, { jdkManager });
  }

  function inspectUpload(uploadId) {
    const rec = uploads.get(uploadId);
    if (!rec) return null;
    // Refresh JDK readiness fields against current jdkManager state
    rec.jarAnalysis = enrichAnalysisWithJdk(rec.jarAnalysis, jdkManager);
    return rec.jarAnalysis;
  }

  function storeUpload(buffer, rawFileName = 'app.jar') {
    const dir = ensureTempDir();
    const uploadId = crypto.randomBytes(16).toString('hex');
    const cleanName = path.basename(String(rawFileName || 'app.jar').replace(/[^a-zA-Z0-9._-]/g, '_')) || 'app.jar';
    const filePath = path.join(dir, `${uploadId}.jar`);
    fs.writeFileSync(filePath, buffer, { mode: 0o600 });
    const jarAnalysis = inspectJarBuffer(buffer, cleanName, { jdkManager });
    const jarSummary = {
      fileName: jarAnalysis.fileName,
      sizeBytes: jarAnalysis.sizeBytes,
      totalClasses: jarAnalysis.totalClasses,
      appClassesCount: jarAnalysis.appClassesCount,
      mainClass: jarAnalysis.mainClass,
      maxClassMajor: jarAnalysis.maxClassMajor,
      requiredJavaMajor: jarAnalysis.requiredJavaMajor,
      recommendedJavaMajor: jarAnalysis.recommendedJavaMajor,
      hasServiceLoader: jarAnalysis.hasServiceLoader,
    };
    uploads.set(uploadId, {
      path: filePath,
      fileName: cleanName,
      sizeBytes: buffer.length,
      jarSummary,
      jarAnalysis,
      createdAt: Date.now(),
    });
    return { uploadId, sizeBytes: buffer.length, fileName: cleanName, jarSummary, jarAnalysis };
  }

  function deleteUpload(uploadId) {
    const rec = uploads.get(uploadId);
    if (!rec) return;
    uploads.delete(uploadId);
    try { fs.rmSync(rec.path, { force: true }); } catch { /* ignore */ }
  }

  function cleanupAllTempFiles() {
    for (const id of [...uploads.keys()]) deleteUpload(id);
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
      tempDir = null;
    }
  }

  const onProcessExit = () => {
    if (active && active.proc && !active.proc.killed) {
      try { active.proc.kill('SIGKILL'); } catch { /* ignore */ }
    }
    cleanupAllTempFiles();
  };
  process.once('exit', onProcessExit);

  async function forwardToMicronaut(internalPort, { method, path: reqPath, query, headers, bodyBuf, source, publicPort, onNetwork }) {
    const startedAt = Date.now();
    const cleanPath = reqPath && reqPath.startsWith('/') ? reqPath : `/${reqPath || ''}`;
    const fullPath = query ? `${cleanPath}?${query}` : cleanPath;
    const outHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      const lk = k.toLowerCase();
      if (lk === 'host' || lk === 'connection' || lk === 'transfer-encoding' || lk === 'content-length') continue;
      if (v !== undefined) outHeaders[k] = String(v);
    }
    if (bodyBuf && bodyBuf.length > 0) {
      outHeaders['Content-Length'] = String(bodyBuf.length);
    }

    return new Promise((resolve, reject) => {
      const upReq = http.request({
        hostname: '127.0.0.1',
        port: internalPort,
        path: fullPath,
        method: (method || 'GET').toUpperCase(),
        headers: outHeaders,
        timeout: requestTimeoutMs,
      }, (upRes) => {
        const chunks = [];
        upRes.on('data', (c) => chunks.push(c));
        upRes.on('end', () => {
          const respBuf = chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
          const durationMs = Date.now() - startedAt;
          const respHeaders = {};
          for (const [k, v] of Object.entries(upRes.headers)) {
            if (v !== undefined) respHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
          }
          const status = upRes.statusCode || 200;
          const statusText = upRes.statusMessage || 'OK';

          const reqText = bodyBuf && bodyBuf.length ? bodyBuf.toString('utf8') : null;
          const respText = respBuf.length ? respBuf.toString('utf8') : '';
          const entry = {
            id: `in-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            direction: 'inbound',
            source: source || 'ui',
            at: Date.now(),
            method: (method || 'GET').toUpperCase(),
            url: `http://127.0.0.1:${publicPort}${fullPath}`,
            host: `127.0.0.1:${publicPort}`,
            path: fullPath,
            status,
            category: status >= 400 ? 'fail' : status >= 300 ? 'redirect' : 'ok',
            outcome: source === 'machine' ? 'local-java (machine)' : 'local-java (tester)',
            durationMs,
            requestHeaders: headers || {},
            requestBody: reqText,
            responseHeaders: respHeaders,
            responseBody: respText,
          };
          recordTraffic({ method: entry.method, path: cleanPath, status, durationMs });
          if (onNetwork) onNetwork(entry);

          resolve({
            status,
            statusText,
            headers: respHeaders,
            bodyBuf,
            respBuf,
            bodyBase64: respBuf.length ? respBuf.toString('base64') : '',
            durationMs,
          });
        });
      });

      upReq.on('timeout', () => {
        upReq.destroy(Object.assign(new Error(`Upstream Local Java timeout after ${requestTimeoutMs}ms`), { code: 'ETIMEDOUT' }));
      });
      upReq.on('error', reject);
      if (bodyBuf && bodyBuf.length > 0) upReq.write(bodyBuf);
      upReq.end();
    });
  }

  async function stopSession({ deleteJar = true } = {}) {
    const sess = active;
    if (!sess) return;
    active = null;
    sess.stopping = true;

    if (sess.tapServer) {
      await new Promise((r) => sess.tapServer.close(() => r())).catch(() => {});
    }
    if (sess.jdwp) {
      await sess.jdwp.close().catch(() => {});
    }
    if (sess.agentSocket && !sess.agentSocket.destroyed) {
      sess.agentSocket.destroy();
    }
    if (sess.agentServer) {
      await new Promise((r) => sess.agentServer.close(() => r())).catch(() => {});
    }
    if (sess.proc && sess.proc.exitCode === null && !sess.proc.killed) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        sess.proc.once('exit', finish);
        try { sess.proc.kill('SIGTERM'); } catch { finish(); }
        setTimeout(() => {
          if (!done) {
            try { sess.proc.kill('SIGKILL'); } catch { /* ignore */ }
            finish();
          }
        }, 3000).unref();
      });
    }
    if (deleteJar && sess.uploadId) {
      deleteUpload(sess.uploadId);
    }
  }

  async function startSession({
    uploadId,
    jarPath: directJarPath,
    fileName,
    config = {},
    debugAttach = false,
    breakpoints = [],
    javaMajor = null,
    autoDownload = false,
    onEvent = () => {},
  }) {
    await stopSession({ deleteJar: true });

    const bootStartedAt = Date.now();
    let jarPath = directJarPath || null;
    let jarSummary = null;
    let jarAnalysis = null;
    let resolvedFileName = fileName || 'app.jar';

    if (uploadId) {
      const rec = uploads.get(uploadId);
      if (!rec || !fs.existsSync(rec.path)) {
        throw new Error(`Uploaded JAR not found for uploadId '${uploadId}'`);
      }
      jarPath = rec.path;
      jarSummary = rec.jarSummary;
      jarAnalysis = enrichAnalysisWithJdk(rec.jarAnalysis, jdkManager);
      resolvedFileName = fileName || rec.fileName;
    } else if (jarPath && fs.existsSync(jarPath)) {
      const buf = fs.readFileSync(jarPath);
      resolvedFileName = fileName || path.basename(jarPath);
      jarAnalysis = inspectJarBuffer(buf, resolvedFileName, { jdkManager });
      jarSummary = {
        fileName: jarAnalysis.fileName,
        sizeBytes: jarAnalysis.sizeBytes,
        totalClasses: jarAnalysis.totalClasses,
        appClassesCount: jarAnalysis.appClassesCount,
        mainClass: jarAnalysis.mainClass,
        maxClassMajor: jarAnalysis.maxClassMajor,
        requiredJavaMajor: jarAnalysis.requiredJavaMajor,
        recommendedJavaMajor: jarAnalysis.recommendedJavaMajor,
        hasServiceLoader: jarAnalysis.hasServiceLoader,
      };
    } else {
      throw new Error('Missing uploadId or JAR file');
    }

    if (!jarAnalysis.hasMainClass) {
      if (uploadId) deleteUpload(uploadId);
      const safeName = path.basename(String(resolvedFileName || 'app.jar'));
      throw new Error(
        `Cannot run '${safeName}' on Local Java: META-INF/MANIFEST.MF has no Main-Class attribute (thin or library JAR). `
        + 'Use a runnable shadow/fat JAR or switch to Browser JS VM.'
      );
    }

    const explicitMajor = javaMajor !== null && javaMajor !== undefined && javaMajor !== ''
      ? Number(javaMajor)
      : null;
    if (explicitMajor !== null && jarAnalysis.requiredJavaMajor && explicitMajor < jarAnalysis.requiredJavaMajor) {
      throw new Error(
        `Requested Java ${explicitMajor} cannot execute ${resolvedFileName}, which requires Java ${jarAnalysis.requiredJavaMajor}+ `
        + `(classfile major ${jarAnalysis.maxClassMajor}). Use Java ${jarAnalysis.recommendedJavaMajor} instead.`
      );
    }

    const minMajor = explicitMajor || jarAnalysis.requiredJavaMajor || 17;
    const preferredMajor = explicitMajor || jarAnalysis.recommendedJavaMajor || 21;

    onEvent({
      t: 'progress',
      phase: 'jdk',
      value: 0.08,
      detail: `Selecting compatible OpenJDK runner for ${resolvedFileName} (Java ${preferredMajor})…`,
    });

    const runtime = typeof jdkManager.ensureRuntime === 'function'
      ? await jdkManager.ensureRuntime({
          minMajor,
          preferredMajor,
          exactMajor: explicitMajor,
          autoDownload: Boolean(autoDownload),
          onProgress(ev) {
            const p = typeof ev.progress === 'number' ? ev.progress : 0.1;
            onEvent({
              t: 'progress',
              phase: ev.phase || 'jdk-download',
              value: Number((0.08 + p * 0.32).toFixed(3)),
              detail: ev.detail || `Downloading OpenJDK ${ev.downloadingVersion || preferredMajor}…`,
              downloadingVersion: ev.downloadingVersion || preferredMajor,
            });
          },
        })
      : jdkManager.resolveRuntime({ minMajor, preferredMajor, exactMajor: explicitMajor });

    // Refresh analysis with final JDK state
    jarAnalysis = enrichAnalysisWithJdk(jarAnalysis, jdkManager);

    const agentPort = await getFreeLoopbackPort();
    const jdwpPort = await getFreeLoopbackPort();
    const internalServerPort = await getFreeLoopbackPort();
    const agentToken = crypto.randomBytes(16).toString('hex');

    const svcCfg = config.service || {};
    const debugCfg = config.debugging || {};
    const netCfg = config.network || {};
    const requestedPublicPort = svcCfg.portOverride ? parseInt(String(svcCfg.portOverride), 10) : defaultServicePort;

    const sess = {
      uploadId: uploadId || null,
      fileName: resolvedFileName,
      jarPath,
      jarSummary,
      jarAnalysis,
      javaVersion: runtime.version,
      javaMajor: runtime.major,
      javaSource: runtime.source,
      agentPort,
      jdwpPort,
      internalServerPort,
      publicPort: null,
      serviceUrl: null,
      appName: null,
      routes: [],
      beans: [],
      properties: {},
      memory: null,
      mockStats: null,
      micronautDetected: false,
      startedAt: Date.now(),
      ready: false,
      stopping: false,
      proc: null,
      jdwp: null,
      agentServer: null,
      agentSocket: null,
      tapServer: null,
      onEvent,
      sendAgentJson(obj) {
        if (sess.agentSocket && !sess.agentSocket.destroyed) {
          sess.agentSocket.write(JSON.stringify(obj) + '\n');
        }
      },
    };
    active = sess;

    let readySettled = false;
    let resolveReady;
    let rejectReady;
    const readyPromise = new Promise((res, rej) => {
      resolveReady = (v) => { if (!readySettled) { readySettled = true; res(v); } };
      rejectReady = (e) => { if (!readySettled) { readySettled = true; rej(e); } };
    });

    // 1. Start Agent Control TCP Server on 127.0.0.1:<agentPort>
    const agentServer = net.createServer((sock) => {
      let authed = false;
      let buf = '';
      sock.setNoDelay(true);
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }

          if (!authed) {
            if (msg.t === 'hello' && msg.token === agentToken) {
              authed = true;
              sess.agentSocket = sock;
              if (msg.javaVersion) sess.javaVersion = msg.javaVersion;
              if (msg.memory) sess.memory = msg.memory;
              sess.sendAgentJson({
                t: 'init',
                classMocks: Array.isArray(debugCfg.classMocks) ? debugCfg.classMocks : [],
                methodOverrides: Array.isArray(debugCfg.methodOverrides) ? debugCfg.methodOverrides : [],
                network: netCfg,
              });
            } else {
              sock.destroy();
              return;
            }
            continue;
          }

          if (msg.t === 'micronaut_detected') {
            sess.micronautDetected = true;
          } else if (msg.t === 'ready') {
            sess.appName = msg.appName || 'micronaut-app';
            if (msg.port && Number(msg.port) > 0) sess.internalServerPort = Number(msg.port);
            sess.routes = Array.isArray(msg.routes) ? msg.routes : [];
            sess.beans = Array.isArray(msg.beans) ? msg.beans : [];
            sess.properties = msg.properties || {};
            sess.memory = msg.memory || sess.memory || null;
            sess.mockStats = msg.mockStats || null;
            if (msg.javaVersion) sess.javaVersion = msg.javaVersion;
            resolveReady(msg);
          } else if (msg.t === 'mock_hit') {
            onEvent({
              t: 'mock_hit',
              kind: msg.kind,
              id: msg.id,
              target: msg.target,
              method: msg.method,
              hits: msg.hits,
            });
          } else if (msg.t === 'trace') {
            onEvent({ t: 'trace', at: msg.at || Date.now(), message: msg.message });
          } else if (msg.t === 'network' && msg.entry) {
            onEvent({ t: 'network', entry: msg.entry });
          } else if (msg.t === 'memory' && msg.memory) {
            sess.memory = msg.memory;
          } else if (msg.t === 'error' && msg.error) {
            onEvent({ t: 'error', error: msg.error });
          }
        }
      });
    });
    await new Promise((res, rej) => {
      agentServer.once('error', rej);
      agentServer.listen(agentPort, '127.0.0.1', () => res());
    });
    sess.agentServer = agentServer;

    // 2. Build JVM args & spawn selected OpenJDK
    onEvent({
      t: 'progress',
      phase: 'spawn',
      value: 0.45,
      detail: `Launching OpenJDK ${runtime.version} (${resolvedFileName})…`,
    });
    const customProps = parseKeyValueLines(svcCfg.propertiesText || '');
    const jvmArgs = [
      `-javaagent:${runtime.agentJarPath}=port=${agentPort};token=${agentToken}`,
      `-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:${jdwpPort}`,
      '-Dmicronaut.server.host=127.0.0.1',
      `-Dmicronaut.server.port=${internalServerPort}`,
    ];
    if (!Object.prototype.hasOwnProperty.call(customProps, 'server.port')) {
      jvmArgs.push(`-Dserver.port=${internalServerPort}`);
    }

    const profiles = String(svcCfg.profiles || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (profiles.length > 0) {
      jvmArgs.push(`-Dmicronaut.environments=${profiles.join(',')}`);
    }

    for (const [k, v] of Object.entries(customProps)) {
      if (k === 'micronaut.server.port' || k === 'micronaut.server.host') continue;
      jvmArgs.push(`-D${k}=${v}`);
    }
    jvmArgs.push('-jar', jarPath);

    const customEnv = parseKeyValueLines(svcCfg.envText || '');
    const procEnv = {
      ...process.env,
      PORT: String(internalServerPort),
      MICRONAUT_SERVER_PORT: String(internalServerPort),
      ...customEnv,
    };

    const proc = spawn(runtime.javaBin, jvmArgs, {
      env: procEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    sess.proc = proc;

    const stderrLines = [];
    const errorLogLines = [];
    const bindStream = (stream, kind) => {
      let buf = '';
      stream.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          if (kind === 'stderr') {
            stderrLines.push(line);
            if (stderrLines.length > 80) stderrLines.shift();
          } else if (/\bERROR\b|Exception|Caused by:/.test(line)) {
            errorLogLines.push(line);
            if (errorLogLines.length > 40) errorLogLines.shift();
          }
          if (line.startsWith('Listening for transport dt_socket')) continue;
          onEvent({ t: 'log', entry: parseLogLine(line, kind) });
        }
      });
    };
    bindStream(proc.stdout, 'stdout');
    bindStream(proc.stderr, 'stderr');

    proc.on('exit', (code, signal) => {
      if (!sess.ready) {
        const detail = stderrLines.slice(-15).join('\n')
          || errorLogLines.slice(-15).join('\n')
          || `Java process exited with code ${code} (${signal || 'none'})`;
        rejectReady(new Error(detail));
      }
      const wasActive = active === sess;
      if (wasActive && !sess.stopping) {
        active = null;
        if (sess.tapServer) sess.tapServer.close(() => {});
        if (sess.agentServer) sess.agentServer.close(() => {});
        if (sess.uploadId) deleteUpload(sess.uploadId);
        onEvent({ t: 'stopped', code, signal });
      }
    });

    // 3. Connect JDWP client, arm initial breakpoints if requested, and un-suspend VM
    try {
      onEvent({ t: 'progress', phase: 'jdwp', value: 0.58, detail: 'Attaching JDWP debugger transport…' });
      const jdwp = new JdwpClient({
        host: '127.0.0.1',
        port: jdwpPort,
        onEvent: (event) => onEvent({ t: 'debug_event', event }),
        onTrace: (message) => onEvent({ t: 'trace', at: Date.now(), message }),
      });
      sess.jdwp = jdwp;
      await jdwp.connect({ timeoutMs: 15000 });

      const initialBps = Array.isArray(breakpoints) ? breakpoints : [];
      if (debugAttach || initialBps.length > 0) {
        await jdwp.cmdAttach({ suspend: 'all' });
        for (const bp of initialBps) {
          await jdwp.cmdSetBreakpoint({ breakpoint: bp }).catch(() => {});
        }
      }

      onEvent({
        t: 'progress',
        phase: 'boot',
        value: 0.72,
        detail: jarAnalysis.hasMicronautRuntime
          ? 'Booting Micronaut DI container & EmbeddedServer…'
          : `Booting ${resolvedFileName} on OpenJDK ${runtime.version}…`,
      });
      await jdwp.resumeInitialVm();

      // 4. Wait for agent 'ready' event (with standalone HTTP JAR fallback when Micronaut is not present)
      let stopFallbackProbe = false;
      const startNonMicronautProbe = async () => {
        while (!stopFallbackProbe && !readySettled && !sess.stopping) {
          await new Promise((r) => setTimeout(r, 200));
          if (stopFallbackProbe || readySettled || sess.stopping) return;
          if (sess.micronautDetected) return; // Micronaut handles its own rich ServerStartupEvent ready
          if (sess.jdwp && sess.jdwp.paused) continue;
          const open = await isTcpPortOpen('127.0.0.1', sess.internalServerPort);
          if (!open) continue;
          // Brief grace window in case Micronaut ApplicationContextConfigurer is about to fire
          await new Promise((r) => setTimeout(r, 600));
          if (stopFallbackProbe || readySettled || sess.stopping || sess.micronautDetected) return;
          if (sess.proc && sess.proc.exitCode === null) {
            sess.appName = resolvedFileName.replace(/\.jar$/i, '');
            sess.routes = [];
            sess.beans = [];
            sess.properties = customProps;
            sess.mockStats = [];
            resolveReady({ t: 'ready', standalone: true });
            return;
          }
        }
      };
      startNonMicronautProbe().catch(() => {});

      const timeoutTimer = setTimeout(() => {
        rejectReady(new Error('Timed out waiting for Local Java HTTP server startup (45s)'));
      }, 45000);
      try {
        await readyPromise;
      } finally {
        stopFallbackProbe = true;
        clearTimeout(timeoutTimer);
      }

      // Ensure internal HTTP server socket is accepting TCP connections before opening tap proxy
      await waitForTcpPort('127.0.0.1', sess.internalServerPort, 8000);

      // 5. Start public HTTP Tap Proxy on 127.0.0.1:<publicPort> -> 127.0.0.1:<internalServerPort>
      const tapServer = http.createServer((req, res) => {
        const chunks = [];
        let total = 0;
        let tooBig = false;
        req.on('data', (c) => {
          total += c.length;
          if (total > MAX_BODY_BYTES) {
            tooBig = true;
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        req.on('end', async () => {
          if (tooBig) {
            res.statusCode = 413;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds 32 MiB limit' }));
            return;
          }
          const bodyBuf = chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
          const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${sess.publicPort || requestedPublicPort}`);
          const headers = {};
          for (const [k, v] of Object.entries(req.headers)) {
            if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : String(v);
          }
          try {
            const result = await forwardToMicronaut(sess.internalServerPort, {
              method: req.method,
              path: parsedUrl.pathname,
              query: parsedUrl.search.startsWith('?') ? parsedUrl.search.slice(1) : '',
              headers,
              bodyBuf,
              source: 'machine',
              publicPort: sess.publicPort,
              onNetwork: (entry) => onEvent({ t: 'network', entry }),
            });
            res.statusCode = result.status;
            for (const [k, v] of Object.entries(result.headers)) {
              const lk = k.toLowerCase();
              if (lk === 'transfer-encoding' || lk === 'connection' || lk === 'content-length') continue;
              try { res.setHeader(k, v); } catch { /* ignore */ }
            }
            res.setHeader('Content-Length', String(result.respBuf.length));
            res.end(result.respBuf);
          } catch (err) {
            if (!res.headersSent) {
              res.statusCode = 502;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'LOCAL_JAVA_UPSTREAM_ERROR', message: err.message }));
            }
          }
        });
      });

      const desiredPort = Number.isInteger(requestedPublicPort) && requestedPublicPort >= 0 && requestedPublicPort <= 65535
        ? requestedPublicPort
        : defaultServicePort;
      const actualPort = await listenWithFallback(tapServer, desiredPort, { strictPort });
      sess.tapServer = tapServer;
      sess.publicPort = actualPort;
      sess.serviceUrl = `http://127.0.0.1:${actualPort}`;
      sess.ready = true;

      const bootMs = Date.now() - bootStartedAt;
      onEvent({ t: 'progress', phase: 'ready', value: 1, detail: `Ready on OpenJDK ${sess.javaVersion} in ${bootMs}ms` });

      const readyPayload = {
        t: 'ready',
        engine: 'local-java',
        javaVersion: sess.javaVersion,
        javaMajor: sess.javaMajor,
        javaSource: sess.javaSource,
        appName: sess.appName,
        port: sess.publicPort,
        serviceUrl: sess.serviceUrl,
        routes: sess.routes,
        beans: sess.beans,
        properties: sess.properties,
        jarSummary: sess.jarSummary,
        jarAnalysis: sess.jarAnalysis,
        bootMs,
        memory: sess.memory,
        mockStats: Array.isArray(sess.mockStats) ? sess.mockStats : (sess.mockStats?.classMocks || []),
        methodOverrides: sess.mockStats?.methodOverrides || [],
      };
      onEvent(readyPayload);
      return readyPayload;
    } catch (err) {
      await stopSession({ deleteJar: true });
      throw err;
    }
  }

  async function handleHttpRequest(msg) {
    if (!active || !active.ready) {
      throw new Error('Local Java service is not running');
    }
    const bodyBuf = msg.bodyBase64 ? Buffer.from(msg.bodyBase64, 'base64') : Buffer.alloc(0);
    const result = await forwardToMicronaut(active.internalServerPort, {
      method: msg.method || 'GET',
      path: msg.path || '/',
      query: msg.query || '',
      headers: msg.headers || {},
      bodyBuf,
      source: 'ui',
      publicPort: active.publicPort,
      onNetwork: (entry) => active?.onEvent({ t: 'network', entry }),
    });
    return {
      status: result.status,
      statusText: result.statusText,
      headers: result.headers,
      bodyBase64: result.bodyBase64,
      durationMs: result.durationMs,
    };
  }

  async function handleDebugCommand(cmd, args) {
    if (!active || !active.jdwp) {
      const err = new Error('No active Local Java session');
      err.code = 'not-attached';
      throw err;
    }
    return await active.jdwp.dispatch(cmd, args);
  }

  function updateMocks(classMocks, methodOverrides) {
    if (!active) return;
    active.sendAgentJson({
      t: 'update_mocks',
      classMocks: Array.isArray(classMocks) ? classMocks : [],
      methodOverrides: Array.isArray(methodOverrides) ? methodOverrides : [],
    });
  }

  function updateNetwork(network) {
    if (!active) return;
    active.sendAgentJson({
      t: 'update_network',
      network: network || {},
    });
  }

  function getSessionInfo() {
    if (!active) return null;
    return {
      running: Boolean(active.ready),
      appName: active.appName,
      fileName: active.fileName,
      port: active.publicPort,
      serviceUrl: active.serviceUrl,
      javaVersion: active.javaVersion,
      javaMajor: active.javaMajor,
      javaSource: active.javaSource,
      routes: active.routes,
      beansCount: active.beans.length,
      startedAt: active.startedAt,
      recent,
    };
  }

  function isRunning() {
    return Boolean(active && active.ready);
  }

  async function close() {
    process.off('exit', onProcessExit);
    await stopSession({ deleteJar: true });
    cleanupAllTempFiles();
  }

  return {
    inspectBuffer,
    inspectUpload,
    storeUpload,
    deleteUpload,
    startSession,
    stopSession,
    handleHttpRequest,
    handleDebugCommand,
    updateMocks,
    updateNetwork,
    getSessionInfo,
    isRunning,
    close,
  };
}

module.exports = {
  createJavaRunner,
  inspectJarBuffer,
  classMajorToJavaRelease,
  recommendJavaMajor,
  parseLogLine,
};
