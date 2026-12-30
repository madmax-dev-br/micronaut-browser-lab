// JDK java.lang.* host classes for Micronaut Browser Lab JVM.

import { ACC } from '../classfile.js';
import { toInt32, toInt64, toFloat32, formatJavaStack } from '../runtime-types.js';

function strHash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  }
  return h;
}

function javaFormat(fmt, args) {
  let idx = 0;
  return fmt.replace(/%(\d+\$)?([-+# 0,(]*)(\d+)?(\.\d+)?([a-zA-Z%])/g, (match, pos, flags, width, prec, conv) => {
    if (conv === '%') return '%';
    if (conv === 'n') return '\n';
    const argIndex = pos ? parseInt(pos, 10) - 1 : idx++;
    const raw = args[argIndex];
    let s;
    switch (conv) {
      case 'd': s = raw == null ? 'null' : String(typeof raw === 'bigint' ? raw : Math.trunc(Number(raw))); break;
      case 'x': s = raw == null ? 'null' : (Number(raw) >>> 0).toString(16); break;
      case 'X': s = raw == null ? 'null' : (Number(raw) >>> 0).toString(16).toUpperCase(); break;
      case 'f': {
        const p = prec ? parseInt(prec.slice(1), 10) : 6;
        s = raw == null ? 'null' : Number(raw).toFixed(p);
        break;
      }
      case 'b': case 'B': s = raw ? 'true' : 'false'; if (conv === 'B') s = s.toUpperCase(); break;
      case 'c': s = typeof raw === 'number' ? String.fromCharCode(raw) : String(raw ?? ''); break;
      case 's': case 'S':
      default:
        s = raw == null ? 'null' : String(raw);
        if (conv === 'S') s = s.toUpperCase();
        break;
    }
    if (width) {
      const w = parseInt(width, 10);
      if (s.length < w) {
        const pad = flags.includes('0') ? '0' : ' ';
        s = flags.includes('-') ? s.padEnd(w, ' ') : s.padStart(w, pad);
      }
    }
    return s;
  });
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

export function registerLangClasses(vm) {
  // java.lang.Object
  vm.defineHostClass({
    name: 'java/lang/Object',
    superClass: null,
    methods: {
      '<init>()V': () => {},
      'getClass()Ljava/lang/Class;': (vm, self) => vm.getClassObject(self.className),
      'hashCode()I': (vm, self) => self.id | 0,
      'equals(Ljava/lang/Object;)Z': (vm, self, [other]) => (self === other ? 1 : 0),
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(`${self.className.replace(/\//g, '.')}@${(self.id >>> 0).toString(16)}`),
      'clone()Ljava/lang/Object;': (vm, self) => {
        if (self.kind === 'array') {
          const copy = vm.newArray(self.elementType, self.data.length);
          if (Array.isArray(self.data)) copy.data = self.data.slice();
          else copy.data.set(self.data);
          return copy;
        }
        const clone = vm.newObject(self.className, self.nativeData);
        Object.assign(clone.fields, self.fields);
        return clone;
      },
      'notify()V': () => {},
      'notifyAll()V': () => {},
      'wait()V': () => {},
      'wait(J)V': () => {},
    },
  });

  const systemClassLoader = vm.newObject('java/lang/ClassLoader', { name: 'app' });

  const makeJarResourceUrl = (vm, rawPath) => {
    const p = String(rawPath || '').replace(/^\/+/, '');
    if (!p || !vm.jar?.has(p)) return null;
    const jarName = vm.jar.fileName || 'app.jar';
    const href = `jar:file:///${jarName}!/${p}`;
    return vm.newObject('java/net/URL', {
      href,
      protocol: 'jar',
      host: '',
      port: -1,
      path: `file:///${jarName}!/${p}`,
      jarEntry: p,
    });
  };

  const makeJarResourcesEnum = (vm, rawPath) => {
    const url = makeJarResourceUrl(vm, rawPath);
    return vm.newObject('java/util/Enumeration', { items: url ? [url] : [], index: 0 });
  };

  const classObjToDesc = (clsObj) => {
    const n = clsObj?.nativeData || 'java/lang/Object';
    if (n.length === 1 || n.startsWith('[')) return n;
    return `L${n};`;
  };

  const lookupConstructor = (vm, className, paramTypesArr) => {
    const paramObjs = paramTypesArr?.data || [];
    const paramDescs = paramObjs.map(classObjToDesc);
    const ctorDesc = `(${paramDescs.join('')})V`;
    const cls = vm.loadClassSync(className);
    const hasCtor = cls && (
      cls.methods.has(`<init>${ctorDesc}`)
      || (cls.isHost && cls.methods.has('<init>'))
    );
    if (!hasCtor) {
      throw vm.createJavaThrown(
        'java/lang/NoSuchMethodException',
        `${className.replace(/\//g, '.')}.<init>${ctorDesc}`
      );
    }
    return vm.newObject('java/lang/reflect/Constructor', {
      className,
      descriptor: ctorDesc,
      paramDescs,
    });
  };

  // java.lang.reflect.Constructor (supports reflective no-arg / parameterized instantiation)
  vm.defineHostClass({
    name: 'java/lang/reflect/Constructor',
    methods: {
      'setAccessible(Z)V': () => {},
      'trySetAccessible()Z': () => 1,
      'getDeclaringClass()Ljava/lang/Class;': (vm, self) => vm.getClassObject(self.nativeData.className),
      'getName()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.className.replace(/\//g, '.')),
      'getParameterCount()I': (vm, self) => self.nativeData.paramDescs.length | 0,
      'newInstance([Ljava/lang/Object;)Ljava/lang/Object;': async (vm, self, [argsArr]) => {
        const rawArgs = argsArr?.data || [];
        const paramDescs = self.nativeData.paramDescs || [];
        if (rawArgs.length !== paramDescs.length) {
          throw vm.createJavaThrown('java/lang/IllegalArgumentException', `Wrong number of arguments: expected ${paramDescs.length}, got ${rawArgs.length}`);
        }
        const coerced = paramDescs.map((desc, i) => (
          desc.length === 1 ? vm.unboxPrimitive(rawArgs[i], desc) : rawArgs[i]
        ));
        return await vm.newInstance(self.nativeData.className, self.nativeData.descriptor, coerced);
      },
    },
  });

  // java.lang.Class
  vm.defineHostClass({
    name: 'java/lang/Class',
    methods: {
      'getName()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.replace(/\//g, '.')),
      'getTypeName()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.replace(/\//g, '.')),
      'getCanonicalName()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.replace(/\//g, '.').replace(/\$/g, '.')),
      'getSimpleName()Ljava/lang/String;': (vm, self) => {
        const n = self.nativeData;
        const last = n.split('/').pop();
        return vm.newString(last.includes('$') ? last.split('$').pop() : last);
      },
      'getPackageName()Ljava/lang/String;': (vm, self) => {
        const idx = self.nativeData.lastIndexOf('/');
        return vm.newString(idx > 0 ? self.nativeData.slice(0, idx).replace(/\//g, '.') : '');
      },
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(`class ${self.nativeData.replace(/\//g, '.')}`),
      'equals(Ljava/lang/Object;)Z': (vm, self, [o]) => (o && o.className === 'java/lang/Class' && o.nativeData === self.nativeData ? 1 : 0),
      'hashCode()I': (vm, self) => strHash(self.nativeData),
      'isInstance(Ljava/lang/Object;)Z': (vm, self, [o]) => (vm.isInstanceOf(o, self.nativeData) ? 1 : 0),
      'isAssignableFrom(Ljava/lang/Class;)Z': (vm, self, [other]) => (other && vm.isAssignableFrom(other.nativeData, self.nativeData) ? 1 : 0),
      'isInterface()Z': (vm, self) => {
        const c = vm.loadClassSync(self.nativeData);
        return c && (c.accessFlags & ACC.INTERFACE) ? 1 : 0;
      },
      'isEnum()Z': (vm, self) => {
        const c = vm.loadClassSync(self.nativeData);
        return c && (c.accessFlags & ACC.ENUM) ? 1 : 0;
      },
      'isRecord()Z': (vm, self) => {
        const c = vm.loadClassSync(self.nativeData);
        return c && c.recordComponents ? 1 : 0;
      },
      'isArray()Z': (vm, self) => (self.nativeData.startsWith('[') ? 1 : 0),
      'isPrimitive()Z': (vm, self) => (self.nativeData.length === 1 ? 1 : 0),
      'getSuperclass()Ljava/lang/Class;': (vm, self) => {
        const c = vm.loadClassSync(self.nativeData);
        return c && c.superClass ? vm.getClassObject(c.superClass) : null;
      },
      'getClassLoader()Ljava/lang/ClassLoader;': () => systemClassLoader,
      'getResource(Ljava/lang/String;)Ljava/net/URL;': (vm, self, [pathObj]) => {
        let p = vm.readString(pathObj) || '';
        if (p.startsWith('/')) p = p.slice(1);
        else {
          const pkg = self.nativeData.includes('/') ? self.nativeData.slice(0, self.nativeData.lastIndexOf('/') + 1) : '';
          p = pkg + p;
        }
        return makeJarResourceUrl(vm, p);
      },
      'getResourceAsStream(Ljava/lang/String;)Ljava/io/InputStream;': (vm, self, [pathObj]) => {
        let p = vm.readString(pathObj) || '';
        if (p.startsWith('/')) p = p.slice(1);
        else {
          const pkg = self.nativeData.includes('/') ? self.nativeData.slice(0, self.nativeData.lastIndexOf('/') + 1) : '';
          p = pkg + p;
        }
        const bytes = vm.jar?.readBytes(p);
        if (!bytes) return null;
        return vm.newObject('java/io/ByteArrayInputStream', { buf: bytes, pos: 0 });
      },
      'forName(Ljava/lang/String;)Ljava/lang/Class;': async (vm, _self, [nameObj]) => {
        const name = vm.readString(nameObj);
        const internal = name.replace(/\./g, '/');
        if (!vm.hasClass(internal)) {
          throw vm.createJavaThrown('java/lang/ClassNotFoundException', name);
        }
        await vm.ensureInitialized(internal);
        return vm.getClassObject(internal);
      },
      'forName(Ljava/lang/String;ZLjava/lang/ClassLoader;)Ljava/lang/Class;': async (vm, _self, [nameObj, initialize]) => {
        const name = vm.readString(nameObj);
        const internal = name.replace(/\./g, '/');
        if (!vm.hasClass(internal)) {
          throw vm.createJavaThrown('java/lang/ClassNotFoundException', name);
        }
        if (initialize) await vm.ensureInitialized(internal);
        else vm.loadClassSync(internal);
        return vm.getClassObject(internal);
      },
      'getDeclaredConstructor([Ljava/lang/Class;)Ljava/lang/reflect/Constructor;': (vm, self, [paramTypesArr]) => {
        return lookupConstructor(vm, self.nativeData, paramTypesArr);
      },
      'getConstructor([Ljava/lang/Class;)Ljava/lang/reflect/Constructor;': (vm, self, [paramTypesArr]) => {
        return lookupConstructor(vm, self.nativeData, paramTypesArr);
      },
      'newInstance()Ljava/lang/Object;': async (vm, self) => {
        return await vm.newInstance(self.nativeData, '()V', []);
      },
      'cast(Ljava/lang/Object;)Ljava/lang/Object;': (vm, self, [obj]) => {
        if (obj !== null && obj !== undefined && !vm.isInstanceOf(obj, self.nativeData)) {
          throw vm.createJavaThrown(
            'java/lang/ClassCastException',
            `Cannot cast ${obj.className.replace(/\//g, '.')} to ${self.nativeData.replace(/\//g, '.')}`
          );
        }
        return obj;
      },
      'desiredAssertionStatus()Z': () => 0,
    },
  });

  vm.defineHostClass({
    name: 'java/lang/ClassLoader',
    methods: {
      '<init>()V': () => {},
      'getResource(Ljava/lang/String;)Ljava/net/URL;': (vm, _self, [pathObj]) => {
        return makeJarResourceUrl(vm, vm.readString(pathObj));
      },
      'getResources(Ljava/lang/String;)Ljava/util/Enumeration;': (vm, _self, [pathObj]) => {
        return makeJarResourcesEnum(vm, vm.readString(pathObj));
      },
      'getResourceAsStream(Ljava/lang/String;)Ljava/io/InputStream;': (vm, _self, [pathObj]) => {
        const p = (vm.readString(pathObj) || '').replace(/^\/+/, '');
        const bytes = vm.jar?.readBytes(p);
        if (!bytes) return null;
        return vm.newObject('java/io/ByteArrayInputStream', { buf: bytes, pos: 0 });
      },
      'getSystemResource(Ljava/lang/String;)Ljava/net/URL;': (vm, _self, [pathObj]) => {
        return makeJarResourceUrl(vm, vm.readString(pathObj));
      },
      'getSystemResources(Ljava/lang/String;)Ljava/util/Enumeration;': (vm, _self, [pathObj]) => {
        return makeJarResourcesEnum(vm, vm.readString(pathObj));
      },
      'getSystemResourceAsStream(Ljava/lang/String;)Ljava/io/InputStream;': (vm, _self, [pathObj]) => {
        const p = (vm.readString(pathObj) || '').replace(/^\/+/, '');
        const bytes = vm.jar?.readBytes(p);
        if (!bytes) return null;
        return vm.newObject('java/io/ByteArrayInputStream', { buf: bytes, pos: 0 });
      },
      'loadClass(Ljava/lang/String;)Ljava/lang/Class;': async (vm, _self, [nameObj]) => {
        const name = vm.readString(nameObj);
        const internal = name.replace(/\./g, '/');
        if (!vm.hasClass(internal)) {
          throw vm.createJavaThrown('java/lang/ClassNotFoundException', name);
        }
        vm.loadClassSync(internal);
        return vm.getClassObject(internal);
      },
      'loadClass(Ljava/lang/String;Z)Ljava/lang/Class;': async (vm, _self, [nameObj]) => {
        const name = vm.readString(nameObj);
        const internal = name.replace(/\./g, '/');
        if (!vm.hasClass(internal)) {
          throw vm.createJavaThrown('java/lang/ClassNotFoundException', name);
        }
        vm.loadClassSync(internal);
        return vm.getClassObject(internal);
      },
      'getParent()Ljava/lang/ClassLoader;': () => null,
      'getSystemClassLoader()Ljava/lang/ClassLoader;': () => systemClassLoader,
    },
  });

  // java.lang.CharSequence
  vm.defineHostClass({
    name: 'java/lang/CharSequence',
    accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
    methods: {
      'isEmpty()Z': async (vm, self) => {
        const len = await vm.invoke(self.className, 'length', '()I', self, [], false);
        return len === 0 ? 1 : 0;
      },
    },
  });

  // java.lang.Comparable
  vm.defineHostClass({
    name: 'java/lang/Comparable',
    accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
  });

  // java.lang.Cloneable, AutoCloseable, Runnable
  vm.defineHostClass({ name: 'java/lang/Cloneable', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT });
  vm.defineHostClass({ name: 'java/lang/AutoCloseable', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT });
  vm.defineHostClass({ name: 'java/lang/Runnable', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT });
  vm.defineHostClass({ name: 'java/lang/Appendable', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT });

  // java.lang.String
  vm.defineHostClass({
    name: 'java/lang/String',
    interfaces: ['java/io/Serializable', 'java/lang/Comparable', 'java/lang/CharSequence'],
    methods: {
      '<init>()V': (vm, self) => { self.nativeData = ''; },
      '<init>(Ljava/lang/String;)V': (vm, self, [s]) => { self.nativeData = vm.readString(s) ?? ''; },
      '<init>([C)V': (vm, self, [arr]) => { self.nativeData = String.fromCharCode(...arr.data); },
      '<init>([CII)V': (vm, self, [arr, off, len]) => { self.nativeData = String.fromCharCode(...arr.data.subarray(off, off + len)); },
      '<init>([B)V': (vm, self, [arr]) => { self.nativeData = textDecoder.decode(new Uint8Array(arr.data.buffer, arr.data.byteOffset, arr.data.byteLength)); },
      '<init>([BLjava/nio/charset/Charset;)V': (vm, self, [arr]) => { self.nativeData = textDecoder.decode(new Uint8Array(arr.data.buffer, arr.data.byteOffset, arr.data.byteLength)); },
      '<init>([BLjava/lang/String;)V': (vm, self, [arr]) => { self.nativeData = textDecoder.decode(new Uint8Array(arr.data.buffer, arr.data.byteOffset, arr.data.byteLength)); },
      '<init>([BII)V': (vm, self, [arr, off, len]) => { self.nativeData = textDecoder.decode(new Uint8Array(arr.data.buffer, arr.data.byteOffset + off, len)); },
      '<init>(Ljava/lang/StringBuilder;)V': (vm, self, [sb]) => { self.nativeData = sb?.nativeData?.buf ?? ''; },
      'length()I': (vm, self) => self.nativeData.length,
      'isEmpty()Z': (vm, self) => (self.nativeData.length === 0 ? 1 : 0),
      'isBlank()Z': (vm, self) => (self.nativeData.trim().length === 0 ? 1 : 0),
      'charAt(I)C': (vm, self, [i]) => {
        if (i < 0 || i >= self.nativeData.length) throw vm.createJavaThrown('java/lang/StringIndexOutOfBoundsException', `Index ${i}`);
        return self.nativeData.charCodeAt(i);
      },
      'codePointAt(I)I': (vm, self, [i]) => self.nativeData.codePointAt(i) ?? 0,
      'substring(I)Ljava/lang/String;': (vm, self, [begin]) => vm.newString(self.nativeData.slice(begin)),
      'substring(II)Ljava/lang/String;': (vm, self, [begin, end]) => vm.newString(self.nativeData.slice(begin, end)),
      'subSequence(II)Ljava/lang/CharSequence;': (vm, self, [b, e]) => vm.newString(self.nativeData.slice(b, e)),
      'trim()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.trim()),
      'strip()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.trim()),
      'stripLeading()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.trimStart()),
      'stripTrailing()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.trimEnd()),
      'toLowerCase()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.toLowerCase()),
      'toLowerCase(Ljava/util/Locale;)Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.toLowerCase()),
      'toUpperCase()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.toUpperCase()),
      'toUpperCase(Ljava/util/Locale;)Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.toUpperCase()),
      'equals(Ljava/lang/Object;)Z': (vm, self, [other]) => (other && other.className === 'java/lang/String' && self.nativeData === other.nativeData ? 1 : 0),
      'equalsIgnoreCase(Ljava/lang/String;)Z': (vm, self, [other]) => (other && self.nativeData.toLowerCase() === vm.readString(other).toLowerCase() ? 1 : 0),
      'compareTo(Ljava/lang/String;)I': (vm, self, [other]) => {
        const a = self.nativeData, b = vm.readString(other);
        return a < b ? -1 : a > b ? 1 : 0;
      },
      'compareTo(Ljava/lang/Object;)I': (vm, self, [other]) => {
        const a = self.nativeData, b = vm.readString(other);
        return a < b ? -1 : a > b ? 1 : 0;
      },
      'compareToIgnoreCase(Ljava/lang/String;)I': (vm, self, [other]) => {
        const a = self.nativeData.toLowerCase(), b = vm.readString(other).toLowerCase();
        return a < b ? -1 : a > b ? 1 : 0;
      },
      'hashCode()I': (vm, self) => strHash(self.nativeData),
      'contains(Ljava/lang/CharSequence;)Z': async (vm, self, [cs]) => {
        const needle = await vm.toJavaString(cs);
        return self.nativeData.includes(needle) ? 1 : 0;
      },
      'startsWith(Ljava/lang/String;)Z': (vm, self, [p]) => (self.nativeData.startsWith(vm.readString(p)) ? 1 : 0),
      'startsWith(Ljava/lang/String;I)Z': (vm, self, [p, off]) => (self.nativeData.startsWith(vm.readString(p), off) ? 1 : 0),
      'endsWith(Ljava/lang/String;)Z': (vm, self, [s]) => (self.nativeData.endsWith(vm.readString(s)) ? 1 : 0),
      'indexOf(I)I': (vm, self, [ch]) => self.nativeData.indexOf(String.fromCharCode(ch)),
      'indexOf(II)I': (vm, self, [ch, from]) => self.nativeData.indexOf(String.fromCharCode(ch), from),
      'indexOf(Ljava/lang/String;)I': (vm, self, [s]) => self.nativeData.indexOf(vm.readString(s)),
      'indexOf(Ljava/lang/String;I)I': (vm, self, [s, from]) => self.nativeData.indexOf(vm.readString(s), from),
      'lastIndexOf(I)I': (vm, self, [ch]) => self.nativeData.lastIndexOf(String.fromCharCode(ch)),
      'lastIndexOf(II)I': (vm, self, [ch, from]) => self.nativeData.lastIndexOf(String.fromCharCode(ch), from),
      'lastIndexOf(Ljava/lang/String;)I': (vm, self, [s]) => self.nativeData.lastIndexOf(vm.readString(s)),
      'lastIndexOf(Ljava/lang/String;I)I': (vm, self, [s, from]) => self.nativeData.lastIndexOf(vm.readString(s), from),
      'concat(Ljava/lang/String;)Ljava/lang/String;': (vm, self, [s]) => vm.newString(self.nativeData + vm.readString(s)),
      'repeat(I)Ljava/lang/String;': (vm, self, [n]) => vm.newString(self.nativeData.repeat(n)),
      'replace(CC)Ljava/lang/String;': (vm, self, [a, b]) => vm.newString(self.nativeData.split(String.fromCharCode(a)).join(String.fromCharCode(b))),
      'replace(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Ljava/lang/String;': async (vm, self, [a, b]) => {
        return vm.newString(self.nativeData.split(await vm.toJavaString(a)).join(await vm.toJavaString(b)));
      },
      'replaceAll(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;': (vm, self, [re, rep]) => {
        return vm.newString(self.nativeData.replace(new RegExp(vm.readString(re), 'g'), vm.readString(rep)));
      },
      'replaceFirst(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;': (vm, self, [re, rep]) => {
        return vm.newString(self.nativeData.replace(new RegExp(vm.readString(re)), vm.readString(rep)));
      },
      'matches(Ljava/lang/String;)Z': (vm, self, [re]) => (new RegExp(`^(?:${vm.readString(re)})$`).test(self.nativeData) ? 1 : 0),
      'split(Ljava/lang/String;)[Ljava/lang/String;': (vm, self, [re]) => {
        let parts = self.nativeData.split(new RegExp(vm.readString(re)));
        while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
        const arr = vm.newArray('Ljava/lang/String;', parts.length);
        for (let i = 0; i < parts.length; i++) arr.data[i] = vm.newString(parts[i]);
        return arr;
      },
      'split(Ljava/lang/String;I)[Ljava/lang/String;': (vm, self, [re, limit]) => {
        const regex = new RegExp(vm.readString(re), 'g');
        let parts;
        if (limit > 0) {
          parts = [];
          let last = 0;
          let m;
          while (parts.length < limit - 1 && (m = regex.exec(self.nativeData)) !== null) {
            parts.push(self.nativeData.slice(last, m.index));
            last = m.index + m[0].length;
            if (m[0].length === 0) regex.lastIndex++;
          }
          parts.push(self.nativeData.slice(last));
        } else {
          parts = self.nativeData.split(new RegExp(vm.readString(re)));
          if (limit === 0) while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
        }
        const arr = vm.newArray('Ljava/lang/String;', parts.length);
        for (let i = 0; i < parts.length; i++) arr.data[i] = vm.newString(parts[i]);
        return arr;
      },
      'toCharArray()[C': (vm, self) => {
        const s = self.nativeData;
        const arr = vm.newArray('C', s.length);
        for (let i = 0; i < s.length; i++) arr.data[i] = s.charCodeAt(i);
        return arr;
      },
      'getBytes()[B': (vm, self) => {
        const enc = textEncoder.encode(self.nativeData);
        const arr = vm.newArray('B', enc.length);
        arr.data.set(new Int8Array(enc.buffer, enc.byteOffset, enc.byteLength));
        return arr;
      },
      'getBytes(Ljava/nio/charset/Charset;)[B': (vm, self) => {
        const enc = textEncoder.encode(self.nativeData);
        const arr = vm.newArray('B', enc.length);
        arr.data.set(new Int8Array(enc.buffer, enc.byteOffset, enc.byteLength));
        return arr;
      },
      'getBytes(Ljava/lang/String;)[B': (vm, self) => {
        const enc = textEncoder.encode(self.nativeData);
        const arr = vm.newArray('B', enc.length);
        arr.data.set(new Int8Array(enc.buffer, enc.byteOffset, enc.byteLength));
        return arr;
      },
      'intern()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData),
      'toString()Ljava/lang/String;': (vm, self) => self,
      'valueOf(Ljava/lang/Object;)Ljava/lang/String;': async (vm, _s, [o]) => vm.newString(await vm.toJavaString(o)),
      'valueOf(Z)Ljava/lang/String;': (vm, _s, [v]) => vm.newString(v ? 'true' : 'false'),
      'valueOf(C)Ljava/lang/String;': (vm, _s, [v]) => vm.newString(String.fromCharCode(v)),
      'valueOf(I)Ljava/lang/String;': (vm, _s, [v]) => vm.newString(String(v)),
      'valueOf(J)Ljava/lang/String;': (vm, _s, [v]) => vm.newString(String(v)),
      'valueOf(F)Ljava/lang/String;': (vm, _s, [v]) => vm.newString(String(v)),
      'valueOf(D)Ljava/lang/String;': (vm, _s, [v]) => vm.newString(String(v)),
      'valueOf([C)Ljava/lang/String;': (vm, _s, [arr]) => vm.newString(String.fromCharCode(...arr.data)),
      'format(Ljava/lang/String;[Ljava/lang/Object;)Ljava/lang/String;': async (vm, _s, [fmtObj, arr]) => {
        const jsArgs = [];
        for (const el of arr.data) {
          if (el == null) jsArgs.push(null);
          else if (typeof el === 'object' && el.kind === 'object' && ['java/lang/Integer', 'java/lang/Long', 'java/lang/Double', 'java/lang/Float', 'java/lang/Short', 'java/lang/Byte', 'java/lang/Boolean'].includes(el.className)) {
            jsArgs.push(el.nativeData);
          } else {
            jsArgs.push(await vm.toJavaString(el));
          }
        }
        return vm.newString(javaFormat(vm.readString(fmtObj), jsArgs));
      },
      'formatted([Ljava/lang/Object;)Ljava/lang/String;': async (vm, self, [arr]) => {
        const jsArgs = [];
        for (const el of arr.data) jsArgs.push(el == null ? null : (typeof el.nativeData === 'number' || typeof el.nativeData === 'bigint' || typeof el.nativeData === 'boolean' ? el.nativeData : await vm.toJavaString(el)));
        return vm.newString(javaFormat(self.nativeData, jsArgs));
      },
      'join(Ljava/lang/CharSequence;[Ljava/lang/CharSequence;)Ljava/lang/String;': async (vm, _s, [delim, arr]) => {
        const d = await vm.toJavaString(delim);
        const parts = [];
        for (const el of arr.data) parts.push(await vm.toJavaString(el));
        return vm.newString(parts.join(d));
      },
      'join(Ljava/lang/CharSequence;Ljava/lang/Iterable;)Ljava/lang/String;': async (vm, _s, [delim, it]) => {
        const d = await vm.toJavaString(delim);
        const parts = [];
        const iter = await vm.invoke(it.className, 'iterator', '()Ljava/util/Iterator;', it, [], false);
        while (await vm.invoke(iter.className, 'hasNext', '()Z', iter, [], false)) {
          parts.push(await vm.toJavaString(await vm.invoke(iter.className, 'next', '()Ljava/lang/Object;', iter, [], false)));
        }
        return vm.newString(parts.join(d));
      },
    },
  });

  // StringBuilder & StringBuffer
  for (const sbName of ['java/lang/StringBuilder', 'java/lang/StringBuffer']) {
    vm.defineHostClass({
      name: sbName,
      interfaces: ['java/lang/CharSequence', 'java/lang/Appendable'],
      methods: {
        '<init>()V': (vm, self) => { self.nativeData = { buf: '' }; },
        '<init>(I)V': (vm, self) => { self.nativeData = { buf: '' }; },
        '<init>(Ljava/lang/String;)V': (vm, self, [s]) => { self.nativeData = { buf: vm.readString(s) ?? 'null' }; },
        '<init>(Ljava/lang/CharSequence;)V': async (vm, self, [cs]) => { self.nativeData = { buf: await vm.toJavaString(cs) }; },
        [`append(Ljava/lang/String;)L${sbName};`]: (vm, self, [s]) => { self.nativeData.buf += (s == null ? 'null' : vm.readString(s)); return self; },
        [`append(Ljava/lang/Object;)L${sbName};`]: async (vm, self, [o]) => { self.nativeData.buf += await vm.toJavaString(o); return self; },
        [`append(Ljava/lang/CharSequence;)L${sbName};`]: async (vm, self, [cs]) => { self.nativeData.buf += await vm.toJavaString(cs); return self; },
        [`append(Z)L${sbName};`]: (vm, self, [v]) => { self.nativeData.buf += v ? 'true' : 'false'; return self; },
        [`append(C)L${sbName};`]: (vm, self, [v]) => { self.nativeData.buf += String.fromCharCode(v); return self; },
        [`append(I)L${sbName};`]: (vm, self, [v]) => { self.nativeData.buf += String(v); return self; },
        [`append(J)L${sbName};`]: (vm, self, [v]) => { self.nativeData.buf += String(v); return self; },
        [`append(F)L${sbName};`]: (vm, self, [v]) => { self.nativeData.buf += String(v); return self; },
        [`append(D)L${sbName};`]: (vm, self, [v]) => { self.nativeData.buf += String(v); return self; },
        [`append([C)L${sbName};`]: (vm, self, [arr]) => { self.nativeData.buf += String.fromCharCode(...arr.data); return self; },
        'length()I': (vm, self) => self.nativeData.buf.length,
        'isEmpty()Z': (vm, self) => (self.nativeData.buf.length === 0 ? 1 : 0),
        'charAt(I)C': (vm, self, [i]) => self.nativeData.buf.charCodeAt(i),
        'setLength(I)V': (vm, self, [n]) => { self.nativeData.buf = self.nativeData.buf.slice(0, n); },
        [`delete(II)L${sbName};`]: (vm, self, [a, b]) => { self.nativeData.buf = self.nativeData.buf.slice(0, a) + self.nativeData.buf.slice(b); return self; },
        [`deleteCharAt(I)L${sbName};`]: (vm, self, [i]) => { self.nativeData.buf = self.nativeData.buf.slice(0, i) + self.nativeData.buf.slice(i + 1); return self; },
        [`reverse()L${sbName};`]: (vm, self) => { self.nativeData.buf = [...self.nativeData.buf].reverse().join(''); return self; },
        'substring(I)Ljava/lang/String;': (vm, self, [a]) => vm.newString(self.nativeData.buf.slice(a)),
        'substring(II)Ljava/lang/String;': (vm, self, [a, b]) => vm.newString(self.nativeData.buf.slice(a, b)),
        'toString()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.buf),
      },
    });
  }

  // Number & Primitive Wrappers
  vm.defineHostClass({
    name: 'java/lang/Number',
    interfaces: ['java/io/Serializable'],
    methods: {
      '<init>()V': () => {},
      'intValue()I': (vm, self) => toInt32(Number(self.nativeData)),
      'longValue()J': (vm, self) => toInt64(self.nativeData),
      'floatValue()F': (vm, self) => toFloat32(Number(self.nativeData)),
      'doubleValue()D': (vm, self) => Number(self.nativeData),
      'byteValue()B': (vm, self) => (toInt32(Number(self.nativeData)) << 24) >> 24,
      'shortValue()S': (vm, self) => (toInt32(Number(self.nativeData)) << 16) >> 16,
    },
  });

  const trueObj = vm.newObject('java/lang/Boolean', true);
  const falseObj = vm.newObject('java/lang/Boolean', false);
  vm.defineHostClass({
    name: 'java/lang/Boolean',
    interfaces: ['java/io/Serializable', 'java/lang/Comparable'],
    staticFields: { TRUE: trueObj, FALSE: falseObj, TYPE: vm.getClassObject('Z') },
    methods: {
      '<init>(Z)V': (vm, self, [v]) => { self.nativeData = Boolean(v); },
      '<init>(Ljava/lang/String;)V': (vm, self, [s]) => { self.nativeData = (vm.readString(s) || '').toLowerCase() === 'true'; },
      'valueOf(Z)Ljava/lang/Boolean;': (vm, _s, [v]) => (v ? trueObj : falseObj),
      'valueOf(Ljava/lang/String;)Ljava/lang/Boolean;': (vm, _s, [s]) => ((vm.readString(s) || '').toLowerCase() === 'true' ? trueObj : falseObj),
      'parseBoolean(Ljava/lang/String;)Z': (vm, _s, [s]) => ((vm.readString(s) || '').toLowerCase() === 'true' ? 1 : 0),
      'booleanValue()Z': (vm, self) => (self.nativeData ? 1 : 0),
      'equals(Ljava/lang/Object;)Z': (vm, self, [o]) => (o && o.className === 'java/lang/Boolean' && o.nativeData === self.nativeData ? 1 : 0),
      'hashCode()I': (vm, self) => (self.nativeData ? 1231 : 1237),
      'compareTo(Ljava/lang/Boolean;)I': (vm, self, [o]) => (self.nativeData === o.nativeData ? 0 : self.nativeData ? 1 : -1),
      'compareTo(Ljava/lang/Object;)I': (vm, self, [o]) => (self.nativeData === o.nativeData ? 0 : self.nativeData ? 1 : -1),
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData ? 'true' : 'false'),
      'toString(Z)Ljava/lang/String;': (vm, _s, [v]) => vm.newString(v ? 'true' : 'false'),
    },
  });

  vm.defineHostClass({
    name: 'java/lang/Integer',
    superClass: 'java/lang/Number',
    interfaces: ['java/lang/Comparable'],
    staticFields: { MIN_VALUE: -2147483648, MAX_VALUE: 2147483647, SIZE: 32, BYTES: 4, TYPE: vm.getClassObject('I') },
    methods: {
      '<init>(I)V': (vm, self, [v]) => { self.nativeData = toInt32(v); },
      'valueOf(I)Ljava/lang/Integer;': (vm, _s, [v]) => vm.boxPrimitive('I', v),
      'valueOf(Ljava/lang/String;)Ljava/lang/Integer;': (vm, _s, [s]) => vm.boxPrimitive('I', parseIntStrict(vm, s, 10)),
      'parseInt(Ljava/lang/String;)I': (vm, _s, [s]) => parseIntStrict(vm, s, 10),
      'parseInt(Ljava/lang/String;I)I': (vm, _s, [s, r]) => parseIntStrict(vm, s, r),
      'intValue()I': (vm, self) => self.nativeData | 0,
      'compare(II)I': (vm, _s, [a, b]) => (a < b ? -1 : a > b ? 1 : 0),
      'compareTo(Ljava/lang/Integer;)I': (vm, self, [o]) => (self.nativeData < o.nativeData ? -1 : self.nativeData > o.nativeData ? 1 : 0),
      'compareTo(Ljava/lang/Object;)I': (vm, self, [o]) => (self.nativeData < o.nativeData ? -1 : self.nativeData > o.nativeData ? 1 : 0),
      'equals(Ljava/lang/Object;)Z': (vm, self, [o]) => (o && o.className === 'java/lang/Integer' && o.nativeData === self.nativeData ? 1 : 0),
      'hashCode()I': (vm, self) => self.nativeData | 0,
      'hashCode(I)I': (vm, _s, [v]) => v | 0,
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(String(self.nativeData)),
      'toString(I)Ljava/lang/String;': (vm, _s, [v]) => vm.newString(String(v)),
      'toHexString(I)Ljava/lang/String;': (vm, _s, [v]) => vm.newString((v >>> 0).toString(16)),
      'max(II)I': (vm, _s, [a, b]) => Math.max(a, b) | 0,
      'min(II)I': (vm, _s, [a, b]) => Math.min(a, b) | 0,
      'sum(II)I': (vm, _s, [a, b]) => (a + b) | 0,
    },
  });

  vm.defineHostClass({
    name: 'java/lang/Long',
    superClass: 'java/lang/Number',
    interfaces: ['java/lang/Comparable'],
    staticFields: { MIN_VALUE: -9223372036854775808n, MAX_VALUE: 9223372036854775807n, SIZE: 64, BYTES: 8, TYPE: vm.getClassObject('J') },
    methods: {
      '<init>(J)V': (vm, self, [v]) => { self.nativeData = toInt64(v); },
      'valueOf(J)Ljava/lang/Long;': (vm, _s, [v]) => vm.boxPrimitive('J', v),
      'valueOf(Ljava/lang/String;)Ljava/lang/Long;': (vm, _s, [s]) => vm.boxPrimitive('J', parseLongStrict(vm, s)),
      'parseLong(Ljava/lang/String;)J': (vm, _s, [s]) => parseLongStrict(vm, s),
      'longValue()J': (vm, self) => toInt64(self.nativeData),
      'compare(JJ)I': (vm, _s, [a, b]) => (a < b ? -1 : a > b ? 1 : 0),
      'compareTo(Ljava/lang/Long;)I': (vm, self, [o]) => (self.nativeData < o.nativeData ? -1 : self.nativeData > o.nativeData ? 1 : 0),
      'compareTo(Ljava/lang/Object;)I': (vm, self, [o]) => (self.nativeData < o.nativeData ? -1 : self.nativeData > o.nativeData ? 1 : 0),
      'equals(Ljava/lang/Object;)Z': (vm, self, [o]) => (o && o.className === 'java/lang/Long' && o.nativeData === self.nativeData ? 1 : 0),
      'hashCode()I': (vm, self) => Number((self.nativeData ^ (self.nativeData >> 32n)) & 0xffffffffn) | 0,
      'hashCode(J)I': (vm, _s, [v]) => Number((v ^ (v >> 32n)) & 0xffffffffn) | 0,
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(String(self.nativeData)),
      'toString(J)Ljava/lang/String;': (vm, _s, [v]) => vm.newString(String(v)),
      'toHexString(J)Ljava/lang/String;': (vm, _s, [v]) => vm.newString(BigInt.asUintN(64, v).toString(16)),
      'max(JJ)J': (vm, _s, [a, b]) => (a > b ? a : b),
      'min(JJ)J': (vm, _s, [a, b]) => (a < b ? a : b),
      'sum(JJ)J': (vm, _s, [a, b]) => toInt64(a + b),
    },
  });

  vm.defineHostClass({
    name: 'java/lang/Double',
    superClass: 'java/lang/Number',
    interfaces: ['java/lang/Comparable'],
    staticFields: {
      MAX_VALUE: Number.MAX_VALUE,
      MIN_VALUE: Number.MIN_VALUE,
      POSITIVE_INFINITY: Infinity,
      NEGATIVE_INFINITY: -Infinity,
      NaN: NaN,
      TYPE: vm.getClassObject('D'),
    },
    methods: {
      '<init>(D)V': (vm, self, [v]) => { self.nativeData = Number(v); },
      'valueOf(D)Ljava/lang/Double;': (vm, _s, [v]) => vm.boxPrimitive('D', v),
      'valueOf(Ljava/lang/String;)Ljava/lang/Double;': (vm, _s, [s]) => vm.boxPrimitive('D', parseDoubleStrict(vm, s)),
      'parseDouble(Ljava/lang/String;)D': (vm, _s, [s]) => parseDoubleStrict(vm, s),
      'doubleValue()D': (vm, self) => Number(self.nativeData),
      'isNaN(D)Z': (vm, _s, [v]) => (Number.isNaN(v) ? 1 : 0),
      'isInfinite(D)Z': (vm, _s, [v]) => (!Number.isFinite(v) && !Number.isNaN(v) ? 1 : 0),
      'isFinite(D)Z': (vm, _s, [v]) => (Number.isFinite(v) ? 1 : 0),
      'compare(DD)I': (vm, _s, [a, b]) => (a < b ? -1 : a > b ? 1 : 0),
      'compareTo(Ljava/lang/Double;)I': (vm, self, [o]) => (self.nativeData < o.nativeData ? -1 : self.nativeData > o.nativeData ? 1 : 0),
      'compareTo(Ljava/lang/Object;)I': (vm, self, [o]) => (self.nativeData < o.nativeData ? -1 : self.nativeData > o.nativeData ? 1 : 0),
      'equals(Ljava/lang/Object;)Z': (vm, self, [o]) => (o && o.className === 'java/lang/Double' && Object.is(o.nativeData, self.nativeData) ? 1 : 0),
      'hashCode()I': (vm, self) => strHash(String(self.nativeData)),
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(formatJavaDouble(self.nativeData)),
      'toString(D)Ljava/lang/String;': (vm, _s, [v]) => vm.newString(formatJavaDouble(v)),
    },
  });

  vm.defineHostClass({
    name: 'java/lang/Float',
    superClass: 'java/lang/Number',
    interfaces: ['java/lang/Comparable'],
    staticFields: { POSITIVE_INFINITY: Infinity, NEGATIVE_INFINITY: -Infinity, NaN: NaN, TYPE: vm.getClassObject('F') },
    methods: {
      '<init>(F)V': (vm, self, [v]) => { self.nativeData = toFloat32(v); },
      'valueOf(F)Ljava/lang/Float;': (vm, _s, [v]) => vm.boxPrimitive('F', v),
      'parseFloat(Ljava/lang/String;)F': (vm, _s, [s]) => toFloat32(parseDoubleStrict(vm, s)),
      'floatValue()F': (vm, self) => toFloat32(self.nativeData),
      'equals(Ljava/lang/Object;)Z': (vm, self, [o]) => (o && o.className === 'java/lang/Float' && Object.is(o.nativeData, self.nativeData) ? 1 : 0),
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(formatJavaDouble(self.nativeData)),
    },
  });

  vm.defineHostClass({
    name: 'java/lang/Byte',
    superClass: 'java/lang/Number',
    staticFields: { MIN_VALUE: -128, MAX_VALUE: 127, TYPE: vm.getClassObject('B') },
    methods: {
      'valueOf(B)Ljava/lang/Byte;': (vm, _s, [v]) => vm.boxPrimitive('B', v),
      'parseByte(Ljava/lang/String;)B': (vm, _s, [s]) => (parseIntStrict(vm, s, 10) << 24) >> 24,
      'byteValue()B': (vm, self) => (self.nativeData << 24) >> 24,
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(String(self.nativeData)),
    },
  });

  vm.defineHostClass({
    name: 'java/lang/Short',
    superClass: 'java/lang/Number',
    staticFields: { MIN_VALUE: -32768, MAX_VALUE: 32767, TYPE: vm.getClassObject('S') },
    methods: {
      'valueOf(S)Ljava/lang/Short;': (vm, _s, [v]) => vm.boxPrimitive('S', v),
      'parseShort(Ljava/lang/String;)S': (vm, _s, [s]) => (parseIntStrict(vm, s, 10) << 16) >> 16,
      'shortValue()S': (vm, self) => (self.nativeData << 16) >> 16,
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(String(self.nativeData)),
    },
  });

  vm.defineHostClass({
    name: 'java/lang/Character',
    staticFields: { TYPE: vm.getClassObject('C') },
    methods: {
      'valueOf(C)Ljava/lang/Character;': (vm, _s, [v]) => vm.boxPrimitive('C', v),
      'charValue()C': (vm, self) => self.nativeData & 0xffff,
      'isDigit(C)Z': (vm, _s, [c]) => (c >= 48 && c <= 57 ? 1 : 0),
      'isLetter(C)Z': (vm, _s, [c]) => (/[a-zA-Z\p{L}]/u.test(String.fromCharCode(c)) ? 1 : 0),
      'isWhitespace(C)Z': (vm, _s, [c]) => (/\s/.test(String.fromCharCode(c)) ? 1 : 0),
      'toLowerCase(C)C': (vm, _s, [c]) => String.fromCharCode(c).toLowerCase().charCodeAt(0),
      'toUpperCase(C)C': (vm, _s, [c]) => String.fromCharCode(c).toUpperCase().charCodeAt(0),
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(String.fromCharCode(self.nativeData)),
      'toString(C)Ljava/lang/String;': (vm, _s, [c]) => vm.newString(String.fromCharCode(c)),
    },
  });

  // java.lang.Math & StrictMath
  const mathMethods = {
    'abs(I)I': (vm, _s, [x]) => Math.abs(x) | 0,
    'abs(J)J': (vm, _s, [x]) => (x < 0n ? -x : x),
    'abs(F)F': (vm, _s, [x]) => toFloat32(Math.abs(x)),
    'abs(D)D': (vm, _s, [x]) => Math.abs(x),
    'min(II)I': (vm, _s, [a, b]) => Math.min(a, b) | 0,
    'min(JJ)J': (vm, _s, [a, b]) => (a < b ? a : b),
    'min(FF)F': (vm, _s, [a, b]) => toFloat32(Math.min(a, b)),
    'min(DD)D': (vm, _s, [a, b]) => Math.min(a, b),
    'max(II)I': (vm, _s, [a, b]) => Math.max(a, b) | 0,
    'max(JJ)J': (vm, _s, [a, b]) => (a > b ? a : b),
    'max(FF)F': (vm, _s, [a, b]) => toFloat32(Math.max(a, b)),
    'max(DD)D': (vm, _s, [a, b]) => Math.max(a, b),
    'pow(DD)D': (vm, _s, [a, b]) => Math.pow(a, b),
    'sqrt(D)D': (vm, _s, [x]) => Math.sqrt(x),
    'floor(D)D': (vm, _s, [x]) => Math.floor(x),
    'ceil(D)D': (vm, _s, [x]) => Math.ceil(x),
    'round(D)J': (vm, _s, [x]) => BigInt(Math.round(x)),
    'round(F)I': (vm, _s, [x]) => Math.round(x) | 0,
    'sin(D)D': (vm, _s, [x]) => Math.sin(x),
    'cos(D)D': (vm, _s, [x]) => Math.cos(x),
    'tan(D)D': (vm, _s, [x]) => Math.tan(x),
    'log(D)D': (vm, _s, [x]) => Math.log(x),
    'log10(D)D': (vm, _s, [x]) => Math.log10(x),
    'exp(D)D': (vm, _s, [x]) => Math.exp(x),
    'random()D': () => Math.random(),
    'signum(D)D': (vm, _s, [x]) => Math.sign(x),
    'clamp(JII)I': (vm, _s, [v, min, max]) => Math.min(max, Math.max(min, Number(v))) | 0,
  };
  vm.defineHostClass({ name: 'java/lang/Math', staticFields: { PI: Math.PI, E: Math.E }, methods: mathMethods });
  vm.defineHostClass({ name: 'java/lang/StrictMath', staticFields: { PI: Math.PI, E: Math.E }, methods: mathMethods });

  // java.lang.Objects
  vm.defineHostClass({
    name: 'java/lang/Objects',
    methods: {
      'requireNonNull(Ljava/lang/Object;)Ljava/lang/Object;': (vm, _s, [o]) => {
        if (o === null) throw vm.createJavaThrown('java/lang/NullPointerException', 'Required non-null object');
        return o;
      },
      'requireNonNull(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/Object;': (vm, _s, [o, msg]) => {
        if (o === null) throw vm.createJavaThrown('java/lang/NullPointerException', vm.readString(msg) || '');
        return o;
      },
      'requireNonNullElse(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (vm, _s, [o, def]) => (o !== null ? o : def),
      'isNull(Ljava/lang/Object;)Z': (vm, _s, [o]) => (o === null ? 1 : 0),
      'nonNull(Ljava/lang/Object;)Z': (vm, _s, [o]) => (o !== null ? 1 : 0),
      'equals(Ljava/lang/Object;Ljava/lang/Object;)Z': async (vm, _s, [a, b]) => {
        if (a === b) return 1;
        if (a === null || b === null) return 0;
        return await vm.invoke(a.className, 'equals', '(Ljava/lang/Object;)Z', a, [b], false);
      },
      'hashCode(Ljava/lang/Object;)I': async (vm, _s, [o]) => {
        if (o === null) return 0;
        return await vm.invoke(o.className, 'hashCode', '()I', o, [], false);
      },
      'hash([Ljava/lang/Object;)I': async (vm, _s, [arr]) => {
        if (!arr) return 0;
        let h = 1;
        for (const el of arr.data) {
          const eh = el === null ? 0 : await vm.invoke(el.className, 'hashCode', '()I', el, [], false);
          h = (Math.imul(31, h) + eh) | 0;
        }
        return h;
      },
      'toString(Ljava/lang/Object;)Ljava/lang/String;': async (vm, _s, [o]) => vm.newString(await vm.toJavaString(o)),
      'toString(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/String;': async (vm, _s, [o, def]) => (o === null ? def : vm.newString(await vm.toJavaString(o))),
    },
  });

  // java.lang.System
  const sysOut = vm.newObject('java/io/PrintStream', { level: 'I', logger: 'System.out', buf: '' });
  const sysErr = vm.newObject('java/io/PrintStream', { level: 'E', logger: 'System.err', buf: '' });
  vm.defineHostClass({
    name: 'java/lang/System',
    staticFields: { out: sysOut, err: sysErr },
    methods: {
      'currentTimeMillis()J': () => BigInt(Date.now()),
      'nanoTime()J': () => BigInt(Math.floor(performance.now() * 1_000_000)),
      'identityHashCode(Ljava/lang/Object;)I': (vm, _s, [o]) => (o ? (o.id | 0) : 0),
      'lineSeparator()Ljava/lang/String;': (vm) => vm.newString('\n'),
      'getProperty(Ljava/lang/String;)Ljava/lang/String;': (vm, _s, [k]) => {
        const val = vm.systemProperties.get(vm.readString(k));
        return val !== undefined ? vm.newString(val) : null;
      },
      'getProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;': (vm, _s, [k, def]) => {
        const val = vm.systemProperties.get(vm.readString(k));
        return val !== undefined ? vm.newString(val) : def;
      },
      'setProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;': (vm, _s, [k, v]) => {
        const key = vm.readString(k);
        const prev = vm.systemProperties.get(key);
        vm.systemProperties.set(key, vm.readString(v));
        return prev !== undefined ? vm.newString(prev) : null;
      },
      'getenv(Ljava/lang/String;)Ljava/lang/String;': (vm, _s, [k]) => {
        const val = vm.envVars.get(vm.readString(k));
        return val !== undefined ? vm.newString(val) : null;
      },
      'getenv()Ljava/util/Map;': (vm) => {
        const m = new Map();
        for (const [k, v] of vm.envVars) m.set(k, { key: vm.newString(k), value: vm.newString(v) });
        return vm.newObject('java/util/LinkedHashMap', { entries: m });
      },
      'arraycopy(Ljava/lang/Object;ILjava/lang/Object;II)V': (vm, _s, [src, srcPos, dst, dstPos, len]) => {
        if (!src || !dst) throw vm.createJavaThrown('java/lang/NullPointerException', 'arraycopy null array');
        if (src === dst && srcPos < dstPos) {
          for (let i = len - 1; i >= 0; i--) dst.data[dstPos + i] = src.data[srcPos + i];
        } else {
          for (let i = 0; i < len; i++) dst.data[dstPos + i] = src.data[srcPos + i];
        }
      },
      'gc()V': () => {},
    },
  });

  // java.lang.Runtime, Thread, ThreadLocal, Enum, Record
  const runtimeObj = vm.newObject('java/lang/Runtime');
  vm.defineHostClass({
    name: 'java/lang/Runtime',
    methods: {
      'getRuntime()Ljava/lang/Runtime;': () => runtimeObj,
      'availableProcessors()I': () => (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : 4,
      'freeMemory()J': (vm) => BigInt(Math.max(0, 256 * 1024 * 1024 - vm.estimatedHeapBytes)),
      'totalMemory()J': () => BigInt(256 * 1024 * 1024),
      'maxMemory()J': () => BigInt(512 * 1024 * 1024),
    },
  });

  const mainThread = vm.newObject('java/lang/Thread', { name: 'main', contextClassLoader: systemClassLoader });
  vm.defineHostClass({
    name: 'java/lang/Thread',
    interfaces: ['java/lang/Runnable'],
    methods: {
      'currentThread()Ljava/lang/Thread;': () => mainThread,
      'getName()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData?.name || 'main'),
      'getContextClassLoader()Ljava/lang/ClassLoader;': (vm, self) => self.nativeData?.contextClassLoader ?? systemClassLoader,
      'setContextClassLoader(Ljava/lang/ClassLoader;)V': (vm, self, [cl]) => {
        if (!self.nativeData) self.nativeData = { name: 'main' };
        self.nativeData.contextClassLoader = cl;
      },
      'sleep(J)V': async (vm, _s, [ms]) => {
        const clamped = Math.min(Math.max(Number(ms), 0), 30_000);
        await new Promise((r) => setTimeout(r, clamped));
      },
      'yield()V': async () => { await Promise.resolve(); },
      'isInterrupted()Z': () => 0,
    },
  });

  vm.defineHostClass({
    name: 'java/lang/ThreadLocal',
    methods: {
      '<init>()V': (vm, self) => { self.nativeData = { value: null, hasValue: false, supplier: null }; },
      'withInitial(Ljava/util/function/Supplier;)Ljava/lang/ThreadLocal;': (vm, _s, [sup]) => {
        return vm.newObject('java/lang/ThreadLocal', { value: null, hasValue: false, supplier: sup });
      },
      'get()Ljava/lang/Object;': async (vm, self) => {
        if (!self.nativeData.hasValue && self.nativeData.supplier) {
          self.nativeData.value = await vm.callLambda(self.nativeData.supplier, []);
          self.nativeData.hasValue = true;
        }
        return self.nativeData.value;
      },
      'set(Ljava/lang/Object;)V': (vm, self, [v]) => { self.nativeData.value = v; self.nativeData.hasValue = true; },
      'remove()V': (vm, self) => { self.nativeData.value = null; self.nativeData.hasValue = false; },
    },
  });

  vm.defineHostClass({
    name: 'java/lang/Enum',
    interfaces: ['java/lang/Comparable', 'java/io/Serializable'],
    methods: {
      '<init>(Ljava/lang/String;I)V': (vm, self, [name, ordinal]) => {
        self.fields.name = name;
        self.fields.ordinal = ordinal;
      },
      'name()Ljava/lang/String;': (vm, self) => self.fields.name,
      'ordinal()I': (vm, self) => self.fields.ordinal | 0,
      'toString()Ljava/lang/String;': (vm, self) => self.fields.name,
      'equals(Ljava/lang/Object;)Z': (vm, self, [o]) => (self === o ? 1 : 0),
      'hashCode()I': (vm, self) => self.id | 0,
      'compareTo(Ljava/lang/Enum;)I': (vm, self, [o]) => (self.fields.ordinal - o.fields.ordinal) | 0,
      'compareTo(Ljava/lang/Object;)I': (vm, self, [o]) => (self.fields.ordinal - o.fields.ordinal) | 0,
      'valueOf(Ljava/lang/Class;Ljava/lang/String;)Ljava/lang/Enum;': async (vm, _s, [clsObj, nameObj]) => {
        const enumCls = await vm.ensureInitialized(clsObj.nativeData);
        const name = vm.readString(nameObj);
        const val = enumCls.staticFields[name];
        if (!val) throw vm.createJavaThrown('java/lang/IllegalArgumentException', `No enum constant ${clsObj.nativeData}.${name}`);
        return val;
      },
    },
  });

  vm.defineHostClass({
    name: 'java/lang/Record',
    methods: {
      '<init>()V': () => {},
    },
  });

  // Throwable hierarchy
  vm.defineHostClass({
    name: 'java/lang/Throwable',
    interfaces: ['java/io/Serializable'],
    methods: {
      '<init>()V': (vm, self) => {
        self.fields.detailMessage = null;
        self.fields.cause = null;
        self.nativeData = { message: '', stack: vm.captureStack() };
      },
      '<init>(Ljava/lang/String;)V': (vm, self, [msg]) => {
        self.fields.detailMessage = msg;
        self.fields.cause = null;
        self.nativeData = { message: vm.readString(msg) || '', stack: vm.captureStack() };
      },
      '<init>(Ljava/lang/String;Ljava/lang/Throwable;)V': (vm, self, [msg, cause]) => {
        self.fields.detailMessage = msg;
        self.fields.cause = cause;
        self.nativeData = { message: vm.readString(msg) || '', stack: vm.captureStack() };
      },
      '<init>(Ljava/lang/Throwable;)V': (vm, self, [cause]) => {
        const msg = cause ? (cause.fields.detailMessage || vm.newString(cause.className.replace(/\//g, '.'))) : null;
        self.fields.detailMessage = msg;
        self.fields.cause = cause;
        self.nativeData = { message: vm.readString(msg) || '', stack: vm.captureStack() };
      },
      'getMessage()Ljava/lang/String;': (vm, self) => self.fields.detailMessage ?? (self.nativeData?.message ? vm.newString(self.nativeData.message) : null),
      'getLocalizedMessage()Ljava/lang/String;': (vm, self) => self.fields.detailMessage ?? (self.nativeData?.message ? vm.newString(self.nativeData.message) : null),
      'getCause()Ljava/lang/Throwable;': (vm, self) => self.fields.cause ?? null,
      'toString()Ljava/lang/String;': (vm, self) => {
        const name = self.className.replace(/\//g, '.');
        const msg = vm.readString(self.fields.detailMessage) || self.nativeData?.message;
        return vm.newString(msg ? `${name}: ${msg}` : name);
      },
      'printStackTrace()V': (vm, self) => {
        const msg = vm.readString(self.fields.detailMessage) || self.nativeData?.message || '';
        const text = `${self.className.replace(/\//g, '.')}${msg ? ': ' + msg : ''}\n${formatJavaStack(self.nativeData?.stack)}`;
        vm.log('E', 'System.err', text);
      },
      'fillInStackTrace()Ljava/lang/Throwable;': (vm, self) => {
        if (!self.nativeData) self.nativeData = {};
        self.nativeData.stack = vm.captureStack();
        return self;
      },
      'addSuppressed(Ljava/lang/Throwable;)V': (vm, self, [ex]) => {
        if (!ex || ex === self) return;
        if (!self.nativeData) self.nativeData = {};
        if (!Array.isArray(self.nativeData.suppressed)) self.nativeData.suppressed = [];
        self.nativeData.suppressed.push(ex);
      },
      'getSuppressed()[Ljava/lang/Throwable;': (vm, self) => {
        const list = self.nativeData?.suppressed || [];
        const arr = vm.newArray('Ljava/lang/Throwable;', list.length);
        for (let i = 0; i < list.length; i++) arr.data[i] = list[i];
        return arr;
      },
    },
  });

  const exceptions = [
    ['java/lang/Exception', 'java/lang/Throwable'],
    ['java/lang/RuntimeException', 'java/lang/Exception'],
    ['java/lang/Error', 'java/lang/Throwable'],
    ['java/lang/NullPointerException', 'java/lang/RuntimeException'],
    ['java/lang/IllegalArgumentException', 'java/lang/RuntimeException'],
    ['java/lang/IllegalStateException', 'java/lang/RuntimeException'],
    ['java/lang/UnsupportedOperationException', 'java/lang/RuntimeException'],
    ['java/lang/IndexOutOfBoundsException', 'java/lang/RuntimeException'],
    ['java/lang/ArrayIndexOutOfBoundsException', 'java/lang/IndexOutOfBoundsException'],
    ['java/lang/StringIndexOutOfBoundsException', 'java/lang/IndexOutOfBoundsException'],
    ['java/lang/NegativeArraySizeException', 'java/lang/RuntimeException'],
    ['java/lang/ClassCastException', 'java/lang/RuntimeException'],
    ['java/lang/ArithmeticException', 'java/lang/RuntimeException'],
    ['java/lang/NumberFormatException', 'java/lang/IllegalArgumentException'],
    ['java/lang/NoSuchElementException', 'java/lang/RuntimeException'],
    ['java/lang/SecurityException', 'java/lang/RuntimeException'],
    ['java/lang/ConcurrentModificationException', 'java/lang/RuntimeException'],
    ['java/lang/ClassNotFoundException', 'java/lang/Exception'],
    ['java/lang/NoSuchMethodException', 'java/lang/Exception'],
    ['java/lang/InstantiationException', 'java/lang/Exception'],
    ['java/lang/IllegalAccessException', 'java/lang/Exception'],
    ['java/lang/reflect/InvocationTargetException', 'java/lang/Exception'],
    ['java/lang/InterruptedException', 'java/lang/Exception'],
    ['java/net/MalformedURLException', 'java/io/IOException'],
    ['java/lang/OutOfMemoryError', 'java/lang/Error'],
    ['java/lang/AssertionError', 'java/lang/Error'],
    ['java/lang/NoClassDefFoundError', 'java/lang/Error'],
    ['java/lang/NoSuchMethodError', 'java/lang/Error'],
  ];
  for (const [name, superClass] of exceptions) {
    vm.defineHostClass({ name, superClass });
  }
}

function parseIntStrict(vm, strObj, radix = 10) {
  const s = (vm.readString(strObj) || '').trim();
  if (!/^[+-]?[0-9a-zA-Z]+$/.test(s)) throw vm.createJavaThrown('java/lang/NumberFormatException', `For input string: "${s}"`);
  const n = parseInt(s, radix);
  if (Number.isNaN(n) || n < -2147483648 || n > 2147483647) {
    throw vm.createJavaThrown('java/lang/NumberFormatException', `For input string: "${s}"`);
  }
  return n | 0;
}

function parseLongStrict(vm, strObj) {
  const s = (vm.readString(strObj) || '').trim();
  try {
    return toInt64(BigInt(s));
  } catch {
    throw vm.createJavaThrown('java/lang/NumberFormatException', `For input string: "${s}"`);
  }
}

function parseDoubleStrict(vm, strObj) {
  const s = (vm.readString(strObj) || '').trim();
  const n = Number(s);
  if (s === '' || Number.isNaN(n)) {
    throw vm.createJavaThrown('java/lang/NumberFormatException', `For input string: "${s}"`);
  }
  return n;
}

function formatJavaDouble(n) {
  if (Number.isNaN(n)) return 'NaN';
  if (!Number.isFinite(n)) return n > 0 ? 'Infinity' : '-Infinity';
  const s = String(n);
  return s.includes('.') || s.includes('e') || s.includes('E') ? s : `${s}.0`;
}
