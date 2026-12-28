// Code Service for JarArchive (modeled on apk-browser-lab's src/code-service.js).
// Supports both full Browser JS VM runs AND inspect-only JAR sessions (for Local Java mode).
// Operations: 'search', 'class-tree', 'class-info', 'disassemble', 'decompile',
// 'decompile-drop', 'decompile-load', 'java-outline', 'read-file', 'files'.
// Pure ES module: zero DOM dependencies, zero Node-only APIs, zero process.*.

import { isLibraryPackage } from '../zip/jar-reader.js';
import {
  ACC,
  CP,
  parseClassFile,
  decodeInstructions,
  disassembleClassStructured,
  disassembleMethodStructured,
  formatFlags,
  formatAnnotation,
} from './classfile.js';
import { formatType } from './descriptors.js';
import { decompileClass } from './decompiler.js';

export const CODE_LIMITS = Object.freeze({
  decompileCache: 16,
  decompileLines: 400_000,
  classCache: 256,
  sliceMs: 30,
  results: 200,
  textBytes: 4 * 1024 * 1024,
  hexBytes: 64 * 1024,
  queryChars: 200,
});

export const CODE_SEARCH_KINDS = ['class', 'method', 'field', 'string', 'file'];

const now = () => globalThis.performance?.now?.() ?? Date.now();
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });

const IMAGE_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
};

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Normalizes 'Lpkg/Foo;', 'pkg.Foo', or 'pkg/Foo' to internal name 'pkg/Foo'. */
export function normalizeInternalName(input) {
  let s = String(input ?? '').trim();
  if (s.endsWith('.class')) s = s.slice(0, -6);
  if (s.startsWith('L') && s.endsWith(';')) s = s.slice(1, -1);
  return s.replace(/\./g, '/');
}

export function internalToDescriptor(internal) {
  return `L${internal};`;
}

