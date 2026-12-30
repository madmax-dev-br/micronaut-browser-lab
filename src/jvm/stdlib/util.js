// JDK java.util.*, java.util.stream.*, java.util.function.*, java.util.concurrent.* host classes.

import { ACC } from '../classfile.js';
import { JavaThrown, toInt32, toInt64 } from '../runtime-types.js';

async function mapKeyOf(vm, key) {
  if (key === null || key === undefined) return '__null__';
  if (key.className === 'java/lang/String') return `S:${key.nativeData}`;
  if (key.className === 'java/lang/Integer') return `I:${key.nativeData}`;
  if (key.className === 'java/lang/Long') return `J:${key.nativeData}`;
  if (key.className === 'java/lang/Boolean') return `Z:${key.nativeData}`;
  const h = await vm.invoke(key.className, 'hashCode', '()I', key, [], false);
  const s = await vm.toJavaString(key);
  return `O:${key.className}:${h}:${s}`;
}

async function jvmEquals(vm, a, b) {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a === 'object' && a.kind === 'object') {
    return Boolean(await vm.invoke(a.className, 'equals', '(Ljava/lang/Object;)Z', a, [b], false));
  }
  return a === b;
}

async function jvmDeepEquals(vm, a, b) {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if (a.kind === 'array' && b.kind === 'array') {
    const aIsRef = a.elementType.length > 1;
    const bIsRef = b.elementType.length > 1;
    if (aIsRef && bIsRef) {
      if (a.data.length !== b.data.length) return false;
      for (let i = 0; i < a.data.length; i++) {
        if (!(await jvmDeepEquals(vm, a.data[i], b.data[i]))) return false;
      }
      return true;
    }
    if (!aIsRef && !bIsRef && a.elementType === b.elementType) {
      if (a.data.length !== b.data.length) return false;
      const isFloat = a.elementType === 'F' || a.elementType === 'D';
      for (let i = 0; i < a.data.length; i++) {
        if (isFloat ? !Object.is(a.data[i], b.data[i]) : a.data[i] !== b.data[i]) return false;
      }
      return true;
    }
    return false;
  }
  return await jvmEquals(vm, a, b);
}

async function jvmCompare(vm, a, b, comparator) {
  if (comparator) {
    return await vm.invoke(comparator.className, 'compare', '(Ljava/lang/Object;Ljava/lang/Object;)I', comparator, [a, b], false);
  }
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return await vm.invoke(a.className, 'compareTo', '(Ljava/lang/Object;)I', a, [b], false);
}

async function asyncSort(arr, compareFn) {
  // Stable merge sort that supports async JVM comparators
  if (arr.length <= 1) return arr;
  const mid = arr.length >> 1;
  const left = await asyncSort(arr.slice(0, mid), compareFn);
  const right = await asyncSort(arr.slice(mid), compareFn);
  const out = [];
  let i = 0, j = 0;
  while (i < left.length && j < right.length) {
    const cmp = await compareFn(left[i], right[j]);
    if (cmp <= 0) out.push(left[i++]);
    else out.push(right[j++]);
  }
  while (i < left.length) out.push(left[i++]);
  while (j < right.length) out.push(right[j++]);
  return out;
}

function makeIterator(vm, items) {
  return vm.newObject('java/util/Iterator', { items: [...items], index: 0 });
}

function makeStream(vm, items) {
  return vm.newObject('java/util/stream/Stream', { items: [...items] });
}

function makeList(vm, items, className = 'java/util/ArrayList') {
  return vm.newObject(className, { items: [...items] });
}

function makeSet(vm, items, className = 'java/util/LinkedHashSet') {
  return vm.newObject(className, { items: [...items] });
}

function makeMap(vm, entries = new Map(), className = 'java/util/LinkedHashMap') {
  return vm.newObject(className, { entries });
}

