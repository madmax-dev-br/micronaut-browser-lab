import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { createEngineSession } from '../src/worker.js';
import { JarArchive } from '../src/zip/jar-reader.js';
import { Jvm } from '../src/jvm/vm.js';
import { registerStdlib } from '../src/jvm/stdlib/index.js';
import { MicronautRuntime } from '../src/micronaut/runtime.js';
import { JavaThrown } from '../src/jvm/runtime-types.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tasksFatJar = resolve(root, 'fixtures/jars/micronaut-tasks-demo-all.jar');
const calcFatJar = resolve(root, 'fixtures/jars/micronaut-calculator-demo-all.jar');

test('Runs real Micronaut 4 Tasks Shadow JAR end-to-end (DI, CRUD, Filter, @Error, Streams, Outbound Mocks/Blocks)', async () => {
  const logs = [];
  const network = [];
  const session = createEngineSession({
    onEvent(ev) {
      if (ev.type === 'log') logs.push(ev.entry);
      if (ev.type === 'network') network.push(ev.entry);
    },
  });

  const boot = await session.loadAndRun({
    bytes: readFileSync(tasksFatJar),
    fileName: 'micronaut-tasks-demo-all.jar',
    config: {
      service: { propertiesText: 'app.greeting=Ola Micronaut Lab\napp.environment=unit-test' },
      execution: { tolerantMode: 'off' },
    },
  });

  assert.equal(boot.appName, 'micronaut-tasks-demo');
  assert.equal(boot.port, 8080);
  assert.ok(boot.routes.length >= 10, `Expected >=10 routes, got ${boot.routes.length}`);
  assert.equal(boot.stubbedApis.length, 0, 'Strict mode must run with zero stubs');
  assert.ok(logs.some((l) => l.message.includes('Seeded 3 initial tasks')));

  // 1. GET /health + verify @ServerFilter response headers
  const health = await session.handleRequest({ method: 'GET', path: '/health' });
  assert.equal(health.status, 200);
  assert.equal(health.headers['X-Micronaut-Service'], 'micronaut-tasks-demo');
  assert.equal(health.headers['X-Request-Path'], '/health');
  const healthJson = JSON.parse(health.bodyText);
  assert.equal(healthJson.status, 'UP');
  assert.equal(healthJson.tasks, 3);
  assert.equal(healthJson.environment, 'unit-test');

  // 2. GET /api/tasks (seeded 3 tasks, sorted by id via Comparator.comparingLong)
  const listAll = await session.handleRequest({ method: 'GET', path: '/api/tasks' });
  assert.equal(listAll.status, 200);
  const allTasks = JSON.parse(listAll.bodyText);
  assert.equal(allTasks.length, 3);
  assert.deepEqual(allTasks.map((t) => t.id), [1, 2, 3]);
  assert.equal(allTasks[1].done, true);

  // 3. GET /api/tasks?done=false&q=bytecode (exercises Optional.map/filter/orElse + Stream.filter lambdas!)
  const filtered = await session.handleRequest({ method: 'GET', path: '/api/tasks', query: 'done=false&q=bytecode' });
  assert.equal(filtered.status, 200);
  const filteredTasks = JSON.parse(filtered.bodyText);
  assert.equal(filteredTasks.length, 1);
  assert.equal(filteredTasks[0].id, 1);

  // 4. POST /api/tasks with custom header X-Actor
  const created = await session.handleRequest({
    method: 'POST',
    path: '/api/tasks',
    headers: { 'Content-Type': 'application/json', 'X-Actor': 'raphael' },
    bodyText: JSON.stringify({ title: 'Verify real bytecode', priority: 'URGENT' }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.headers['X-Created-By'], 'raphael');
  const createdTask = JSON.parse(created.bodyText);
  assert.equal(createdTask.id, 4);
  assert.equal(createdTask.priority, 'urgent');
  assert.equal(createdTask.createdBy, 'raphael');

  // 5. PUT /api/tasks/4
  const updated = await session.handleRequest({
    method: 'PUT',
    path: '/api/tasks/4',
    headers: { 'Content-Type': 'application/json' },
    bodyText: JSON.stringify({ done: true }),
  });
  assert.equal(updated.status, 200);
  assert.equal(JSON.parse(updated.bodyText).done, true);

  // 6. GET /api/tasks/stats
  const stats = await session.handleRequest({ method: 'GET', path: '/api/tasks/stats' });
  const statsJson = JSON.parse(stats.bodyText);
  assert.equal(statsJson.total, 4);
  assert.equal(statsJson.completed, 2);
  assert.equal(statsJson.pending, 2);
  assert.equal(statsJson.greeting, 'Ola Micronaut Lab');

  // 7. DELETE /api/tasks/4 -> 204, then GET /api/tasks/4 -> 404 via @Error(TaskNotFoundException)
  const del = await session.handleRequest({ method: 'DELETE', path: '/api/tasks/4' });
  assert.equal(del.status, 204);

  const notFound = await session.handleRequest({ method: 'GET', path: '/api/tasks/4' });
  assert.equal(notFound.status, 404);
  const nfJson = JSON.parse(notFound.bodyText);
  assert.equal(nfJson.error, 'NOT_FOUND');
  assert.equal(nfJson.taskId, 4);

  // 8. POST /api/tasks with blank title -> 400 via @Error(IllegalArgumentException)
  const badReq = await session.handleRequest({
    method: 'POST',
    path: '/api/tasks',
    bodyText: JSON.stringify({ title: '   ' }),
  });
  assert.equal(badReq.status, 400);
  assert.equal(JSON.parse(badReq.bodyText).error, 'BAD_REQUEST');

  // 9. GET /api/greet/World?shout=true (text/plain + @Value override)
  const greet = await session.handleRequest({ method: 'GET', path: '/api/greet/World', query: 'shout=true' });
  assert.equal(greet.status, 200);
  assert.equal(greet.bodyText, 'OLA MICRONAUT LAB, WORLD!');

  // 10. Outbound java.net.http.HttpClient with Endpoint Mock vs Blocked Call (Block wins over Mock!)
  session.updateConfig({
    network: {
      mocks: [{ method: 'GET', url: 'https://api.example.invalid/v1/status', status: 200, body: '{"remote":"ok"}', enabled: true }],
      blocked: [],
    },
  });
  const upstreamMocked = await session.handleRequest({ method: 'GET', path: '/api/upstream' });
  assert.equal(upstreamMocked.status, 200);
  const upJson = JSON.parse(upstreamMocked.bodyText);
  assert.equal(upJson.ok, true);
  assert.equal(upJson.upstreamStatus, 200);
  assert.equal(upJson.upstreamBody, '{"remote":"ok"}');

  // Add a block rule -> must beat the mock immediately!
  session.updateConfig({
    network: {
      mocks: [{ method: 'GET', url: 'https://api.example.invalid/v1/status', status: 200, body: '{"remote":"ok"}', enabled: true }],
      blocked: [{ kind: 'host', host: 'api.example.invalid', enabled: true }],
    },
  });
  const upstreamBlocked = await session.handleRequest({ method: 'GET', path: '/api/upstream' });
  assert.equal(upstreamBlocked.status, 502);
  const blkJson = JSON.parse(upstreamBlocked.bodyText);
  assert.equal(blkJson.ok, false);
  assert.match(blkJson.message, /blocked by user rule/i);
});

test('Runs real Micronaut 4 Calculator Shadow JAR (BigDecimal, Sieve of Eratosthenes, POST record stats)', async () => {
  const session = createEngineSession();
  const boot = await session.loadAndRun({
    bytes: readFileSync(calcFatJar),
    fileName: 'micronaut-calculator-demo-all.jar',
    config: { execution: { tolerantMode: 'off' } },
  });

  assert.equal(boot.appName, 'micronaut-calculator-demo');
  assert.equal(boot.port, 8082);

  const div = await session.handleRequest({ method: 'GET', path: '/calc/op/div', query: 'a=10&b=3' });
  assert.equal(div.status, 200);
  assert.equal(JSON.parse(div.bodyText).result, '3.333333');

  const divZero = await session.handleRequest({ method: 'GET', path: '/calc/op/div', query: 'a=10&b=0' });
  assert.equal(divZero.status, 400);
  assert.equal(JSON.parse(divZero.bodyText).error, 'DIVISION_BY_ZERO');

  const primes = await session.handleRequest({ method: 'GET', path: '/calc/primes/30' });
  assert.equal(primes.status, 200);
  assert.deepEqual(JSON.parse(primes.bodyText).primes, [2, 3, 5, 7, 11, 13, 17, 19, 23, 29]);

  const stats = await session.handleRequest({
    method: 'POST',
    path: '/calc/stats',
    bodyText: JSON.stringify({ values: [10, 20, 30, 40] }),
  });
  assert.equal(stats.status, 200);
  const s = JSON.parse(stats.bodyText);
  assert.equal(s.count, 4);
  assert.equal(s.sum, 100);
  assert.equal(s.mean, 25);
  assert.equal(s.min, 10);
  assert.equal(s.max, 40);
});

// ---- Synthetic JAR & .class builder helpers for Micronaut host runtime tests ----

const SYNTH_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function buildSyntheticZip(entries) {
  const te = new TextEncoder();
  const crc32 = (bytes) => {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = SYNTH_CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const [name, rawVal] of Object.entries(entries)) {
    const nameBytes = te.encode(name);
    const raw = typeof rawVal === 'string' ? te.encode(rawVal) : new Uint8Array(rawVal);
    const crc = crc32(raw);
    const method = raw.length > 0 ? 8 : 0;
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

  const out = new Uint8Array(offset + cdSize + 22);
  let pos = 0;
  for (const p of localParts) { out.set(p, pos); pos += p.length; }
  for (const p of cdParts) { out.set(p, pos); pos += p.length; }
  out.set(eocd, pos);
  return out;
}

function u16be(n) { return [(n >> 8) & 0xff, n & 0xff]; }

class SynthClassBuilder {
  constructor(thisClass, { superClass = 'java/lang/Object', interfaces = [], accessFlags = 0x0021, majorVersion = 65 } = {}) {
    this.thisClass = thisClass;
    this.superClass = superClass;
    this.interfaces = interfaces;
    this.accessFlags = accessFlags;
    this.majorVersion = majorVersion;
    this.cp = [];
    this.utf8Map = new Map();
    this.classMap = new Map();
    this.strMap = new Map();
    this.natMap = new Map();
    this.refMap = new Map();
    this.fields = [];
    this.methods = [];
    this.classAnnotations = [];
    this.te = new TextEncoder();
  }

  utf8(s) {
    if (this.utf8Map.has(s)) return this.utf8Map.get(s);
    const b = this.te.encode(s);
    const entry = new Uint8Array(3 + b.length);
    entry[0] = 1;
    entry[1] = (b.length >> 8) & 0xff;
    entry[2] = b.length & 0xff;
    entry.set(b, 3);
    this.cp.push(entry);
    const idx = this.cp.length;
    this.utf8Map.set(s, idx);
    return idx;
  }

  cls(name) {
    if (this.classMap.has(name)) return this.classMap.get(name);
    const nIdx = this.utf8(name);
    this.cp.push(new Uint8Array([7, ...u16be(nIdx)]));
    const idx = this.cp.length;
    this.classMap.set(name, idx);
    return idx;
  }

  str(s) {
    if (this.strMap.has(s)) return this.strMap.get(s);
    const uIdx = this.utf8(s);
    this.cp.push(new Uint8Array([8, ...u16be(uIdx)]));
    const idx = this.cp.length;
    this.strMap.set(s, idx);
    return idx;
  }

  nat(name, desc) {
    const key = `${name}:${desc}`;
    if (this.natMap.has(key)) return this.natMap.get(key);
    const nIdx = this.utf8(name);
    const dIdx = this.utf8(desc);
    this.cp.push(new Uint8Array([12, ...u16be(nIdx), ...u16be(dIdx)]));
    const idx = this.cp.length;
    this.natMap.set(key, idx);
    return idx;
  }

  ref(tag, owner, name, desc) {
    const key = `${tag}:${owner}.${name}:${desc}`;
    if (this.refMap.has(key)) return this.refMap.get(key);
    const cIdx = this.cls(owner);
    const nIdx = this.nat(name, desc);
    this.cp.push(new Uint8Array([tag, ...u16be(cIdx), ...u16be(nIdx)]));
    const idx = this.cp.length;
    this.refMap.set(key, idx);
    return idx;
  }

  fieldRef(owner, name, desc) { return this.ref(9, owner, name, desc); }
  methodRef(owner, name, desc) { return this.ref(10, owner, name, desc); }
  ifaceMethodRef(owner, name, desc) { return this.ref(11, owner, name, desc); }

  addClassAnnotation(desc, pairs = {}) {
    this.classAnnotations.push({ desc, pairs });
  }

  addField(accessFlags, name, desc, annotations = []) {
    this.fields.push({ accessFlags, nameIdx: this.utf8(name), descIdx: this.utf8(desc), annotations });
  }

  addMethod(accessFlags, name, desc, codeBytes = null, { maxStack = 6, maxLocals = 6, annotations = [] } = {}) {
    this.methods.push({
      accessFlags,
      nameIdx: this.utf8(name),
      descIdx: this.utf8(desc),
      codeBytes: codeBytes ? new Uint8Array(codeBytes) : null,
      maxStack,
      maxLocals,
      annotations,
    });
  }

  _encodeAnnotationsAttr(anns) {
    if (!anns || !anns.length) return null;
    const attrNameIdx = this.utf8('RuntimeVisibleAnnotations');
    const body = [...u16be(anns.length)];
    for (const a of anns) {
      const typeIdx = this.utf8(a.desc);
      const entries = Object.entries(a.pairs || {});
      body.push(...u16be(typeIdx), ...u16be(entries.length));
      for (const [k, v] of entries) {
        body.push(...u16be(this.utf8(k)), 's'.charCodeAt(0), ...u16be(this.utf8(String(v))));
      }
    }
    const len = body.length;
    return new Uint8Array([
      ...u16be(attrNameIdx),
      (len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff,
      ...body,
    ]);
  }

  build() {
    const thisIdx = this.cls(this.thisClass);
    const superIdx = this.superClass ? this.cls(this.superClass) : 0;
    const ifaceIdxs = this.interfaces.map((i) => this.cls(i));

    // Pre-encode attributes so all UTF8 entries are added to constant pool before emitting CP
    const fieldAttrs = this.fields.map((f) => {
      const a = this._encodeAnnotationsAttr(f.annotations);
      return a ? [a] : [];
    });
    const codeNameIdx = this.methods.some((m) => m.codeBytes) ? this.utf8('Code') : 0;
    const methodAttrs = this.methods.map((m) => {
      const list = [];
      if (m.codeBytes) {
        const len = 12 + m.codeBytes.length;
        const buf = new Uint8Array(6 + len);
        const dv = new DataView(buf.buffer);
        dv.setUint16(0, codeNameIdx);
        dv.setUint32(2, len);
        dv.setUint16(6, m.maxStack);
        dv.setUint16(8, m.maxLocals);
        dv.setUint32(10, m.codeBytes.length);
        buf.set(m.codeBytes, 14);
        list.push(buf);
      }
      const ann = this._encodeAnnotationsAttr(m.annotations);
      if (ann) list.push(ann);
      return list;
    });
    const clsAttr = this._encodeAnnotationsAttr(this.classAnnotations);
    const classAttrs = clsAttr ? [clsAttr] : [];

    const parts = [];
    const pushU16 = (n) => parts.push(new Uint8Array(u16be(n)));
    const pushU32 = (n) => parts.push(new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]));

    pushU32(0xcafebabe);
    pushU16(0);
    pushU16(this.majorVersion);
    pushU16(this.cp.length + 1);
    for (const e of this.cp) parts.push(e);

    pushU16(this.accessFlags);
    pushU16(thisIdx);
    pushU16(superIdx);
    pushU16(ifaceIdxs.length);
    for (const i of ifaceIdxs) pushU16(i);

    pushU16(this.fields.length);
    this.fields.forEach((f, idx) => {
      pushU16(f.accessFlags);
      pushU16(f.nameIdx);
      pushU16(f.descIdx);
      pushU16(fieldAttrs[idx].length);
      for (const a of fieldAttrs[idx]) parts.push(a);
    });

    pushU16(this.methods.length);
    this.methods.forEach((m, idx) => {
      pushU16(m.accessFlags);
      pushU16(m.nameIdx);
      pushU16(m.descIdx);
      pushU16(methodAttrs[idx].length);
      for (const a of methodAttrs[idx]) parts.push(a);
    });

    pushU16(classAttrs.length);
    for (const a of classAttrs) parts.push(a);

    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) { out.set(p, pos); pos += p.length; }
    return out;
  }
}

test('MicronautRuntime resolves ${PROP:default} and ${ENV:default} placeholders for micronaut.server.port', async () => {
  const makeConfigJar = (yamlText) => buildSyntheticZip({
    'application.yml': yamlText,
  });

  // 1. Default value from placeholder when env/prop is unset
  const jarBytes = makeConfigJar('micronaut:\n  application:\n    name: ${SYNTH_APP_NAME:synth-port-app}\n  server:\n    port: ${SYNTH_PORT:8081}\n');
  const session1 = createEngineSession();
  const boot1 = await session1.loadAndRun({
    bytes: jarBytes,
    fileName: 'synth-port.jar',
    config: { execution: { tolerantMode: 'off' } },
  });
  assert.equal(boot1.port, 8081);
  assert.equal(boot1.appName, 'synth-port-app');

  // 2. Resolved from environment variable
  const session2 = createEngineSession();
  const boot2 = await session2.loadAndRun({
    bytes: jarBytes,
    fileName: 'synth-port.jar',
    config: {
      service: { envText: 'SYNTH_PORT=9191\nSYNTH_APP_NAME=env-named-app' },
      execution: { tolerantMode: 'off' },
    },
  });
  assert.equal(boot2.port, 9191);
  assert.equal(boot2.appName, 'env-named-app');

  // 3. Resolved from property override
  const propJarBytes = makeConfigJar('micronaut:\n  server:\n    port: ${custom.http.port:8083}\n');
  const session3 = createEngineSession();
  const boot3 = await session3.loadAndRun({
    bytes: propJarBytes,
    fileName: 'synth-prop-port.jar',
    config: {
      service: { propertiesText: 'custom.http.port=9292' },
      execution: { tolerantMode: 'off' },
    },
  });
  assert.equal(boot3.port, 9292);

  // 4. Fallback to 8080 when placeholder is missing/unresolvable or non-numeric/out-of-range
  for (const badYaml of [
    'micronaut:\n  server:\n    port: ${MISSING_PORT}\n',
    'micronaut:\n  server:\n    port: ${MISSING_PORT:not-a-number}\n',
    'micronaut:\n  server:\n    port: ${MISSING_PORT:70000}\n',
  ]) {
    const s = createEngineSession();
    const b = await s.loadAndRun({
      bytes: makeConfigJar(badYaml),
      fileName: 'synth-bad-port.jar',
      config: { execution: { tolerantMode: 'off' } },
    });
    assert.equal(b.port, 8080);
  }

  // 5. Explicit portOverride still wins over YAML placeholder
  const session5 = createEngineSession();
  const boot5 = await session5.loadAndRun({
    bytes: jarBytes,
    fileName: 'synth-port.jar',
    config: {
      service: { portOverride: 9555 },
      execution: { tolerantMode: 'off' },
    },
  });
  assert.equal(boot5.port, 9555);
});

test('io.micronaut.core.type.Argument host class supports factories, generics, inspection, and strict-mode <clinit>', async () => {
  // Synthetic @Singleton bean whose <clinit> calls Argument.of(Class) and Argument.listOf(Class)
  const serdeBean = new SynthClassBuilder('lab/synth/SynthSerdeBean');
  serdeBean.addClassAnnotation('Ljakarta/inject/Singleton;');
  serdeBean.addField(0x0019, 'SELF_ARG', 'Lio/micronaut/core/type/Argument;');
  serdeBean.addField(0x0019, 'LIST_ARG', 'Lio/micronaut/core/type/Argument;');
  const objInit = serdeBean.methodRef('java/lang/Object', '<init>', '()V');
  const selfCls = serdeBean.cls('lab/synth/SynthSerdeBean');
  const strCls = serdeBean.cls('java/lang/String');
  const argOfCls = serdeBean.ifaceMethodRef('io/micronaut/core/type/Argument', 'of', '(Ljava/lang/Class;)Lio/micronaut/core/type/Argument;');
  const argListOf = serdeBean.ifaceMethodRef('io/micronaut/core/type/Argument', 'listOf', '(Ljava/lang/Class;)Lio/micronaut/core/type/Argument;');
  const selfArgField = serdeBean.fieldRef('lab/synth/SynthSerdeBean', 'SELF_ARG', 'Lio/micronaut/core/type/Argument;');
  const listArgField = serdeBean.fieldRef('lab/synth/SynthSerdeBean', 'LIST_ARG', 'Lio/micronaut/core/type/Argument;');
  serdeBean.addMethod(0x0008, '<clinit>', '()V', [
    0x13, ...u16be(selfCls), 0xb8, ...u16be(argOfCls), 0xb3, ...u16be(selfArgField),
    0x13, ...u16be(strCls), 0xb8, ...u16be(argListOf), 0xb3, ...u16be(listArgField),
    0xb1,
  ]);
  serdeBean.addMethod(0x0001, '<init>', '()V', [0x2a, 0xb7, ...u16be(objInit), 0xb1]);

  const jar = new JarArchive(buildSyntheticZip({ 'lab/synth/SynthSerdeBean.class': serdeBean.build() }), 'synth-arg.jar');
  const vm = new Jvm({ jar, tolerantMode: 'off' });
  registerStdlib(vm);
  const rt = new MicronautRuntime(vm);
  rt.registerHostClasses();
  await rt.boot();

  assert.equal(vm.stubbedApis.size, 0);
  const beanCls = vm.classes.get('lab/synth/SynthSerdeBean');
  const selfArg = beanCls.staticFields.SELF_ARG;
  assert.equal((await vm.invoke('io/micronaut/core/type/Argument', 'getType', '()Ljava/lang/Class;', selfArg, [], false)).nativeData, 'lab/synth/SynthSerdeBean');
  assert.equal(vm.readString(await vm.invoke('io/micronaut/core/type/Argument', 'getName', '()Ljava/lang/String;', selfArg, [], false)), 'synthSerdeBean');

  // Argument.of(Class, String)
  const named = await vm.invoke(
    'io/micronaut/core/type/Argument',
    'of',
    '(Ljava/lang/Class;Ljava/lang/String;)Lio/micronaut/core/type/Argument;',
    null,
    [vm.getClassObject('java/lang/String'), vm.newString('title')],
    true
  );
  assert.equal((await vm.invoke('io/micronaut/core/type/Argument', 'getType', '()Ljava/lang/Class;', named, [], false)).nativeData, 'java/lang/String');
  assert.equal(vm.readString(await vm.invoke('io/micronaut/core/type/Argument', 'getName', '()Ljava/lang/String;', named, [], false)), 'title');
  assert.equal(vm.readString(await vm.invoke('io/micronaut/core/type/Argument', 'toString', '()Ljava/lang/String;', named, [], false)), 'String title');
  assert.equal((await vm.invoke('io/micronaut/core/type/Argument', 'getTypeParameters', '()[Lio/micronaut/core/type/Argument;', named, [], false)).data.length, 0);

  // Argument.of(Class, Argument[])
  const tpArr = vm.newArray('Lio/micronaut/core/type/Argument;', 1);
  tpArr.data[0] = named;
  const genericOpt = await vm.invoke(
    'io/micronaut/core/type/Argument',
    'of',
    '(Ljava/lang/Class;[Lio/micronaut/core/type/Argument;)Lio/micronaut/core/type/Argument;',
    null,
    [vm.getClassObject('java/util/Optional'), tpArr],
    true
  );
  assert.equal((await vm.invoke('io/micronaut/core/type/Argument', 'getTypeParameters', '()[Lio/micronaut/core/type/Argument;', genericOpt, [], false)).data.length, 1);
  assert.equal(vm.readString(await vm.invoke('io/micronaut/core/type/Argument', 'toString', '()Ljava/lang/String;', genericOpt, [], false)), 'Optional<String> optional');

  // Argument.listOf(Class), setOf(Class), mapOf(Class, Class)
  const listArg = await vm.invoke('io/micronaut/core/type/Argument', 'listOf', '(Ljava/lang/Class;)Lio/micronaut/core/type/Argument;', null, [vm.getClassObject('java/lang/Integer')], true);
  assert.equal((await vm.invoke('io/micronaut/core/type/Argument', 'getType', '()Ljava/lang/Class;', listArg, [], false)).nativeData, 'java/util/List');
  assert.equal((await vm.invoke('io/micronaut/core/type/Argument', 'getTypeParameters', '()[Lio/micronaut/core/type/Argument;', listArg, [], false)).data[0].nativeData.type.nativeData, 'java/lang/Integer');
  assert.equal(vm.readString(await vm.invoke('io/micronaut/core/type/Argument', 'toString', '()Ljava/lang/String;', listArg, [], false)), 'List<Integer> list');

  const setArg = await vm.invoke('io/micronaut/core/type/Argument', 'setOf', '(Ljava/lang/Class;)Lio/micronaut/core/type/Argument;', null, [vm.getClassObject('java/lang/String')], true);
  assert.equal((await vm.invoke('io/micronaut/core/type/Argument', 'getType', '()Ljava/lang/Class;', setArg, [], false)).nativeData, 'java/util/Set');
  assert.equal(vm.readString(await vm.invoke('io/micronaut/core/type/Argument', 'toString', '()Ljava/lang/String;', setArg, [], false)), 'Set<String> set');

  const mapArg = await vm.invoke(
    'io/micronaut/core/type/Argument',
    'mapOf',
    '(Ljava/lang/Class;Ljava/lang/Class;)Lio/micronaut/core/type/Argument;',
    null,
    [vm.getClassObject('java/lang/String'), vm.getClassObject('java/lang/Long')],
    true
  );
  assert.equal((await vm.invoke('io/micronaut/core/type/Argument', 'getType', '()Ljava/lang/Class;', mapArg, [], false)).nativeData, 'java/util/Map');
  const mapParams = await vm.invoke('io/micronaut/core/type/Argument', 'getTypeParameters', '()[Lio/micronaut/core/type/Argument;', mapArg, [], false);
  assert.equal(mapParams.data.length, 2);
  assert.equal(mapParams.data[0].nativeData.type.nativeData, 'java/lang/String');
  assert.equal(mapParams.data[1].nativeData.type.nativeData, 'java/lang/Long');
  assert.equal(vm.readString(await vm.invoke('io/micronaut/core/type/Argument', 'toString', '()Ljava/lang/String;', mapArg, [], false)), 'Map<String, Long> map');
});

test('Built-in jakarta.validation.Validator bean injects in strict mode and validates @NotNull/@NotBlank/@NotEmpty constraints', async () => {
  // Synthetic DTO with @NotBlank title, @NotNull code, and unconstrained note
  const dto = new SynthClassBuilder('lab/synth/ItemPayload');
  dto.addField(0x0001, 'title', 'Ljava/lang/String;', [{ desc: 'Ljakarta/validation/constraints/NotBlank;' }]);
  dto.addField(0x0001, 'code', 'Ljava/lang/String;', [{ desc: 'Ljakarta/validation/constraints/NotNull;', pairs: { message: 'code is required' } }]);
  dto.addField(0x0001, 'note', 'Ljava/lang/String;');
  const dtoObjInit = dto.methodRef('java/lang/Object', '<init>', '()V');
  const titleF = dto.fieldRef('lab/synth/ItemPayload', 'title', 'Ljava/lang/String;');
  const codeF = dto.fieldRef('lab/synth/ItemPayload', 'code', 'Ljava/lang/String;');
  dto.addMethod(0x0001, '<init>', '(Ljava/lang/String;Ljava/lang/String;)V', [
    0x2a, 0xb7, ...u16be(dtoObjInit),
    0x2a, 0x2b, 0xb5, ...u16be(titleF),
    0x2a, 0x2c, 0xb5, ...u16be(codeF),
    0xb1,
  ]);

  // Synthetic @Controller injecting jakarta.validation.Validator via constructor!
  const ctrl = new SynthClassBuilder('lab/synth/ValidatedController');
  ctrl.addClassAnnotation('Lio/micronaut/http/annotation/Controller;', { value: '/items' });
  ctrl.addField(0x0012, 'validator', 'Ljakarta/validation/Validator;');
  const ctrlObjInit = ctrl.methodRef('java/lang/Object', '<init>', '()V');
  const valField = ctrl.fieldRef('lab/synth/ValidatedController', 'validator', 'Ljakarta/validation/Validator;');
  ctrl.addMethod(0x0001, '<init>', '(Ljakarta/validation/Validator;)V', [
    0x2a, 0xb7, ...u16be(ctrlObjInit),
    0x2a, 0x2b, 0xb5, ...u16be(valField),
    0xb1,
  ]);
  // @Get("/check") int check(): constructs ItemPayload("ok", "C1"), calls validator.validate(p).size()
  const payloadCls = ctrl.cls('lab/synth/ItemPayload');
  const payloadInit = ctrl.methodRef('lab/synth/ItemPayload', '<init>', '(Ljava/lang/String;Ljava/lang/String;)V');
  const clsCls = ctrl.cls('java/lang/Class');
  const okStr = ctrl.str('ok');
  const c1Str = ctrl.str('C1');
  const validateRef = ctrl.ifaceMethodRef('jakarta/validation/Validator', 'validate', '(Ljava/lang/Object;[Ljava/lang/Class;)Ljava/util/Set;');
  const setSizeRef = ctrl.ifaceMethodRef('java/util/Set', 'size', '()I');
  ctrl.addMethod(0x0001, 'checkValid', '()I', [
    0x2a, 0xb4, ...u16be(valField),
    0xbb, ...u16be(payloadCls), 0x59, 0x13, ...u16be(okStr), 0x13, ...u16be(c1Str), 0xb7, ...u16be(payloadInit),
    0x03, 0xbd, ...u16be(clsCls), // iconst_0; anewarray java/lang/Class
    0xb9, ...u16be(validateRef), 3, 0,
    0xb9, ...u16be(setSizeRef), 1, 0,
    0xac,
  ], { annotations: [{ desc: 'Lio/micronaut/http/annotation/Get;', pairs: { value: '/check' } }] });

  const jarBytes = buildSyntheticZip({
    'lab/synth/ItemPayload.class': dto.build(),
    'lab/synth/ValidatedController.class': ctrl.build(),
  });

  // Boot through createEngineSession in strict mode (tolerantMode: 'off')
  const session = createEngineSession();
  const boot = await session.loadAndRun({
    bytes: jarBytes,
    fileName: 'synth-validator.jar',
    config: { execution: { tolerantMode: 'off' } },
  });
  assert.equal(boot.stubbedApis.length, 0);
  assert.equal(boot.routes.length, 1);

  const res = await session.handleRequest({ method: 'GET', path: '/items/check' });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.bodyText), 0);

  // Direct API checks on Validator + ConstraintViolation + ApplicationContext.containsBean
  const jar = new JarArchive(jarBytes, 'synth-validator.jar');
  const vm = new Jvm({ jar, tolerantMode: 'off' });
  registerStdlib(vm);
  const rt = new MicronautRuntime(vm);
  rt.registerHostClasses();
  await rt.boot();

  assert.equal(
    await vm.invoke('io/micronaut/context/ApplicationContext', 'containsBean', '(Ljava/lang/Class;)Z', rt.ctxObj, [vm.getClassObject('jakarta/validation/Validator')], false),
    1
  );
  const validator = await rt.getBean('jakarta/validation/Validator');
  const emptyGroups = vm.newArray('Ljava/lang/Class;', 0);

  // Valid object -> empty Set
  const validObj = await vm.newInstance('lab/synth/ItemPayload', '(Ljava/lang/String;Ljava/lang/String;)V', [vm.newString('Widget'), vm.newString('W-1')]);
  const validSet = await vm.invoke('jakarta/validation/Validator', 'validate', '(Ljava/lang/Object;[Ljava/lang/Class;)Ljava/util/Set;', validator, [validObj, emptyGroups], false);
  assert.equal(vm.isInstanceOf(validSet, 'java/util/Set'), true);
  assert.equal(await vm.invoke('java/util/Set', 'isEmpty', '()Z', validSet, [], false), 1);

  // Invalid object (blank title + null code) -> 2 real ConstraintViolations
  const invalidObj = await vm.newInstance('lab/synth/ItemPayload', '(Ljava/lang/String;Ljava/lang/String;)V', [vm.newString('   '), null]);
  const invalidSet = await vm.invoke('jakarta/validation/Validator', 'validate', '(Ljava/lang/Object;[Ljava/lang/Class;)Ljava/util/Set;', validator, [invalidObj, emptyGroups], false);
  assert.equal(await vm.invoke('java/util/Set', 'size', '()I', invalidSet, [], false), 2);
  const violByProp = new Map();
  for (const v of invalidSet.nativeData.items) {
    const pathObj = await vm.invoke('jakarta/validation/ConstraintViolation', 'getPropertyPath', '()Ljakarta/validation/Path;', v, [], false);
    const prop = vm.readString(await vm.invoke('jakarta/validation/Path', 'toString', '()Ljava/lang/String;', pathObj, [], false));
    const msg = vm.readString(await vm.invoke('jakarta/validation/ConstraintViolation', 'getMessage', '()Ljava/lang/String;', v, [], false));
    const rootCls = await vm.invoke('jakarta/validation/ConstraintViolation', 'getRootBeanClass', '()Ljava/lang/Class;', v, [], false);
    assert.equal(rootCls.nativeData, 'lab/synth/ItemPayload');
    violByProp.set(prop, msg);
  }
  assert.equal(violByProp.get('title'), 'must not be blank');
  assert.equal(violByProp.get('code'), 'code is required');

  // validateProperty on single property
  const propSet = await vm.invoke(
    'jakarta/validation/Validator',
    'validateProperty',
    '(Ljava/lang/Object;Ljava/lang/String;[Ljava/lang/Class;)Ljava/util/Set;',
    validator,
    [invalidObj, vm.newString('code'), emptyGroups],
    false
  );
  assert.equal(await vm.invoke('java/util/Set', 'size', '()I', propSet, [], false), 1);

  // validateValue for valid & invalid values
  const valBad = await vm.invoke(
    'jakarta/validation/Validator',
    'validateValue',
    '(Ljava/lang/Class;Ljava/lang/String;Ljava/lang/Object;[Ljava/lang/Class;)Ljava/util/Set;',
    validator,
    [vm.getClassObject('lab/synth/ItemPayload'), vm.newString('title'), vm.newString(''), emptyGroups],
    false
  );
  assert.equal(await vm.invoke('java/util/Set', 'size', '()I', valBad, [], false), 1);
  const valOk = await vm.invoke(
    'jakarta/validation/Validator',
    'validateValue',
    '(Ljava/lang/Class;Ljava/lang/String;Ljava/lang/Object;[Ljava/lang/Class;)Ljava/util/Set;',
    validator,
    [vm.getClassObject('lab/synth/ItemPayload'), vm.newString('title'), vm.newString('ok'), emptyGroups],
    false
  );
  assert.equal(await vm.invoke('java/util/Set', 'isEmpty', '()Z', valOk, [], false), 1);

  // Null object throws IllegalArgumentException per Jakarta Validation spec
  await assert.rejects(
    () => vm.invoke('jakarta/validation/Validator', 'validate', '(Ljava/lang/Object;[Ljava/lang/Class;)Ljava/util/Set;', validator, [null, emptyGroups], false),
    (err) => err instanceof JavaThrown && err.javaObject.className === 'java/lang/IllegalArgumentException'
  );
});
