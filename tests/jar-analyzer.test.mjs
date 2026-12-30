import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { JarArchive } from '../src/zip/jar-reader.js';
import {
  analyzeJarForRuntime,
  classMajorToJavaRelease,
  recommendJavaMajor,
} from '../src/zip/jar-analyzer.js';
import { createEngineSession } from '../src/worker.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tasksFatJar = resolve(root, 'fixtures/jars/micronaut-tasks-demo-all.jar');
const tasksThinJar = resolve(root, 'fixtures/jars/micronaut-tasks-demo-thin.jar');
const calcFatJar = resolve(root, 'fixtures/jars/micronaut-calculator-demo-all.jar');
const calcThinJar = resolve(root, 'fixtures/jars/micronaut-calculator-demo-thin.jar');

// ---- Synthetic ZIP / .class fixture helpers ----

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildSyntheticJar(entries, { compress = true } = {}) {
  const te = new TextEncoder();
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const [name, rawVal] of Object.entries(entries)) {
    const nameBytes = te.encode(name);
    const raw = typeof rawVal === 'string' ? te.encode(rawVal) : new Uint8Array(rawVal);
    const crc = crc32(raw);
    const method = compress && raw.length > 0 ? 8 : 0;
    const payload = method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);

    localParts.push(lfh, payload);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);
    cdParts.push(cdh);

    offset += lfh.length + payload.length;
  }

  const cdStart = offset;
  let cdSize = 0;
  for (const p of cdParts) cdSize += p.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, cdParts.length, true);
  ev.setUint16(10, cdParts.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdStart, true);

  const totalLen = offset + cdSize + 22;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of localParts) { out.set(p, pos); pos += p.length; }
  for (const p of cdParts) { out.set(p, pos); pos += p.length; }
  out.set(eocd, pos);
  return out;
}

/**
 * Builds a minimal valid JVM .class file with configurable major version and referenced class names
 * in its constant pool (suitable for testing classfile scanning and API detection).
 */
function buildSyntheticClass(internalName, { majorVersion = 65, referencedClasses = [], descriptors = [] } = {}) {
  const te = new TextEncoder();
  const cpEntries = [];
  const addUtf8 = (s) => {
    const b = te.encode(s);
    const out = new Uint8Array(3 + b.length);
    out[0] = 1;
    out[1] = (b.length >> 8) & 0xff;
    out[2] = b.length & 0xff;
    out.set(b, 3);
    cpEntries.push(out);
    return cpEntries.length;
  };
  const addClass = (name) => {
    const idx = addUtf8(name);
    const out = new Uint8Array(3);
    out[0] = 7;
    out[1] = (idx >> 8) & 0xff;
    out[2] = idx & 0xff;
    cpEntries.push(out);
    return cpEntries.length;
  };
  const addNameAndType = (name, desc) => {
    const nIdx = addUtf8(name);
    const dIdx = addUtf8(desc);
    const out = new Uint8Array(5);
    out[0] = 12;
    out[1] = (nIdx >> 8) & 0xff;
    out[2] = nIdx & 0xff;
    out[3] = (dIdx >> 8) & 0xff;
    out[4] = dIdx & 0xff;
    cpEntries.push(out);
    return cpEntries.length;
  };

  const thisClsIdx = addClass(internalName);
  const superClsIdx = addClass('java/lang/Object');
  for (const ref of referencedClasses) addClass(ref);
  for (const desc of descriptors) addNameAndType('ref', desc);

  const cpCount = cpEntries.length + 1;
  let cpSize = 0;
  for (const e of cpEntries) cpSize += e.length;

  const out = new Uint8Array(10 + cpSize + 14);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0xcafebabe);
  v.setUint16(4, 0);
  v.setUint16(6, majorVersion);
  v.setUint16(8, cpCount);
  let p = 10;
  for (const e of cpEntries) { out.set(e, p); p += e.length; }
  v.setUint16(p, 0x0021); // public super
  v.setUint16(p + 2, thisClsIdx);
  v.setUint16(p + 4, superClsIdx);
  v.setUint16(p + 6, 0); // interfaces
  v.setUint16(p + 8, 0); // fields
  v.setUint16(p + 10, 0); // methods
  v.setUint16(p + 12, 0); // attributes
  return out;
}

// ---- Tests ----

