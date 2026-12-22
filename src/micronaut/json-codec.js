// Bidirectional JSON <-> JVM object serializer/deserializer for Micronaut 4 controllers & Jackson/Serde.

import { ACC } from '../jvm/classfile.js';
import { parseMethodDescriptor, parseMethodGenericSignature, parseGenericType } from '../jvm/descriptors.js';

export async function jvmToJsJson(vm, val, depth = 0) {
  if (depth > 32) return null;
  if (val === null || val === undefined) return null;
  if (typeof val === 'boolean' || typeof val === 'string') return val;
  if (typeof val === 'number') return Number.isFinite(val) ? val : String(val);
  if (typeof val === 'bigint') {
    return val >= BigInt(Number.MIN_SAFE_INTEGER) && val <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(val)
      : val.toString();
  }

  if (val.kind === 'array') {
    const out = [];
    for (let i = 0; i < val.data.length; i++) {
      out.push(await jvmToJsJson(vm, val.data[i], depth + 1));
    }
    return out;
  }

  if (val.kind !== 'object') return val;

  switch (val.className) {
    case 'java/lang/String':
      return val.nativeData;
    case 'java/lang/Boolean':
      return Boolean(val.nativeData);
    case 'java/lang/Byte':
    case 'java/lang/Short':
    case 'java/lang/Integer':
    case 'java/lang/Float':
    case 'java/lang/Double':
      return Number(val.nativeData);
    case 'java/lang/Long': {
      const n = val.nativeData;
      return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n.toString();
    }
    case 'java/lang/Character':
      return String.fromCharCode(val.nativeData);
    case 'java/math/BigDecimal':
    case 'java/math/BigInteger':
    case 'java/util/UUID':
    case 'java/time/Instant':
    case 'java/time/LocalDate':
    case 'java/time/LocalDateTime':
    case 'java/net/URI':
      return await vm.toJavaString(val);
    case 'java/util/Optional':
      return val.nativeData?.value != null ? await jvmToJsJson(vm, val.nativeData.value, depth + 1) : null;
  }

  // Collections (List, Set, Queue)
  if (vm.isInstanceOf(val, 'java/util/Collection') && val.nativeData?.items) {
    const out = [];
    for (const item of val.nativeData.items) {
      out.push(await jvmToJsJson(vm, item, depth + 1));
    }
    return out;
  }

  // Maps
  if (vm.isInstanceOf(val, 'java/util/Map') && val.nativeData?.entries) {
    const out = {};
    for (const e of val.nativeData.entries.values()) {
      const k = await vm.toJavaString(e.key);
      out[k] = await jvmToJsJson(vm, e.value, depth + 1);
    }
    return out;
  }

  // Enums
  if (vm.isInstanceOf(val, 'java/lang/Enum')) {
    return vm.readString(val.fields.name) || String(val.nativeData);
  }

  // Java Record (preserve exact component declaration order & types, including boolean!)
  const cls = vm.loadClassSync(val.className);
  if (cls?.recordComponents?.length) {
    const out = {};
    for (const comp of cls.recordComponents) {
      const fieldVal = val.fields[comp.name];
      out[comp.name] = comp.descriptor === 'Z'
        ? Boolean(fieldVal)
        : await jvmToJsJson(vm, fieldVal, depth + 1);
    }
    return out;
  }

  // General POJO: serialize non-static, non-synthetic fields (and getters if any)
  if (cls) {
    const out = {};
    let cur = cls;
    const chain = [];
    while (cur && cur.name !== 'java/lang/Object') {
      chain.unshift(cur);
      cur = cur.superClass ? vm.loadClassSync(cur.superClass) : null;
    }
    for (const c of chain) {
      for (const f of c.fields.values()) {
        if ((f.accessFlags & ACC.STATIC) || (f.accessFlags & ACC.TRANSIENT) || (f.accessFlags & ACC.SYNTHETIC)) continue;
        if (f.name.startsWith('$')) continue;
        const fv = val.fields[f.name];
        out[f.name] = f.descriptor === 'Z' ? Boolean(fv) : await jvmToJsJson(vm, fv, depth + 1);
      }
    }
    return out;
  }

  return await vm.toJavaString(val);
}