export function registerUtilClasses(vm) {
  // java.util.Objects
  vm.defineHostClass({
    name: 'java/util/Objects',
    methods: {
      'requireNonNull(Ljava/lang/Object;)Ljava/lang/Object;': (vm, _s, [o]) => {
        if (o === null || o === undefined) throw vm.createJavaThrown('java/lang/NullPointerException', 'Required non-null object');
        return o;
      },
      'requireNonNull(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/Object;': (vm, _s, [o, msg]) => {
        if (o === null || o === undefined) throw vm.createJavaThrown('java/lang/NullPointerException', vm.readString(msg) || '');
        return o;
      },
      'requireNonNull(Ljava/lang/Object;Ljava/util/function/Supplier;)Ljava/lang/Object;': async (vm, _s, [o, sup]) => {
        if (o !== null && o !== undefined) return o;
        let msg = '';
        if (sup !== null && sup !== undefined) {
          const supplied = await vm.invoke(sup.className, 'get', '()Ljava/lang/Object;', sup, [], false);
          msg = supplied === null || supplied === undefined ? '' : (vm.readString(supplied) ?? await vm.toJavaString(supplied));
        }
        throw vm.createJavaThrown('java/lang/NullPointerException', msg);
      },
      'requireNonNullElse(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': (vm, _s, [o, def]) => {
        if (o !== null && o !== undefined) return o;
        if (def === null || def === undefined) throw vm.createJavaThrown('java/lang/NullPointerException', 'defaultObj');
        return def;
      },
      'requireNonNullElseGet(Ljava/lang/Object;Ljava/util/function/Supplier;)Ljava/lang/Object;': async (vm, _s, [o, sup]) => {
        if (o !== null && o !== undefined) return o;
        if (sup === null || sup === undefined) throw vm.createJavaThrown('java/lang/NullPointerException', 'supplier');
        const val = await vm.invoke(sup.className, 'get', '()Ljava/lang/Object;', sup, [], false);
        if (val === null || val === undefined) throw vm.createJavaThrown('java/lang/NullPointerException', 'supplier.get()');
        return val;
      },
      'isNull(Ljava/lang/Object;)Z': (vm, _s, [o]) => (o === null || o === undefined ? 1 : 0),
      'nonNull(Ljava/lang/Object;)Z': (vm, _s, [o]) => (o !== null && o !== undefined ? 1 : 0),
      'equals(Ljava/lang/Object;Ljava/lang/Object;)Z': async (vm, _s, [a, b]) => ((await jvmEquals(vm, a, b)) ? 1 : 0),
      'deepEquals(Ljava/lang/Object;Ljava/lang/Object;)Z': async (vm, _s, [a, b]) => ((await jvmDeepEquals(vm, a, b)) ? 1 : 0),
      'hashCode(Ljava/lang/Object;)I': async (vm, _s, [o]) => {
        if (o === null || o === undefined) return 0;
        return (await vm.invoke(o.className, 'hashCode', '()I', o, [], false)) | 0;
      },
      'hash([Ljava/lang/Object;)I': async (vm, _s, [arr]) => {
        if (!arr) return 0;
        let h = 1;
        for (const el of arr.data) {
          const eh = (el === null || el === undefined) ? 0 : await vm.invoke(el.className, 'hashCode', '()I', el, [], false);
          h = (Math.imul(31, h) + (eh | 0)) | 0;
        }
        return h;
      },
      'toString(Ljava/lang/Object;)Ljava/lang/String;': async (vm, _s, [o]) => vm.newString(await vm.toJavaString(o)),
      'toString(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/String;': async (vm, _s, [o, def]) => (
        o === null || o === undefined ? def : vm.newString(await vm.toJavaString(o))
      ),
      'compare(Ljava/lang/Object;Ljava/lang/Object;Ljava/util/Comparator;)I': async (vm, _s, [a, b, comp]) => {
        if (a === b) return 0;
        if (comp === null || comp === undefined) throw vm.createJavaThrown('java/lang/NullPointerException', 'Comparator cannot be null');
        return (await vm.invoke(comp.className, 'compare', '(Ljava/lang/Object;Ljava/lang/Object;)I', comp, [a, b], false)) | 0;
      },
      'checkIndex(II)I': (vm, _s, [index, length]) => {
        const i = toInt32(index);
        const l = toInt32(length);
        if (i < 0 || i >= l) throw vm.createJavaThrown('java/lang/IndexOutOfBoundsException', `Index ${i} out of bounds for length ${l}`);
        return i;
      },
      'checkFromToIndex(III)I': (vm, _s, [fromIndex, toIndex, length]) => {
        const f = toInt32(fromIndex);
        const t = toInt32(toIndex);
        const l = toInt32(length);
        if (f < 0 || f > t || t > l) throw vm.createJavaThrown('java/lang/IndexOutOfBoundsException', `Range [${f}, ${t}) out of bounds for length ${l}`);
        return f;
      },
      'checkFromIndexSize(III)I': (vm, _s, [fromIndex, size, length]) => {
        const f = toInt32(fromIndex);
        const s = toInt32(size);
        const l = toInt32(length);
        if ((l | f | s) < 0 || s > l - f) throw vm.createJavaThrown('java/lang/IndexOutOfBoundsException', `Range [${f}, ${f} + ${s}) out of bounds for length ${l}`);
        return f;
      },
    },
  });

  // Functional interfaces
  const fnIfaces = [
    'java/util/function/Function',
    'java/util/function/BiFunction',
    'java/util/function/Consumer',
    'java/util/function/BiConsumer',
    'java/util/function/Supplier',
    'java/util/function/Predicate',
    'java/util/function/BiPredicate',
    'java/util/function/UnaryOperator',
    'java/util/function/BinaryOperator',
    'java/util/function/ToIntFunction',
    'java/util/function/ToLongFunction',
    'java/util/function/ToDoubleFunction',
    'java/util/function/IntFunction',
  ];
  for (const name of fnIfaces) {
    vm.defineHostClass({ name, accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT });
  }

  // Iterable & Iterator
  vm.defineHostClass({
    name: 'java/lang/Iterable',
    accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
    methods: {
      'forEach(Ljava/util/function/Consumer;)V': async (vm, self, [consumer]) => {
        const iter = await vm.invoke(self.className, 'iterator', '()Ljava/util/Iterator;', self, [], false);
        while (await vm.invoke(iter.className, 'hasNext', '()Z', iter, [], false)) {
          const item = await vm.invoke(iter.className, 'next', '()Ljava/lang/Object;', iter, [], false);
          await vm.invoke(consumer.className, 'accept', '(Ljava/lang/Object;)V', consumer, [item], false);
        }
      },
    },
  });

  vm.defineHostClass({
    name: 'java/util/Iterator',
    accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
    methods: {
      'hasNext()Z': (vm, self) => (self.nativeData.index < self.nativeData.items.length ? 1 : 0),
      'next()Ljava/lang/Object;': (vm, self) => {
        if (self.nativeData.index >= self.nativeData.items.length) {
          throw vm.createJavaThrown('java/util/NoSuchElementException', 'Iterator exhausted');
        }
        return self.nativeData.items[self.nativeData.index++];
      },
      'remove()V': (vm, self) => {
        if (self.nativeData.index > 0) self.nativeData.items.splice(--self.nativeData.index, 1);
      },
      'forEachRemaining(Ljava/util/function/Consumer;)V': async (vm, self, [consumer]) => {
        while (await vm.invoke(self.className, 'hasNext', '()Z', self, [], false)) {
          const item = await vm.invoke(self.className, 'next', '()Ljava/lang/Object;', self, [], false);
          await vm.invoke(consumer.className, 'accept', '(Ljava/lang/Object;)V', consumer, [item], false);
        }
      },
    },
  });

  vm.defineHostClass({
    name: 'java/util/Enumeration',
    accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
    methods: {
      'hasMoreElements()Z': (vm, self) => (self.nativeData.index < self.nativeData.items.length ? 1 : 0),
      'nextElement()Ljava/lang/Object;': (vm, self) => {
        if (self.nativeData.index >= self.nativeData.items.length) {
          throw vm.createJavaThrown('java/util/NoSuchElementException', 'Enumeration exhausted');
        }
        return self.nativeData.items[self.nativeData.index++];
      },
      'asIterator()Ljava/util/Iterator;': (vm, self) => vm.newObject('java/util/Iterator', self.nativeData),
    },
  });

  // Collection / List / ArrayList / LinkedList
  const listMethods = {
    '<init>()V': (vm, self) => { self.nativeData = { items: [] }; },
    '<init>(I)V': (vm, self) => { self.nativeData = { items: [] }; },
    '<init>(Ljava/util/Collection;)V': async (vm, self, [col]) => {
      self.nativeData = { items: col?.nativeData?.items ? [...col.nativeData.items] : [] };
      if (col && !col.nativeData?.items) {
        const iter = await vm.invoke(col.className, 'iterator', '()Ljava/util/Iterator;', col, [], false);
        while (await vm.invoke(iter.className, 'hasNext', '()Z', iter, [], false)) {
          self.nativeData.items.push(await vm.invoke(iter.className, 'next', '()Ljava/lang/Object;', iter, [], false));
        }
      }
    },
    'size()I': (vm, self) => self.nativeData.items.length,
    'isEmpty()Z': (vm, self) => (self.nativeData.items.length === 0 ? 1 : 0),
    'add(Ljava/lang/Object;)Z': (vm, self, [el]) => { self.nativeData.items.push(el); return 1; },
    'add(ILjava/lang/Object;)V': (vm, self, [i, el]) => { self.nativeData.items.splice(i, 0, el); },
    'addAll(Ljava/util/Collection;)Z': async (vm, self, [col]) => {
      const before = self.nativeData.items.length;
      if (col?.nativeData?.items) {
        self.nativeData.items.push(...col.nativeData.items);
      } else if (col) {
        const iter = await vm.invoke(col.className, 'iterator', '()Ljava/util/Iterator;', col, [], false);
        while (await vm.invoke(iter.className, 'hasNext', '()Z', iter, [], false)) {
          self.nativeData.items.push(await vm.invoke(iter.className, 'next', '()Ljava/lang/Object;', iter, [], false));
        }
      }
      return self.nativeData.items.length > before ? 1 : 0;
    },
    'get(I)Ljava/lang/Object;': (vm, self, [i]) => {
      if (i < 0 || i >= self.nativeData.items.length) throw vm.createJavaThrown('java/lang/IndexOutOfBoundsException', `Index ${i}`);
      return self.nativeData.items[i];
    },
    'set(ILjava/lang/Object;)Ljava/lang/Object;': (vm, self, [i, el]) => {
      const prev = self.nativeData.items[i];
      self.nativeData.items[i] = el;
      return prev;
    },
    'remove(I)Ljava/lang/Object;': (vm, self, [i]) => self.nativeData.items.splice(i, 1)[0] ?? null,
    'remove(Ljava/lang/Object;)Z': async (vm, self, [el]) => {
      for (let i = 0; i < self.nativeData.items.length; i++) {
        if (await jvmEquals(vm, self.nativeData.items[i], el)) {
          self.nativeData.items.splice(i, 1);
          return 1;
        }
      }
      return 0;
    },
    'contains(Ljava/lang/Object;)Z': async (vm, self, [el]) => {
      for (const item of self.nativeData.items) {
        if (await jvmEquals(vm, item, el)) return 1;
      }
      return 0;
    },
    'indexOf(Ljava/lang/Object;)I': async (vm, self, [el]) => {
      for (let i = 0; i < self.nativeData.items.length; i++) {
        if (await jvmEquals(vm, self.nativeData.items[i], el)) return i;
      }
      return -1;
    },
    'clear()V': (vm, self) => { self.nativeData.items.length = 0; },
    'iterator()Ljava/util/Iterator;': (vm, self) => makeIterator(vm, self.nativeData.items),
    'stream()Ljava/util/stream/Stream;': (vm, self) => makeStream(vm, self.nativeData.items),
    'toArray()[Ljava/lang/Object;': (vm, self) => {
      const arr = vm.newArray('Ljava/lang/Object;', self.nativeData.items.length);
      for (let i = 0; i < self.nativeData.items.length; i++) arr.data[i] = self.nativeData.items[i];
      return arr;
    },
    'toArray([Ljava/lang/Object;)[Ljava/lang/Object;': (vm, self, [target]) => {
      const items = self.nativeData.items;
      const arr = target && target.data.length >= items.length ? target : vm.newArray(target?.elementType || 'Ljava/lang/Object;', items.length);
      for (let i = 0; i < items.length; i++) arr.data[i] = items[i];
      if (arr.data.length > items.length) arr.data[items.length] = null;
      return arr;
    },
    'subList(II)Ljava/util/List;': (vm, self, [a, b]) => makeList(vm, self.nativeData.items.slice(a, b)),
    'sort(Ljava/util/Comparator;)V': async (vm, self, [comp]) => {
      self.nativeData.items = await asyncSort(self.nativeData.items, (a, b) => jvmCompare(vm, a, b, comp));
    },
    'forEach(Ljava/util/function/Consumer;)V': async (vm, self, [consumer]) => {
      for (const item of self.nativeData.items) {
        await vm.invoke(consumer.className, 'accept', '(Ljava/lang/Object;)V', consumer, [item], false);
      }
    },
    'toString()Ljava/lang/String;': async (vm, self) => {
      const parts = [];
      for (const item of self.nativeData.items) parts.push(await vm.toJavaString(item));
      return vm.newString(`[${parts.join(', ')}]`);
    },
    'equals(Ljava/lang/Object;)Z': async (vm, self, [other]) => {
      if (!other || !other.nativeData?.items) return 0;
      const a = self.nativeData.items, b = other.nativeData.items;
      if (a.length !== b.length) return 0;
      for (let i = 0; i < a.length; i++) if (!(await jvmEquals(vm, a[i], b[i]))) return 0;
      return 1;
    },
    'of': (vm, _s, args, desc) => {
      if (desc === '([Ljava/lang/Object;)Ljava/util/List;' && args[0]?.kind === 'array') {
        return makeList(vm, args[0].data);
      }
      return makeList(vm, args);
    },
    'copyOf(Ljava/util/Collection;)Ljava/util/List;': (vm, _s, [col]) => makeList(vm, col?.nativeData?.items || []),
  };

  vm.defineHostClass({ name: 'java/util/Collection', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT, interfaces: ['java/lang/Iterable'], methods: listMethods });
  vm.defineHostClass({ name: 'java/util/List', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT, interfaces: ['java/util/Collection'], methods: listMethods });
  vm.defineHostClass({ name: 'java/util/AbstractCollection', interfaces: ['java/util/Collection'], methods: listMethods });
  vm.defineHostClass({ name: 'java/util/AbstractList', superClass: 'java/util/AbstractCollection', interfaces: ['java/util/List'], methods: listMethods });
  vm.defineHostClass({ name: 'java/util/ArrayList', superClass: 'java/util/AbstractList', interfaces: ['java/util/List'], methods: listMethods });
  vm.defineHostClass({ name: 'java/util/LinkedList', superClass: 'java/util/AbstractList', interfaces: ['java/util/List', 'java/util/Deque'], methods: listMethods });
  vm.defineHostClass({ name: 'java/util/concurrent/CopyOnWriteArrayList', interfaces: ['java/util/List'], methods: listMethods });

  // Set / HashSet / LinkedHashSet / TreeSet
  const setMethods = {
    ...listMethods,
    'add(Ljava/lang/Object;)Z': async (vm, self, [el]) => {
      for (const item of self.nativeData.items) {
        if (await jvmEquals(vm, item, el)) return 0;
      }
      self.nativeData.items.push(el);
      return 1;
    },
    'of': (vm, _s, args, desc) => {
      const src = (desc === '([Ljava/lang/Object;)Ljava/util/Set;' && args[0]?.kind === 'array') ? args[0].data : args;
      return makeSet(vm, src);
    },
    'copyOf(Ljava/util/Collection;)Ljava/util/Set;': (vm, _s, [col]) => makeSet(vm, col?.nativeData?.items || []),
  };
  vm.defineHostClass({ name: 'java/util/Set', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT, interfaces: ['java/util/Collection'], methods: setMethods });
  vm.defineHostClass({ name: 'java/util/HashSet', interfaces: ['java/util/Set'], methods: setMethods });
  vm.defineHostClass({ name: 'java/util/LinkedHashSet', superClass: 'java/util/HashSet', interfaces: ['java/util/Set'], methods: setMethods });
  vm.defineHostClass({ name: 'java/util/TreeSet', interfaces: ['java/util/Set'], methods: setMethods });

  // Queue / Deque / ArrayDeque
  vm.defineHostClass({ name: 'java/util/Queue', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT, interfaces: ['java/util/Collection'], methods: listMethods });
  vm.defineHostClass({ name: 'java/util/Deque', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT, interfaces: ['java/util/Queue'], methods: listMethods });
  vm.defineHostClass({
    name: 'java/util/ArrayDeque',
    interfaces: ['java/util/Deque'],
    methods: {
      ...listMethods,
      'offer(Ljava/lang/Object;)Z': (vm, self, [el]) => { self.nativeData.items.push(el); return 1; },
      'poll()Ljava/lang/Object;': (vm, self) => (self.nativeData.items.length ? self.nativeData.items.shift() : null),
      'peek()Ljava/lang/Object;': (vm, self) => (self.nativeData.items.length ? self.nativeData.items[0] : null),
      'addFirst(Ljava/lang/Object;)V': (vm, self, [el]) => { self.nativeData.items.unshift(el); },
      'addLast(Ljava/lang/Object;)V': (vm, self, [el]) => { self.nativeData.items.push(el); },
    },
  });

  // Map$Entry
  vm.defineHostClass({
    name: 'java/util/Map$Entry',
    accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
    methods: {
      'getKey()Ljava/lang/Object;': (vm, self) => self.nativeData.key,
      'getValue()Ljava/lang/Object;': (vm, self) => self.nativeData.value,
      'setValue(Ljava/lang/Object;)Ljava/lang/Object;': (vm, self, [v]) => { const p = self.nativeData.value; self.nativeData.value = v; return p; },
    },
  });

  // Map / HashMap / LinkedHashMap / TreeMap / ConcurrentHashMap
  const mapMethods = {
    '<init>()V': (vm, self) => { self.nativeData = { entries: new Map() }; },
    '<init>(I)V': (vm, self) => { self.nativeData = { entries: new Map() }; },
    '<init>(IF)V': (vm, self) => { self.nativeData = { entries: new Map() }; },
    '<init>(Ljava/util/Map;)V': (vm, self, [other]) => {
      const m = new Map();
      if (other?.nativeData?.entries) {
        for (const [k, v] of other.nativeData.entries) m.set(k, { ...v });
      }
      self.nativeData = { entries: m };
    },
    'size()I': (vm, self) => self.nativeData.entries.size,
    'isEmpty()Z': (vm, self) => (self.nativeData.entries.size === 0 ? 1 : 0),
    'put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': async (vm, self, [k, v]) => {
      const key = await mapKeyOf(vm, k);
      const prev = self.nativeData.entries.get(key)?.value ?? null;
      self.nativeData.entries.set(key, { key: k, value: v });
      return prev;
    },
    'putIfAbsent(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': async (vm, self, [k, v]) => {
      const key = await mapKeyOf(vm, k);
      const existing = self.nativeData.entries.get(key);
      if (existing && existing.value !== null) return existing.value;
      self.nativeData.entries.set(key, { key: k, value: v });
      return null;
    },
    'computeIfAbsent(Ljava/lang/Object;Ljava/util/function/Function;)Ljava/lang/Object;': async (vm, self, [k, fn]) => {
      const key = await mapKeyOf(vm, k);
      const existing = self.nativeData.entries.get(key);
      if (existing && existing.value !== null) return existing.value;
      const computed = await vm.invoke(fn.className, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', fn, [k], false);
      if (computed !== null) self.nativeData.entries.set(key, { key: k, value: computed });
      return computed;
    },
    'get(Ljava/lang/Object;)Ljava/lang/Object;': async (vm, self, [k]) => {
      const key = await mapKeyOf(vm, k);
      return self.nativeData.entries.get(key)?.value ?? null;
    },
    'getOrDefault(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;': async (vm, self, [k, def]) => {
      const key = await mapKeyOf(vm, k);
      return self.nativeData.entries.has(key) ? self.nativeData.entries.get(key).value : def;
    },
    'containsKey(Ljava/lang/Object;)Z': async (vm, self, [k]) => (self.nativeData.entries.has(await mapKeyOf(vm, k)) ? 1 : 0),
    'containsValue(Ljava/lang/Object;)Z': async (vm, self, [v]) => {
      for (const e of self.nativeData.entries.values()) {
        if (await jvmEquals(vm, e.value, v)) return 1;
      }
      return 0;
    },
    'remove(Ljava/lang/Object;)Ljava/lang/Object;': async (vm, self, [k]) => {
      const key = await mapKeyOf(vm, k);
      const prev = self.nativeData.entries.get(key)?.value ?? null;
      self.nativeData.entries.delete(key);
      return prev;
    },
    'putAll(Ljava/util/Map;)V': (vm, self, [other]) => {
      if (other?.nativeData?.entries) {
        for (const [k, v] of other.nativeData.entries) self.nativeData.entries.set(k, { ...v });
      }
    },
    'clear()V': (vm, self) => { self.nativeData.entries.clear(); },
    'keySet()Ljava/util/Set;': (vm, self) => makeSet(vm, [...self.nativeData.entries.values()].map((e) => e.key)),
    'values()Ljava/util/Collection;': (vm, self) => makeList(vm, [...self.nativeData.entries.values()].map((e) => e.value)),
    'entrySet()Ljava/util/Set;': (vm, self) => {
      const items = [...self.nativeData.entries.values()].map((e) => vm.newObject('java/util/Map$Entry', e));
      return makeSet(vm, items);
    },
    'forEach(Ljava/util/function/BiConsumer;)V': async (vm, self, [consumer]) => {
      for (const e of self.nativeData.entries.values()) {
        await vm.invoke(consumer.className, 'accept', '(Ljava/lang/Object;Ljava/lang/Object;)V', consumer, [e.key, e.value], false);
      }
    },
    'toString()Ljava/lang/String;': async (vm, self) => {
      const parts = [];
      for (const e of self.nativeData.entries.values()) {
        parts.push(`${await vm.toJavaString(e.key)}=${await vm.toJavaString(e.value)}`);
      }
      return vm.newString(`{${parts.join(', ')}}`);
    },
    'of': async (vm, _s, args) => {
      const m = new Map();
      for (let i = 0; i + 1 < args.length; i += 2) {
        m.set(await mapKeyOf(vm, args[i]), { key: args[i], value: args[i + 1] });
      }
      return makeMap(vm, m);
    },
    'entry(Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/Map$Entry;': (vm, _s, [k, v]) => vm.newObject('java/util/Map$Entry', { key: k, value: v }),
    'copyOf(Ljava/util/Map;)Ljava/util/Map;': (vm, _s, [other]) => {
      const m = new Map();
      if (other?.nativeData?.entries) {
        for (const [k, v] of other.nativeData.entries) m.set(k, { ...v });
      }
      return makeMap(vm, m);
    },
  };

  vm.defineHostClass({ name: 'java/util/Map', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT, methods: mapMethods });
  vm.defineHostClass({ name: 'java/util/AbstractMap', interfaces: ['java/util/Map'], methods: mapMethods });
  vm.defineHostClass({ name: 'java/util/HashMap', superClass: 'java/util/AbstractMap', interfaces: ['java/util/Map'], methods: mapMethods });
  vm.defineHostClass({ name: 'java/util/LinkedHashMap', superClass: 'java/util/HashMap', interfaces: ['java/util/Map'], methods: mapMethods });
  vm.defineHostClass({ name: 'java/util/TreeMap', superClass: 'java/util/AbstractMap', interfaces: ['java/util/Map'], methods: mapMethods });
  vm.defineHostClass({ name: 'java/util/concurrent/ConcurrentMap', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT, interfaces: ['java/util/Map'], methods: mapMethods });
  vm.defineHostClass({ name: 'java/util/concurrent/ConcurrentHashMap', superClass: 'java/util/AbstractMap', interfaces: ['java/util/concurrent/ConcurrentMap'], methods: mapMethods });

  // Optional
  const emptyOpt = vm.newObject('java/util/Optional', { value: null });
  vm.defineHostClass({
    name: 'java/util/Optional',
    methods: {
      'empty()Ljava/util/Optional;': () => emptyOpt,
      'of(Ljava/lang/Object;)Ljava/util/Optional;': (vm, _s, [v]) => {
        if (v === null) throw vm.createJavaThrown('java/lang/NullPointerException', 'Optional.of(null)');
        return vm.newObject('java/util/Optional', { value: v });
      },
      'ofNullable(Ljava/lang/Object;)Ljava/util/Optional;': (vm, _s, [v]) => (v === null ? emptyOpt : vm.newObject('java/util/Optional', { value: v })),
      'isPresent()Z': (vm, self) => (self.nativeData.value !== null ? 1 : 0),
      'isEmpty()Z': (vm, self) => (self.nativeData.value === null ? 1 : 0),
      'get()Ljava/lang/Object;': (vm, self) => {
        if (self.nativeData.value === null) throw vm.createJavaThrown('java/util/NoSuchElementException', 'No value present');
        return self.nativeData.value;
      },
      'orElse(Ljava/lang/Object;)Ljava/lang/Object;': (vm, self, [other]) => (self.nativeData.value !== null ? self.nativeData.value : other),
      'orElseGet(Ljava/util/function/Supplier;)Ljava/lang/Object;': async (vm, self, [sup]) => {
        if (self.nativeData.value !== null) return self.nativeData.value;
        return await vm.invoke(sup.className, 'get', '()Ljava/lang/Object;', sup, [], false);
      },
      'orElseThrow()Ljava/lang/Object;': (vm, self) => {
        if (self.nativeData.value === null) throw vm.createJavaThrown('java/util/NoSuchElementException', 'No value present');
        return self.nativeData.value;
      },
      'orElseThrow(Ljava/util/function/Supplier;)Ljava/lang/Object;': async (vm, self, [sup]) => {
        if (self.nativeData.value !== null) return self.nativeData.value;
        const ex = await vm.invoke(sup.className, 'get', '()Ljava/lang/Object;', sup, [], false);
        throw vm.createJavaThrown(ex.className, vm.readString(ex.fields.detailMessage) || '');
      },
      'map(Ljava/util/function/Function;)Ljava/util/Optional;': async (vm, self, [fn]) => {
        if (self.nativeData.value === null) return emptyOpt;
        const mapped = await vm.invoke(fn.className, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', fn, [self.nativeData.value], false);
        return mapped === null ? emptyOpt : vm.newObject('java/util/Optional', { value: mapped });
      },
      'flatMap(Ljava/util/function/Function;)Ljava/util/Optional;': async (vm, self, [fn]) => {
        if (self.nativeData.value === null) return emptyOpt;
        return await vm.invoke(fn.className, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', fn, [self.nativeData.value], false);
      },
      'filter(Ljava/util/function/Predicate;)Ljava/util/Optional;': async (vm, self, [pred]) => {
        if (self.nativeData.value === null) return emptyOpt;
        const ok = await vm.invoke(pred.className, 'test', '(Ljava/lang/Object;)Z', pred, [self.nativeData.value], false);
        return ok ? self : emptyOpt;
      },
      'ifPresent(Ljava/util/function/Consumer;)V': async (vm, self, [cons]) => {
        if (self.nativeData.value !== null) {
          await vm.invoke(cons.className, 'accept', '(Ljava/lang/Object;)V', cons, [self.nativeData.value], false);
        }
      },
      'stream()Ljava/util/stream/Stream;': (vm, self) => makeStream(vm, self.nativeData.value !== null ? [self.nativeData.value] : []),
      'toString()Ljava/lang/String;': async (vm, self) => vm.newString(self.nativeData.value === null ? 'Optional.empty' : `Optional[${await vm.toJavaString(self.nativeData.value)}]`),
    },
  });

  // Comparator
  const makeComparatorObj = (jsFn) => vm.newObject('java/util/Comparator', { kind: 'lambda', samName: 'compare', samDesc: '(Ljava/lang/Object;Ljava/lang/Object;)I', jsFn });
  vm.defineHostClass({
    name: 'java/util/Comparator',
    accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
    methods: {
      'comparing(Ljava/util/function/Function;)Ljava/util/Comparator;': (vm, _s, [keyFn]) => makeComparatorObj(async (vm, [a, b]) => {
        const ka = await vm.invoke(keyFn.className, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', keyFn, [a], false);
        const kb = await vm.invoke(keyFn.className, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', keyFn, [b], false);
        return await jvmCompare(vm, ka, kb, null);
      }),
      'comparingLong(Ljava/util/function/ToLongFunction;)Ljava/util/Comparator;': (vm, _s, [keyFn]) => makeComparatorObj(async (vm, [a, b]) => {
        const ka = await vm.invoke(keyFn.className, 'applyAsLong', '(Ljava/lang/Object;)J', keyFn, [a], false);
        const kb = await vm.invoke(keyFn.className, 'applyAsLong', '(Ljava/lang/Object;)J', keyFn, [b], false);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      }),
      'comparingInt(Ljava/util/function/ToIntFunction;)Ljava/util/Comparator;': (vm, _s, [keyFn]) => makeComparatorObj(async (vm, [a, b]) => {
        const ka = await vm.invoke(keyFn.className, 'applyAsInt', '(Ljava/lang/Object;)I', keyFn, [a], false);
        const kb = await vm.invoke(keyFn.className, 'applyAsInt', '(Ljava/lang/Object;)I', keyFn, [b], false);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      }),
      'comparingDouble(Ljava/util/function/ToDoubleFunction;)Ljava/util/Comparator;': (vm, _s, [keyFn]) => makeComparatorObj(async (vm, [a, b]) => {
        const ka = await vm.invoke(keyFn.className, 'applyAsDouble', '(Ljava/lang/Object;)D', keyFn, [a], false);
        const kb = await vm.invoke(keyFn.className, 'applyAsDouble', '(Ljava/lang/Object;)D', keyFn, [b], false);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      }),
      'naturalOrder()Ljava/util/Comparator;': () => makeComparatorObj(async (vm, [a, b]) => jvmCompare(vm, a, b, null)),
      'reverseOrder()Ljava/util/Comparator;': () => makeComparatorObj(async (vm, [a, b]) => jvmCompare(vm, b, a, null)),
      'reversed()Ljava/util/Comparator;': (vm, self) => makeComparatorObj(async (vm, [a, b]) => jvmCompare(vm, b, a, self)),
      'thenComparing(Ljava/util/Comparator;)Ljava/util/Comparator;': (vm, self, [next]) => makeComparatorObj(async (vm, [a, b]) => {
        const r = await jvmCompare(vm, a, b, self);
        return r !== 0 ? r : await jvmCompare(vm, a, b, next);
      }),
    },
  });

  // Stream & Collectors
  vm.defineHostClass({
    name: 'java/util/stream/Stream',
    accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
    methods: {
      'empty()Ljava/util/stream/Stream;': (vm) => makeStream(vm, []),
      'of(Ljava/lang/Object;)Ljava/util/stream/Stream;': (vm, _s, [el]) => makeStream(vm, [el]),
      'of([Ljava/lang/Object;)Ljava/util/stream/Stream;': (vm, _s, [arr]) => makeStream(vm, arr ? arr.data : []),
      'filter(Ljava/util/function/Predicate;)Ljava/util/stream/Stream;': async (vm, self, [pred]) => {
        const out = [];
        for (const item of self.nativeData.items) {
          const ok = await vm.invoke(pred.className, 'test', '(Ljava/lang/Object;)Z', pred, [item], false);
          if (ok) out.push(item);
        }
        return makeStream(vm, out);
      },
      'map(Ljava/util/function/Function;)Ljava/util/stream/Stream;': async (vm, self, [fn]) => {
        const out = [];
        for (const item of self.nativeData.items) {
          out.push(await vm.invoke(fn.className, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', fn, [item], false));
        }
        return makeStream(vm, out);
      },
      'flatMap(Ljava/util/function/Function;)Ljava/util/stream/Stream;': async (vm, self, [fn]) => {
        const out = [];
        for (const item of self.nativeData.items) {
          const sub = await vm.invoke(fn.className, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', fn, [item], false);
          if (sub?.nativeData?.items) out.push(...sub.nativeData.items);
        }
        return makeStream(vm, out);
      },
      'distinct()Ljava/util/stream/Stream;': async (vm, self) => {
        const out = [];
        for (const item of self.nativeData.items) {
          let found = false;
          for (const prev of out) if (await jvmEquals(vm, prev, item)) { found = true; break; }
          if (!found) out.push(item);
        }
        return makeStream(vm, out);
      },
      'sorted()Ljava/util/stream/Stream;': async (vm, self) => makeStream(vm, await asyncSort(self.nativeData.items, (a, b) => jvmCompare(vm, a, b, null))),
      'sorted(Ljava/util/Comparator;)Ljava/util/stream/Stream;': async (vm, self, [comp]) => makeStream(vm, await asyncSort(self.nativeData.items, (a, b) => jvmCompare(vm, a, b, comp))),
      'limit(J)Ljava/util/stream/Stream;': (vm, self, [n]) => makeStream(vm, self.nativeData.items.slice(0, Number(n))),
      'skip(J)Ljava/util/stream/Stream;': (vm, self, [n]) => makeStream(vm, self.nativeData.items.slice(Number(n))),
      'peek(Ljava/util/function/Consumer;)Ljava/util/stream/Stream;': async (vm, self, [cons]) => {
        for (const item of self.nativeData.items) {
          await vm.invoke(cons.className, 'accept', '(Ljava/lang/Object;)V', cons, [item], false);
        }
        return self;
      },
      'forEach(Ljava/util/function/Consumer;)V': async (vm, self, [cons]) => {
        for (const item of self.nativeData.items) {
          await vm.invoke(cons.className, 'accept', '(Ljava/lang/Object;)V', cons, [item], false);
        }
      },
      'toList()Ljava/util/List;': (vm, self) => makeList(vm, self.nativeData.items),
      'count()J': (vm, self) => BigInt(self.nativeData.items.length),
      'findFirst()Ljava/util/Optional;': (vm, self) => (self.nativeData.items.length ? vm.newObject('java/util/Optional', { value: self.nativeData.items[0] }) : emptyOpt),
      'findAny()Ljava/util/Optional;': (vm, self) => (self.nativeData.items.length ? vm.newObject('java/util/Optional', { value: self.nativeData.items[0] }) : emptyOpt),
      'anyMatch(Ljava/util/function/Predicate;)Z': async (vm, self, [pred]) => {
        for (const item of self.nativeData.items) {
          if (await vm.invoke(pred.className, 'test', '(Ljava/lang/Object;)Z', pred, [item], false)) return 1;
        }
        return 0;
      },
      'allMatch(Ljava/util/function/Predicate;)Z': async (vm, self, [pred]) => {
        for (const item of self.nativeData.items) {
          if (!(await vm.invoke(pred.className, 'test', '(Ljava/lang/Object;)Z', pred, [item], false))) return 0;
        }
        return 1;
      },
      'noneMatch(Ljava/util/function/Predicate;)Z': async (vm, self, [pred]) => {
        for (const item of self.nativeData.items) {
          if (await vm.invoke(pred.className, 'test', '(Ljava/lang/Object;)Z', pred, [item], false)) return 0;
        }
        return 1;
      },
      'reduce(Ljava/lang/Object;Ljava/util/function/BinaryOperator;)Ljava/lang/Object;': async (vm, self, [id, op]) => {
        let acc = id;
        for (const item of self.nativeData.items) {
          acc = await vm.invoke(op.className, 'apply', '(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;', op, [acc, item], false);
        }
        return acc;
      },
      'collect(Ljava/util/stream/Collector;)Ljava/lang/Object;': async (vm, self, [collector]) => {
        return await collector.nativeData.finish(vm, self.nativeData.items);
      },
      'toArray()[Ljava/lang/Object;': (vm, self) => {
        const arr = vm.newArray('Ljava/lang/Object;', self.nativeData.items.length);
        for (let i = 0; i < self.nativeData.items.length; i++) arr.data[i] = self.nativeData.items[i];
        return arr;
      },
    },
  });

  vm.defineHostClass({ name: 'java/util/stream/Collector', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT });
  vm.defineHostClass({
    name: 'java/util/stream/Collectors',
    methods: {
      'toList()Ljava/util/stream/Collector;': (vm) => vm.newObject('java/util/stream/Collector', { finish: (vm, items) => makeList(vm, items) }),
      'toUnmodifiableList()Ljava/util/stream/Collector;': (vm) => vm.newObject('java/util/stream/Collector', { finish: (vm, items) => makeList(vm, items) }),
      'toSet()Ljava/util/stream/Collector;': (vm) => vm.newObject('java/util/stream/Collector', { finish: (vm, items) => makeSet(vm, items) }),
      'counting()Ljava/util/stream/Collector;': (vm) => vm.newObject('java/util/stream/Collector', { finish: (vm, items) => vm.boxPrimitive('J', BigInt(items.length)) }),
      'joining()Ljava/util/stream/Collector;': (vm) => vm.newObject('java/util/stream/Collector', {
        finish: async (vm, items) => {
          const parts = [];
          for (const i of items) parts.push(await vm.toJavaString(i));
          return vm.newString(parts.join(''));
        },
      }),
      'joining(Ljava/lang/CharSequence;)Ljava/util/stream/Collector;': (vm, _s, [delim]) => vm.newObject('java/util/stream/Collector', {
        finish: async (vm, items) => {
          const d = await vm.toJavaString(delim);
          const parts = [];
          for (const i of items) parts.push(await vm.toJavaString(i));
          return vm.newString(parts.join(d));
        },
      }),
      'joining(Ljava/lang/CharSequence;Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Ljava/util/stream/Collector;': (vm, _s, [delim, pre, suf]) => vm.newObject('java/util/stream/Collector', {
        finish: async (vm, items) => {
          const d = await vm.toJavaString(delim), p = await vm.toJavaString(pre), s = await vm.toJavaString(suf);
          const parts = [];
          for (const i of items) parts.push(await vm.toJavaString(i));
          return vm.newString(`${p}${parts.join(d)}${s}`);
        },
      }),
      'toMap(Ljava/util/function/Function;Ljava/util/function/Function;)Ljava/util/stream/Collector;': (vm, _s, [kFn, vFn]) => vm.newObject('java/util/stream/Collector', {
        finish: async (vm, items) => {
          const m = new Map();
          for (const item of items) {
            const k = await vm.invoke(kFn.className, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', kFn, [item], false);
            const v = await vm.invoke(vFn.className, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', vFn, [item], false);
            m.set(await mapKeyOf(vm, k), { key: k, value: v });
          }
          return makeMap(vm, m);
        },
      }),
      'groupingBy(Ljava/util/function/Function;)Ljava/util/stream/Collector;': (vm, _s, [clf]) => vm.newObject('java/util/stream/Collector', {
        finish: async (vm, items) => {
          const m = new Map();
          for (const item of items) {
            const k = await vm.invoke(clf.className, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', clf, [item], false);
            const mk = await mapKeyOf(vm, k);
            let entry = m.get(mk);
            if (!entry) {
              entry = { key: k, value: makeList(vm, []) };
              m.set(mk, entry);
            }
            entry.value.nativeData.items.push(item);
          }
          return makeMap(vm, m);
        },
      }),
    },
  });

  // Arrays & Collections
  vm.defineHostClass({
    name: 'java/util/Arrays',
    methods: {
      'asList([Ljava/lang/Object;)Ljava/util/List;': (vm, _s, [arr]) => makeList(vm, arr ? arr.data : []),
      'stream([Ljava/lang/Object;)Ljava/util/stream/Stream;': (vm, _s, [arr]) => makeStream(vm, arr ? arr.data : []),
      'toString([Ljava/lang/Object;)Ljava/lang/String;': async (vm, _s, [arr]) => {
        if (!arr) return vm.newString('null');
        const parts = [];
        for (const el of arr.data) parts.push(await vm.toJavaString(el));
        return vm.newString(`[${parts.join(', ')}]`);
      },
      'toString([I)Ljava/lang/String;': (vm, _s, [arr]) => vm.newString(arr ? `[${[...arr.data].join(', ')}]` : 'null'),
      'copyOf([Ljava/lang/Object;I)[Ljava/lang/Object;': (vm, _s, [arr, len]) => {
        const out = vm.newArray(arr.elementType, len);
        for (let i = 0; i < Math.min(arr.data.length, len); i++) out.data[i] = arr.data[i];
        return out;
      },
      'copyOf([BI)[B': (vm, _s, [arr, len]) => {
        const out = vm.newArray('B', len);
        out.data.set(arr.data.subarray(0, Math.min(arr.data.length, len)));
        return out;
      },
      'fill([ZZ)V': (vm, _s, [arr, v]) => { arr.data.fill(v ? 1 : 0); },
      'fill([II)V': (vm, _s, [arr, v]) => { arr.data.fill(v); },
      'sort([I)V': (vm, _s, [arr]) => { arr.data.sort((a, b) => a - b); },
      'sort([Ljava/lang/Object;)V': async (vm, _s, [arr]) => {
        const sorted = await asyncSort(arr.data, (a, b) => jvmCompare(vm, a, b, null));
        for (let i = 0; i < sorted.length; i++) arr.data[i] = sorted[i];
      },
    },
  });

  vm.defineHostClass({
    name: 'java/util/Collections',
    methods: {
      'emptyList()Ljava/util/List;': (vm) => makeList(vm, []),
      'emptySet()Ljava/util/Set;': (vm) => makeSet(vm, []),
      'emptyMap()Ljava/util/Map;': (vm) => makeMap(vm),
      'singletonList(Ljava/lang/Object;)Ljava/util/List;': (vm, _s, [el]) => makeList(vm, [el]),
      'singleton(Ljava/lang/Object;)Ljava/util/Set;': (vm, _s, [el]) => makeSet(vm, [el]),
      'singletonMap(Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/Map;': async (vm, _s, [k, v]) => {
        const m = new Map();
        m.set(await mapKeyOf(vm, k), { key: k, value: v });
        return makeMap(vm, m);
      },
      'unmodifiableList(Ljava/util/List;)Ljava/util/List;': (vm, _s, [l]) => l,
      'unmodifiableSet(Ljava/util/Set;)Ljava/util/Set;': (vm, _s, [s]) => s,
      'unmodifiableMap(Ljava/util/Map;)Ljava/util/Map;': (vm, _s, [m]) => m,
      'sort(Ljava/util/List;)V': async (vm, _s, [l]) => {
        l.nativeData.items = await asyncSort(l.nativeData.items, (a, b) => jvmCompare(vm, a, b, null));
      },
      'sort(Ljava/util/List;Ljava/util/Comparator;)V': async (vm, _s, [l, c]) => {
        l.nativeData.items = await asyncSort(l.nativeData.items, (a, b) => jvmCompare(vm, a, b, c));
      },
      'reverse(Ljava/util/List;)V': (vm, _s, [l]) => { l.nativeData.items.reverse(); },
      'emptyEnumeration()Ljava/util/Enumeration;': (vm) => vm.newObject('java/util/Enumeration', { items: [], index: 0 }),
      'enumeration(Ljava/util/Collection;)Ljava/util/Enumeration;': (vm, _s, [col]) => {
        return vm.newObject('java/util/Enumeration', { items: [...(col?.nativeData?.items || [])], index: 0 });
      },
      'list(Ljava/util/Enumeration;)Ljava/util/ArrayList;': async (vm, _s, [en]) => {
        const items = [];
        while (en && await vm.invoke(en.className, 'hasMoreElements', '()Z', en, [], false)) {
          items.push(await vm.invoke(en.className, 'nextElement', '()Ljava/lang/Object;', en, [], false));
        }
        return makeList(vm, items);
      },
    },
  });

  // UUID, Random, Base64, Locale, Properties, Pattern/Matcher
  vm.defineHostClass({
    name: 'java/util/UUID',
    interfaces: ['java/io/Serializable', 'java/lang/Comparable'],
    methods: {
      'randomUUID()Ljava/util/UUID;': (vm) => {
        const s = typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
            const r = (Math.random() * 16) | 0;
            return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
          });
        return vm.newObject('java/util/UUID', s);
      },
      'fromString(Ljava/lang/String;)Ljava/util/UUID;': (vm, _s, [s]) => vm.newObject('java/util/UUID', vm.readString(s)),
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData),
      'equals(Ljava/lang/Object;)Z': (vm, self, [o]) => (o && o.className === 'java/util/UUID' && o.nativeData === self.nativeData ? 1 : 0),
      'hashCode()I': (vm, self) => {
        let h = 0;
        for (let i = 0; i < self.nativeData.length; i++) h = (Math.imul(31, h) + self.nativeData.charCodeAt(i)) | 0;
        return h;
      },
    },
  });

  vm.defineHostClass({
    name: 'java/util/Locale',
    staticFields: {
      ROOT: vm.newObject('java/util/Locale', 'root'),
      ENGLISH: vm.newObject('java/util/Locale', 'en'),
      US: vm.newObject('java/util/Locale', 'en-US'),
    },
    methods: {
      'getDefault()Ljava/util/Locale;': (vm) => vm.newObject('java/util/Locale', 'en-US'),
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData),
    },
  });

  vm.defineHostClass({
    name: 'java/util/Random',
    methods: {
      '<init>()V': (vm, self) => { self.nativeData = {}; },
      '<init>(J)V': (vm, self, [seed]) => { self.nativeData = { seed }; },
      'nextInt()I': () => (Math.random() * 0xffffffff) | 0,
      'nextInt(I)I': (vm, _s, [bound]) => Math.floor(Math.random() * bound) | 0,
      'nextDouble()D': () => Math.random(),
      'nextBoolean()Z': () => (Math.random() < 0.5 ? 1 : 0),
    },
  });

  vm.defineHostClass({
    name: 'java/util/Base64',
    methods: {
      'getEncoder()Ljava/util/Base64$Encoder;': (vm) => vm.newObject('java/util/Base64$Encoder', { url: false }),
      'getUrlEncoder()Ljava/util/Base64$Encoder;': (vm) => vm.newObject('java/util/Base64$Encoder', { url: true }),
      'getDecoder()Ljava/util/Base64$Decoder;': (vm) => vm.newObject('java/util/Base64$Decoder', { url: false }),
      'getUrlDecoder()Ljava/util/Base64$Decoder;': (vm) => vm.newObject('java/util/Base64$Decoder', { url: true }),
    },
  });
  vm.defineHostClass({
    name: 'java/util/Base64$Encoder',
    methods: {
      'encodeToString([B)Ljava/lang/String;': (vm, self, [arr]) => {
        const u8 = new Uint8Array(arr.data.buffer, arr.data.byteOffset, arr.data.byteLength);
        let bin = '';
        for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
        let b64 = btoa(bin);
        if (self.nativeData.url) b64 = b64.replace(/\+/g, '-').replace(/\//g, '_');
        return vm.newString(b64);
      },
    },
  });
  vm.defineHostClass({
    name: 'java/util/Base64$Decoder',
    methods: {
      'decode(Ljava/lang/String;)[B': (vm, self, [s]) => {
        let str = vm.readString(s);
        if (self.nativeData.url) str = str.replace(/-/g, '+').replace(/_/g, '/');
        const bin = atob(str);
        const arr = vm.newArray('B', bin.length);
        for (let i = 0; i < bin.length; i++) arr.data[i] = (bin.charCodeAt(i) << 24) >> 24;
        return arr;
      },
    },
  });

  // Regex
  vm.defineHostClass({
    name: 'java/util/regex/Pattern',
    methods: {
      'compile(Ljava/lang/String;)Ljava/util/regex/Pattern;': (vm, _s, [p]) => vm.newObject('java/util/regex/Pattern', { source: vm.readString(p), flags: '' }),
      'compile(Ljava/lang/String;I)Ljava/util/regex/Pattern;': (vm, _s, [p, flags]) => vm.newObject('java/util/regex/Pattern', { source: vm.readString(p), flags: (flags & 2) ? 'i' : '' }),
      'matcher(Ljava/lang/CharSequence;)Ljava/util/regex/Matcher;': async (vm, self, [cs]) => {
        const input = await vm.toJavaString(cs);
        return vm.newObject('java/util/regex/Matcher', { source: self.nativeData.source, flags: self.nativeData.flags, input, match: null, regex: new RegExp(self.nativeData.source, self.nativeData.flags + 'g') });
      },
    },
  });
  vm.defineHostClass({
    name: 'java/util/regex/Matcher',
    methods: {
      'matches()Z': (vm, self) => {
        const m = new RegExp(`^(?:${self.nativeData.source})$`, self.nativeData.flags).exec(self.nativeData.input);
        self.nativeData.match = m;
        return m ? 1 : 0;
      },
      'find()Z': (vm, self) => {
        const m = self.nativeData.regex.exec(self.nativeData.input);
        self.nativeData.match = m;
        return m ? 1 : 0;
      },
      'group()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.match?.[0] ?? ''),
      'group(I)Ljava/lang/String;': (vm, self, [i]) => (self.nativeData.match?.[i] !== undefined ? vm.newString(self.nativeData.match[i]) : null),
      'replaceAll(Ljava/lang/String;)Ljava/lang/String;': (vm, self, [rep]) => vm.newString(self.nativeData.input.replace(new RegExp(self.nativeData.source, self.nativeData.flags + 'g'), vm.readString(rep))),
    },
  });

  // Atomics & CompletableFuture
  vm.defineHostClass({
    name: 'java/util/concurrent/atomic/AtomicInteger',
    superClass: 'java/lang/Number',
    methods: {
      '<init>()V': (vm, self) => { self.nativeData = 0; },
      '<init>(I)V': (vm, self, [v]) => { self.nativeData = toInt32(v); },
      'get()I': (vm, self) => self.nativeData | 0,
      'set(I)V': (vm, self, [v]) => { self.nativeData = toInt32(v); },
      'incrementAndGet()I': (vm, self) => { self.nativeData = (self.nativeData + 1) | 0; return self.nativeData; },
      'getAndIncrement()I': (vm, self) => { const p = self.nativeData; self.nativeData = (p + 1) | 0; return p; },
      'decrementAndGet()I': (vm, self) => { self.nativeData = (self.nativeData - 1) | 0; return self.nativeData; },
      'addAndGet(I)I': (vm, self, [d]) => { self.nativeData = (self.nativeData + d) | 0; return self.nativeData; },
      'compareAndSet(II)Z': (vm, self, [exp, upd]) => { if (self.nativeData === exp) { self.nativeData = toInt32(upd); return 1; } return 0; },
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(String(self.nativeData)),
    },
  });

  vm.defineHostClass({
    name: 'java/util/concurrent/atomic/AtomicLong',
    superClass: 'java/lang/Number',
    methods: {
      '<init>()V': (vm, self) => { self.nativeData = 0n; },
      '<init>(J)V': (vm, self, [v]) => { self.nativeData = toInt64(v); },
      'get()J': (vm, self) => toInt64(self.nativeData),
      'set(J)V': (vm, self, [v]) => { self.nativeData = toInt64(v); },
      'incrementAndGet()J': (vm, self) => { self.nativeData = toInt64(self.nativeData + 1n); return self.nativeData; },
      'getAndIncrement()J': (vm, self) => { const p = self.nativeData; self.nativeData = toInt64(p + 1n); return p; },
      'decrementAndGet()J': (vm, self) => { self.nativeData = toInt64(self.nativeData - 1n); return self.nativeData; },
      'addAndGet(J)J': (vm, self, [d]) => { self.nativeData = toInt64(self.nativeData + d); return self.nativeData; },
      'compareAndSet(JJ)Z': (vm, self, [exp, upd]) => { if (self.nativeData === exp) { self.nativeData = toInt64(upd); return 1; } return 0; },
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(String(self.nativeData)),
    },
  });

  vm.defineHostClass({
    name: 'java/util/concurrent/atomic/AtomicBoolean',
    methods: {
      '<init>()V': (vm, self) => { self.nativeData = false; },
      '<init>(Z)V': (vm, self, [v]) => { self.nativeData = Boolean(v); },
      'get()Z': (vm, self) => (self.nativeData ? 1 : 0),
      'set(Z)V': (vm, self, [v]) => { self.nativeData = Boolean(v); },
      'compareAndSet(ZZ)Z': (vm, self, [exp, upd]) => { if (self.nativeData === Boolean(exp)) { self.nativeData = Boolean(upd); return 1; } return 0; },
    },
  });

  vm.defineHostClass({
    name: 'java/util/concurrent/atomic/AtomicReference',
    methods: {
      '<init>()V': (vm, self) => { self.nativeData = null; },
      '<init>(Ljava/lang/Object;)V': (vm, self, [v]) => { self.nativeData = v; },
      'get()Ljava/lang/Object;': (vm, self) => self.nativeData,
      'set(Ljava/lang/Object;)V': (vm, self, [v]) => { self.nativeData = v; },
      'getAndSet(Ljava/lang/Object;)Ljava/lang/Object;': (vm, self, [v]) => { const p = self.nativeData; self.nativeData = v; return p; },
      'compareAndSet(Ljava/lang/Object;Ljava/lang/Object;)Z': (vm, self, [exp, upd]) => { if (self.nativeData === exp) { self.nativeData = upd; return 1; } return 0; },
    },
  });

  vm.defineHostClass({
    name: 'java/util/concurrent/CompletableFuture',
    interfaces: ['java/util/concurrent/CompletionStage'],
    methods: {
      '<init>()V': (vm, self) => { self.nativeData = { value: null, done: false }; },
      'completedFuture(Ljava/lang/Object;)Ljava/util/concurrent/CompletableFuture;': (vm, _s, [v]) => vm.newObject('java/util/concurrent/CompletableFuture', { value: v, done: true }),
      'supplyAsync(Ljava/util/function/Supplier;)Ljava/util/concurrent/CompletableFuture;': async (vm, _s, [sup]) => {
        const val = await vm.invoke(sup.className, 'get', '()Ljava/lang/Object;', sup, [], false);
        return vm.newObject('java/util/concurrent/CompletableFuture', { value: val, done: true });
      },
      'thenApply(Ljava/util/function/Function;)Ljava/util/concurrent/CompletableFuture;': async (vm, self, [fn]) => {
        const val = await vm.invoke(fn.className, 'apply', '(Ljava/lang/Object;)Ljava/lang/Object;', fn, [self.nativeData.value], false);
        return vm.newObject('java/util/concurrent/CompletableFuture', { value: val, done: true });
      },
      'get()Ljava/lang/Object;': (vm, self) => self.nativeData.value,
      'join()Ljava/lang/Object;': (vm, self) => self.nativeData.value,
      'complete(Ljava/lang/Object;)Z': (vm, self, [v]) => { self.nativeData.value = v; self.nativeData.done = true; return 1; },
      'isDone()Z': (vm, self) => (self.nativeData.done ? 1 : 0),
    },
  });
  vm.defineHostClass({ name: 'java/util/concurrent/CompletionStage', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT });

  // java.util.ServiceLoader, ServiceLoader$Provider, and ServiceConfigurationError
  // Reads real META-INF/services/<fqcn> descriptors from the loaded JAR, validates and loads each
  // provider class, and invokes its real no-arg constructor (or public static provider() method).
  vm.defineHostClass({
    name: 'java/util/ServiceConfigurationError',
    superClass: 'java/lang/Error',
  });

  const throwServiceConfigError = (vm, msg, causeJavaObj = null) => {
    const err = vm.createJavaThrown('java/util/ServiceConfigurationError', msg);
    if (causeJavaObj) err.javaObject.fields.cause = causeJavaObj;
    throw err;
  };

  const readServiceProviderNames = (vm, serviceInternalName) => {
    const serviceBinaryName = serviceInternalName.replace(/\//g, '.');
    const resourcePath = `META-INF/services/${serviceBinaryName}`;
    const text = vm.jar?.readText(resourcePath);
    if (!text) return [];
    const names = [];
    const seen = new Set();
    const cleanText = text.replace(/^\uFEFF/, '');
    for (const rawLine of cleanText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
      const hashIdx = rawLine.indexOf('#');
      const clean = (hashIdx >= 0 ? rawLine.slice(0, hashIdx) : rawLine).trim();
      if (!clean) continue;
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(clean)) {
        throwServiceConfigError(vm, `${serviceBinaryName}: Illegal provider-class name: ${clean}`);
      }
      if (!seen.has(clean)) {
        seen.add(clean);
        names.push(clean);
      }
    }
    return names;
  };

  const ensureProviderNamesLoaded = (vm, loaderState) => {
    if (loaderState.providerNames === null) {
      loaderState.providerNames = readServiceProviderNames(vm, loaderState.serviceInternalName);
      vm.trace(
        `ServiceLoader(${loaderState.serviceInternalName.replace(/\//g, '.')}): discovered ${loaderState.providerNames.length} provider(s)`
      );
    }
    return loaderState.providerNames;
  };

  const resolveServiceProviderClass = (vm, serviceInternalName, providerBinaryName) => {
    const serviceBinaryName = serviceInternalName.replace(/\//g, '.');
    const providerInternal = providerBinaryName.replace(/\./g, '/');
    if (!vm.hasClass(providerInternal)) {
      throwServiceConfigError(vm, `${serviceBinaryName}: Provider ${providerBinaryName} not found`);
    }
    const cls = vm.loadClassSync(providerInternal);
    if (!cls) {
      throwServiceConfigError(vm, `${serviceBinaryName}: Provider ${providerBinaryName} could not be loaded`);
    }
    if (!vm.isAssignableFrom(providerInternal, serviceInternalName)) {
      throwServiceConfigError(vm, `${serviceBinaryName}: Provider ${providerBinaryName} not a subtype`);
    }
    return { cls, providerInternal };
  };

  const instantiateServiceProvider = async (vm, serviceInternalName, providerBinaryName) => {
    const serviceBinaryName = serviceInternalName.replace(/\//g, '.');
    const { providerInternal } = resolveServiceProviderClass(vm, serviceInternalName, providerBinaryName);

    let cls;
    try {
      cls = await vm.ensureInitialized(providerInternal);
    } catch (err) {
      if (err instanceof JavaThrown) {
        throwServiceConfigError(
          vm,
          `${serviceBinaryName}: Provider ${providerBinaryName} failed during class initialization`,
          err.javaObject
        );
      }
      throw err;
    }

    // Java 9+ static factory method: public static <S> provider()
    let providerFactory = null;
    for (const m of cls.methods.values()) {
      if (
        m.name === 'provider'
        && m.descriptor
        && m.descriptor.startsWith('()L')
        && (m.isNativeHost || ((m.accessFlags & ACC.PUBLIC) && (m.accessFlags & ACC.STATIC)))
      ) {
        providerFactory = m;
        break;
      }
    }

    if (providerFactory) {
      let inst;
      try {
        inst = await vm.invoke(providerInternal, 'provider', providerFactory.descriptor, null, [], true);
      } catch (err) {
        if (err instanceof JavaThrown) {
          throwServiceConfigError(
            vm,
            `${serviceBinaryName}: Provider ${providerBinaryName}.provider() threw an exception`,
            err.javaObject
          );
        }
        throw err;
      }
      if (inst === null || inst === undefined) {
        throwServiceConfigError(vm, `${serviceBinaryName}: Provider ${providerBinaryName}.provider() returned null`);
      }
      if (!vm.isInstanceOf(inst, serviceInternalName)) {
        throwServiceConfigError(vm, `${serviceBinaryName}: Provider ${providerBinaryName}.provider() returned non-subtype`);
      }
      return inst;
    }

    if (cls.accessFlags & (ACC.INTERFACE | ACC.ABSTRACT)) {
      throwServiceConfigError(vm, `${serviceBinaryName}: Provider ${providerBinaryName} cannot be instantiated (abstract/interface)`);
    }

    const ctor = cls.methods.get('<init>()V') || (cls.isHost ? cls.methods.get('<init>') : null);
    if (!ctor) {
      throwServiceConfigError(vm, `${serviceBinaryName}: Provider ${providerBinaryName} has no zero-argument constructor`);
    }
    if (!ctor.isNativeHost && !(ctor.accessFlags & ACC.PUBLIC)) {
      throwServiceConfigError(vm, `${serviceBinaryName}: Provider ${providerBinaryName} zero-argument constructor is not public`);
    }

    try {
      return await vm.newInstance(providerInternal, '()V', []);
    } catch (err) {
      if (err instanceof JavaThrown) {
        throwServiceConfigError(
          vm,
          `${serviceBinaryName}: Provider ${providerBinaryName} could not be instantiated`,
          err.javaObject
        );
      }
      throw err;
    }
  };

  vm.defineHostClass({
    name: 'java/util/ServiceLoader$Provider',
    accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
    interfaces: ['java/util/function/Supplier'],
    methods: {
      'type()Ljava/lang/Class;': (vm, self) => {
        const { providerInternal } = resolveServiceProviderClass(
          vm,
          self.nativeData.serviceInternalName,
          self.nativeData.providerBinaryName
        );
        return vm.getClassObject(providerInternal);
      },
      'get()Ljava/lang/Object;': async (vm, self) => {
        return await instantiateServiceProvider(
          vm,
          self.nativeData.serviceInternalName,
          self.nativeData.providerBinaryName
        );
      },
    },
  });

  vm.defineHostClass({
    name: 'java/util/ServiceLoader$LazyIterator',
    interfaces: ['java/util/Iterator'],
    methods: {
      'hasNext()Z': (vm, self) => {
        const state = self.nativeData.loader.nativeData;
        const names = ensureProviderNamesLoaded(vm, state);
        return self.nativeData.index < names.length ? 1 : 0;
      },
      'next()Ljava/lang/Object;': async (vm, self) => {
        const state = self.nativeData.loader.nativeData;
        const names = ensureProviderNamesLoaded(vm, state);
        if (self.nativeData.index >= names.length) {
          throw vm.createJavaThrown('java/util/NoSuchElementException', 'No more service providers');
        }
        const idx = self.nativeData.index++;
        if (self.nativeData.generation === state.generation && idx < state.cachedInstances.length && state.cachedInstances[idx] !== undefined) {
          return state.cachedInstances[idx];
        }
        const inst = await instantiateServiceProvider(vm, state.serviceInternalName, names[idx]);
        if (self.nativeData.generation === state.generation) {
          state.cachedInstances[idx] = inst;
        }
        return inst;
      },
      'remove()V': (vm) => {
        throw vm.createJavaThrown('java/lang/UnsupportedOperationException', 'ServiceLoader iterator does not support remove()');
      },
      'forEachRemaining(Ljava/util/function/Consumer;)V': async (vm, self, [consumer]) => {
        while (await vm.invoke(self.className, 'hasNext', '()Z', self, [], false)) {
          const item = await vm.invoke(self.className, 'next', '()Ljava/lang/Object;', self, [], false);
          await vm.invoke(consumer.className, 'accept', '(Ljava/lang/Object;)V', consumer, [item], false);
        }
      },
    },
  });

  const createServiceLoader = (vm, serviceCls, classLoader = null) => {
    if (!serviceCls) {
      throw vm.createJavaThrown('java/lang/NullPointerException', 'Service interface cannot be null');
    }
    return vm.newObject('java/util/ServiceLoader', {
      serviceInternalName: serviceCls.nativeData,
      classLoader,
      providerNames: null,
      cachedInstances: [],
      generation: 0,
    });
  };

  vm.defineHostClass({
    name: 'java/util/ServiceLoader',
    interfaces: ['java/lang/Iterable'],
    methods: {
      'load(Ljava/lang/Class;)Ljava/util/ServiceLoader;': (vm, _s, [serviceCls]) => createServiceLoader(vm, serviceCls, null),
      'load(Ljava/lang/Class;Ljava/lang/ClassLoader;)Ljava/util/ServiceLoader;': (vm, _s, [serviceCls, cl]) => createServiceLoader(vm, serviceCls, cl),
      'loadInstalled(Ljava/lang/Class;)Ljava/util/ServiceLoader;': (vm, _s, [serviceCls]) => createServiceLoader(vm, serviceCls, null),
      'iterator()Ljava/util/Iterator;': (vm, self) => vm.newObject('java/util/ServiceLoader$LazyIterator', {
        loader: self,
        index: 0,
        generation: self.nativeData.generation,
      }),
      'findFirst()Ljava/util/Optional;': async (vm, self) => {
        const iter = vm.newObject('java/util/ServiceLoader$LazyIterator', {
          loader: self,
          index: 0,
          generation: self.nativeData.generation,
        });
        const has = await vm.invoke(iter.className, 'hasNext', '()Z', iter, [], false);
        if (!has) return emptyOpt;
        const first = await vm.invoke(iter.className, 'next', '()Ljava/lang/Object;', iter, [], false);
        return vm.newObject('java/util/Optional', { value: first });
      },
      'stream()Ljava/util/stream/Stream;': (vm, self) => {
        const names = ensureProviderNamesLoaded(vm, self.nativeData);
        const providers = names.map((providerBinaryName) => vm.newObject('java/util/ServiceLoader$Provider', {
          serviceInternalName: self.nativeData.serviceInternalName,
          providerBinaryName,
        }));
        return makeStream(vm, providers);
      },
      'reload()V': (vm, self) => {
        self.nativeData.generation++;
        self.nativeData.providerNames = null;
        self.nativeData.cachedInstances = [];
      },
      'toString()Ljava/lang/String;': (vm, self) => {
        return vm.newString(`java.util.ServiceLoader[${self.nativeData.serviceInternalName.replace(/\//g, '.')}]`);
      },
    },
  });
}