test('classMajorToJavaRelease and recommendJavaMajor handle Java 8, 17, 21, 22, 25, 26 and invalid values', () => {
  assert.equal(classMajorToJavaRelease(52), 8);
  assert.equal(classMajorToJavaRelease(55), 11);
  assert.equal(classMajorToJavaRelease(61), 17);
  assert.equal(classMajorToJavaRelease(65), 21);
  assert.equal(classMajorToJavaRelease(66), 22);
  assert.equal(classMajorToJavaRelease(69), 25);
  assert.equal(classMajorToJavaRelease(44), null);
  assert.equal(classMajorToJavaRelease(null), null);

  // Accepts classfile major versions (>= 45)
  assert.equal(recommendJavaMajor(52), 21);
  assert.equal(recommendJavaMajor(61), 21);
  assert.equal(recommendJavaMajor(65), 21);
  assert.equal(recommendJavaMajor(66), 25);
  assert.equal(recommendJavaMajor(69), 25);
  assert.equal(recommendJavaMajor(70), 26);

  // Also accepts Java release numbers (< 45) and null
  assert.equal(recommendJavaMajor(17), 21);
  assert.equal(recommendJavaMajor(21), 21);
  assert.equal(recommendJavaMajor(22), 25);
  assert.equal(recommendJavaMajor(25), 25);
  assert.equal(recommendJavaMajor(null), 21);
});

test('analyzeJarForRuntime classifies real Micronaut 4 shadow JARs vs thin JARs accurately and fast', () => {
  // Fat shadow JAR (Tasks demo)
  const fatBytes = readFileSync(tasksFatJar);
  const t0 = performance.now();
  const fat = analyzeJarForRuntime(fatBytes, 'micronaut-tasks-demo-all.jar');
  const elapsed = performance.now() - t0;

  assert.ok(elapsed < 2000, `Expected fast fat-JAR analysis, took ${Math.round(elapsed)}ms`);
  assert.equal(fat.fileName, 'micronaut-tasks-demo-all.jar');
  assert.equal(fat.sizeBytes, fatBytes.length);
  assert.equal(fat.mainClass, 'lab.demo.tasks.Application');
  assert.equal(fat.hasMainClass, true);
  assert.equal(fat.isFatJar, true);
  assert.equal(fat.hasMicronautRuntime, true);
  assert.equal(fat.hasNetty, true);
  assert.equal(fat.maxClassMajor, 65);
  assert.equal(fat.requiredJavaMajor, 21);
  assert.equal(fat.javaRelease, 21);
  assert.equal(fat.recommendedJavaMajor, 21);
  assert.equal(fat.hasServiceLoader, true);
  assert.ok(fat.serviceFiles.length >= 10, `Expected >=10 service files, got ${fat.serviceFiles.length}`);
  assert.ok(fat.serviceProvidersCount >= 20, `Expected >=20 providers, got ${fat.serviceProvidersCount}`);
  assert.equal(fat.recommendedEngine, 'local-java');
  assert.ok(fat.localJavaReasons.length >= 2);
  assert.match(fat.summary, /Local Java 21/);

  // Reusing an existing JarArchive and passing a plain ArrayBuffer produce identical results
  const jarObj = new JarArchive(fatBytes, 'micronaut-tasks-demo-all.jar');
  assert.deepEqual(analyzeJarForRuntime(jarObj), fat);
  const ab = fatBytes.buffer.slice(fatBytes.byteOffset, fatBytes.byteOffset + fatBytes.byteLength);
  assert.deepEqual(analyzeJarForRuntime(ab, 'micronaut-tasks-demo-all.jar'), fat);

  // Thin JAR (Tasks demo)
  const thin = analyzeJarForRuntime(readFileSync(tasksThinJar), 'micronaut-tasks-demo-thin.jar');
  assert.equal(thin.isFatJar, false);
  assert.equal(thin.hasMicronautRuntime, false);
  assert.equal(thin.hasNetty, false);
  assert.equal(thin.mainClass, null);
  assert.equal(thin.maxClassMajor, 65);
  assert.equal(thin.requiredJavaMajor, 21);
  assert.equal(thin.recommendedJavaMajor, 21);
  assert.equal(thin.hasServiceLoader, false);
  assert.deepEqual(thin.serviceFiles, []);
  assert.equal(thin.serviceProvidersCount, 0);
  assert.equal(thin.recommendedEngine, 'browser-js');
  assert.deepEqual(thin.localJavaReasons, []);
  assert.match(thin.summary, /Thin JAR.*Browser JS VM/);

  // Calculator fat & thin JARs
  const calcFat = analyzeJarForRuntime(readFileSync(calcFatJar), 'micronaut-calculator-demo-all.jar');
  assert.equal(calcFat.recommendedEngine, 'local-java');
  assert.equal(calcFat.recommendedJavaMajor, 21);
  const calcThin = analyzeJarForRuntime(readFileSync(calcThinJar), 'micronaut-calculator-demo-thin.jar');
  assert.equal(calcThin.recommendedEngine, 'browser-js');
});

