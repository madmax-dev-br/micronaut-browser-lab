// Browser-safe JAR Runtime Analyzer: inspects classfile major versions, fat vs thin structure,
// META-INF/services SPI descriptors, and app bytecode constant-pool API references to recommend
// the optimal execution engine ('local-java' vs 'browser-js') and OpenJDK LTS major version.
// Pure ES module, zero Node-only APIs: runs identically in browser UI, Web Workers, and Node tests.

import { JarArchive, isLibraryPackage } from './jar-reader.js';

const CP_UTF8 = 1;
const CP_INTEGER = 3;
const CP_FLOAT = 4;
const CP_LONG = 5;
const CP_DOUBLE = 6;
const CP_CLASS = 7;
const CP_STRING = 8;
const CP_FIELDREF = 9;
const CP_METHODREF = 10;
const CP_INTERFACE_METHODREF = 11;
const CP_NAME_AND_TYPE = 12;
const CP_METHOD_HANDLE = 15;
const CP_METHOD_TYPE = 16;
const CP_DYNAMIC = 17;
const CP_INVOKE_DYNAMIC = 18;
const CP_MODULE = 19;
const CP_PACKAGE = 20;

const API_DETECTORS = [
  {
    id: 'java.util.ServiceLoader',
    label: 'java.util.ServiceLoader',
    exact: ['java/util/ServiceLoader'],
    isServiceLoader: true,
  },
  {
    id: 'io.micronaut.core.io.service.SoftServiceLoader',
    label: 'Micronaut SoftServiceLoader',
    exact: ['io/micronaut/core/io/service/SoftServiceLoader'],
    isServiceLoader: true,
  },
  {
    id: 'java.sql',
    label: 'JDBC (java.sql)',
    prefixes: ['java/sql/', 'javax/sql/'],
  },
  {
    id: 'java.nio.channels',
    label: 'NIO channels (java.nio.channels)',
    prefixes: ['java/nio/channels/'],
  },
  {
    id: 'java.lang.reflect.Proxy',
    label: 'Dynamic Proxy (java.lang.reflect.Proxy)',
    exact: ['java/lang/reflect/Proxy'],
  },
  {
    id: 'javax.net.ssl',
    label: 'TLS/SSL (javax.net.ssl)',
    prefixes: ['javax/net/ssl/'],
  },
  {
    id: 'java.net.Socket',
    label: 'Raw TCP/UDP sockets (java.net)',
    exact: ['java/net/Socket', 'java/net/ServerSocket', 'java/net/DatagramSocket'],
  },
  {
    id: 'java.lang.ProcessBuilder',
    label: 'OS subprocesses (ProcessBuilder)',
    exact: ['java/lang/ProcessBuilder'],
  },
  {
    id: 'javax.crypto',
    label: 'Java Cryptography (javax.crypto)',
    prefixes: ['javax/crypto/'],
  },
  {
    id: 'java.lang.management',
    label: 'JVM management/instrumentation APIs',
    prefixes: ['java/lang/management/', 'java/lang/instrument/'],
  },
  {
    id: 'io.micronaut.data',
    label: 'Micronaut Data',
    prefixes: ['io/micronaut/data/'],
  },
  {
    id: 'io.micronaut.security',
    label: 'Micronaut Security',
    prefixes: ['io/micronaut/security/'],
  },
  {
    id: 'jakarta.persistence',
    label: 'JPA / Hibernate',
    prefixes: ['jakarta/persistence/', 'javax/persistence/', 'org/hibernate/'],
  },
];

/**
 * Converts a JVM classfile major version (e.g. 52, 61, 65, 69) to its Java feature release (e.g. 8, 17, 21, 25).
 * Returns null for invalid/missing values.
 */
export function classMajorToJavaRelease(major) {
  if (typeof major !== 'number' || !Number.isFinite(major) || major < 45) return null;
  return major - 44;
}

/**
 * Recommends an OpenJDK LTS major version to run classes compiled up to `maxMajorOrRelease`.
 * Accepts either a classfile major version (>= 45, e.g. 61/65/69) or a Java release (< 45, e.g. 17/21/25).
 * Maps Java <= 21 -> 21, Java 22..25 -> 25, and higher releases -> exact release number.
 */
export function recommendJavaMajor(maxMajorOrRelease) {
  if (typeof maxMajorOrRelease !== 'number' || !Number.isFinite(maxMajorOrRelease) || maxMajorOrRelease <= 0) {
    return 21;
  }
  const release = maxMajorOrRelease >= 45
    ? classMajorToJavaRelease(maxMajorOrRelease)
    : Math.trunc(maxMajorOrRelease);
  if (!release || release <= 21) return 21;
  if (release <= 25) return 25;
  return release;
}