export function internalToDotted(internal) {
  return internal.replace(/\//g, '.');
}

function queryWords(query) {
  return String(query ?? '')
    .slice(0, CODE_LIMITS.queryChars)
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (/^L[\w$]+\//.test(w) ? w.slice(1).replace(/;$/, '') : w).toLowerCase().replaceAll('/', '.'));
}

function matchesWords(haystack, words) {
  for (let i = 0; i < words.length; i++) {
    if (!haystack.includes(words[i])) return false;
  }
  return true;
}

function asUtf8Text(bytes) {
  if (bytes.length > CODE_LIMITS.textBytes) return null;
  let text;
  try {
    text = utf8Fatal.decode(bytes);
  } catch {
    return null;
  }
  let control = 0;
  const sampleLen = Math.min(text.length, 65536);
  for (let i = 0; i < sampleLen; i++) {
    const c = text.charCodeAt(i);
    if (c === 0 || (c < 0x20 && c !== 9 && c !== 10 && c !== 13 && c !== 12)) control++;
  }
  return control > sampleLen / 100 ? null : text;
}

function hexDump(bytes, limit = CODE_LIMITS.hexBytes) {
  const lines = [];
  const n = Math.min(bytes.length, limit);
  for (let at = 0; at < n; at += 16) {
    const row = bytes.subarray(at, Math.min(n, at + 16));
    const hex = [...row].map((b) => b.toString(16).padStart(2, '0')).join(' ').padEnd(47);
    const ascii = [...row].map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${at.toString(16).padStart(8, '0')}  ${hex}  ${ascii}`);
  }
  if (bytes.length > n) lines.push(`… ${bytes.length - n} more bytes`);
  return lines.join('\n');
}

/**
 * Creates a Code Service instance bound to a JarArchive (and optional Jvm for override/mock badges).
 */
export function createCodeService(source) {
  const jar = source?.jar ?? source;
  const vm = source?.vm ?? null;
  if (!jar || typeof jar.readBytes !== 'function') {
    throw fail('no-jar', 'No JAR archive is loaded.');
  }

  const classCache = new Map();      // internalName -> parsed ClassFile (LRU)
  const decompileCache = new Map();  // internalName -> { stamp, result, lines } (LRU)
  const treeCache = new Map();       // includeLibs (bool) -> Map<pkg, { classes, subs }>
  let sortedFilesCache = null;

  function getClassFile(descriptorOrName) {
    const internal = normalizeInternalName(descriptorOrName);
    if (!internal) throw fail('no-class', 'No class name provided.');
    let cf = classCache.get(internal);
    if (cf) {
      // Refresh LRU position
      classCache.delete(internal);
      classCache.set(internal, cf);
      return { internal, cf };
    }
    const bytes = jar.readClassBytes(internal);
    if (!bytes) {
      throw fail('no-class', `Class not found in JAR: ${internalToDotted(internal)}`);
    }
    cf = parseClassFile(bytes);
    classCache.set(internal, cf);
    if (classCache.size > CODE_LIMITS.classCache) {
      const oldest = classCache.keys().next().value;
      classCache.delete(oldest);
    }
    return { internal, cf };
  }

  function getOverrideStamp(internal) {
    if (!vm?.methodOverrides?.size) return '';
    const dotted = internalToDotted(internal);
    const hits = [];
    for (const key of vm.methodOverrides.keys()) {
      if (key.startsWith(`${internal}#`) || key.startsWith(`${dotted}#`)) hits.push(key);
    }
    return hits.sort().join('|');
  }

  function modifiedMethodKeys(internal) {
    const set = new Set();
    if (!vm?.methodOverrides?.size) return set;
    const dotted = internalToDotted(internal);
    for (const key of vm.methodOverrides.keys()) {
      if (key.startsWith(`${internal}#`) || key.startsWith(`${dotted}#`)) {
        const hash = key.indexOf('#');
        set.add(key.slice(hash + 1));
      }
    }
    return set;
  }

  function isMethodModified(modSet, m) {
    if (!modSet.size) return null;
    if (modSet.has(`${m.name}${m.descriptor}`) || modSet.has(m.name)) return 'override';
    return null;
  }

  function getFileList(includeClasses = false) {
    if (!includeClasses && sortedFilesCache) return sortedFilesCache;
    const out = [];
    for (const [path, entry] of jar.entries) {
      if (!includeClasses && path.endsWith('.class') && !path.startsWith('META-INF/versions/')) continue;
      out.push({ path, size: entry.uncompSize });
    }
    out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    if (!includeClasses) sortedFilesCache = out;
    return out;
  }

  function buildClassTreeMap(includeLibraries) {
    if (treeCache.has(includeLibraries)) return treeCache.get(includeLibraries);
    const map = new Map();
    const ensure = (pkg) => {
      let node = map.get(pkg);
      if (!node) {
        node = { classes: [], subs: new Map() };
        map.set(pkg, node);
      }
      return node;
    };
    ensure('');

    for (const internal of jar.classNames) {
      const lib = isLibraryPackage(internal);
      if (!includeLibraries && lib) continue;
      const slash = internal.lastIndexOf('/');
      const pkg = slash < 0 ? '' : internal.slice(0, slash);
      const simple = slash < 0 ? internal : internal.slice(slash + 1);
      const node = ensure(pkg);
      node.classes.push({
        descriptor: internalToDescriptor(internal),
        internalName: internal,
        name: simple,
        fullName: internalToDotted(internal),
        library: lib,
        framework: lib,
        file: jar.fileName,
      });

      let child = pkg;
      while (child) {
        const cut = child.lastIndexOf('/');
        const parent = cut < 0 ? '' : child.slice(0, cut);
        const up = ensure(parent);
        up.subs.set(child, (up.subs.get(child) ?? 0) + 1);
        child = parent;
      }
    }

    for (const node of map.values()) {
      node.classes.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    }
    treeCache.set(includeLibraries, map);
    return map;
  }

  function classTree(pkg = '', options = {}) {
    const includeLibraries = Boolean(options.includeLibraries ?? options.framework);
    const map = buildClassTreeMap(includeLibraries);
    const key = String(pkg ?? '').replaceAll('.', '/').replace(/^\/+|\/+$/g, '');
    const node = map.get(key);
    if (!node) {
      return { package: key, includeLibraries, framework: includeLibraries, packages: [], classes: [] };
    }
    const packages = [...node.subs]
      .map(([path, count]) => ({ name: path.slice(path.lastIndexOf('/') + 1), path, count }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return {
      package: key,
      includeLibraries,
      framework: includeLibraries,
      packages,
      classes: node.classes,
    };
  }

  function search(query, options = {}) {
    const words = queryWords(query);
    const kindsReq = Array.isArray(options.kinds) ? options.kinds : CODE_SEARCH_KINDS;
    const wanted = CODE_SEARCH_KINDS.filter((k) => kindsReq.includes(k));
    const includeLibraries = Boolean(options.includeLibraries ?? options.framework);
    const max = Math.max(1, Math.min(CODE_LIMITS.results, Number(options.limit) || 100));
    const sliceMs = Math.max(1, Math.min(500, Number(options.sliceMs) || CODE_LIMITS.sliceMs));
    const started = now();
    const results = [];

    if (!words.length || !wanted.length) {
      return { results, cursor: null, ms: 0 };
    }

    const searchKey = `${words.join(' ')}|${wanted.join(',')}|${includeLibraries}`;
    let at = options.cursor && options.cursor.key === searchKey
      ? { ...options.cursor }
      : { key: searchKey, kind: 0, i: 0 };

    const timeUp = () => results.length >= max || (now() - started) > sliceMs;
    const out = (done = false) => ({
      results,
      cursor: done ? null : at,
      ms: Math.round((now() - started) * 10) / 10,
    });

    const classList = includeLibraries
      ? jar.classNames
      : jar.classNames.filter((c) => !isLibraryPackage(c));
    const joined = words.join(' ');

    while (at.kind < wanted.length) {
      const kind = wanted[at.kind];

      if (kind === 'file') {
        const files = getFileList(false);
        for (; at.i < files.length; at.i++) {
          if ((at.i & 255) === 0 && timeUp()) return out(false);
          const f = files[at.i];
          const hay = f.path.toLowerCase().replaceAll('/', '.');
          if (!matchesWords(hay, words)) continue;
          results.push({ kind: 'file', path: f.path, size: f.size });
          if (results.length >= max) {
            at.i++;
            return out(false);
          }
        }
        at = { key: searchKey, kind: at.kind + 1, i: 0 };
        continue;
      }

      if (kind === 'class') {
        const batch = [];
        for (; at.i < classList.length; at.i++) {
          if ((at.i & 511) === 0 && timeUp()) break;
          const internal = classList[at.i];
          const dotted = internalToDotted(internal);
          const lower = dotted.toLowerCase();
          if (!matchesWords(lower, words)) continue;
          const simple = lower.slice(lower.lastIndexOf('.') + 1);
          const lib = isLibraryPackage(internal);
          batch.push({
            kind: 'class',
            descriptor: internalToDescriptor(internal),
            internalName: internal,
            name: dotted,
            library: lib,
            framework: lib,
            file: jar.fileName,
            _rank: simple.startsWith(joined) ? 0 : simple.includes(joined) ? 1 : 2,
          });
          if (results.length + batch.length >= max) {
            at.i++;
            break;
          }
        }
        batch.sort((a, b) => a._rank - b._rank);
        for (const item of batch) {
          delete item._rank;
          results.push(item);
        }
        if (at.i >= classList.length) {
          at = { key: searchKey, kind: at.kind + 1, i: 0 };
        }
        if (timeUp()) return out(false);
        continue;
      }

      // method, field, or string: inspect parsed class files in slices
      for (; at.i < classList.length; at.i++) {
        if ((at.i & 15) === 0 && timeUp()) return out(false);
        const internal = classList[at.i];
        let cf;
        try {
          cf = getClassFile(internal).cf;
        } catch {
          continue;
        }
        const desc = internalToDescriptor(internal);
        const dotted = internalToDotted(internal);
        const lib = isLibraryPackage(internal);

        if (kind === 'method') {
          for (const m of cf.methods) {
            const hay = `${dotted}.${m.name}${m.descriptor}`.toLowerCase().replaceAll('/', '.');
            if (!matchesWords(hay, words)) continue;
            results.push({
              kind: 'method',
              descriptor: desc,
              internalName: internal,
              className: dotted,
              name: m.name,
              methodDescriptor: m.descriptor,
              signature: m.descriptor,
              key: `${desc}->${m.name}${m.descriptor}`,
              library: lib,
              framework: lib,
              file: jar.fileName,
            });
            if (results.length >= max) {
              at.i++;
              return out(false);
            }
          }
        } else if (kind === 'field') {
          for (const f of cf.fields) {
            const hay = `${dotted}.${f.name}:${f.descriptor}`.toLowerCase().replaceAll('/', '.');
            if (!matchesWords(hay, words)) continue;
            results.push({
              kind: 'field',
              descriptor: desc,
              internalName: internal,
              className: dotted,
              name: f.name,
              type: f.descriptor,
              key: `${desc}->${f.name}:${f.descriptor}`,
              library: lib,
              framework: lib,
              file: jar.fileName,
            });
            if (results.length >= max) {
              at.i++;
              return out(false);
            }
          }
        } else if (kind === 'string') {
          const matchedCp = new Set();
          for (let ci = 1; ci < cf.constantPool.length; ci++) {
            const e = cf.constantPool[ci];
            if (e && e.tag === CP.STRING && typeof e.value === 'string') {
              if (matchesWords(e.value.toLowerCase(), words)) matchedCp.add(ci);
            }
          }
          if (!matchedCp.size) continue;
          const emittedStrings = new Set();
          for (const m of cf.methods) {
            if (!m.code) continue;
            const insns = decodeInstructions(m.code, cf.constantPool);
            for (const ins of insns) {
              if ((ins.op === 0x12 || ins.op === 0x13) && matchedCp.has(ins.cpIndex)) {
                emittedStrings.add(ins.cpIndex);
                results.push({
                  kind: 'string',
                  value: ins.cpEntry.value,
                  descriptor: desc,
                  internalName: internal,
                  className: dotted,
                  method: m.name,
                  signature: m.descriptor,
                  key: `${desc}->${m.name}${m.descriptor}`,
                  pc: ins.pc,
                  library: lib,
                  framework: lib,
                  file: jar.fileName,
                });
                if (results.length >= max) {
                  at.i++;
                  return out(false);
                }
              }
            }
          }
          // Any remaining constant pool strings (e.g. static final ConstantValue fields)
          for (const ci of matchedCp) {
            if (emittedStrings.has(ci)) continue;
            results.push({
              kind: 'string',
              value: cf.constantPool[ci].value,
              descriptor: desc,
              internalName: internal,
              className: dotted,
              method: null,
              signature: null,
              key: null,
              pc: -1,
              library: lib,
              framework: lib,
              file: jar.fileName,
            });
            if (results.length >= max) {
              at.i++;
              return out(false);
            }
          }
        }
      }
      at = { key: searchKey, kind: at.kind + 1, i: 0 };
    }

    return out(true);
  }

  function classInfo(descriptor) {
    const { internal, cf } = getClassFile(descriptor);
    const desc = internalToDescriptor(internal);
    const modSet = modifiedMethodKeys(internal);
    const lib = isLibraryPackage(internal);

    return {
      descriptor: desc,
      internalName: internal,
      name: internalToDotted(internal),
      file: jar.fileName,
      library: lib,
      framework: lib,
      javaRelease: cf.javaRelease,
      majorVersion: cf.majorVersion,
      minorVersion: cf.minorVersion,
      flags: formatFlags(cf.accessFlags, false),
      accessFlags: cf.accessFlags,
      superclass: cf.superClass ? internalToDescriptor(cf.superClass) : null,
      superclassName: cf.superClass ? internalToDotted(cf.superClass) : null,
      interfaces: cf.interfaces.map(internalToDescriptor),
      interfaceNames: cf.interfaces.map(internalToDotted),
      source: cf.sourceFile,
      annotations: cf.annotations.map(formatAnnotation),
      recordComponents: cf.recordComponents || null,
      fields: cf.fields.map((f) => ({
        name: f.name,
        descriptor: f.descriptor,
        type: formatType(f.descriptor),
        flags: formatFlags(f.accessFlags, false),
        static: Boolean(f.accessFlags & ACC.STATIC),
        value: f.constantValue !== undefined ? String(f.constantValue) : null,
        annotations: f.annotations.map(formatAnnotation),
        key: `${desc}->${f.name}:${f.descriptor}`,
      })),
      methods: cf.methods.map((m) => ({
        name: m.name,
        descriptor: m.descriptor,
        signature: m.descriptor,
        genericSignature: m.signature || null,
        key: `${desc}->${m.name}${m.descriptor}`,
        flags: formatFlags(m.accessFlags, true),
        static: Boolean(m.accessFlags & ACC.STATIC),
        hasCode: Boolean(m.code),
        native: Boolean(m.accessFlags & ACC.NATIVE),
        abstract: Boolean(m.accessFlags & ACC.ABSTRACT),
        maxStack: m.code?.maxStack ?? 0,
        maxLocals: m.code?.maxLocals ?? 0,
        codeLength: m.code?.code?.length ?? 0,
        tries: m.code?.exceptionTable?.length ?? 0,
        parameters: m.parameters || [],
        annotations: m.annotations.map(formatAnnotation),
        modified: isMethodModified(modSet, m),
      })),
    };
  }

  function disassemble(descriptor, { method = null } = {}) {
    const { internal, cf } = getClassFile(descriptor);
    const desc = internalToDescriptor(internal);
    const lib = isLibraryPackage(internal);
    const modSet = modifiedMethodKeys(internal);
    const out = disassembleClassStructured(cf);
    const methods = out.methods.map((m) => ({
      ...m,
      modified: isMethodModified(modSet, m),
    }));
    const result = {
      descriptor: desc,
      internalName: internal,
      name: internalToDotted(internal),
      file: jar.fileName,
      library: lib,
      framework: lib,
      text: out.text,
      lineCount: out.lineCount,
      pcOfLine: out.pcOfLine,
      methodOfLine: out.methodOfLine,
      methods,
    };

    if (method) {
      const mText = typeof method === 'object' ? `${method.name || ''}${method.descriptor || method.signature || ''}` : String(method);
      const body = mText.includes('->') ? mText.slice(mText.indexOf('->') + 2) : mText;
      const paren = body.indexOf('(');
      const wantName = paren < 0 ? body : body.slice(0, paren);
      const wantDesc = paren < 0 ? null : body.slice(paren);
      const idx = cf.methods.findIndex((m) => m.name === wantName && (!wantDesc || m.descriptor === wantDesc || m.descriptor.startsWith(wantDesc)));
      if (idx < 0) throw fail('no-method', `Method not found: ${internalToDotted(internal)}.${body}`);
      const dm = disassembleMethodStructured(cf, cf.methods[idx]);
      result.method = { index: idx, key: dm.key, text: dm.lines.join('\n') };
    }
    return result;
  }

  function trimDecompileCache() {
    let totalLines = 0;
    for (const e of decompileCache.values()) totalLines += e.lines;
    while (
      decompileCache.size > CODE_LIMITS.decompileCache
      || (decompileCache.size > 1 && totalLines > CODE_LIMITS.decompileLines)
    ) {
      const [oldestKey, oldestVal] = decompileCache.entries().next().value;
      totalLines -= oldestVal.lines;
      decompileCache.delete(oldestKey);
    }
  }

  function decompile(descriptor) {
    const { internal, cf } = getClassFile(descriptor);
    const stamp = getOverrideStamp(internal);
    let cached = decompileCache.get(internal);
    if (cached && cached.stamp !== stamp) {
      decompileCache.delete(internal);
      cached = null;
    }
    if (cached) {
      decompileCache.delete(internal);
      decompileCache.set(internal, cached);
      return cached.result;
    }

    const desc = internalToDescriptor(internal);
    const lib = isLibraryPackage(internal);
    const modSet = modifiedMethodKeys(internal);
    const modifiedKeys = new Set();
    for (const m of cf.methods) {
      if (isMethodModified(modSet, m)) modifiedKeys.add(`${desc}->${m.name}${m.descriptor}`);
    }

    const out = decompileClass(cf, { modified: modifiedKeys });
    const result = {
      done: true,
      descriptor: desc,
      internalName: internal,
      name: internalToDotted(internal),
      file: jar.fileName,
      library: lib,
      framework: lib,
      text: out.text,
      lineCount: out.lineCount,
      pcsOfLine: out.pcsOfLine,
      lineOfPc: out.lineOfPc,
      methodOfLine: out.methodOfLine,
      methods: out.methods.map((m) => ({ ...m, modified: modifiedKeys.has(m.key) ? 'override' : null })),
      typeRefs: out.typeRefs,
      stats: out.stats,
    };

    decompileCache.set(internal, { stamp, result, lines: out.lineCount });
    trimDecompileCache();
    return result;
  }

  function dropDecompiled() {
    const dropped = decompileCache.size;
    decompileCache.clear();
    return { dropped };
  }

  function readFile(path) {
    const name = String(path ?? '');
    if (!jar.has(name)) {
      throw fail('no-file', `No such JAR entry: ${name}`);
    }
    const bytes = jar.readBytes(name);
    const base = { path: name, size: bytes.length, truncated: false, editable: false, edited: false };
    const dot = name.lastIndexOf('.');
    const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
    if (IMAGE_MIME[ext] && ext !== 'svg') {
      return { ...base, kind: 'image', mime: IMAGE_MIME[ext], bytes: bytes.slice() };
    }
    const text = asUtf8Text(bytes);
    if (text !== null) {
      return { ...base, kind: 'text', text };
    }
    return { ...base, kind: 'hex', text: hexDump(bytes), truncated: bytes.length > CODE_LIMITS.hexBytes };
  }

  function files(options = {}) {
    return { files: getFileList(Boolean(options.includeClasses)) };
  }

  return {
    jar,
    search,
    classTree,
    classInfo,
    disassemble,
    decompile,
    dropDecompiled,
    readFile,
    files,
  };
}

/**
 * Dispatches one Code Service operation (matching apk-browser-lab's runCodeService contract).
 */
export function runCodeService(serviceOrSource, op, args = {}) {
  const svc = typeof serviceOrSource?.disassemble === 'function'
    ? serviceOrSource
    : createCodeService(serviceOrSource);
  const a = args && typeof args === 'object' ? args : {};
  switch (op) {
    case 'search': return svc.search(a.query, a);
    case 'class-tree': return svc.classTree(a.package ?? a.pkg ?? '', a);
    case 'class-info': return svc.classInfo(a.descriptor ?? a.className ?? a.name);
    case 'disassemble': return svc.disassemble(a.descriptor ?? a.className ?? a.name, a);
    case 'decompile': return svc.decompile(a.descriptor ?? a.className ?? a.name, a);
    case 'java-outline': return svc.decompile(a.descriptor ?? a.className ?? a.name, a);
    case 'decompile-drop': return svc.dropDecompiled();
    case 'decompile-load': return { loaded: true };
    case 'read-file': return svc.readFile(a.path ?? a.name);
    case 'files': return svc.files(a);
    default:
      throw fail('bad-args', `Unknown code-service operation: ${String(op).slice(0, 40)}`);
  }
}