test('analyzeJarForRuntime detects Java 17, Java 21, and Java 25 bytecode and selects matching OpenJDK major', () => {
  // 1. Java 17 fat JAR calling ServiceLoader with META-INF/services (comments, blanks, duplicates)
  const j17Jar = buildSyntheticJar({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\nMain-Class: lab.synth.App\n\n',
    'io/micronaut/runtime/Micronaut.class': buildSyntheticClass('io/micronaut/runtime/Micronaut', { majorVersion: 61 }),
    'lab/synth/App.class': buildSyntheticClass('lab/synth/App', {
      majorVersion: 61,
      referencedClasses: ['java/util/ServiceLoader'],
    }),
    'META-INF/services/lab.synth.Spi': [
      '# Comment header',
      '',
      'lab.synth.AlphaProvider # inline comment',
      'lab.synth.AlphaProvider',
      '   lab.synth.BetaProvider  ',
    ].join('\n'),
  }, { compress: true });

  const a17 = analyzeJarForRuntime(j17Jar, 'synth-j17.jar');
  assert.equal(a17.maxClassMajor, 61);
  assert.equal(a17.minClassMajor, 61);
  assert.equal(a17.requiredJavaMajor, 17);
  assert.equal(a17.recommendedJavaMajor, 21);
  assert.equal(a17.isFatJar, true);
  assert.equal(a17.hasServiceLoader, true);
  assert.equal(a17.appUsesServiceLoader, true);
  assert.deepEqual(a17.serviceFiles, ['lab.synth.Spi']);
  assert.equal(a17.serviceProvidersCount, 2);
  assert.ok(a17.detectedApis.includes('java.util.ServiceLoader'));
  assert.equal(a17.recommendedEngine, 'local-java');
  assert.ok(a17.localJavaReasons.some((r) => /ServiceLoader/i.test(r)));

  // 2. Java 25 fat JAR (classfile major 69) -> recommends Local Java 25 even without Netty/ServiceLoader
  const j25Jar = buildSyntheticJar({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\nMain-Class: lab.synth.ModernApp\n\n',
    'io/micronaut/runtime/Micronaut.class': buildSyntheticClass('io/micronaut/runtime/Micronaut', { majorVersion: 65 }),
    'lab/synth/ModernApp.class': buildSyntheticClass('lab/synth/ModernApp', { majorVersion: 69 }),
  }, { compress: false });

  const a25 = analyzeJarForRuntime(j25Jar, 'synth-j25.jar');
  assert.equal(a25.minClassMajor, 65);
  assert.equal(a25.maxClassMajor, 69);
  assert.equal(a25.requiredJavaMajor, 25);
  assert.equal(a25.recommendedJavaMajor, 25);
  assert.equal(a25.recommendedEngine, 'local-java');
  assert.ok(a25.localJavaReasons.some((r) => /Java 25/.test(r)));
  assert.match(a25.summary, /Local Java 25/);

  // 3. Multi-release Java 21 JAR with META-INF/versions/25/* does NOT falsely require Java 25
  const mrJar = buildSyntheticJar({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\nMulti-Release: true\nMain-Class: lab.synth.MrApp\n\n',
    'io/micronaut/runtime/Micronaut.class': buildSyntheticClass('io/micronaut/runtime/Micronaut', { majorVersion: 65 }),
    'lab/synth/MrApp.class': buildSyntheticClass('lab/synth/MrApp', {
      majorVersion: 65,
      referencedClasses: ['io/micronaut/core/io/service/SoftServiceLoader'],
    }),
    'META-INF/versions/25/lab/synth/MrApp.class': buildSyntheticClass('lab/synth/MrApp', { majorVersion: 69 }),
  });

  const aMr = analyzeJarForRuntime(mrJar, 'synth-mr.jar');
  assert.equal(aMr.maxClassMajor, 65);
  assert.equal(aMr.requiredJavaMajor, 21);
  assert.equal(aMr.recommendedJavaMajor, 21);
  assert.deepEqual(aMr.multiReleaseVersions, [25]);
  assert.equal(aMr.appUsesServiceLoader, true);
  assert.equal(aMr.hasServiceLoader, true);
  assert.equal(aMr.recommendedEngine, 'local-java');
});