function decodeAsciiOrUtf8(bytes, off, len) {
  let out = '';
  const end = off + len;
  let i = off;
  while (i < end) {
    const a = bytes[i++];
    if (a < 0x80) {
      out += String.fromCharCode(a);
    } else if ((a & 0xe0) === 0xc0 && i < end) {
      const b = bytes[i++];
      out += String.fromCharCode(((a & 0x1f) << 6) | (b & 0x3f));
    } else if ((a & 0xf0) === 0xe0 && i + 1 < end) {
      const b = bytes[i++];
      const c = bytes[i++];
      out += String.fromCharCode(((a & 0x0f) << 12) | ((b & 0x3f) << 6) | (c & 0x3f));
    } else {
      out += String.fromCharCode(a);
    }
  }
  return out;
}

function readClassHeaderMajor(bytes) {
  if (!bytes || bytes.length < 8) return null;
  if (bytes[0] !== 0xca || bytes[1] !== 0xfe || bytes[2] !== 0xba || bytes[3] !== 0xbe) {
    return null;
  }
  return (bytes[6] << 8) | bytes[7];
}

function matchInternalClassName(internalName, detectedMap) {
  if (!internalName) return;
  for (const det of API_DETECTORS) {
    if (detectedMap.has(det.id)) continue;
    if (det.exact && det.exact.includes(internalName)) {
      detectedMap.set(det.id, det);
      continue;
    }
    if (det.prefixes) {
      for (const prefix of det.prefixes) {
        if (internalName.startsWith(prefix)) {
          detectedMap.set(det.id, det);
          break;
        }
      }
    }
  }
}

function matchDescriptorClassNames(desc, detectedMap) {
  if (!desc || !desc.includes('L')) return;
  let idx = 0;
  while (idx < desc.length) {
    const start = desc.indexOf('L', idx);
    if (start < 0) break;
    const end = desc.indexOf(';', start + 1);
    if (end < 0) break;
    const internalName = desc.slice(start + 1, end);
    matchInternalClassName(internalName, detectedMap);
    idx = end + 1;
  }
}

/**
 * Lightweight constant-pool scanner for a single `.class` buffer.
 * Extracts the classfile major version and detects notable API references without parsing method bytecode.
 */
function scanAppClassBytes(bytes, detectedMap) {
  const major = readClassHeaderMajor(bytes);
  if (major === null || bytes.length < 10) return major;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 8;
  const cpCount = view.getUint16(off);
  off += 2;

  const utf8 = new Array(cpCount);
  const classNameIndices = [];
  const descriptorIndices = [];

  for (let i = 1; i < cpCount && off < bytes.length; i++) {
    const tag = bytes[off++];
    switch (tag) {
      case CP_UTF8: {
        if (off + 2 > bytes.length) return major;
        const len = view.getUint16(off);
        off += 2;
        if (off + len > bytes.length) return major;
        utf8[i] = decodeAsciiOrUtf8(bytes, off, len);
        off += len;
        break;
      }
      case CP_INTEGER:
      case CP_FLOAT:
        off += 4;
        break;
      case CP_LONG:
      case CP_DOUBLE:
        off += 8;
        i++;
        break;
      case CP_CLASS:
        if (off + 2 > bytes.length) return major;
        classNameIndices.push(view.getUint16(off));
        off += 2;
        break;
      case CP_STRING:
      case CP_MODULE:
      case CP_PACKAGE:
        off += 2;
        break;
      case CP_METHOD_TYPE:
        if (off + 2 > bytes.length) return major;
        descriptorIndices.push(view.getUint16(off));
        off += 2;
        break;
      case CP_FIELDREF:
      case CP_METHODREF:
      case CP_INTERFACE_METHODREF:
      case CP_DYNAMIC:
      case CP_INVOKE_DYNAMIC:
        off += 4;
        break;
      case CP_NAME_AND_TYPE:
        if (off + 4 > bytes.length) return major;
        descriptorIndices.push(view.getUint16(off + 2));
        off += 4;
        break;
      case CP_METHOD_HANDLE:
        off += 3;
        break;
      default:
        // Future/unknown constant-pool tag: stop scanning CP safely while keeping major version
        i = cpCount;
        break;
    }
  }

  for (let i = 0; i < classNameIndices.length; i++) {
    const name = utf8[classNameIndices[i]];
    if (name) {
      if (name.startsWith('[')) matchDescriptorClassNames(name, detectedMap);
      else matchInternalClassName(name, detectedMap);
    }
  }
  for (let i = 0; i < descriptorIndices.length; i++) {
    const desc = utf8[descriptorIndices[i]];
    if (desc) matchDescriptorClassNames(desc, detectedMap);
  }

  return major;
}

