import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { JarArchive } from '../src/zip/jar-reader.js';
import { Jvm } from '../src/jvm/vm.js';
import { registerStdlib } from '../src/jvm/stdlib/index.js';
import { UnsatisfiedApiError, JavaThrown } from '../src/jvm/runtime-types.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const thinJarPath = resolve(root, 'fixtures/jars/micronaut-tasks-demo-thin.jar');

function buildZip(entries) {
  const te = new TextEncoder();
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (bytes) => {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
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

/**
 * Minimal pure-JS JVM .class assembler (zero external tools required).
 * Produces valid Java 17 (major 61) bytecode classes that run through our real interpreter.
 */
class MiniClassBuilder {
  constructor(thisClass, { superClass = 'java/lang/Object', interfaces = [], accessFlags = 0x0021, majorVersion = 61 } = {}) {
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
    const entry = new Uint8Array([7, (nIdx >> 8) & 0xff, nIdx & 0xff]);
    this.cp.push(entry);
    const idx = this.cp.length;
    this.classMap.set(name, idx);
    return idx;
  }

  str(s) {
    if (this.strMap.has(s)) return this.strMap.get(s);
    const uIdx = this.utf8(s);
    const entry = new Uint8Array([8, (uIdx >> 8) & 0xff, uIdx & 0xff]);
    this.cp.push(entry);
    const idx = this.cp.length;
    this.strMap.set(s, idx);
    return idx;
  }

  nat(name, desc) {
    const key = `${name}:${desc}`;
    if (this.natMap.has(key)) return this.natMap.get(key);
    const nIdx = this.utf8(name);
    const dIdx = this.utf8(desc);
    const entry = new Uint8Array([12, (nIdx >> 8) & 0xff, nIdx & 0xff, (dIdx >> 8) & 0xff, dIdx & 0xff]);
    this.cp.push(entry);
    const idx = this.cp.length;
    this.natMap.set(key, idx);
    return idx;
  }

  ref(tag, owner, name, desc) {
    const key = `${tag}:${owner}.${name}:${desc}`;
    if (this.refMap.has(key)) return this.refMap.get(key);
    const cIdx = this.cls(owner);
    const nIdx = this.nat(name, desc);
    const entry = new Uint8Array([tag, (cIdx >> 8) & 0xff, cIdx & 0xff, (nIdx >> 8) & 0xff, nIdx & 0xff]);
    this.cp.push(entry);
    const idx = this.cp.length;
    this.refMap.set(key, idx);
    return idx;
  }

  fieldRef(owner, name, desc) { return this.ref(9, owner, name, desc); }
  methodRef(owner, name, desc) { return this.ref(10, owner, name, desc); }
  ifaceMethodRef(owner, name, desc) { return this.ref(11, owner, name, desc); }

  addField(accessFlags, name, desc) {
    this.fields.push({ accessFlags, nameIdx: this.utf8(name), descIdx: this.utf8(desc) });
  }

  addMethod(accessFlags, name, desc, codeBytes = null, { maxStack = 6, maxLocals = 6 } = {}) {
    const codeNameIdx = codeBytes ? this.utf8('Code') : 0;
    this.methods.push({
      accessFlags,
      nameIdx: this.utf8(name),
      descIdx: this.utf8(desc),
      codeNameIdx,
      codeBytes: codeBytes ? new Uint8Array(codeBytes) : null,
      maxStack,
      maxLocals,
    });
  }

  build() {
    const thisIdx = this.cls(this.thisClass);
    const superIdx = this.superClass ? this.cls(this.superClass) : 0;
    const ifaceIdxs = this.interfaces.map((i) => this.cls(i));

    const parts = [];
    const pushU16 = (n) => parts.push(new Uint8Array([(n >> 8) & 0xff, n & 0xff]));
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
    for (const f of this.fields) {
      pushU16(f.accessFlags);
      pushU16(f.nameIdx);
      pushU16(f.descIdx);
      pushU16(0); // attributes
    }

    pushU16(this.methods.length);
    for (const m of this.methods) {
      pushU16(m.accessFlags);
      pushU16(m.nameIdx);
      pushU16(m.descIdx);
      if (m.codeBytes) {
        pushU16(1);
        pushU16(m.codeNameIdx);
        pushU32(12 + m.codeBytes.length);
        pushU16(m.maxStack);
        pushU16(m.maxLocals);
        pushU32(m.codeBytes.length);
        parts.push(m.codeBytes);
        pushU16(0); // exception table
        pushU16(0); // sub-attributes
      } else {
        pushU16(0);
      }
    }
    pushU16(0); // class attributes

    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) { out.set(p, pos); pos += p.length; }
    return out;
  }
}

function u16(n) { return [(n >> 8) & 0xff, n & 0xff]; }

function buildSyntheticSpiJar() {
  // Interface lab/spi/Greeter { String greet(); }
  const greeter = new MiniClassBuilder('lab/spi/Greeter', { accessFlags: 0x0601 });
  greeter.addMethod(0x0401, 'greet', '()Ljava/lang/String;');

  // Empty interface lab/spi/EmptySpi {}
  const emptySpi = new MiniClassBuilder('lab/spi/EmptySpi', { accessFlags: 0x0601 });

  // Unrelated class lab/spi/NotAGreeter {}
  const notAGreeter = new MiniClassBuilder('lab/spi/NotAGreeter');
  const objInit0 = notAGreeter.methodRef('java/lang/Object', '<init>', '()V');
  notAGreeter.addMethod(0x0001, '<init>', '()V', [0x2a, 0xb7, ...u16(objInit0), 0xb1]);

  // Provider helper builder: increments static `ctorCalls` and returns label from greet()
  const makeProvider = (clsName, label) => {
    const b = new MiniClassBuilder(clsName, { interfaces: ['lab/spi/Greeter'] });
    b.addField(0x0009, 'ctorCalls', 'I');
    b.addField(0x0002, 'tag', 'Ljava/lang/String;');
    const oInit = b.methodRef('java/lang/Object', '<init>', '()V');
    const callsRef = b.fieldRef(clsName, 'ctorCalls', 'I');
    const tagRef = b.fieldRef(clsName, 'tag', 'Ljava/lang/String;');
    const labelStr = b.str(label);
    // <init>: super(); ctorCalls++; this.tag = label; return;
    b.addMethod(0x0001, '<init>', '()V', [
      0x2a, 0xb7, ...u16(oInit),
      0xb2, ...u16(callsRef), 0x04, 0x60, 0xb3, ...u16(callsRef),
      0x2a, 0x13, ...u16(labelStr), 0xb5, ...u16(tagRef),
      0xb1,
    ]);
    // greet(): return this.tag;
    b.addMethod(0x0001, 'greet', '()Ljava/lang/String;', [
      0x2a, 0xb4, ...u16(tagRef), 0xb0,
    ]);
    return b.build();
  };

  // Runner bytecode calling ServiceLoader.load(Greeter.class), findFirst(), reload(), iterator()
  const runner = new MiniClassBuilder('lab/spi/Runner');
  const rObjInit = runner.methodRef('java/lang/Object', '<init>', '()V');
  runner.addMethod(0x0001, '<init>', '()V', [0x2a, 0xb7, ...u16(rObjInit), 0xb1]);

  const greeterCls = runner.cls('lab/spi/Greeter');
  const emptyCls = runner.cls('lab/spi/EmptySpi');
  const slLoad = runner.methodRef('java/util/ServiceLoader', 'load', '(Ljava/lang/Class;)Ljava/util/ServiceLoader;');
  const slFindFirst = runner.methodRef('java/util/ServiceLoader', 'findFirst', '()Ljava/util/Optional;');
  const optIsPresent = runner.methodRef('java/util/Optional', 'isPresent', '()Z');
  const optGet = runner.methodRef('java/util/Optional', 'get', '()Ljava/lang/Object;');
  const greeterGreet = runner.ifaceMethodRef('lab/spi/Greeter', 'greet', '()Ljava/lang/String;');
  const slIter = runner.methodRef('java/util/ServiceLoader', 'iterator', '()Ljava/util/Iterator;');
  const slReload = runner.methodRef('java/util/ServiceLoader', 'reload', '()V');
  const iterHasNext = runner.ifaceMethodRef('java/util/Iterator', 'hasNext', '()Z');
  const iterNext = runner.ifaceMethodRef('java/util/Iterator', 'next', '()Ljava/lang/Object;');
  const sbCls = runner.cls('java/lang/StringBuilder');
  const sbInit = runner.methodRef('java/lang/StringBuilder', '<init>', '()V');
  const sbAppend = runner.methodRef('java/lang/StringBuilder', 'append', '(Ljava/lang/String;)Ljava/lang/StringBuilder;');
  const sbToStr = runner.methodRef('java/lang/StringBuilder', 'toString', '()Ljava/lang/String;');
  const commaStr = runner.str(',');

  // static String firstGreeting(): ServiceLoader.load(Greeter.class).findFirst().get().greet()
  runner.addMethod(0x0009, 'firstGreeting', '()Ljava/lang/String;', [
    0x13, ...u16(greeterCls),
    0xb8, ...u16(slLoad),
    0xb6, ...u16(slFindFirst),
    0xb6, ...u16(optGet),
    0xc0, ...u16(greeterCls),
    0xb9, ...u16(greeterGreet), 1, 0,
    0xb0,
  ]);

  // static boolean hasEmptyService(): ServiceLoader.load(EmptySpi.class).findFirst().isPresent()
  runner.addMethod(0x0009, 'hasEmptyService', '()Z', [
    0x13, ...u16(emptyCls),
    0xb8, ...u16(slLoad),
    0xb6, ...u16(slFindFirst),
    0xb6, ...u16(optIsPresent),
    0xac,
  ]);

  // static String iterateTwiceThenReload(): iterates loader twice (cached) then reload() + iterate again
  runner.addMethod(0x0009, 'iterateAll', '()Ljava/lang/String;', [
    // local 0 = loader, local 1 = sb, local 2 = iter
    0x13, ...u16(greeterCls),
    0xb8, ...u16(slLoad),
    0x4b, // astore_0
    0xbb, ...u16(sbCls), 0x59, 0xb7, ...u16(sbInit), 0x4c, // astore_1 (sb)
    // Pass 1: iterate
    0x2a, 0xb6, ...u16(slIter), 0x4d, // astore_2 (iter)
    // loop1 at pc=22:
    0x2c, 0xb9, ...u16(iterHasNext), 1, 0,
    0x99, 0x00, 0x20, // ifeq +32 -> pc 59
    0x2b, // aload_1 (sb)
    0x2c, 0xb9, ...u16(iterNext), 1, 0,
    0xc0, ...u16(greeterCls),
    0xb9, ...u16(greeterGreet), 1, 0,
    0xb6, ...u16(sbAppend),
    0x13, ...u16(commaStr),
    0xb6, ...u16(sbAppend),
    0x57, // pop
    0xa7, 0xff, 0xdb, // goto -37 -> pc 22
    // pc=59: Pass 2 (cached, no reload)
    0x2a, 0xb6, ...u16(slIter), 0x4d,
    // loop2 at pc=64:
    0x2c, 0xb9, ...u16(iterHasNext), 1, 0,
    0x99, 0x00, 0x10, // ifeq +16 -> pc 85
    0x2c, 0xb9, ...u16(iterNext), 1, 0,
    0x57, // pop
    0xa7, 0xff, 0xeb, // goto -21 -> pc 64 (actually let's compute exact offsets!)
  ].slice(0, 0)); // placeholder replaced cleanly below

  // Compute exact branch offsets cleanly for iterateTwiceAndReload()
  const code = [];
  const emit = (...bytes) => code.push(...bytes);
  // local 0 = loader, local 1 = sb, local 2 = iter
  emit(0x13, ...u16(greeterCls), 0xb8, ...u16(slLoad), 0x4b);
  emit(0xbb, ...u16(sbCls), 0x59, 0xb7, ...u16(sbInit), 0x4c);

  const emitPass = (appendToSb) => {
    emit(0x2a, 0xb6, ...u16(slIter), 0x4d);
    const loopTop = code.length;
    emit(0x2c, 0xb9, ...u16(iterHasNext), 1, 0);
    const ifeqPos = code.length;
    emit(0x99, 0, 0);
    if (appendToSb) {
      emit(0x2b, 0x2c, 0xb9, ...u16(iterNext), 1, 0, 0xc0, ...u16(greeterCls), 0xb9, ...u16(greeterGreet), 1, 0, 0xb6, ...u16(sbAppend), 0x13, ...u16(commaStr), 0xb6, ...u16(sbAppend), 0x57);
    } else {
      emit(0x2c, 0xb9, ...u16(iterNext), 1, 0, 0x57);
    }
    const gotoPos = code.length;
    const backOff = (loopTop - gotoPos) & 0xffff;
    emit(0xa7, (backOff >> 8) & 0xff, backOff & 0xff);
    const afterLoop = code.length;
    const fwdOff = (afterLoop - ifeqPos) & 0xffff;
    code[ifeqPos + 1] = (fwdOff >> 8) & 0xff;
    code[ifeqPos + 2] = fwdOff & 0xff;
  };

  emitPass(true);  // Pass 1: instantiates Alpha & Beta, appends "alpha,beta,"
  emitPass(false); // Pass 2: uses cached instances (ctorCalls stays 1 each)
  emit(0x2a, 0xb6, ...u16(slReload)); // reload()
  emitPass(true);  // Pass 3: re-instantiates fresh Alpha & Beta (ctorCalls becomes 2 each)
  emit(0x2b, 0xb6, ...u16(sbToStr), 0xb0);
  // Replace placeholder method
  runner.methods.pop();
  runner.addMethod(0x0009, 'iterateTwiceAndReload', '()Ljava/lang/String;', code, { maxStack: 6, maxLocals: 4 });

  return buildZip({
    'lab/spi/Greeter.class': greeter.build(),
    'lab/spi/EmptySpi.class': emptySpi.build(),
    'lab/spi/NotAGreeter.class': notAGreeter.build(),
    'lab/spi/AlphaGreeter.class': makeProvider('lab/spi/AlphaGreeter', 'alpha'),
    'lab/spi/BetaGreeter.class': makeProvider('lab/spi/BetaGreeter', 'beta'),
    'lab/spi/Runner.class': runner.build(),
    'META-INF/services/lab.spi.Greeter': [
      '# Leading comment',
      '',
      '  lab.spi.AlphaGreeter  # inline comment',
      'lab.spi.AlphaGreeter', // duplicate must be ignored
      'lab.spi.BetaGreeter',
      '   ',
    ].join('\r\n'),
    'META-INF/services/lab.spi.BadMissing': 'lab.spi.DoesNotExist\n',
    'META-INF/services/lab.spi.BadSubtype': 'lab.spi.NotAGreeter\n',
  });
}

test('JVM executes real Java 21 Record bytecode (ObjectMethods equals/hashCode/toString)', async () => {
  const jar = new JarArchive(readFileSync(thinJarPath), 'micronaut-tasks-demo-thin.jar');
  const vm = new Jvm({ jar });
  registerStdlib(vm);

  const t1 = await vm.newInstance(
    'lab/demo/tasks/model/Task',
    '(JLjava/lang/String;ZLjava/lang/String;Ljava/lang/String;Ljava/lang/String;)V',
    [1n, vm.newString('Alpha'), 1, vm.newString('high'), vm.newString('dev'), vm.newString('2026-01-01T00:00:00Z')]
  );
  const t2 = await vm.newInstance(
    'lab/demo/tasks/model/Task',
    '(JLjava/lang/String;ZLjava/lang/String;Ljava/lang/String;Ljava/lang/String;)V',
    [1n, vm.newString('Alpha'), 1, vm.newString('high'), vm.newString('dev'), vm.newString('2026-01-01T00:00:00Z')]
  );

  const str = vm.readString(await vm.invoke('lab/demo/tasks/model/Task', 'toString', '()Ljava/lang/String;', t1, [], false));
  assert.match(str, /^Task\[id=1, title=Alpha, done=true/);

  const eq = await vm.invoke('lab/demo/tasks/model/Task', 'equals', '(Ljava/lang/Object;)Z', t1, [t2], false);
  assert.equal(eq, 1);

  const h1 = await vm.invoke('lab/demo/tasks/model/Task', 'hashCode', '()I', t1, [], false);
  const h2 = await vm.invoke('lab/demo/tasks/model/Task', 'hashCode', '()I', t2, [], false);
  assert.equal(h1, h2);
});

test('JVM executes real StringConcatFactory & custom Exception subclass', async () => {
  const jar = new JarArchive(readFileSync(thinJarPath), 'micronaut-tasks-demo-thin.jar');
  const vm = new Jvm({ jar });
  registerStdlib(vm);

  const ex = await vm.newInstance('lab/demo/tasks/service/TaskNotFoundException', '(J)V', [42n]);
  const msg = vm.readString(await vm.invoke('lab/demo/tasks/service/TaskNotFoundException', 'getMessage', '()Ljava/lang/String;', ex, [], false));
  const id = await vm.invoke('lab/demo/tasks/service/TaskNotFoundException', 'getTaskId', '()J', ex, [], false);
  assert.equal(msg, 'Task not found: 42');
  assert.equal(id, 42n);
});

test('Strict mode throws UnsatisfiedApiError by name; tolerant mode records stubs honestly', async () => {
  const vmStrict = new Jvm({ tolerantMode: 'off' });
  registerStdlib(vmStrict);
  await assert.rejects(
    () => vmStrict.invoke('java/lang/String', 'nonExistentMethod', '()I', vmStrict.newString('hi'), [], false),
    (err) => err instanceof UnsatisfiedApiError && err.symbol.includes('java.lang.String.nonExistentMethod()I')
  );

  const vmTol = new Jvm({ tolerantMode: 'primitives' });
  registerStdlib(vmTol);
  const ret = await vmTol.invoke('java/lang/String', 'nonExistentMethod', '()I', vmTol.newString('hi'), [], false);
  assert.equal(ret, 0);
  assert.equal(vmTol.stubbedApis.size, 1);
  assert.equal([...vmTol.stubbedApis.values()][0].count, 1);
});

test('Method return overrides replace return value or throw configured exception', async () => {
  const jar = new JarArchive(readFileSync(thinJarPath), 'micronaut-tasks-demo-thin.jar');
  const vm = new Jvm({ jar });
  registerStdlib(vm);
  vm.setMethodOverrides([
    { target: 'lab.demo.tasks.service.TaskNotFoundException#getTaskId', value: 999, enabled: true },
  ]);
  const ex = await vm.newInstance('lab/demo/tasks/service/TaskNotFoundException', '(J)V', [7n]);
  const overridden = await vm.invoke('lab/demo/tasks/service/TaskNotFoundException', 'getTaskId', '()J', ex, [], false);
  assert.equal(overridden, 999n);

  vm.setMethodOverrides([
    { target: 'lab.demo.tasks.service.TaskNotFoundException#getTaskId', throwClass: 'java.lang.IllegalStateException', throwMessage: 'forced boom', enabled: true },
  ]);
  await assert.rejects(
    () => vm.invoke('lab/demo/tasks/service/TaskNotFoundException', 'getTaskId', '()J', ex, [], false),
    (err) => err instanceof JavaThrown && err.javaObject.className === 'java/lang/IllegalStateException'
  );
});

test('java.util.ServiceLoader executes real provider bytecode from META-INF/services (lazy findFirst, caching, reload, comments, duplicates, empty, errors)', async () => {
  const jar = new JarArchive(buildSyntheticSpiJar(), 'synthetic-spi.jar');

  // 1. Lazy findFirst() only instantiates the first provider (AlphaGreeter), NOT BetaGreeter
  const vm1 = new Jvm({ jar, tolerantMode: 'off' });
  registerStdlib(vm1);
  const first = vm1.readString(await vm1.invoke('lab/spi/Runner', 'firstGreeting', '()Ljava/lang/String;', null, [], true));
  assert.equal(first, 'alpha');
  assert.equal(vm1.classes.get('lab/spi/AlphaGreeter')?.staticFields.ctorCalls, 1);
  assert.equal(vm1.classes.get('lab/spi/BetaGreeter'), undefined, 'findFirst() must be lazy and not load BetaGreeter');

  // 2. Empty service (no META-INF/services/lab.spi.EmptySpi) returns Optional.empty()
  const hasEmpty = await vm1.invoke('lab/spi/Runner', 'hasEmptyService', '()Z', null, [], true);
  assert.equal(hasEmpty, 0);

  // 3. iterator() caches instances across passes; reload() clears cache and re-instantiates via real <init>()V
  const vm2 = new Jvm({ jar, tolerantMode: 'off' });
  registerStdlib(vm2);
  const combined = vm2.readString(await vm2.invoke('lab/spi/Runner', 'iterateTwiceAndReload', '()Ljava/lang/String;', null, [], true));
  assert.equal(combined, 'alpha,beta,alpha,beta,');
  assert.equal(vm2.classes.get('lab/spi/AlphaGreeter').staticFields.ctorCalls, 2);
  assert.equal(vm2.classes.get('lab/spi/BetaGreeter').staticFields.ctorCalls, 2);

  // 4. stream() returns ServiceLoader$Provider with lazy type() and get()
  const vm3 = new Jvm({ jar, tolerantMode: 'off' });
  registerStdlib(vm3);
  const loader = await vm3.invoke(
    'java/util/ServiceLoader',
    'load',
    '(Ljava/lang/Class;Ljava/lang/ClassLoader;)Ljava/util/ServiceLoader;',
    null,
    [vm3.getClassObject('lab/spi/Greeter'), null],
    true
  );
  const stream = await vm3.invoke('java/util/ServiceLoader', 'stream', '()Ljava/util/stream/Stream;', loader, [], false);
  const list = await vm3.invoke('java/util/stream/Stream', 'toList', '()Ljava/util/List;', stream, [], false);
  assert.equal(list.nativeData.items.length, 2);
  // Inspecting type() must NOT invoke <init>()V!
  const p0 = list.nativeData.items[0];
  const p1 = list.nativeData.items[1];
  const p0Type = await vm3.invoke(p0.className, 'type', '()Ljava/lang/Class;', p0, [], false);
  const p1Type = await vm3.invoke(p1.className, 'type', '()Ljava/lang/Class;', p1, [], false);
  assert.equal(p0Type.nativeData, 'lab/spi/AlphaGreeter');
  assert.equal(p1Type.nativeData, 'lab/spi/BetaGreeter');
  assert.equal(vm3.classes.get('lab/spi/BetaGreeter').staticFields.ctorCalls, 0);
  // Calling get() on only p1 instantiates ONLY BetaGreeter!
  const betaInst = await vm3.invoke(p1.className, 'get', '()Ljava/lang/Object;', p1, [], false);
  assert.equal(vm3.readString(await vm3.invoke(betaInst.className, 'greet', '()Ljava/lang/String;', betaInst, [], false)), 'beta');
  assert.equal(vm3.classes.get('lab/spi/AlphaGreeter').staticFields.ctorCalls, 0);
  assert.equal(vm3.classes.get('lab/spi/BetaGreeter').staticFields.ctorCalls, 1);

  // 5. Missing provider class & non-subtype provider throw ServiceConfigurationError
  const missingLoader = await vm3.invoke('java/util/ServiceLoader', 'loadInstalled', '(Ljava/lang/Class;)Ljava/util/ServiceLoader;', null, [vm3.getClassObject('lab/spi/BadMissing')], true);
  const missingIter = await vm3.invoke('java/util/ServiceLoader', 'iterator', '()Ljava/util/Iterator;', missingLoader, [], false);
  await assert.rejects(
    () => vm3.invoke(missingIter.className, 'next', '()Ljava/lang/Object;', missingIter, [], false),
    (err) => err instanceof JavaThrown && err.javaObject.className === 'java/util/ServiceConfigurationError'
  );

  // Define BadSubtype interface so assignability check runs against NotAGreeter
  vm3.defineHostClass({ name: 'lab/spi/BadSubtype', accessFlags: 0x0601 });
  const badSubLoader = await vm3.invoke('java/util/ServiceLoader', 'load', '(Ljava/lang/Class;)Ljava/util/ServiceLoader;', null, [vm3.getClassObject('lab/spi/BadSubtype')], true);
  await assert.rejects(
    () => vm3.invoke('java/util/ServiceLoader', 'findFirst', '()Ljava/util/Optional;', badSubLoader, [], false),
    (err) => err instanceof JavaThrown && err.javaObject.className === 'java/util/ServiceConfigurationError'
  );
});

test('ClassLoader.getResource / getResources + URL.openStream + BufferedReader discover META-INF/services entries', async () => {
  const jar = new JarArchive(buildSyntheticSpiJar(), 'synthetic-spi.jar');
  const vm = new Jvm({ jar, tolerantMode: 'off' });
  registerStdlib(vm);

  const thread = await vm.invoke('java/lang/Thread', 'currentThread', '()Ljava/lang/Thread;', null, [], true);
  const cl = await vm.invoke('java/lang/Thread', 'getContextClassLoader', '()Ljava/lang/ClassLoader;', thread, [], false);
  assert.ok(cl && cl.className === 'java/lang/ClassLoader');

  // Existing resource via getResource & getResources
  const url = await vm.invoke('java/lang/ClassLoader', 'getResource', '(Ljava/lang/String;)Ljava/net/URL;', cl, [vm.newString('META-INF/services/lab.spi.Greeter')], false);
  assert.ok(url && url.className === 'java/net/URL');
  assert.match(vm.readString(await vm.invoke('java/net/URL', 'toExternalForm', '()Ljava/lang/String;', url, [], false)), /^jar:file:\/\/\/synthetic-spi\.jar!\/META-INF\/services\/lab\.spi\.Greeter$/);

  const missingUrl = await vm.invoke('java/lang/ClassLoader', 'getResource', '(Ljava/lang/String;)Ljava/net/URL;', cl, [vm.newString('META-INF/services/does.not.Exist')], false);
  assert.equal(missingUrl, null);

  const en = await vm.invoke('java/lang/ClassLoader', 'getResources', '(Ljava/lang/String;)Ljava/util/Enumeration;', cl, [vm.newString('META-INF/services/lab.spi.Greeter')], false);
  assert.equal(await vm.invoke('java/util/Enumeration', 'hasMoreElements', '()Z', en, [], false), 1);
  const firstUrl = await vm.invoke('java/util/Enumeration', 'nextElement', '()Ljava/lang/Object;', en, [], false);
  assert.equal(await vm.invoke('java/util/Enumeration', 'hasMoreElements', '()Z', en, [], false), 0);

  // Open stream -> InputStreamReader -> BufferedReader -> readLine()
  const stream = await vm.invoke('java/net/URL', 'openStream', '()Ljava/io/InputStream;', firstUrl, [], false);
  const isr = await vm.newInstance('java/io/InputStreamReader', '(Ljava/io/InputStream;)V', [stream]);
  const br = await vm.newInstance('java/io/BufferedReader', '(Ljava/io/Reader;)V', [isr]);
  const lines = [];
  for (;;) {
    const line = await vm.invoke('java/io/BufferedReader', 'readLine', '()Ljava/lang/String;', br, [], false);
    if (line === null) break;
    lines.push(vm.readString(line));
  }
  assert.ok(lines.some((l) => l.includes('lab.spi.AlphaGreeter')));
  assert.ok(lines.some((l) => l.includes('lab.spi.BetaGreeter')));

  // Reflective instantiation via Class.forName().getDeclaredConstructor().newInstance()
  const alphaCls = await vm.invoke('java/lang/Class', 'forName', '(Ljava/lang/String;)Ljava/lang/Class;', null, [vm.newString('lab.spi.AlphaGreeter')], true);
  const ctor = await vm.invoke('java/lang/Class', 'getDeclaredConstructor', '([Ljava/lang/Class;)Ljava/lang/reflect/Constructor;', alphaCls, [vm.newArray('Ljava/lang/Class;', 0)], false);
  const inst = await vm.invoke('java/lang/reflect/Constructor', 'newInstance', '([Ljava/lang/Object;)Ljava/lang/Object;', ctor, [vm.newArray('Ljava/lang/Object;', 0)], false);
  assert.equal(vm.readString(await vm.invoke(inst.className, 'greet', '()Ljava/lang/String;', inst, [], false)), 'alpha');

  // Class.forName on missing class throws catchable ClassNotFoundException
  await assert.rejects(
    () => vm.invoke('java/lang/Class', 'forName', '(Ljava/lang/String;)Ljava/lang/Class;', null, [vm.newString('lab.spi.NoSuchClass')], true),
    (err) => err instanceof JavaThrown && err.javaObject.className === 'java/lang/ClassNotFoundException'
  );
});

test('Real javac-compiled bytecode executes ServiceLoader (stream, Provider::get, provider() factory) and ClassLoader.getResources end-to-end', async (t) => {
  let javacBin = null;
  try {
    execFileSync('javac', ['-version'], { stdio: 'pipe' });
    javacBin = 'javac';
  } catch {
    t.skip('javac not available in PATH');
    return;
  }

  const work = mkdtempSync(join(tmpdir(), 'mlab-spi-test-'));
  try {
    const srcDir = join(work, 'src', 'lab', 'spi');
    const outDir = join(work, 'out');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });

    writeFileSync(join(srcDir, 'Codec.java'), `
      package lab.spi;
      public interface Codec {
        String id();
        String encode(String input);
      }
    `);
    writeFileSync(join(srcDir, 'UpperCodec.java'), `
      package lab.spi;
      public class UpperCodec implements Codec {
        public static int instantiations = 0;
        public UpperCodec() { instantiations++; }
        public String id() { return "upper"; }
        public String encode(String input) { return input.toUpperCase(); }
      }
    `);
    writeFileSync(join(srcDir, 'BracketCodec.java'), `
      package lab.spi;
      public class BracketCodec implements Codec {
        public static int factoryCalls = 0;
        private final String prefix;
        private BracketCodec(String prefix) { this.prefix = prefix; }
        public static Codec provider() {
          factoryCalls++;
          return new BracketCodec("[");
        }
        public String id() { return "bracket"; }
        public String encode(String input) { return prefix + input + "]"; }
      }
    `);
    writeFileSync(join(srcDir, 'SpiHarness.java'), `
      package lab.spi;
      import java.io.BufferedReader;
      import java.io.InputStreamReader;
      import java.net.URL;
      import java.nio.charset.StandardCharsets;
      import java.util.ArrayList;
      import java.util.Enumeration;
      import java.util.List;
      import java.util.ServiceLoader;
      import java.util.stream.Collectors;

      public class SpiHarness {
        public static String runAll(String text) throws Exception {
          ServiceLoader<Codec> loader = ServiceLoader.load(Codec.class);
          List<String> viaIter = new ArrayList<>();
          for (Codec c : loader) {
            viaIter.add(c.id() + "=" + c.encode(text));
          }
          String viaStream = loader.stream()
              .filter(p -> p.type().getSimpleName().equals("BracketCodec"))
              .map(ServiceLoader.Provider::get)
              .map(c -> c.encode(text))
              .collect(Collectors.joining(","));

          String viaFirst = loader.findFirst().map(Codec::id).orElse("none");

          List<String> viaResources = new ArrayList<>();
          Enumeration<URL> urls = Thread.currentThread().getContextClassLoader()
              .getResources("META-INF/services/lab.spi.Codec");
          while (urls.hasMoreElements()) {
            URL u = urls.nextElement();
            try (BufferedReader br = new BufferedReader(new InputStreamReader(u.openStream(), StandardCharsets.UTF_8))) {
              String line;
              while ((line = br.readLine()) != null) {
                int hash = line.indexOf('#');
                String clean = (hash >= 0 ? line.substring(0, hash) : line).trim();
                if (!clean.isEmpty()) viaResources.add(clean);
              }
            }
          }
          return String.join("|", viaIter) + "::" + viaStream + "::" + viaFirst + "::" + viaResources.size();
        }
      }
    `);

    execFileSync(javacBin, [
      '--release', '21',
      '-d', outDir,
      join(srcDir, 'Codec.java'),
      join(srcDir, 'UpperCodec.java'),
      join(srcDir, 'BracketCodec.java'),
      join(srcDir, 'SpiHarness.java'),
    ], { stdio: 'pipe' });

    const jarEntries = {
      'META-INF/services/lab.spi.Codec': '# real compiled SPI providers\n\nlab.spi.UpperCodec # no-arg ctor\nlab.spi.BracketCodec # static provider()\n',
    };
    const clsDir = join(outDir, 'lab', 'spi');
    for (const f of readdirSync(clsDir)) {
      if (f.endsWith('.class')) jarEntries[`lab/spi/${f}`] = readFileSync(join(clsDir, f));
    }

    const jar = new JarArchive(buildZip(jarEntries), 'compiled-spi.jar');
    const vm = new Jvm({ jar, tolerantMode: 'off' });
    registerStdlib(vm);

    const out = vm.readString(
      await vm.invoke('lab/spi/SpiHarness', 'runAll', '(Ljava/lang/String;)Ljava/lang/String;', null, [vm.newString('hello')], true)
    );
    assert.equal(out, 'upper=HELLO|bracket=[hello]::[hello]::upper::2');
    assert.equal(vm.classes.get('lab/spi/UpperCodec').staticFields.instantiations, 1);
    assert.equal(vm.classes.get('lab/spi/BracketCodec').staticFields.factoryCalls, 2);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('java.util.Objects is registered properly (and bogus java.lang.Objects is absent) with standard static methods', async () => {
  const vm = new Jvm({ tolerantMode: 'off' });
  registerStdlib(vm);

  // Bogus java.lang.Objects must NOT exist
  assert.equal(vm.hasClass('java/lang/Objects'), false);
  assert.equal(vm.hasClass('java/util/Objects'), true);
  await assert.rejects(
    () => vm.invoke('java/lang/Objects', 'isNull', '(Ljava/lang/Object;)Z', null, [null], true),
    (err) => err instanceof UnsatisfiedApiError
  );

  const s1 = vm.newString('hello');
  const s2 = vm.newObject('java/lang/String', 'hello'); // distinct ref with equal content
  const s3 = vm.newString('world');

  // isNull / nonNull
  assert.equal(await vm.invoke('java/util/Objects', 'isNull', '(Ljava/lang/Object;)Z', null, [null], true), 1);
  assert.equal(await vm.invoke('java/util/Objects', 'isNull', '(Ljava/lang/Object;)Z', null, [s1], true), 0);
  assert.equal(await vm.invoke('java/util/Objects', 'nonNull', '(Ljava/lang/Object;)Z', null, [null], true), 0);
  assert.equal(await vm.invoke('java/util/Objects', 'nonNull', '(Ljava/lang/Object;)Z', null, [s1], true), 1);

  // requireNonNull overloads
  assert.equal(await vm.invoke('java/util/Objects', 'requireNonNull', '(Ljava/lang/Object;)Ljava/lang/Object;', null, [s1], true), s1);
  await assert.rejects(
    () => vm.invoke('java/util/Objects', 'requireNonNull', '(Ljava/lang/Object;)Ljava/lang/Object;', null, [null], true),
    (err) => err instanceof JavaThrown && err.javaObject.className === 'java/lang/NullPointerException'
  );
  assert.equal(await vm.invoke('java/util/Objects', 'requireNonNull', '(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/Object;', null, [s1, vm.newString('unused')], true), s1);
  await assert.rejects(
    () => vm.invoke('java/util/Objects', 'requireNonNull', '(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/Object;', null, [null, vm.newString('param x missing')], true),
    (err) => err instanceof JavaThrown
      && err.javaObject.className === 'java/lang/NullPointerException'
      && vm.readString(err.javaObject.fields.detailMessage) === 'param x missing'
  );

  let supplierCalls = 0;
  const msgSupplier = vm.newObject('java/util/function/Supplier', {
    kind: 'lambda',
    samName: 'get',
    samDesc: '()Ljava/lang/Object;',
    jsFn: (v) => { supplierCalls++; return v.newString('lazy npe msg'); },
  });
  assert.equal(
    await vm.invoke('java/util/Objects', 'requireNonNull', '(Ljava/lang/Object;Ljava/util/function/Supplier;)Ljava/lang/Object;', null, [s1, msgSupplier], true),
    s1
  );
  assert.equal(supplierCalls, 0, 'Supplier must not be invoked when object is non-null');
  await assert.rejects(
    () => vm.invoke('java/util/Objects', 'requireNonNull', '(Ljava/lang/Object;Ljava/util/function/Supplier;)Ljava/lang/Object;', null, [null, msgSupplier], true),
    (err) => err instanceof JavaThrown
      && err.javaObject.className === 'java/lang/NullPointerException'
      && vm.readString(err.javaObject.fields.detailMessage) === 'lazy npe msg'
  );
  assert.equal(supplierCalls, 1);

  // requireNonNullElse & requireNonNullElseGet
  assert.equal(await vm.invoke('java/util/Objects', 'requireNonNullElse', '(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', null, [s1, s3], true), s1);
  assert.equal(await vm.invoke('java/util/Objects', 'requireNonNullElse', '(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', null, [null, s3], true), s3);
  await assert.rejects(
    () => vm.invoke('java/util/Objects', 'requireNonNullElse', '(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', null, [null, null], true),
    (err) => err instanceof JavaThrown && err.javaObject.className === 'java/lang/NullPointerException'
  );
  const valSupplier = vm.newObject('java/util/function/Supplier', {
    kind: 'lambda',
    samName: 'get',
    samDesc: '()Ljava/lang/Object;',
    jsFn: () => s3,
  });
  assert.equal(await vm.invoke('java/util/Objects', 'requireNonNullElseGet', '(Ljava/lang/Object;Ljava/util/function/Supplier;)Ljava/lang/Object;', null, [null, valSupplier], true), s3);

  // equals & deepEquals
  assert.equal(await vm.invoke('java/util/Objects', 'equals', '(Ljava/lang/Object;Ljava/lang/Object;)Z', null, [null, null], true), 1);
  assert.equal(await vm.invoke('java/util/Objects', 'equals', '(Ljava/lang/Object;Ljava/lang/Object;)Z', null, [s1, null], true), 0);
  assert.equal(await vm.invoke('java/util/Objects', 'equals', '(Ljava/lang/Object;Ljava/lang/Object;)Z', null, [s1, s2], true), 1);
  assert.equal(await vm.invoke('java/util/Objects', 'equals', '(Ljava/lang/Object;Ljava/lang/Object;)Z', null, [s1, s3], true), 0);

  const intArr1 = vm.newArray('I', 3);
  intArr1.data.set([1, 2, 3]);
  const intArr2 = vm.newArray('I', 3);
  intArr2.data.set([1, 2, 3]);
  const intArr3 = vm.newArray('I', 3);
  intArr3.data.set([1, 2, 4]);
  const longArr = vm.newArray('J', 3);
  longArr.data.set([1n, 2n, 3n]);
  assert.equal(await vm.invoke('java/util/Objects', 'equals', '(Ljava/lang/Object;Ljava/lang/Object;)Z', null, [intArr1, intArr2], true), 0);
  assert.equal(await vm.invoke('java/util/Objects', 'deepEquals', '(Ljava/lang/Object;Ljava/lang/Object;)Z', null, [intArr1, intArr2], true), 1);
  assert.equal(await vm.invoke('java/util/Objects', 'deepEquals', '(Ljava/lang/Object;Ljava/lang/Object;)Z', null, [intArr1, intArr3], true), 0);
  assert.equal(await vm.invoke('java/util/Objects', 'deepEquals', '(Ljava/lang/Object;Ljava/lang/Object;)Z', null, [intArr1, longArr], true), 0);

  const nested1 = vm.newArray('Ljava/lang/Object;', 2);
  nested1.data[0] = s1;
  nested1.data[1] = intArr1;
  const nested2 = vm.newArray('Ljava/lang/Object;', 2);
  nested2.data[0] = s2;
  nested2.data[1] = intArr2;
  assert.equal(await vm.invoke('java/util/Objects', 'deepEquals', '(Ljava/lang/Object;Ljava/lang/Object;)Z', null, [nested1, nested2], true), 1);

  const dblArr1 = vm.newArray('D', 2);
  dblArr1.data.set([NaN, 1.5]);
  const dblArr2 = vm.newArray('D', 2);
  dblArr2.data.set([NaN, 1.5]);
  assert.equal(await vm.invoke('java/util/Objects', 'deepEquals', '(Ljava/lang/Object;Ljava/lang/Object;)Z', null, [dblArr1, dblArr2], true), 1);

  // hashCode & hash
  assert.equal(await vm.invoke('java/util/Objects', 'hashCode', '(Ljava/lang/Object;)I', null, [null], true), 0);
  const s1Hash = await vm.invoke('java/util/Objects', 'hashCode', '(Ljava/lang/Object;)I', null, [s1], true);
  assert.equal(s1Hash, await vm.invoke('java/lang/String', 'hashCode', '()I', s1, [], false));
  const hashArr = vm.newArray('Ljava/lang/Object;', 3);
  hashArr.data[0] = s1;
  hashArr.data[1] = null;
  hashArr.data[2] = vm.boxPrimitive('I', 42);
  const expectedHash = (Math.imul(31, Math.imul(31, (31 + s1Hash) | 0)) + 42) | 0;
  assert.equal(await vm.invoke('java/util/Objects', 'hash', '([Ljava/lang/Object;)I', null, [hashArr], true), expectedHash);
  assert.equal(await vm.invoke('java/util/Objects', 'hash', '([Ljava/lang/Object;)I', null, [null], true), 0);

  // toString overloads
  assert.equal(vm.readString(await vm.invoke('java/util/Objects', 'toString', '(Ljava/lang/Object;)Ljava/lang/String;', null, [null], true)), 'null');
  assert.equal(vm.readString(await vm.invoke('java/util/Objects', 'toString', '(Ljava/lang/Object;)Ljava/lang/String;', null, [s1], true)), 'hello');
  assert.equal(vm.readString(await vm.invoke('java/util/Objects', 'toString', '(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/String;', null, [null, vm.newString('fallback')], true)), 'fallback');
  assert.equal(vm.readString(await vm.invoke('java/util/Objects', 'toString', '(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/String;', null, [s1, vm.newString('fallback')], true)), 'hello');

  // compare
  const natComp = await vm.invoke('java/util/Comparator', 'naturalOrder', '()Ljava/util/Comparator;', null, [], true);
  assert.equal(await vm.invoke('java/util/Objects', 'compare', '(Ljava/lang/Object;Ljava/lang/Object;Ljava/util/Comparator;)I', null, [s1, s1, null], true), 0);
  assert.ok((await vm.invoke('java/util/Objects', 'compare', '(Ljava/lang/Object;Ljava/lang/Object;Ljava/util/Comparator;)I', null, [s1, s3, natComp], true)) < 0);
  assert.ok((await vm.invoke('java/util/Objects', 'compare', '(Ljava/lang/Object;Ljava/lang/Object;Ljava/util/Comparator;)I', null, [s3, s1, natComp], true)) > 0);
  await assert.rejects(
    () => vm.invoke('java/util/Objects', 'compare', '(Ljava/lang/Object;Ljava/lang/Object;Ljava/util/Comparator;)I', null, [s1, s3, null], true),
    (err) => err instanceof JavaThrown && err.javaObject.className === 'java/lang/NullPointerException'
  );

  // checkIndex / checkFromToIndex / checkFromIndexSize
  assert.equal(await vm.invoke('java/util/Objects', 'checkIndex', '(II)I', null, [2, 5], true), 2);
  await assert.rejects(
    () => vm.invoke('java/util/Objects', 'checkIndex', '(II)I', null, [5, 5], true),
    (err) => err instanceof JavaThrown && err.javaObject.className === 'java/lang/IndexOutOfBoundsException'
  );
  assert.equal(await vm.invoke('java/util/Objects', 'checkFromToIndex', '(III)I', null, [1, 4, 5], true), 1);
  assert.equal(await vm.invoke('java/util/Objects', 'checkFromIndexSize', '(III)I', null, [1, 3, 5], true), 1);
});