test('analyzeJarForRuntime detects thin JAR with ServiceLoader (recommends browser-js) and advanced JDK APIs in fat JARs', () => {
  // Thin JAR with Main-Class & ServiceLoader but no embedded Micronaut runtime -> cannot run via `java -jar`
  const thinWithSpi = buildSyntheticJar({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\nMain-Class: lab.thin.App\n\n',
    'lab/thin/App.class': buildSyntheticClass('lab/thin/App', {
      majorVersion: 65,
      referencedClasses: ['java/util/ServiceLoader'],
    }),
  });
  const aThin = analyzeJarForRuntime(thinWithSpi, 'thin-spi.jar');
  assert.equal(aThin.isFatJar, false);
  assert.equal(aThin.hasMainClass, true);
  assert.equal(aThin.hasServiceLoader, true);
  assert.equal(aThin.recommendedEngine, 'browser-js');
  assert.deepEqual(aThin.localJavaReasons, []);

  // Fat JAR referencing JDBC, Reflection Proxy, NIO channels, and TLS/SSL
  const apiFat = buildSyntheticJar({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\nMain-Class: lab.apis.App\n\n',
    'io/micronaut/runtime/Micronaut.class': buildSyntheticClass('io/micronaut/runtime/Micronaut', { majorVersion: 65 }),
    'lab/apis/App.class': buildSyntheticClass('lab/apis/App', {
      majorVersion: 65,
      referencedClasses: [
        'java/sql/DriverManager',
        'java/lang/reflect/Proxy',
        'java/nio/channels/SocketChannel',
      ],
      descriptors: ['(Ljavax/net/ssl/SSLContext;)V'],
    }),
  });
  const aApi = analyzeJarForRuntime(apiFat, 'fat-apis.jar');
  assert.equal(aApi.recommendedEngine, 'local-java');
  assert.ok(aApi.detectedApis.includes('java.sql'));
  assert.ok(aApi.detectedApis.includes('java.lang.reflect.Proxy'));
  assert.ok(aApi.detectedApis.includes('java.nio.channels'));
  assert.ok(aApi.detectedApis.includes('javax.net.ssl'));
  assert.ok(aApi.localJavaReasons.some((r) => r.includes('JDBC') && r.includes('TLS/SSL')));
});

test('worker.js exposes jarAnalysis from loadJarForInspection, loadAndRun, analyzeJar, and getState', async () => {
  const session = createEngineSession();
  const fatBytes = readFileSync(tasksFatJar);

  const direct = session.analyzeJar({ bytes: fatBytes, fileName: 'micronaut-tasks-demo-all.jar' });
  assert.equal(direct.recommendedEngine, 'local-java');
  assert.equal(direct.recommendedJavaMajor, 21);

  const inspected = await session.loadJarForInspection({ bytes: fatBytes, fileName: 'micronaut-tasks-demo-all.jar' });
  assert.equal(inspected.jarAnalysis.recommendedEngine, 'local-java');
  assert.equal(inspected.jarAnalysis.maxClassMajor, 65);
  assert.equal(session.getState().jarAnalysis.fileName, 'micronaut-tasks-demo-all.jar');

  const thinBytes = readFileSync(tasksThinJar);
  const booted = await session.loadAndRun({ bytes: thinBytes, fileName: 'micronaut-tasks-demo-thin.jar' });
  assert.equal(booted.jarAnalysis.recommendedEngine, 'browser-js');
  assert.equal(booted.jarAnalysis.isFatJar, false);
  assert.equal(session.getState().jarAnalysis.recommendedEngine, 'browser-js');
});