export async function jsJsonToJvm(vm, jsonVal, typeDesc, genericType = null) {
  if (jsonVal === null || jsonVal === undefined) {
    if (typeDesc === 'Ljava/util/Optional;') {
      return await vm.invoke('java/util/Optional', 'empty', '()Ljava/util/Optional;', null, [], true);
    }
    if (typeDesc.length === 1) {
      return typeDesc === 'J' ? 0n : 0;
    }
    return null;
  }

  // Primitives
  if (typeDesc === 'Z') return (jsonVal === true || jsonVal === 'true' || jsonVal === 1) ? 1 : 0;
  if (typeDesc === 'I' || typeDesc === 'B' || typeDesc === 'S') return Math.trunc(Number(jsonVal)) | 0;
  if (typeDesc === 'C') return typeof jsonVal === 'string' ? (jsonVal.charCodeAt(0) || 0) : (Number(jsonVal) & 0xffff);
  if (typeDesc === 'J') return BigInt(Math.trunc(Number(jsonVal)));
  if (typeDesc === 'F') return Math.fround(Number(jsonVal));
  if (typeDesc === 'D') return Number(jsonVal);

  // Primitive & boxed wrappers & String
  if (typeDesc === 'Ljava/lang/String;') return vm.newString(String(jsonVal));
  if (typeDesc === 'Ljava/lang/Boolean;') return vm.boxPrimitive('Z', jsonVal === true || jsonVal === 'true' || jsonVal === 1);
  if (typeDesc === 'Ljava/lang/Integer;') return vm.boxPrimitive('I', Number(jsonVal));
  if (typeDesc === 'Ljava/lang/Long;') return vm.boxPrimitive('J', BigInt(Math.trunc(Number(jsonVal))));
  if (typeDesc === 'Ljava/lang/Double;') return vm.boxPrimitive('D', Number(jsonVal));
  if (typeDesc === 'Ljava/lang/Float;') return vm.boxPrimitive('F', Number(jsonVal));
  if (typeDesc === 'Ljava/math/BigDecimal;') return await vm.newInstance('java/math/BigDecimal', '(Ljava/lang/String;)V', [vm.newString(String(jsonVal))]);
  if (typeDesc === 'Ljava/util/UUID;') return vm.newObject('java/util/UUID', String(jsonVal));
  if (typeDesc === 'Ljava/lang/Object;') return await untypedJsonToJvm(vm, jsonVal);

  // Optional<T>
  if (typeDesc === 'Ljava/util/Optional;') {
    const innerType = genericType?.args?.[0];
    const innerDesc = innerType?.raw || 'Ljava/lang/Object;';
    const converted = await jsJsonToJvm(vm, jsonVal, innerDesc, innerType);
    return await vm.invoke('java/util/Optional', 'ofNullable', '(Ljava/lang/Object;)Ljava/util/Optional;', null, [converted], true);
  }

  // List<T> / Collection<T> / Set<T>
  if (typeDesc === 'Ljava/util/List;' || typeDesc === 'Ljava/util/Collection;' || typeDesc === 'Ljava/util/ArrayList;' || typeDesc === 'Ljava/util/Set;') {
    const arr = Array.isArray(jsonVal) ? jsonVal : [jsonVal];
    const elemType = genericType?.args?.[0];
    const elemDesc = elemType?.raw || 'Ljava/lang/Object;';
    const items = [];
    for (const el of arr) items.push(await jsJsonToJvm(vm, el, elemDesc, elemType));
    const clsName = typeDesc === 'Ljava/util/Set;' ? 'java/util/LinkedHashSet' : 'java/util/ArrayList';
    return vm.newObject(clsName, { items });
  }

  // Map<K, V>
  if (typeDesc === 'Ljava/util/Map;' || typeDesc === 'Ljava/util/HashMap;' || typeDesc === 'Ljava/util/LinkedHashMap;') {
    const valType = genericType?.args?.[1];
    const valDesc = valType?.raw || 'Ljava/lang/Object;';
    const entries = new Map();
    if (jsonVal && typeof jsonVal === 'object' && !Array.isArray(jsonVal)) {
      for (const [k, v] of Object.entries(jsonVal)) {
        const jv = await jsJsonToJvm(vm, v, valDesc, valType);
        entries.set(`S:${k}`, { key: vm.newString(k), value: jv });
      }
    }
    return vm.newObject('java/util/LinkedHashMap', { entries });
  }

  // Arrays
  if (typeDesc.startsWith('[')) {
    const arr = Array.isArray(jsonVal) ? jsonVal : [jsonVal];
    const elemDesc = typeDesc.slice(1);
    const out = vm.newArray(elemDesc, arr.length);
    for (let i = 0; i < arr.length; i++) {
      out.data[i] = await jsJsonToJvm(vm, arr[i], elemDesc, genericType?.element || null);
    }
    return out;
  }

  // Custom Class / Record / Enum
  if (typeDesc.startsWith('L') && typeDesc.endsWith(';')) {
    const internalName = typeDesc.slice(1, -1);
    const cls = await vm.ensureInitialized(internalName);

    // Enum
    if (cls.accessFlags & ACC.ENUM) {
      const key = String(jsonVal);
      if (cls.staticFields[key]) return cls.staticFields[key];
      throw vm.createJavaThrown('java/lang/IllegalArgumentException', `Invalid enum value '${key}' for ${internalName}`);
    }

    const src = (jsonVal && typeof jsonVal === 'object' && !Array.isArray(jsonVal)) ? jsonVal : {};

    // Java Record: invoke canonical constructor!
    if (cls.recordComponents?.length) {
      const ctorDesc = `(${cls.recordComponents.map((c) => c.descriptor).join('')})V`;
      const args = [];
      for (const comp of cls.recordComponents) {
        const gType = comp.signature ? parseGenericType(comp.signature, 0) : null;
        args.push(await jsJsonToJvm(vm, src[comp.name], comp.descriptor, gType));
      }
      return await vm.newInstance(internalName, ctorDesc, args);
    }

    // POJO: prefer no-arg constructor + setters/fields, otherwise single matching constructor
    const noArgCtor = cls.methods.get('<init>()V');
    if (noArgCtor) {
      const inst = await vm.newInstance(internalName, '()V', []);
      for (const [k, raw] of Object.entries(src)) {
        const setterName = `set${k[0].toUpperCase()}${k.slice(1)}`;
        let applied = false;
        for (const m of cls.methods.values()) {
          if (m.name === setterName && !m.isStatic) {
            const p = parseMethodDescriptor(m.descriptor);
            if (p.params.length === 1) {
              const gSig = m.signature ? parseMethodGenericSignature(m.signature) : null;
              const converted = await jsJsonToJvm(vm, raw, p.params[0], gSig?.params?.[0] || null);
              await vm.invoke(internalName, setterName, m.descriptor, inst, [converted], false);
              applied = true;
              break;
            }
          }
        }
        if (!applied && cls.fields.has(k)) {
          const f = cls.fields.get(k);
          const gType = f.signature ? parseGenericType(f.signature, 0) : null;
          inst.fields[k] = await jsJsonToJvm(vm, raw, f.descriptor, gType);
        }
      }
      return inst;
    }

    // Parameterized constructor using MethodParameters names
    for (const m of cls.methods.values()) {
      if (m.name === '<init>') {
        const p = parseMethodDescriptor(m.descriptor);
        const gSig = m.signature ? parseMethodGenericSignature(m.signature) : null;
        const args = [];
        for (let i = 0; i < p.params.length; i++) {
          const pName = m.parameters?.[i]?.name || `arg${i}`;
          args.push(await jsJsonToJvm(vm, src[pName], p.params[i], gSig?.params?.[i] || null));
        }
        return await vm.newInstance(internalName, m.descriptor, args);
      }
    }
  }

  return await untypedJsonToJvm(vm, jsonVal);
}

async function untypedJsonToJvm(vm, val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') return vm.newString(val);
  if (typeof val === 'boolean') return vm.boxPrimitive('Z', val);
  if (typeof val === 'number') return Number.isInteger(val) ? vm.boxPrimitive('I', val) : vm.boxPrimitive('D', val);
  if (Array.isArray(val)) {
    const items = [];
    for (const el of val) items.push(await untypedJsonToJvm(vm, el));
    return vm.newObject('java/util/ArrayList', { items });
  }
  if (typeof val === 'object') {
    const entries = new Map();
    for (const [k, v] of Object.entries(val)) {
      entries.set(`S:${k}`, { key: vm.newString(k), value: await untypedJsonToJvm(vm, v) });
    }
    return vm.newObject('java/util/LinkedHashMap', { entries });
  }
  return vm.newString(String(val));
}
