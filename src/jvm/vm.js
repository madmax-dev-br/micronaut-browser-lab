// JVM ClassLoader, class registry, method resolution, heap accounting, and host orchestration.

import { ACC, parseClassFile } from './classfile.js';
import { parseMethodDescriptor, isCategory2 } from './descriptors.js';
import {
  JavaThrown,
  UnsatisfiedApiError,
  defaultFieldValue,
  createTypedArrayForPrimitive,
  toInt32,
  toInt64,
  toFloat32,
} from './runtime-types.js';
import { runBytecodeMethod } from './interpreter.js';

export const NOT_INTERCEPTED = Symbol('NOT_INTERCEPTED');

export class Jvm {
  constructor(options = {}) {
    this.jar = options.jar || null;
    this.tolerantMode = options.tolerantMode || 'off'; // 'off' | 'void' | 'primitives' | 'all'
    this.maxInstructions = options.maxInstructions ?? 25_000_000;
    this.maxHeapObjects = options.maxHeapObjects ?? 500_000;
    this.onLog = options.onLog || (() => {});
    this.onTrace = options.onTrace || (() => {});
    this.onProgress = options.onProgress || (() => {});
    this.isCancelled = options.isCancelled || (() => false);

    this.debugger = null;
    this._classMockInterceptor = null;

    this.classes = new Map();        // internalName -> ClassMeta
    this.stringInterns = new Map();  // jsString -> JavaObject(java/lang/String)
    this.classObjects = new Map();   // internalName -> JavaObject(java/lang/Class)
    this.methodOverrides = new Map();// "cls#name" or "cls#name(desc)" -> { value, throwClass, throwMessage, hits }
    this.stubbedApis = new Map();    // symbol -> { count, mode, returnValue }

    this.nextObjectId = 1;
    this.heapObjects = 0;
    this.estimatedHeapBytes = 0;
    this.instructionCount = 0;
    this.activeFrames = [];

    this.systemProperties = new Map([
      ['java.version', '21.0.12-lab'],
      ['java.vendor', 'Micronaut Browser Lab JVM'],
      ['java.vm.name', 'Micronaut Browser Lab Bytecode VM'],
      ['java.runtime.name', 'Micronaut Browser Lab Runtime'],
      ['os.name', 'Browser'],
      ['os.arch', 'wasm/js'],
      ['file.encoding', 'UTF-8'],
      ['line.separator', '\n'],
      ['path.separator', ':'],
      ['file.separator', '/'],
      ['user.dir', '/app'],
      ['user.timezone', 'UTC'],
      ['java.io.tmpdir', '/tmp'],
    ]);
    this.envVars = new Map([
      ['MICRONAUT_LAB', 'true'],
      ['LANG', 'en_US.UTF-8'],
    ]);
    this.virtualFiles = new Map();   // virtual filesystem path -> Uint8Array
    this.networkHandler = options.networkHandler || null;
    this.micronautRuntime = null;
  }

  trace(msg) {
    this.onTrace({ at: Date.now(), message: msg });
  }

  log(level, logger, message) {
    this.onLog({ at: Date.now(), level, logger, message, thread: 'main' });
  }