function isModuleInfoClass(internalName) {
  return internalName === 'module-info' || internalName.endsWith('/module-info');
}

/**
 * Analyzes a JAR (Uint8Array/ArrayBuffer or existing JarArchive) for runtime requirements
 * and recommends either 'local-java' (with target OpenJDK major) or 'browser-js'.
 */
export function analyzeJarForRuntime(bytesOrJar, fileName = undefined) {
  const isJarLike = bytesOrJar
    && typeof bytesOrJar === 'object'
    && typeof bytesOrJar.readManifest === 'function'
    && Array.isArray(bytesOrJar.classNames);

  const jar = isJarLike
    ? bytesOrJar
    : new JarArchive(bytesOrJar, fileName || 'app.jar');

  const resolvedName = fileName || jar.fileName || 'app.jar';
  const manifest = jar.readManifest();
  const mainClassRaw = manifest['Main-Class'];
  const mainClass = mainClassRaw && String(mainClassRaw).trim() ? String(mainClassRaw).trim() : null;
  const hasMainClass = Boolean(mainClass);

  const totalClasses = jar.classNames.length;
  let appClassesCount = 0;
  let hasMicronautRuntime = false;
  let hasNetty = false;

  let maxClassMajor = null;
  let minClassMajor = null;
  let fallbackMaxMajor = null;
  let fallbackMinMajor = null;

  const detectedMap = new Map();

  for (let i = 0; i < jar.classNames.length; i++) {
    const clsName = jar.classNames[i];
    if (!hasMicronautRuntime && clsName.startsWith('io/micronaut/')) hasMicronautRuntime = true;
    if (!hasNetty && clsName.startsWith('io/netty/')) hasNetty = true;

    const isLib = isLibraryPackage(clsName);
    let major = null;

    if (!isLib) {
      appClassesCount++;
      try {
        const bytes = jar.readClassBytes(clsName);
        major = scanAppClassBytes(bytes, detectedMap);
      } catch {
        major = null;
      }
    } else {
      try {
        const header = typeof jar.readBytesPrefix === 'function'
          ? jar.readBytesPrefix(`${clsName}.class`, 8)
          : jar.readClassBytes(clsName);
        major = readClassHeaderMajor(header);
      } catch {
        major = null;
      }
    }

    if (major !== null) {
      if (isModuleInfoClass(clsName)) {
        if (fallbackMaxMajor === null || major > fallbackMaxMajor) fallbackMaxMajor = major;
        if (fallbackMinMajor === null || major < fallbackMinMajor) fallbackMinMajor = major;
      } else {
        if (maxClassMajor === null || major > maxClassMajor) maxClassMajor = major;
        if (minClassMajor === null || major < minClassMajor) minClassMajor = major;
      }
    }
  }

  if (maxClassMajor === null && fallbackMaxMajor !== null) {
    maxClassMajor = fallbackMaxMajor;
    minClassMajor = fallbackMinMajor;
  }

  // Multi-release versions present under META-INF/versions/<N>/ (informational; excluded from maxClassMajor)
  const mrSet = new Set();
  for (const entryName of jar.entries.keys()) {
    if (!entryName.startsWith('META-INF/versions/')) continue;
    const rest = entryName.slice('META-INF/versions/'.length);
    const slash = rest.indexOf('/');
    if (slash > 0) {
      const ver = parseInt(rest.slice(0, slash), 10);
      if (Number.isFinite(ver) && ver > 0) mrSet.add(ver);
    }
  }
  const multiReleaseVersions = [...mrSet].sort((a, b) => a - b);

  // META-INF/services/* descriptors (normalized without META-INF/services/ prefix) and provider counts
  const serviceFiles = [...new Set(
    [...jar.serviceEntries.keys()].map((s) => String(s).replace(/^META-INF\/services\//, ''))
  )].sort();
  let serviceProvidersCount = 0;
  for (const svc of serviceFiles) {
    const providers = jar.readServiceProviders(svc);
    serviceProvidersCount += providers.length;
  }

  const appUsesServiceLoader = detectedMap.has('java.util.ServiceLoader')
    || detectedMap.has('io.micronaut.core.io.service.SoftServiceLoader');
  const hasServiceLoader = appUsesServiceLoader || serviceFiles.length > 0;
  const detectedApis = [...detectedMap.keys()].sort();

  const isFatJar = hasMicronautRuntime || hasNetty || (totalClasses - appClassesCount) >= 50;
  const requiredJavaMajor = maxClassMajor !== null ? classMajorToJavaRelease(maxClassMajor) : null;
  const javaRelease = requiredJavaMajor;
  const recommendedJavaMajor = recommendJavaMajor(maxClassMajor);

  // Determine recommendedEngine and human-readable localJavaReasons
  const localJavaReasons = [];
  let recommendedEngine = 'browser-js';

  if (hasMainClass && isFatJar) {
    if (requiredJavaMajor !== null && requiredJavaMajor > 21) {
      localJavaReasons.push(
        `Contains Java ${requiredJavaMajor} bytecode (classfile major ${maxClassMajor}), newer than Browser JS VM's Java 21 baseline`
      );
    }
    if (appUsesServiceLoader && serviceFiles.length > 0) {
      localJavaReasons.push(
        `Uses ServiceLoader / SPI with ${serviceFiles.length} META-INF/services descriptor${serviceFiles.length === 1 ? '' : 's'} (${serviceProvidersCount} provider${serviceProvidersCount === 1 ? '' : 's'})`
      );
    } else if (appUsesServiceLoader) {
      localJavaReasons.push('Application bytecode references ServiceLoader / SoftServiceLoader');
    } else if (serviceFiles.length > 0) {
      localJavaReasons.push(
        `Bundles ${serviceFiles.length} META-INF/services SPI descriptor${serviceFiles.length === 1 ? '' : 's'} (${serviceProvidersCount} provider${serviceProvidersCount === 1 ? '' : 's'})`
      );
    }
    if (hasNetty) {
      localJavaReasons.push('Embeds Netty HTTP server runtime');
    }
    const otherApis = [...detectedMap.values()].filter((d) => !d.isServiceLoader);
    if (otherApis.length > 0) {
      localJavaReasons.push(`References advanced JDK/framework APIs: ${otherApis.map((d) => d.label).join(', ')}`);
    }

    if (localJavaReasons.length > 0) {
      recommendedEngine = 'local-java';
    }
  }

  // Concise human-readable 1-line summary
  const javaLabel = requiredJavaMajor ? `Java ${requiredJavaMajor}` : 'Java (unknown)';
  let summary;
  if (!hasMainClass || !isFatJar) {
    const whyThin = !hasMainClass && !isFatJar
      ? 'no Main-Class or embedded runtime'
      : (!hasMainClass ? 'no Main-Class in MANIFEST.MF' : 'no embedded Micronaut runtime');
    summary = `Thin JAR (${javaLabel}, ${totalClasses} classes, ${whyThin}) — recommended: Browser JS VM`;
  } else if (recommendedEngine === 'local-java') {
    const highlights = [];
    if (hasServiceLoader) {
      highlights.push(serviceFiles.length > 0 ? `${serviceFiles.length} META-INF/services` : 'ServiceLoader');
    }
    if (hasNetty) highlights.push('Netty');
    if (requiredJavaMajor && requiredJavaMajor > 21) highlights.push(`Java ${requiredJavaMajor} bytecode`);
    summary = `Runnable fat JAR (${javaLabel}, ${totalClasses} classes${highlights.length ? `, ${highlights.join(', ')}` : ''}) — recommended: Local Java ${recommendedJavaMajor}`;
  } else {
    summary = `Runnable fat JAR (${javaLabel}, ${totalClasses} classes) — compatible with Browser JS VM (Local Java ${recommendedJavaMajor} optional)`;
  }

  return {
    fileName: resolvedName,
    sizeBytes: jar.bytes.length,
    totalClasses,
    appClassesCount,
    mainClass,
    hasMainClass,
    isFatJar,
    hasMicronautRuntime,
    hasNetty,
    maxClassMajor,
    minClassMajor,
    javaRelease,
    requiredJavaMajor,
    recommendedJavaMajor,
    hasServiceLoader,
    appUsesServiceLoader,
    serviceFiles,
    serviceProvidersCount,
    detectedApis,
    multiReleaseVersions,
    localJavaReasons,
    recommendedEngine,
    summary,
  };
}