test('isFatJar does not mislabel large thin app JARs (>100 app classes, 0 library classes) and normalizes serviceFiles without META-INF/services/ prefix', () => {
  // 1. Thin app JAR with 150 app classes, 0 library classes, no Main-Class -> isFatJar must be false
  const largeThinEntries = {
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\n\n',
  };
  for (let i = 0; i < 150; i++) {
    const clsName = `lab/synth/AppClass${i}`;
    largeThinEntries[`${clsName}.class`] = buildSyntheticClass(clsName, { majorVersion: 65 });
  }
  const largeThin = analyzeJarForRuntime(buildSyntheticJar(largeThinEntries), 'large-thin-app.jar');
  assert.equal(largeThin.totalClasses, 150);
  assert.equal(largeThin.appClassesCount, 150);
  assert.equal(largeThin.hasMicronautRuntime, false);
  assert.equal(largeThin.hasNetty, false);
  assert.equal(largeThin.isFatJar, false);
  assert.equal(largeThin.recommendedEngine, 'browser-js');
  assert.match(largeThin.summary, /^Thin JAR /);

  // 2. Same >100 app classes WITH Main-Class and 49 library classes (< 50) -> still thin
  const borderlineEntries = {
    ...largeThinEntries,
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\nMain-Class: lab.synth.AppClass0\n\n',
  };
  for (let i = 0; i < 49; i++) {
    const libName = `com/fasterxml/LibClass${i}`;
    borderlineEntries[`${libName}.class`] = buildSyntheticClass(libName, { majorVersion: 65 });
  }
  const borderline = analyzeJarForRuntime(buildSyntheticJar(borderlineEntries), 'borderline-thin.jar');
  assert.equal(borderline.totalClasses, 199);
  assert.equal(borderline.appClassesCount, 150);
  assert.equal(borderline.isFatJar, false);
  assert.equal(borderline.recommendedEngine, 'browser-js');

  // 3. 50 library classes (>= 50) -> classified as fat JAR
  const fiftyLibsEntries = {
    ...borderlineEntries,
    'com/fasterxml/LibClass49.class': buildSyntheticClass('com/fasterxml/LibClass49', { majorVersion: 65 }),
  };
  const fiftyLibs = analyzeJarForRuntime(buildSyntheticJar(fiftyLibsEntries), 'shaded-libs.jar');
  assert.equal(fiftyLibs.totalClasses - fiftyLibs.appClassesCount, 50);
  assert.equal(fiftyLibs.isFatJar, true);

  // 4. Netty embedded (even without io.micronaut.* and < 50 classes) -> classified as fat JAR
  const nettyJar = buildSyntheticJar({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\nMain-Class: lab.synth.NettyApp\n\n',
    'io/netty/bootstrap/ServerBootstrap.class': buildSyntheticClass('io/netty/bootstrap/ServerBootstrap', { majorVersion: 65 }),
    'lab/synth/NettyApp.class': buildSyntheticClass('lab/synth/NettyApp', { majorVersion: 65 }),
    'META-INF/services/lab.synth.AlphaSpi': 'lab.synth.AlphaImpl\n',
    'META-INF/services/lab.synth.BetaSpi': 'lab.synth.BetaImpl\n',
  });
  const nettyAnalysis = analyzeJarForRuntime(nettyJar, 'netty-fat.jar');
  assert.equal(nettyAnalysis.hasNetty, true);
  assert.equal(nettyAnalysis.hasMicronautRuntime, false);
  assert.equal(nettyAnalysis.isFatJar, true);
  assert.equal(nettyAnalysis.recommendedEngine, 'local-java');
  // serviceFiles must be sorted FQNs without the META-INF/services/ prefix
  assert.deepEqual(nettyAnalysis.serviceFiles, ['lab.synth.AlphaSpi', 'lab.synth.BetaSpi']);
  assert.ok(nettyAnalysis.serviceFiles.every((s) => !s.startsWith('META-INF/services/')));

  // Also verify real fat shadow JAR serviceFiles never include META-INF/services/ prefix
  const realFat = analyzeJarForRuntime(readFileSync(tasksFatJar), 'micronaut-tasks-demo-all.jar');
  assert.ok(realFat.serviceFiles.length > 0);
  assert.ok(realFat.serviceFiles.every((s) => !s.startsWith('META-INF/services/')));
});