  setSystemProperties(props) {
    if (!props) return;
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined) this.systemProperties.delete(k);
      else this.systemProperties.set(String(k), String(v));
    }
  }

  setEnvVars(env) {
    if (!env) return;
    for (const [k, v] of Object.entries(env)) {
      if (v === null || v === undefined) this.envVars.delete(k);
      else this.envVars.set(String(k), String(v));
    }
  }

  setMethodOverrides(list) {
    this.methodOverrides.clear();
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || item.enabled === false || !item.target) continue;
      this.methodOverrides.set(item.target.trim(), { ...item, hits: 0 });
    }
  }

  resetInstructionCounter() {
    this.instructionCount = 0;
  }

  // ---- Class definition & loading ----

  defineHostClass(def) {
    const internalName = def.name;
    const methods = new Map();
    if (def.methods) {
      for (const [key, fn] of Object.entries(def.methods)) {
        methods.set(key, {
          name: key.includes('(') ? key.slice(0, key.indexOf('(')) : key,
          descriptor: key.includes('(') ? key.slice(key.indexOf('(')) : null,
          key,
          isNativeHost: true,
          isStatic: false,
          fn,
          owner: internalName,
        });
      }
    }
    const staticFields = Object.create(null);
    if (def.staticFields) {
      Object.assign(staticFields, def.staticFields);
    }
    const meta = {
      name: internalName,
      superClass: def.superClass === undefined
        ? (internalName === 'java/lang/Object' ? null : 'java/lang/Object')
        : def.superClass,
      interfaces: def.interfaces ? [...def.interfaces] : [],
      accessFlags: def.accessFlags ?? ACC.PUBLIC,
      isHost: true,
      initialized: true,
      initializing: false,
      staticFields,
      fields: new Map(),
      methods,
      fallbackMethod: def.fallbackMethod || null,
      classFile: null,
      sourceFile: `${internalName.split('/').pop()}.java`,
    };
    this.classes.set(internalName, meta);
    return meta;
  }

  hasClass(internalName) {
    if (this.classes.has(internalName)) return true;
    if (internalName.startsWith('[')) return true;
    if (this.jar && this.jar.has(`${internalName}.class`)) return true;
    return false;
  }

  loadClassSync(internalName) {
    const existing = this.classes.get(internalName);
    if (existing) return existing;

    if (internalName.startsWith('[')) {
      const arrMeta = {
        name: internalName,
        superClass: 'java/lang/Object',
        interfaces: ['java/lang/Cloneable', 'java/io/Serializable'],
        accessFlags: ACC.PUBLIC | ACC.FINAL,
        isHost: true,
        isArray: true,
        initialized: true,
        initializing: false,
        staticFields: Object.create(null),
        fields: new Map(),
        methods: new Map(),
        classFile: null,
        sourceFile: null,
      };
      this.classes.set(internalName, arrMeta);
      return arrMeta;
    }

    if (this.jar) {
      const bytes = this.jar.readClassBytes(internalName);
      if (bytes) {
        const cf = parseClassFile(bytes);
        const fields = new Map();
        const staticFields = Object.create(null);
        for (const f of cf.fields) {
          fields.set(f.name, f);
          if (f.accessFlags & ACC.STATIC) {
            if (f.constantValue !== undefined) {
              staticFields[f.name] = f.descriptor === 'Ljava/lang/String;'
                ? this.newString(f.constantValue)
                : f.constantValue;
            } else {
              staticFields[f.name] = defaultFieldValue(f.descriptor);
            }
          }
        }
        const methods = new Map();
        for (const m of cf.methods) {
          methods.set(m.key, {
            ...m,
            isNativeHost: false,
            isStatic: (m.accessFlags & ACC.STATIC) !== 0,
            owner: internalName,
          });
        }
        const meta = {
          name: internalName,
          superClass: cf.superClass,
          interfaces: cf.interfaces,
          accessFlags: cf.accessFlags,
          isHost: false,
          initialized: false,
          initializing: false,
          staticFields,
          fields,
          methods,
          classFile: cf,
          sourceFile: cf.sourceFile,
          bootstrapMethods: cf.bootstrapMethods,
          recordComponents: cf.recordComponents,
        };
        this.classes.set(internalName, meta);
        if (this.debugger !== null) this.debugger.onClassLoaded(meta);
        return meta;
      }
    }

    return null;
  }

  async ensureInitialized(internalName) {
    const cls = this.loadClassSync(internalName);
    if (!cls) {
      if (this.tolerantMode !== 'off') {
        this.recordStub(`class:${internalName}`, 'class', null);
        return this.defineHostClass({ name: internalName });
      }
      throw new UnsatisfiedApiError('class', internalName.replace(/\//g, '.'), this.captureStack());
    }
    if (cls.initialized || cls.initializing) return cls;
    cls.initializing = true;
    try {
      if (cls.superClass && !(cls.accessFlags & ACC.INTERFACE)) {
        await this.ensureInitialized(cls.superClass);
      }
      const clinit = cls.methods.get('<clinit>()V');
      if (clinit && !clinit.isNativeHost && clinit.code) {
        await runBytecodeMethod(this, cls, clinit, []);
      }
      cls.initialized = true;
    } finally {
      cls.initializing = false;
    }
    return cls;
  }

  // ---- Object & Array allocation ----

  _accountAlloc(bytes) {
    this.heapObjects++;
    this.estimatedHeapBytes += bytes;
    if (this.heapObjects > this.maxHeapObjects) {
      throw this.createJavaThrown(
        'java/lang/OutOfMemoryError',
        `Heap object limit exceeded (${this.heapObjects} > ${this.maxHeapObjects})`
      );
    }
  }

  newObject(className, nativeData = undefined) {
    const cls = this.loadClassSync(className);
    const fields = Object.create(null);
    // Initialize declared instance fields along superclass chain
    let cur = cls;
    const seen = new Set();
    while (cur && !seen.has(cur.name)) {
      seen.add(cur.name);
      if (cur.fields) {
        for (const f of cur.fields.values()) {
          if (!(f.accessFlags & ACC.STATIC) && !(f.name in fields)) {
            fields[f.name] = defaultFieldValue(f.descriptor);
          }
        }
      }
      cur = cur.superClass ? this.loadClassSync(cur.superClass) : null;
    }
    this._accountAlloc(64);
    return {
      kind: 'object',
      id: this.nextObjectId++,
      className,
      fields,
      nativeData,
    };
  }

  newString(str) {
    if (str === null || str === undefined) return null;
    const s = String(str);
    if (s.length <= 128) {
      const interned = this.stringInterns.get(s);
      if (interned) return interned;
    }
    this._accountAlloc(40 + s.length * 2);
    const obj = {
      kind: 'object',
      id: this.nextObjectId++,
      className: 'java/lang/String',
      fields: Object.create(null),
      nativeData: s,
    };
    if (s.length <= 128 && this.stringInterns.size < 32768) {
      this.stringInterns.set(s, obj);
    }
    return obj;
  }

  readString(val) {
    if (val === null || val === undefined) return null;
    if (typeof val === 'string') return val;
    if (val.kind === 'object' && typeof val.nativeData === 'string') return val.nativeData;
    return String(val.nativeData ?? '');
  }

  getClassObject(internalName) {
    const existing = this.classObjects.get(internalName);
    if (existing) return existing;
    const obj = this.newObject('java/lang/Class', internalName);
    this.classObjects.set(internalName, obj);
    return obj;
  }

  newArray(elementType, length) {
    const len = toInt32(length);
    if (len < 0) {
      throw this.createJavaThrown('java/lang/NegativeArraySizeException', String(len));
    }
    const data = createTypedArrayForPrimitive(elementType, len);
    this._accountAlloc(32 + len * 8);
    return {
      kind: 'array',
      id: this.nextObjectId++,
      elementType,
      className: `[${elementType}`,
      data,
    };
  }

  newMultiArray(arrayDesc, dims, dimIdx = 0) {
    const count = toInt32(dims[dimIdx]);
    const elemType = arrayDesc.slice(1);
    const arr = this.newArray(elemType, count);
    if (dimIdx + 1 < dims.length && elemType.startsWith('[')) {
      for (let i = 0; i < count; i++) {
        arr.data[i] = this.newMultiArray(elemType, dims, dimIdx + 1);
      }
    }
    return arr;
  }

  // ---- Type hierarchy checks ----

  isAssignableFrom(subName, supName) {
    if (subName === supName) return true;
    if (supName === 'java/lang/Object') return true;
    if (!subName || !supName) return false;

    if (subName.startsWith('[')) {
      if (supName === 'java/lang/Cloneable' || supName === 'java/io/Serializable') return true;
      if (supName.startsWith('[')) {
        const subEl = subName.slice(1);
        const supEl = supName.slice(1);
        if (subEl.startsWith('L') && supEl.startsWith('L')) {
          return this.isAssignableFrom(subEl.slice(1, -1), supEl.slice(1, -1));
        }
        if (subEl.startsWith('[') && supEl.startsWith('[')) {
          return this.isAssignableFrom(subEl, supEl);
        }
        return subEl === supEl;
      }
      return false;
    }

    const visited = new Set();
    const queue = [subName];
    while (queue.length) {
      const curName = queue.shift();
      if (!curName || visited.has(curName)) continue;
      visited.add(curName);
      if (curName === supName) return true;
      const cls = this.loadClassSync(curName);
      if (!cls) continue;
      if (cls.superClass) queue.push(cls.superClass);
      if (cls.interfaces) {
        for (const iface of cls.interfaces) queue.push(iface);
      }
    }
    return false;
  }

  isInstanceOf(obj, targetClassName) {
    if (obj === null || obj === undefined) return false;
    if (obj.kind === 'array') return this.isAssignableFrom(obj.className, targetClassName);
    if (obj.kind === 'object') {
      if (obj.nativeData && obj.nativeData.kind === 'lambda') {
        if (obj.className === targetClassName) return true;
        if (obj.nativeData.extraInterfaces?.includes(targetClassName)) return true;
      }
      if (obj.nativeData && obj.nativeData.kind === 'class-mock') {
        if (obj.nativeData.targetClass === targetClassName) return true;
        if (this.isAssignableFrom(obj.nativeData.targetClass, targetClassName)) return true;
      }
      return this.isAssignableFrom(obj.className, targetClassName);
    }
    return false;
  }

  // ---- Method resolution ----

  resolveMethod(className, name, descriptor) {
    const key = `${name}${descriptor}`;
    let curName = className;
    const seen = new Set();

    // 1. Search class and superclass chain (exact signature, then name-only wildcard on host classes)
    while (curName && !seen.has(curName)) {
      seen.add(curName);
      const cls = this.loadClassSync(curName);
      if (!cls) break;
      const exact = cls.methods.get(key);
      if (exact) return { cls, method: exact };
      if (cls.isHost) {
        const byName = cls.methods.get(name);
        if (byName) return { cls, method: byName };
        if (cls.fallbackMethod) {
          return {
            cls,
            method: {
              name,
              descriptor,
              key,
              isNativeHost: true,
              owner: cls.name,
              fn: (vm, self, args) => cls.fallbackMethod(vm, self, name, descriptor, args),
            },
          };
        }
      }
      curName = cls.superClass;
    }

    // 2. Search interface hierarchy for default / host interface methods
    const ifaceQueue = [];
    const collectIfaces = (cName) => {
      let c = this.loadClassSync(cName);
      while (c) {
        for (const iface of c.interfaces || []) ifaceQueue.push(iface);
        c = c.superClass ? this.loadClassSync(c.superClass) : null;
      }
    };
    collectIfaces(className);
    const seenIfaces = new Set();
    while (ifaceQueue.length) {
      const iName = ifaceQueue.shift();
      if (seenIfaces.has(iName)) continue;
      seenIfaces.add(iName);
      const icls = this.loadClassSync(iName);
      if (!icls) continue;
      const exact = icls.methods.get(key);
      if (exact && (exact.isNativeHost || exact.code)) return { cls: icls, method: exact };
      if (icls.isHost) {
        const byName = icls.methods.get(name);
        if (byName) return { cls: icls, method: byName };
      }
      for (const superIface of icls.interfaces || []) ifaceQueue.push(superIface);
    }

    return null;
  }

  // ---- Invocation entry points ----

  async invoke(className, name, descriptor, receiver, args = [], isStatic = false) {
    // Check user-configured method return overrides (Debugging › Method returns)
    const override = this.methodOverrides.get(`${className}#${name}${descriptor}`)
      || this.methodOverrides.get(`${className}#${name}`)
      || this.methodOverrides.get(`${className.replace(/\//g, '.')}#${name}`);
    if (override) {
      override.hits = (override.hits || 0) + 1;
      this.log('W', 'MicronautLab', `Method override active: ${className.replace(/\//g, '.')}.${name}${descriptor} (hit #${override.hits})`);
      if (override.throwClass) {
        throw this.createJavaThrown(override.throwClass.replace(/\./g, '/'), override.throwMessage || 'Overridden exception');
      }
      const retType = parseMethodDescriptor(descriptor).ret;
      return this.coerceJsToJvm(override.value, retType);
    }

    // Check DI Class Mock interceptor (zero overhead when null)
    if (!isStatic && receiver && this._classMockInterceptor !== null) {
      const intercepted = await this._classMockInterceptor(className, name, descriptor, receiver, args);
      if (intercepted !== NOT_INTERCEPTED) return intercepted;
    }

    // Special dispatch for synthesized JavaLambda objects
    if (!isStatic && receiver && receiver.nativeData && receiver.nativeData.kind === 'lambda') {
      const lam = receiver.nativeData;
      if (name === lam.samName || (!this.resolveMethod(receiver.className, name, descriptor) && name !== 'toString' && name !== 'equals' && name !== 'hashCode' && name !== 'getClass')) {
        if (name === lam.samName) {
          return await this.callLambda(receiver, args);
        }
      }
    }

    const targetClass = (!isStatic && receiver && receiver.className) ? receiver.className : className;
    if (isStatic) await this.ensureInitialized(className);

    const resolved = this.resolveMethod(targetClass, name, descriptor)
      || (targetClass !== className ? this.resolveMethod(className, name, descriptor) : null);

    if (!resolved) {
      return this.handleMissingMethod(targetClass, name, descriptor);
    }

    const { cls, method } = resolved;
    if (method.isNativeHost) {
      const res = method.fn(this, isStatic ? null : receiver, args, descriptor, cls);
      return res instanceof Promise ? await res : res;
    }

    if (!method.code) {
      return this.handleMissingMethod(cls.name, name, descriptor);
    }

    // Build JVM locals array (slot 0 = this for instance methods; long/double occupy 2 slots)
    const parsed = parseMethodDescriptor(descriptor);
    const locals = new Array(Math.max(method.code.maxLocals, parsed.params.length * 2 + 2));
    let slot = 0;
    if (!isStatic) locals[slot++] = receiver;
    for (let i = 0; i < parsed.params.length; i++) {
      const t = parsed.params[i];
      locals[slot++] = args[i];
      if (isCategory2(t)) locals[slot++] = undefined;
    }
    return await runBytecodeMethod(this, cls, method, locals);
  }

  async invokeSpecial(className, name, descriptor, receiver, args = []) {
    await this.ensureInitialized(className);
    const resolved = this.resolveMethod(className, name, descriptor);
    if (!resolved) {
      return this.handleMissingMethod(className, name, descriptor);
    }
    const { cls, method } = resolved;
    if (method.isNativeHost) {
      const res = method.fn(this, receiver, args, descriptor, cls);
      return res instanceof Promise ? await res : res;
    }
    if (!method.code) {
      return this.handleMissingMethod(cls.name, name, descriptor);
    }
    const parsed = parseMethodDescriptor(descriptor);
    const locals = new Array(Math.max(method.code.maxLocals, parsed.params.length * 2 + 2));
    let slot = 0;
    locals[slot++] = receiver;
    for (let i = 0; i < parsed.params.length; i++) {
      locals[slot++] = args[i];
      if (isCategory2(parsed.params[i])) locals[slot++] = undefined;
    }
    return await runBytecodeMethod(this, cls, method, locals);
  }

  async newInstance(className, ctorDesc = '()V', args = []) {
    await this.ensureInitialized(className);
    const obj = this.newObject(className);
    await this.invokeSpecial(className, '<init>', ctorDesc, obj, args);
    return obj;
  }

  async callLambda(lambdaObj, callArgs = []) {
    const lam = lambdaObj?.nativeData;
    if (!lam || lam.kind !== 'lambda') {
      throw new Error('Expected JavaLambda object');
    }
    if (typeof lam.jsFn === 'function') {
      const r = lam.jsFn(this, callArgs);
      return r instanceof Promise ? await r : r;
    }
    const { refKind, targetClass, targetName, targetDesc, capturedArgs, samDesc } = lam;
    const samParsed = parseMethodDescriptor(samDesc);
    const targetParsed = parseMethodDescriptor(targetDesc);

    // Combine captured args + call args, boxing/unboxing to match target parameter types
    const combined = [...capturedArgs, ...callArgs];
    const refKindStatic = refKind === 6;     // REF_invokeStatic
    const refKindNew = refKind === 8;        // REF_newInvokeSpecial
    const refKindVirtual = refKind === 5 || refKind === 7 || refKind === 9; // virtual / special / interface

    let result;
    if (refKindNew) {
      const coerced = this._adaptLambdaArgs(combined, targetParsed.params);
      result = await this.newInstance(targetClass, targetDesc, coerced);
    } else if (refKindStatic) {
      const coerced = this._adaptLambdaArgs(combined, targetParsed.params);
      result = await this.invoke(targetClass, targetName, targetDesc, null, coerced, true);
    } else if (refKindVirtual) {
      const receiver = combined[0];
      const rest = this._adaptLambdaArgs(combined.slice(1), targetParsed.params);
      if (refKind === 7) {
        result = await this.invokeSpecial(targetClass, targetName, targetDesc, receiver, rest);
      } else {
        result = await this.invoke(targetClass, targetName, targetDesc, receiver, rest, false);
      }
    } else {
      throw new UnsatisfiedApiError('MethodHandle refKind', String(refKind), this.captureStack());
    }

    // Adapt return value between target return type and SAM return type (e.g. boolean -> Boolean or vice versa)
    return this._adaptValue(result, targetParsed.ret, samParsed.ret);
  }

  _adaptLambdaArgs(rawArgs, expectedParams) {
    const out = new Array(expectedParams.length);
    for (let i = 0; i < expectedParams.length; i++) {
      out[i] = this._adaptValue(rawArgs[i], null, expectedParams[i]);
    }
    return out;
  }

  _adaptValue(val, fromType, toType) {
    if (toType === 'V') return undefined;
    if (val === null || val === undefined) return defaultFieldValue(toType);
    // Unbox if target expects primitive and val is a boxed JavaObject
    if (toType.length === 1 && typeof val === 'object' && val.kind === 'object') {
      return this.unboxPrimitive(val, toType);
    }
    // Box if target expects Object/wrapper and val is primitive
    if (toType.startsWith('L') && (typeof val !== 'object')) {
      const inferred = fromType && fromType.length === 1 ? fromType : (typeof val === 'bigint' ? 'J' : 'I');
      return this.boxPrimitive(inferred, val);
    }
    // Widening primitive conversions
    if (toType === 'J' && typeof val === 'number') return toInt64(val);
    if (toType === 'D' && typeof val === 'bigint') return Number(val);
    if (toType === 'F' && typeof val === 'number') return toFloat32(val);
    return val;
  }

  boxPrimitive(primType, value) {
    switch (primType) {
      case 'Z': return this.newObject('java/lang/Boolean', Boolean(value));
      case 'B': return this.newObject('java/lang/Byte', (value << 24) >> 24);
      case 'C': return this.newObject('java/lang/Character', value & 0xffff);
      case 'S': return this.newObject('java/lang/Short', (value << 16) >> 16);
      case 'I': return this.newObject('java/lang/Integer', toInt32(value));
      case 'J': return this.newObject('java/lang/Long', toInt64(value));
      case 'F': return this.newObject('java/lang/Float', toFloat32(value));
      case 'D': return this.newObject('java/lang/Double', Number(value));
      default: return value;
    }
  }

  unboxPrimitive(obj, targetPrim = null) {
    if (obj === null || obj === undefined) {
      throw this.createJavaThrown('java/lang/NullPointerException', 'Cannot unbox null');
    }
    if (typeof obj !== 'object') return obj;
    const v = obj.nativeData;
    switch (obj.className) {
      case 'java/lang/Boolean': return v ? 1 : 0;
      case 'java/lang/Byte': return targetPrim === 'J' ? toInt64(v) : (v | 0);
      case 'java/lang/Short': return targetPrim === 'J' ? toInt64(v) : (v | 0);
      case 'java/lang/Character': return targetPrim === 'J' ? toInt64(v) : (v & 0xffff);
      case 'java/lang/Integer': return targetPrim === 'J' ? toInt64(v) : (targetPrim === 'D' || targetPrim === 'F' ? Number(v) : (v | 0));
      case 'java/lang/Long': return targetPrim === 'I' ? Number(v) | 0 : (targetPrim === 'D' || targetPrim === 'F' ? Number(v) : toInt64(v));
      case 'java/lang/Float': return targetPrim === 'D' ? Number(v) : toFloat32(v);
      case 'java/lang/Double': return targetPrim === 'F' ? toFloat32(v) : Number(v);
      default: return v;
    }
  }

  coerceJsToJvm(val, typeDesc) {
    if (typeDesc === 'V') return undefined;
    if (val === null || val === undefined) return defaultFieldValue(typeDesc);
    if (typeDesc === 'Z') return (val === true || val === 'true' || val === 1) ? 1 : 0;
    if (typeDesc === 'I' || typeDesc === 'B' || typeDesc === 'S' || typeDesc === 'C') return toInt32(Number(val));
    if (typeDesc === 'J') return toInt64(typeof val === 'bigint' ? val : BigInt(Math.trunc(Number(val))));
    if (typeDesc === 'F') return toFloat32(Number(val));
    if (typeDesc === 'D') return Number(val);
    if (typeDesc === 'Ljava/lang/String;') return this.newString(String(val));
    if (typeDesc === 'Ljava/lang/Boolean;') return this.boxPrimitive('Z', val === true || val === 'true');
    if (typeDesc === 'Ljava/lang/Integer;') return this.boxPrimitive('I', Number(val));
    if (typeDesc === 'Ljava/lang/Long;') return this.boxPrimitive('J', BigInt(Math.trunc(Number(val))));
    if (typeDesc === 'Ljava/lang/Double;') return this.boxPrimitive('D', Number(val));
    if (typeof val === 'object' && val.kind) return val;
    if (typeof val === 'string') return this.newString(val);
    return null;
  }

  async toJavaString(val) {
    if (val === null || val === undefined) return 'null';
    if (typeof val === 'string') return val;
    if (typeof val === 'number' || typeof val === 'bigint' || typeof val === 'boolean') return String(val);
    if (val.kind === 'object') {
      if (val.className === 'java/lang/String') return val.nativeData;
      const res = await this.invoke(val.className, 'toString', '()Ljava/lang/String;', val, [], false);
      return this.readString(res) ?? 'null';
    }
    if (val.kind === 'array') {
      return `${val.className}@${val.id.toString(16)}`;
    }
    return String(val);
  }

  // ---- Exceptions & Stack Traces ----

  captureStack() {
    const out = [];
    for (let i = this.activeFrames.length - 1; i >= 0; i--) {
      const f = this.activeFrames[i];
      let lineNumber = -1;
      if (f.method.code?.lineNumberTable?.length) {
        const lnt = f.method.code.lineNumberTable;
        for (let j = lnt.length - 1; j >= 0; j--) {
          if (f.lastPc >= lnt[j].startPc) {
            lineNumber = lnt[j].line;
            break;
          }
        }
      }
      out.push({
        className: f.cls.name,
        methodName: f.method.name,
        sourceFile: f.cls.sourceFile,
        lineNumber,
        native: f.method.isNativeHost,
      });
    }
    return out;
  }

  createJavaThrown(exceptionClassName, message = '') {
    const obj = this.newObject(exceptionClassName, { message: String(message ?? '') });
    obj.fields.detailMessage = message ? this.newString(message) : null;
    const stack = this.captureStack();
    obj.nativeData.stack = stack;
    return new JavaThrown(obj, stack);
  }

  // ---- Missing API handling (Strict vs Tolerant mode) ----

  recordStub(symbol, kind, returnValue) {
    const entry = this.stubbedApis.get(symbol);
    if (entry) {
      entry.count++;
    } else {
      this.stubbedApis.set(symbol, { symbol, kind, count: 1, returnValue });
      const tag = returnValue === undefined ? 'STUB-VOID' : 'STUB-RETURN';
      this.trace(`${tag}: ${symbol} -> ${String(returnValue)}`);
    }
  }

  handleMissingMethod(className, name, descriptor) {
    const symbol = `${className.replace(/\//g, '.')}.${name}${descriptor}`;
    const ret = parseMethodDescriptor(descriptor).ret;
    const mode = this.tolerantMode;
    if (mode === 'off') {
      throw new UnsatisfiedApiError('method', symbol, this.captureStack());
    }
    if (ret === 'V') {
      this.recordStub(symbol, 'method', undefined);
      return undefined;
    }
    const isPrim = ret.length === 1;
    if (isPrim && (mode === 'primitives' || mode === 'all')) {
      const val = defaultFieldValue(ret);
      this.recordStub(symbol, 'method', val);
      return val;
    }
    if (!isPrim && mode === 'all') {
      this.recordStub(symbol, 'method', null);
      return null;
    }
    throw new UnsatisfiedApiError('method', symbol, this.captureStack());
  }

  memoryStats() {
    return {
      heapObjects: this.heapObjects,
      maxHeapObjects: this.maxHeapObjects,
      estimatedHeapBytes: this.estimatedHeapBytes,
      loadedClasses: this.classes.size,
      internedStrings: this.stringInterns.size,
      instructions: this.instructionCount,
    };
  }
}
