// Micronaut Browser Lab Code Browser (modeled on apk-browser-lab's Code Browser).
// Virtualized class/file tree, stepped search, Java (decompiled) / Bytecode / Info tabs,
// gutter with 1-based line numbers, hex pc badges & debugger markers, clickable type references,
// find-in-file (Ctrl/Cmd+F), and Back navigation (Alt+Left).
// Zero external dependencies; DOM-only via `root`; browser-safe.

const LINE_H = 19;
const ROW_H = 24;
const OVERSCAN = 12;
const MAX_RESULTS = 2000;
const AUTO_RESULTS = 350;
const VIEW_KEY = 'mlab.code.view.v1';
const MARKER_KIND = /^[\w-]{1,32}$/;

const KIND_LABEL = {
  class: 'Classes',
  method: 'Methods',
  field: 'Fields',
  string: 'Strings',
  file: 'Files',
};

const JAVA_KEYWORDS = new Set(
  'abstract assert boolean break byte case catch char class continue default do double else enum extends final finally float for if implements import instanceof int interface long native new package private protected public record return sealed short static strictfp super switch synchronized this throw throws transient try var void volatile while yield permits'.split(' ')
);
const JAVA_LITERALS = new Set(['true', 'false', 'null']);
const BYTECODE_SECTIONS = /^(?:public|private|protected|abstract|final|static|synchronized|native|synthetic|bridge|interface|enum|class|record|@|Method|Field|Constant|LineNumberTable|LocalVariableTable|Exception|StackMapTable)/;

export function toDescriptor(name) {
  const s = String(name ?? '').trim();
  if (!s) return '';
  if (s.startsWith('L') && s.endsWith(';')) return s;
  return `L${s.replaceAll('.', '/')};`;
}

export function toInternal(name) {
  const s = String(name ?? '').trim();
  if (!s) return '';
  if (s.startsWith('L') && s.endsWith(';')) return s.slice(1, -1);
  return s.replaceAll('.', '/');
}

export function toDotted(name) {
  const s = String(name ?? '').trim();
  if (!s) return '';
  if (s.startsWith('L') && s.endsWith(';')) return s.slice(1, -1).replaceAll('/', '.');
  return s.replaceAll('/', '.');
}

export function simpleName(name) {
  const d = toDotted(name);
  return d.slice(d.lastIndexOf('.') + 1);
}

export function canonicalMethodKey(keyOrDesc, methodName = null, signature = null) {
  if (methodName !== null && methodName !== undefined) {
    return `${toDescriptor(keyOrDesc)}->${methodName}${signature ?? ''}`;
  }
  const s = String(keyOrDesc ?? '').trim();
  if (!s) return '';
  if (s.includes('->')) {
    const idx = s.indexOf('->');
    return `${toDescriptor(s.slice(0, idx))}->${s.slice(idx + 2)}`;
  }
  if (s.includes('#')) {
    const idx = s.indexOf('#');
    return `${toDescriptor(s.slice(0, idx))}->${s.slice(idx + 1)}`;
  }
  return s;
}

export function ownerOfMethodKey(key) {
  const s = String(key ?? '').trim();
  const arrow = s.indexOf('->');
  if (arrow > 0) return toDescriptor(s.slice(0, arrow));
  const hash = s.indexOf('#');
  if (hash > 0) return toDescriptor(s.slice(0, hash));
  return null;
}

function parseMethodSpec(method) {
  if (method === null || method === undefined) return null;
  if (typeof method === 'object') {
    const sig = method.signature ?? method.descriptor ?? null;
    return {
      key: method.key ? canonicalMethodKey(method.key) : null,
      name: method.name ?? null,
      signature: sig,
    };
  }
  const raw = String(method).trim();
  let body = raw;
  if (raw.includes('->')) body = raw.slice(raw.indexOf('->') + 2);
  else if (raw.includes('#')) body = raw.slice(raw.indexOf('#') + 1);
  const open = body.indexOf('(');
  return {
    key: raw.includes('->') || raw.includes('#') ? canonicalMethodKey(raw) : null,
    name: open < 0 ? body : body.slice(0, open),
    signature: open < 0 ? null : body.slice(open),
  };
}

function sizeText(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '';
  const v = Number(n);
  if (v < 1024) return `${v} B`;
  if (v < 1048576) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1048576).toFixed(1)} MB`;
}

/** Syntax tokenizer returning [[start, end, kind]] for a single visible line. */
export function tokenizeViewLine(line, language) {
  const out = [];
  if (!line) return out;
  if (language === 'java') {
    for (const m of line.matchAll(/\/\/.*$|\/\*.*?\*\/|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|@[A-Za-z_][\w$.]*|[A-Za-z_$][\w$]*|\b0x[0-9a-fA-F_]+|\b\d[\w.]*/g)) {
      const t = m[0];
      const c = t[0];
      const end = m.index + t.length;
      const kind = c === '/' ? 'comment'
        : (c === '"' || c === "'") ? 'string'
        : c === '@' ? 'annotation'
        : (c >= '0' && c <= '9') ? 'number'
        : JAVA_LITERALS.has(t) ? 'literal'
        : JAVA_KEYWORDS.has(t) ? 'keyword'
        : (/^\s*\(/.test(line.slice(end)) && !/\bnew\s+(?:[\w$]+\.)*$/.test(line.slice(0, m.index))) ? 'method'
        : /^[A-Z][A-Z0-9_]+$/.test(t) ? 'constant'
        : /^[A-Z]/.test(t) ? 'type'
        : null;
      if (kind) out.push([m.index, end, kind]);
    }
    return out;
  }
  if (language === 'bytecode') {
    for (const m of line.matchAll(/\/\/.*$|"(?:[^"\\]|\\.)*"|L[a-zA-Z0-9_$/]+;|@[A-Za-z0-9_.$]+|\b(?:invokevirtual|invokespecial|invokestatic|invokeinterface|invokedynamic|new|newarray|anewarray|checkcast|instanceof|getfield|putfield|getstatic|putstatic|athrow|return|ireturn|lreturn|freturn|dreturn|areturn|goto|ifeq|ifne|iflt|ifge|ifgt|ifle|if_icmpeq|if_icmpne|if_icmplt|if_icmpge|if_icmpgt|if_icmple|if_acmpeq|if_acmpne|ifnull|ifnonnull|tableswitch|lookupswitch|monitorenter|monitorexit|ldc|ldc_w|ldc2_w|aload|iload|lload|fload|dload|astore|istore|lstore|fstore|dstore|aload_\d|iload_\d|lload_\d|fload_\d|dload_\d|astore_\d|istore_\d|lstore_\d|fstore_\d|dstore_\d|dup|dup_x1|dup2|pop|pop2|swap|bipush|sipush|iconst_m1|iconst_\d|lconst_\d|fconst_\d|dconst_\d|aconst_null|iinc|iadd|isub|imul|idiv|irem|ladd|lsub|lmul|ldiv|dadd|dsub|dmul|ddiv|arraylength|aaload|aastore|iaload|iastore|nop)\b|\b(?:public|private|protected|static|final|abstract|synchronized|native|interface|class|enum|record|extends|implements|throws)\b|#\d+|\b\d+\b/g)) {
      const t = m[0];
      const c = t[0];
      const end = m.index + t.length;
      const kind = t.startsWith('//') ? 'comment'
        : c === '"' ? 'string'
        : c === '@' ? 'annotation'
        : c === 'L' && t.endsWith(';') ? 'type'
        : c === '#' ? 'constant'
        : (c >= '0' && c <= '9') ? 'number'
        : BYTECODE_SECTIONS.test(t) ? 'keyword'
        : 'method';
      out.push([m.index, end, kind]);
    }
    return out;
  }
  if (language === 'xml') {
    for (const m of line.matchAll(/<\/?[\w:.-]+|\/?>|"[^"]*"|[\w:.-]+(?==)|<!--.*?-->|<\?.*?\?>/g)) {
      const t = m[0];
      const kind = (t.startsWith('<!--') || t.startsWith('<?')) ? 'comment'
        : t[0] === '"' ? 'string'
        : (t[0] === '<' || t.endsWith('>')) ? 'keyword'
        : 'key';
      out.push([m.index, m.index + t.length, kind]);
    }
    return out;
  }
  if (language === 'yaml' || language === 'properties') {
    if (/^\s*#/.test(line)) { out.push([0, line.length, 'comment']); return out; }
    const m = /^(\s*)([^:=\s][^:=]*?)([:=])(.*)$/.exec(line);
    if (m) {
      const keyStart = m[1].length;
      const keyEnd = keyStart + m[2].length;
      out.push([keyStart, keyEnd, 'key']);
      const valStart = keyEnd + 1;
      if (m[4].trim()) out.push([valStart, line.length, 'string']);
    }
    return out;
  }
  if (language === 'json') {
    for (const m of line.matchAll(/"(?:[^"\\]|\\.)*"(?=\s*:)|"(?:[^"\\]|\\.)*"|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g)) {
      const t = m[0];
      const end = m.index + t.length;
      const kind = t[0] === '"' ? (/^\s*:/.test(line.slice(end)) ? 'key' : 'string')
        : (t === 'true' || t === 'false' || t === 'null') ? 'literal'
        : 'number';
      out.push([m.index, end, kind]);
    }
    return out;
  }
  if (language === 'hex') {
    const m = /^([0-9a-f]{8})/.exec(line);
    if (m) out.push([0, 8, 'comment']);
  }
  return out;
}

function bytecodeReferences(line) {
  const out = [];
  if (!line) return out;
  const commentIdx = line.indexOf('//');
  const code = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
  // Match JVM descriptors Lpkg/Name; or dotted/slashed class references like pkg/Class.method:(sig)ret
  for (const m of code.matchAll(/\bL([a-zA-Z0-9_$]+(?:\/[a-zA-Z0-9_$]+)+);|\b([a-z][a-z0-9_]*(?:\/[a-zA-Z0-9_$]+)+)(?:\.([a-zA-Z0-9_$<>]+)(?::(\([^)]*\)[^\s,;]+))?)?/g)) {
    if (m[1]) {
      out.push({ kind: 'class', descriptor: `L${m[1]};`, start: m.index, end: m.index + m[0].length });
    } else if (m[2]) {
      const desc = `L${m[2]};`;
      if (m[3] && m[4]) {
        out.push({ kind: 'method', descriptor: desc, name: m[3], signature: m[4], start: m.index, end: m.index + m[0].length });
      } else {
        out.push({ kind: 'class', descriptor: desc, start: m.index, end: m.index + m[0].length });
      }
    }
  }
  return out;
}

function fileLanguage(path, kind) {
  if (kind === 'xml' || /\.(xml|html|xhtml|svg)$/i.test(path)) return 'xml';
  if (kind === 'hex') return 'hex';
  if (/\.json$/i.test(path)) return 'json';
  if (/\.(ya?ml|properties|conf|mf)$/i.test(path)) return 'yaml';
  if (/\.java$/i.test(path)) return 'java';
  return 'text';
}

function normalizeDisassembly(out, fallbackDescriptor) {
  const descriptor = toDescriptor(out.descriptor || out.className || fallbackDescriptor);
  const name = out.name || toDotted(descriptor);
  const text = String(out.text ?? '');
  const lines = text.split('\n');
  const rawMethods = Array.isArray(out.methods) ? out.methods : [];

  const methods = rawMethods.map((m) => {
    const signature = m.signature ?? m.descriptor ?? '';
    const key = canonicalMethodKey(m.key || `${descriptor}->${m.name}${signature}`);
    let pcToLine = [];
    if (Array.isArray(m.pcToLine)) {
      pcToLine = m.pcToLine.map(([pc, l]) => [Number(pc), Number(l)]);
    } else if (m.pcToLine && typeof m.pcToLine === 'object') {
      pcToLine = Object.entries(m.pcToLine).map(([pc, l]) => [Number(pc), Number(l)]);
    }
    pcToLine.sort((a, b) => a[0] - b[0]);
    const startLine = Number.isInteger(m.startLine) ? m.startLine : (pcToLine[0]?.[1] ?? 0);
    const endLine = Number.isInteger(m.endLine) ? m.endLine : (pcToLine.at(-1)?.[1] ?? startLine);
    return {
      key,
      name: m.name,
      signature,
      flags: m.flags || '',
      startLine,
      endLine,
      hasCode: m.hasCode !== undefined ? Boolean(m.hasCode) : pcToLine.length > 0,
      pcToLine,
      modified: m.modified || null,
    };
  });

  let pcOfLine;
  if (out.pcOfLine && out.pcOfLine.length === lines.length) {
    pcOfLine = Int32Array.from(out.pcOfLine);
  } else {
    pcOfLine = new Int32Array(lines.length).fill(-1);
    for (const m of methods) {
      for (const [pc, line] of m.pcToLine) {
        if (line >= 0 && line < lines.length && pcOfLine[line] < 0) pcOfLine[line] = pc;
      }
    }
  }

  let methodOfLine;
  if (out.methodOfLine && out.methodOfLine.length === lines.length) {
    methodOfLine = Int32Array.from(out.methodOfLine);
  } else {
    methodOfLine = new Int32Array(lines.length).fill(-1);
    methods.forEach((m, idx) => {
      for (let l = Math.max(0, m.startLine); l <= Math.min(lines.length - 1, m.endLine); l++) {
        methodOfLine[l] = idx;
      }
    });
  }

  return {
    descriptor,
    name,
    file: out.file || out.source || `${simpleName(descriptor)}.class`,
    library: Boolean(out.library ?? out.framework),
    bytecode: { lines, language: 'bytecode', pcOfLine, methodOfLine, methods },
  };
}

function normalizeDecompile(out, descriptor) {
  const text = String(out.text ?? '');
  const lines = text.split('\n');
  const lineCount = out.lineCount ?? lines.length;
  const rawMethods = Array.isArray(out.methods) ? out.methods : [];

  const methods = rawMethods.map((m) => {
    const signature = m.signature ?? m.descriptor ?? '';
    const key = canonicalMethodKey(m.key || `${descriptor}->${m.name}${signature}`);
    return {
      key,
      rawKey: m.key || key,
      name: m.name,
      signature,
      startLine: Number.isInteger(m.startLine) ? m.startLine : 0,
      endLine: Number.isInteger(m.endLine) ? m.endLine : 0,
      hasCode: m.hasCode !== undefined ? Boolean(m.hasCode) : true,
      ok: m.ok !== false,
      fallback: Boolean(m.fallback),
      reason: m.reason || null,
      pcToLine: Array.isArray(m.pcToLine) ? m.pcToLine : null,
      modified: m.modified || null,
    };
  });

  const rawKeyToCanon = new Map();
  for (const m of methods) {
    rawKeyToCanon.set(m.key, m.key);
    rawKeyToCanon.set(m.rawKey, m.key);
  }

  // Normalize methodOfLine
  let methodOfLine;
  if (out.methodOfLine && out.methodOfLine.length === lines.length) {
    methodOfLine = Int32Array.from(out.methodOfLine);
  } else {
    methodOfLine = new Int32Array(lines.length).fill(-1);
    methods.forEach((m, idx) => {
      for (let l = Math.max(0, m.startLine); l <= Math.min(lines.length - 1, m.endLine); l++) {
        methodOfLine[l] = idx;
      }
    });
  }

  // Normalize lineOfPc: { [canonicalMethodKey]: { [pc]: 0-based line } }
  const lineOfPc = {};
  if (out.lineOfPc && typeof out.lineOfPc === 'object') {
    for (const [k, map] of Object.entries(out.lineOfPc)) {
      const ck = rawKeyToCanon.get(k) || canonicalMethodKey(k);
      lineOfPc[ck] = { ...(map || {}) };
    }
  }
  for (const m of methods) {
    if (!lineOfPc[m.key] && Array.isArray(m.pcToLine)) {
      const map = {};
      for (const [pc, l] of m.pcToLine) map[Number(pc)] = Number(l);
      lineOfPc[m.key] = map;
    }
  }

  // Normalize pcsOfLine: per 0-based line -> null or [canonicalMethodKey, firstPc, ...pcs]
  const pcsOfLine = new Array(lines.length).fill(null);
  const pcOfLine = new Int32Array(lines.length).fill(-1);
  if (Array.isArray(out.pcsOfLine)) {
    for (let i = 0; i < Math.min(out.pcsOfLine.length, lines.length); i++) {
      const entry = out.pcsOfLine[i];
      if (!entry) continue;
      if (Array.isArray(entry) && typeof entry[0] === 'string' && entry.length >= 2) {
        const ck = rawKeyToCanon.get(entry[0]) || canonicalMethodKey(entry[0]);
        const pcs = [...new Set(entry.slice(1).map(Number).filter((x) => Number.isFinite(x) && x >= 0))];
        if (pcs.length) {
          pcsOfLine[i] = [ck, pcs[0], ...pcs];
          pcOfLine[i] = pcs[0];
        }
      } else if (Array.isArray(entry) && entry.length > 0 && typeof entry[0] === 'number') {
        const mIdx = methodOfLine[i];
        const ck = mIdx >= 0 ? methods[mIdx]?.key : null;
        if (ck) {
          const pcs = [...new Set(entry.map(Number).filter((x) => Number.isFinite(x) && x >= 0))];
          if (pcs.length) {
            pcsOfLine[i] = [ck, pcs[0], ...pcs];
            pcOfLine[i] = pcs[0];
          }
        }
      } else if (entry && typeof entry === 'object' && Array.isArray(entry.pcs) && entry.pcs.length) {
        const ck = rawKeyToCanon.get(entry.key || entry.method) || canonicalMethodKey(entry.key || entry.method);
        const pcs = [...new Set(entry.pcs.map(Number).filter((x) => Number.isFinite(x) && x >= 0))];
        if (ck && pcs.length) {
          pcsOfLine[i] = [ck, pcs[0], ...pcs];
          pcOfLine[i] = pcs[0];
        }
      }
    }
  } else {
    // Derive pcsOfLine from lineOfPc
    const byLine = new Map();
    for (const [ck, map] of Object.entries(lineOfPc)) {
      for (const [pcStr, lineNum] of Object.entries(map)) {
        const l = Number(lineNum);
        const pc = Number(pcStr);
        if (l < 0 || l >= lines.length) continue;
        let bucket = byLine.get(l);
        if (!bucket) byLine.set(l, (bucket = { key: ck, pcs: [] }));
        bucket.pcs.push(pc);
      }
    }
    for (const [l, bucket] of byLine) {
      bucket.pcs.sort((a, b) => a - b);
      pcsOfLine[l] = [bucket.key, bucket.pcs[0], ...bucket.pcs];
      pcOfLine[l] = bucket.pcs[0];
    }
  }

  return {
    lines,
    lineCount,
    language: 'java',
    pcOfLine,
    pcsOfLine,
    lineOfPc,
    methodOfLine,
    methods,
    typeRefs: out.typeRefs || null,
    stats: out.stats || null,
  };
}

export function createCodeBrowser({
  root,
  vm,
  trace = () => {},
  isVisible = () => !root.hidden,
  onEnsureVisible = () => {},
  onToggleDebugger = null,
  storage = (() => { try { return globalThis.localStorage ?? null; } catch { return null; } })(),
  win = globalThis.window,
  doc = globalThis.document,
}) {
  const savedView = (() => {
    try { return storage?.getItem?.(VIEW_KEY) === 'bytecode' ? 'bytecode' : 'java'; } catch { return 'java'; }
  })();

  const h = (tag, props = {}, ...children) => {
    const el = doc.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const child of children.flat()) {
      if (child !== null && child !== undefined && child !== false) el.append(child);
    }
    return el;
  };

  const S = {
    attached: false,
    jarFileName: null,
    side: 'classes',
    query: '',
    includeLibraries: false,
    search: null,
    searchSeq: 0,
    tree: [],
    treeLoaded: new Map(),
    expanded: new Set(),
    files: null,
    fileExpanded: new Set(),
    doc: null,
    tab: savedView,
    preferred: savedView,
    fellBack: false,
    history: [],
    selection: { line: -1 },
    markers: new Map(),
    gutterListeners: new Set(),
    openListeners: new Set(),
    find: { query: '', hits: [], at: -1, hitsByLine: null },
  };

  // Code service caller with graceful fallback if Worker is pre-merge
  async function callCodeService(op, args = {}) {
    if (typeof vm?.codeService === 'function') {
      return vm.codeService(op, args);
    }
    if (typeof vm?.call === 'function') {
      try {
        return await vm.call('codeService', { op, args });
      } catch (err) {
        // Fallback to legacy worker actions if codeService isn't wired yet
        if (op === 'class-tree') {
          const legacy = await vm.call('listCode', { includeLibraries: Boolean(args.includeLibraries) });
          return buildTreeNodeFromList(legacy.classes || [], args.package || '');
        }
        if (op === 'files') {
          const legacy = await vm.call('listCode', { includeLibraries: false });
          return { files: (legacy.resources || []).map((p) => ({ path: p, size: null })) };
        }
        if (op === 'disassemble') {
          const internal = args.internalName || toInternal(args.descriptor || args.className);
          const legacy = await vm.call('inspectCode', { kind: 'class', name: internal });
          return { descriptor: toDescriptor(internal), name: toDotted(internal), text: legacy.text, methods: legacy.methods || [] };
        }
        if (op === 'read-file') {
          const legacy = await vm.call('inspectCode', { kind: 'resource', name: args.path });
          return { path: args.path, text: legacy.text, size: (legacy.text || '').length, kind: 'text' };
        }
        throw err;
      }
    }
    throw Object.assign(new Error('No JAR loaded for code inspection.'), { code: 'no-jar' });
  }

  function buildTreeNodeFromList(classList, pkgPath) {
    const prefix = pkgPath ? `${pkgPath}/` : '';
    const pkgCounts = new Map();
    const classes = [];
    for (const raw of classList) {
      const internal = toInternal(raw);
      if (prefix && !internal.startsWith(prefix)) continue;
      const rest = prefix ? internal.slice(prefix.length) : internal;
      const slash = rest.indexOf('/');
      if (slash < 0) {
        classes.push({ name: rest, descriptor: `L${internal};`, className: internal.replaceAll('/', '.') });
      } else {
        const sub = rest.slice(0, slash);
        pkgCounts.set(sub, (pkgCounts.get(sub) || 0) + 1);
      }
    }
    const packages = [...pkgCounts.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, count]) => ({ name, path: prefix ? `${pkgPath}/${name}` : name, count }));
    classes.sort((a, b) => a.name.localeCompare(b.name));
    return { packages, classes };
  }

  // ---- Markup ----
  const query = h('input', {
    class: 'cb-query',
    type: 'search',
    placeholder: 'Search classes, methods, fields, strings, files…',
    title: 'Search classes, methods, fields, string constants and JAR files',
    'aria-label': 'Search classes, methods, fields, strings and files',
    spellcheck: 'false',
    autocomplete: 'off',
  });
  const libsBox = h('input', { type: 'checkbox', class: 'cb-libs' });
  const modeButtons = [
    { id: 'classes', label: 'Classes' },
    { id: 'files', label: 'Files' },
  ].map((m) => h('button', {
    type: 'button',
    class: 'cb-mode',
    role: 'tab',
    'data-mode': m.id,
    'aria-selected': String(m.id === 'classes'),
    text: m.label,
  }));

  const list = h('div', { class: 'cb-list', role: 'listbox', tabindex: '0', 'aria-label': 'Classes' });
  const listSpacer = h('div', { class: 'cb-spacer' });
  const listRows = h('div', { class: 'cb-rows' });
  list.append(listSpacer, listRows);
  const sideStatus = h('p', { class: 'cb-side-status', role: 'status' });

  const side = h('div', { class: 'cb-side' },
    h('div', { class: 'cb-search' },
      query,
      h('label', { class: 'cb-check', title: 'Include library & Micronaut framework classes in tree and search' }, libsBox, ' Include library classes')
    ),
    h('div', { class: 'cb-modes', role: 'tablist', 'aria-label': 'Browse JAR' }, ...modeButtons),
    list,
    sideStatus
  );

  const title = h('div', { class: 'cb-title', text: 'Code Browser' });
  const meta = h('div', { class: 'cb-meta' });
  const tabs = [
    { id: 'java', label: 'Java', title: 'Decompiled readable Java (breakpoints & statement stepping work on its lines)' },
    { id: 'bytecode', label: 'Bytecode', title: 'Exact disassembled JVM bytecode with pc offsets' },
    { id: 'info', label: 'Info', title: 'Class hierarchy, flags, annotations, fields and methods' },
  ].map((t) => h('button', {
    type: 'button',
    class: 'cb-tab',
    role: 'tab',
    'data-tab': t.id,
    'aria-selected': String(t.id === savedView),
    title: t.title,
    text: t.label,
  }));

  const backButton = h('button', { type: 'button', class: 'cb-button cb-back', title: 'Back (Alt+Left)', disabled: true, text: '← Back' });
  const findButton = h('button', { type: 'button', class: 'cb-button', title: 'Find in file (Ctrl/Cmd+F)', text: 'Find' });
  const dbgToggleButton = h('button', {
    type: 'button',
    class: 'cb-button cb-dbg-toggle',
    title: 'Show or collapse Debugger sidebar',
    'aria-pressed': 'true',
    text: 'Debugger',
    onclick: () => {
      const collapsed = body.classList.toggle('dbg-collapsed');
      dbgToggleButton.setAttribute('aria-pressed', String(!collapsed));
      onToggleDebugger?.(!collapsed);
    },
  });

  const head = h('div', { class: 'cb-head' },
    backButton,
    h('div', { class: 'cb-heading' }, title, meta),
    h('div', { class: 'cb-tabs', role: 'tablist', 'aria-label': 'Code view' }, ...tabs),
    h('div', { class: 'cb-actions' }, findButton, dbgToggleButton)
  );

  const findInput = h('input', { class: 'cb-find-input', type: 'search', placeholder: 'Find in file…', 'aria-label': 'Find in file', spellcheck: 'false' });
  const findCount = h('span', { class: 'cb-find-count', 'aria-live': 'polite' });
  const findBar = h('div', { class: 'cb-find', hidden: true },
    findInput,
    h('button', { type: 'button', class: 'cb-button', title: 'Previous (Shift+Enter)', 'aria-label': 'Previous match', text: '↑', onclick: () => findStep(-1) }),
    h('button', { type: 'button', class: 'cb-button', title: 'Next (Enter)', 'aria-label': 'Next match', text: '↓', onclick: () => findStep(1) }),
    findCount,
    h('button', { type: 'button', class: 'cb-button', 'aria-label': 'Close find', text: '×', onclick: () => closeFind() })
  );

  const view = h('div', { class: 'cb-view', tabindex: '0', role: 'document', 'aria-label': 'Code viewer' });
  const viewSpacer = h('div', { class: 'cb-spacer' });
  const viewRows = h('div', { class: 'cb-rows cb-code' });
  view.append(viewSpacer, viewRows);

  const info = h('div', { class: 'cb-info', hidden: true });
  const empty = h('div', { class: 'cb-empty' },
    h('p', { class: 'cb-empty-title', text: 'Open a Micronaut JAR to browse its Java code & bytecode.' }),
    h('p', { text: 'Search classes, methods, fields, strings or files, click gutter lines to set breakpoints, and step through execution.' })
  );

  const stage = h('div', { class: 'cb-stage' }, view, info, empty);
  const main = h('div', { class: 'cb-main' }, head, findBar, stage);
  const body = h('div', { class: 'cb-body' }, side, main);
  root.replaceChildren(body);

  // ---- Virtualized rendering ----
  const raf = typeof win?.requestAnimationFrame === 'function' ? (fn) => win.requestAnimationFrame(fn) : (fn) => setTimeout(fn, 16);
  let listFrame = false;
  let viewFrame = false;
  const scheduleList = () => { if (!isVisible()) return; if (!listFrame) { listFrame = true; raf(paintList); } };
  const scheduleView = () => { if (!isVisible()) return; if (!viewFrame) { viewFrame = true; raf(paintView); } };
  list.addEventListener('scroll', () => { scheduleList(); maybeMoreResults(); });
  view.addEventListener('scroll', scheduleView);
  if (typeof win?.ResizeObserver === 'function') {
    new win.ResizeObserver(() => { scheduleList(); scheduleView(); }).observe(list);
    new win.ResizeObserver(scheduleView).observe(view);
  }

  // ---- Side tree & search ----
  function sideRows() {
    if (S.query) return S.search?.rows ?? [];
    return S.side === 'files' ? fileRows() : S.tree;
  }

  function paintList() {
    listFrame = false;
    const rows = sideRows();
    const top = list.scrollTop || 0;
    const height = list.clientHeight || 360;
    listSpacer.style.height = `${rows.length * ROW_H}px`;
    const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
    const last = Math.min(rows.length, Math.ceil((top + height) / ROW_H) + OVERSCAN);
    listRows.style.transform = `translateY(${first * ROW_H}px)`;
    const out = [];
    for (let i = first; i < last; i++) out.push(sideRow(rows[i], i));
    listRows.replaceChildren(...out);
  }

  function sideRow(row, index) {
    const el = h('div', {
      class: `cb-row cb-row-${row.type}${row.current ? ' is-current' : ''}`,
      role: row.type === 'header' ? 'presentation' : 'option',
      'data-index': index,
      style: `padding-left:${8 + (row.depth ?? 0) * 14}px`,
    });
    if (row.type === 'header') {
      el.append(h('span', { class: 'cb-row-name', text: row.label }), h('span', { class: 'cb-row-meta', text: row.meta ?? '' }));
      return el;
    }
    if (row.type === 'package' || row.type === 'folder') {
      el.append(h('span', { class: 'cb-twist', 'aria-hidden': 'true', text: row.open ? '▾' : '▸' }));
    } else {
      el.append(h('span', { class: 'cb-twist', 'aria-hidden': 'true' }));
    }
    el.append(h('span', { class: 'cb-row-name', text: row.label }));
    if (row.meta) el.append(h('span', { class: 'cb-row-meta', text: row.meta }));
    if (row.badge) el.append(h('span', { class: `cb-badge cb-badge-${row.badge}`, text: row.badge }));
    if (row.title) el.title = row.title;
    return el;
  }

  list.addEventListener('click', (event) => {
    const rowEl = event.target.closest?.('.cb-row');
    if (!rowEl) return;
    activateRow(sideRows()[Number(rowEl.dataset.index)]);
  });

  list.addEventListener('keydown', (event) => {
    const rows = sideRows();
    if (!rows.length) return;
    let at = rows.findIndex((r) => r.current);
    if (at < 0) at = Math.floor((list.scrollTop || 0) / ROW_H) - 1;
    const move = (d) => {
      let i = at;
      do { i = Math.max(0, Math.min(rows.length - 1, i + d)); } while (rows[i]?.type === 'header' && i > 0 && i < rows.length - 1);
      rows.forEach((r) => { r.current = false; });
      rows[i].current = true;
      const top = i * ROW_H;
      if (top < list.scrollTop) list.scrollTop = top;
      else if (top + ROW_H > list.scrollTop + list.clientHeight) list.scrollTop = top + ROW_H - list.clientHeight;
      scheduleList();
    };
    if (event.key === 'ArrowDown') { event.preventDefault(); move(1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); move(-1); }
    else if (event.key === 'Enter' && at >= 0) { event.preventDefault(); activateRow(rows[at]); }
  });

  async function activateRow(row) {
    if (!row || row.type === 'header') return;
    sideRows().forEach((r) => { r.current = r === row; });
    scheduleList();
    if (row.type === 'package') {
      if (S.expanded.has(row.path)) S.expanded.delete(row.path);
      else S.expanded.add(row.path);
      await rebuildTree().catch((err) => setSideStatus(err.message));
      return;
    }
    if (row.type === 'folder') {
      if (S.fileExpanded.has(row.path)) S.fileExpanded.delete(row.path);
      else S.fileExpanded.add(row.path);
      scheduleList();
      return;
    }
    if (row.type === 'more') { continueSearch(true); return; }
    if (row.type === 'class') return open(row.descriptor);
    if (row.type === 'method') return open(row.descriptor, { method: { name: row.name, signature: row.signature } });
    if (row.type === 'field') return open(row.descriptor, { field: row.name });
    if (row.type === 'string') return open(row.descriptor, { method: row.method ? { name: row.method, signature: row.signature } : null, pc: row.pc });
    if (row.type === 'file') return open(row.path);
  }

  async function loadPackage(pkgPath) {
    const key = `${S.includeLibraries ? 'L' : 'A'}:${pkgPath}`;
    if (!S.treeLoaded.has(key)) {
      const raw = await callCodeService('class-tree', {
        package: pkgPath,
        includeLibraries: S.includeLibraries,
        framework: S.includeLibraries,
      });
      if (Array.isArray(raw?.packages) && Array.isArray(raw?.classes)) {
        S.treeLoaded.set(key, raw);
      } else if (Array.isArray(raw?.classes)) {
        S.treeLoaded.set(key, buildTreeNodeFromList(raw.classes, pkgPath));
      } else {
        S.treeLoaded.set(key, { packages: [], classes: [] });
      }
    }
    return S.treeLoaded.get(key);
  }

  async function rebuildTree() {
    if (!S.attached) { S.tree = []; scheduleList(); return; }
    const rows = [];
    const add = async (pkgPath, depth) => {
      const node = await loadPackage(pkgPath);
      for (const p of node.packages || []) {
        let label = p.name;
        let at = p.path;
        let inner = await loadPackage(at);
        while (inner.packages.length === 1 && !inner.classes.length) {
          label += `.${inner.packages[0].name}`;
          at = inner.packages[0].path;
          inner = await loadPackage(at);
        }
        const open = S.expanded.has(at);
        rows.push({ type: 'package', label, path: at, depth, open, meta: p.count !== undefined ? String(p.count) : '' });
        if (open) await add(at, depth + 1);
      }
      for (const c of node.classes || []) {
        const desc = toDescriptor(c.descriptor || c.className || c.name);
        rows.push({
          type: 'class',
          label: (c.name || simpleName(desc)).replaceAll('$', '.'),
          descriptor: desc,
          depth,
          title: toDotted(desc),
          badge: c.library || c.framework ? 'lib' : null,
        });
      }
    };
    await add('', 0);
    // Auto-expand the root package if there's only 1–2 top-level packages and nothing expanded yet
    if (!S.expanded.size && rows.length > 0 && rows.length <= 3 && rows.every((r) => r.type === 'package')) {
      S.expanded.add(rows[0].path);
      return rebuildTree();
    }
    S.tree = rows;
    setSideStatus(rows.length ? '' : 'No classes found in JAR.');
    scheduleList();
  }

  function fileRows() {
    if (!S.files) return [];
    const rows = [];
    const seen = new Set();
    for (const file of S.files) {
      const path = typeof file === 'string' ? file : file.path;
      const size = typeof file === 'string' ? null : (file.size ?? null);
      const parts = path.split('/');
      let visible = true;
      for (let i = 0; i < parts.length - 1 && visible; i++) {
        const folderPath = parts.slice(0, i + 1).join('/');
        if (!seen.has(folderPath)) {
          seen.add(folderPath);
          rows.push({ type: 'folder', label: parts[i], path: folderPath, depth: i, open: S.fileExpanded.has(folderPath) });
        }
        visible = S.fileExpanded.has(folderPath);
      }
      if (visible) {
        rows.push({
          type: 'file',
          label: parts.at(-1),
          path,
          depth: parts.length - 1,
          meta: size !== null ? sizeText(size) : '',
          title: path,
        });
      }
    }
    return rows;
  }

  async function loadFiles() {
    if (!S.attached) return;
    if (!S.files) {
      const res = await callCodeService('files', {});
      S.files = Array.isArray(res) ? res : (res?.files || []);
    }
    scheduleList();
  }

  let searchTimer = null;
  query.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => startSearch(query.value.trim()), 180);
  });
  query.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); list.focus(); }
    if (event.key === 'Escape') { query.value = ''; startSearch(''); }
  });
  libsBox.addEventListener('change', () => {
    S.includeLibraries = libsBox.checked;
    S.treeLoaded.clear();
    if (S.query) startSearch(S.query);
    else if (S.attached) rebuildTree().catch((err) => setSideStatus(err.message));
  });

  function startSearch(text) {
    S.query = text;
    const seq = ++S.searchSeq;
    list.scrollTop = 0;
    if (!text) {
      S.search = null;
      setSideStatus('');
      list.setAttribute('aria-label', S.side === 'files' ? 'Files' : 'Classes');
      scheduleList();
      return;
    }
    list.setAttribute('aria-label', 'Search results');
    S.search = { seq, rows: [], cursor: undefined, count: 0, lastKind: null, running: false };
    scheduleList();
    continueSearch(false);
  }

  async function continueSearch(user) {
    const search = S.search;
    if (!search || search.running || search.cursor === null) return;
    if (!S.attached) { setSideStatus('Open a JAR first.'); return; }
    search.running = true;
    setSideStatus(search.count ? `${search.count} found, searching…` : 'Searching…');
    try {
      while (search === S.search && search.cursor !== null && (user || search.count < AUTO_RESULTS) && search.count < MAX_RESULTS) {
        const step = await callCodeService('search', {
          query: S.query,
          cursor: search.cursor ?? null,
          limit: 200,
          includeLibraries: S.includeLibraries,
          framework: S.includeLibraries,
        });
        if (search !== S.search) return;
        search.rows = search.rows.filter((r) => r.type !== 'more');
        for (const r of step?.results || []) {
          if (r.kind !== search.lastKind) {
            search.rows.push({ type: 'header', label: KIND_LABEL[r.kind] ?? r.kind, kind: r.kind });
            search.lastKind = r.kind;
          }
          search.rows.push(resultRow(r));
          search.count++;
        }
        search.cursor = step?.cursor ?? null;
        updateHeaders(search);
        scheduleList();
        if (!user && search.count >= AUTO_RESULTS) break;
        await new Promise((r) => setTimeout(r, 0));
      }
      if (search.cursor !== null && search.count < MAX_RESULTS) {
        search.rows.push({ type: 'more', label: 'Search more…', depth: 0 });
      }
      setSideStatus(
        search.count
          ? `${search.count}${search.cursor !== null ? '+' : ''} match${search.count === 1 ? '' : 'es'}`
          : `No matches for "${S.query}"${S.includeLibraries ? '' : '. Tick "Include library classes" to search dependencies.'}`
      );
      scheduleList();
    } catch (err) {
      setSideStatus(`Search failed: ${err?.message || err}`);
    } finally {
      search.running = false;
    }
  }

  function updateHeaders(search) {
    const counts = new Map();
    for (const r of search.rows) if (r.type !== 'header' && r.kind) counts.set(r.kind, (counts.get(r.kind) || 0) + 1);
    for (const r of search.rows) if (r.type === 'header') r.meta = String(counts.get(r.kind) || 0);
  }

  function resultRow(r) {
    const desc = r.descriptor ? toDescriptor(r.descriptor) : (r.className ? toDescriptor(r.className) : null);
    const badge = (r.library || r.framework) ? 'lib' : null;
    switch (r.kind) {
      case 'class': {
        const name = r.name || toDotted(desc);
        const cut = name.lastIndexOf('.');
        return {
          type: 'class', kind: 'class',
          label: (cut >= 0 ? name.slice(cut + 1) : name).replaceAll('$', '.'),
          meta: cut > 0 ? name.slice(0, cut) : '',
          descriptor: desc || toDescriptor(name),
          badge, title: name,
        };
      }
      case 'method': {
        const sig = r.signature ?? (String(r.descriptor || '').startsWith('(') ? r.descriptor : '');
        const ownerDesc = r.ownerDescriptor ? toDescriptor(r.ownerDescriptor) : (r.className ? toDescriptor(r.className) : desc);
        return {
          type: 'method', kind: 'method',
          label: `${simpleName(ownerDesc)}.${r.name}${sig}`,
          descriptor: ownerDesc, name: r.name, signature: sig,
          badge, title: r.key || `${toDotted(ownerDesc)}.${r.name}${sig}`,
        };
      }
      case 'field': {
        const ownerDesc = r.ownerDescriptor ? toDescriptor(r.ownerDescriptor) : (r.className ? toDescriptor(r.className) : desc);
        const fieldType = r.type ?? (r.className && r.descriptor ? r.descriptor : '');
        return {
          type: 'field', kind: 'field',
          label: `${simpleName(ownerDesc)}.${r.name}${fieldType ? `:${fieldType}` : ''}`,
          descriptor: ownerDesc, name: r.name,
          badge, title: r.key || `${toDotted(ownerDesc)}.${r.name}`,
        };
      }
      case 'string': {
        const ownerDesc = r.ownerDescriptor ? toDescriptor(r.ownerDescriptor) : (r.className ? toDescriptor(r.className) : desc);
        const val = String(r.value ?? '');
        return {
          type: 'string', kind: 'string',
          label: JSON.stringify(val.length > 100 ? val.slice(0, 100) + '…' : val),
          meta: `${simpleName(ownerDesc)}${r.method ? `.${r.method}` : ''}`,
          descriptor: ownerDesc, method: r.method || null, signature: r.signature || null, pc: r.pc ?? null,
          badge, title: `${toDotted(ownerDesc)}${r.method ? `.${r.method}` : ''}${r.pc !== undefined ? ` @ pc ${r.pc}` : ''}`,
        };
      }
      default:
        return {
          type: 'file', kind: 'file',
          label: r.path || r.name, path: r.path || r.name,
          meta: r.size !== null && r.size !== undefined ? sizeText(r.size) : '',
          badge,
        };
    }
  }

  function maybeMoreResults() {
    const s = S.search;
    if (s && !s.running && s.cursor !== null && list.scrollTop + list.clientHeight > (s.rows.length - 20) * ROW_H) {
      continueSearch(true);
    }
  }

  const setSideStatus = (text) => { sideStatus.textContent = text; };

  for (const btn of modeButtons) {
    btn.addEventListener('click', () => {
      S.side = btn.dataset.mode;
      for (const b of modeButtons) b.setAttribute('aria-selected', String(b.dataset.mode === S.side));
      if (S.query) { query.value = ''; startSearch(''); }
      list.setAttribute('aria-label', S.side === 'files' ? 'Files' : 'Classes');
      list.scrollTop = 0;
      if (S.side === 'files') loadFiles().catch((err) => setSideStatus(err.message));
      else scheduleList();
    });
  }

  // ---- Center viewer ----
  function showStage(which) {
    view.hidden = which !== 'view';
    info.hidden = which !== 'info';
    empty.hidden = which !== 'empty';
  }

  function currentText() {
    const d = S.doc;
    if (!d) return null;
    if (d.kind === 'file') return d.file;
    return S.tab === 'java' ? (d.java ?? d.javaWait ?? null) : d.bytecode;
  }

  function paintView() {
    viewFrame = false;
    const t = currentText();
    if (!t || view.hidden) return;
    const lines = t.lines;
    const top = view.scrollTop || 0;
    const height = view.clientHeight || 360;
    viewSpacer.style.height = `${lines.length * LINE_H + 10}px`;
    const first = Math.max(0, Math.floor(top / LINE_H) - OVERSCAN);
    const last = Math.min(lines.length, Math.ceil((top + height) / LINE_H) + OVERSCAN);
    viewRows.style.transform = `translateY(${first * LINE_H}px)`;
    view.style.setProperty('--cb-digits', String(Math.max(3, String(lines.length).length)));
    const out = [];
    const hitLines = S.find.hitsByLine;
    for (let n = first; n < last; n++) out.push(viewLine(t, n, hitLines?.get(n)));
    viewRows.replaceChildren(...out);
  }

  function viewLine(t, n, hits) {
    const line = t.lines[n];
    const pc = t.pcOfLine ? t.pcOfLine[n] : -1;
    const marker = S.markers.get(n);
    const selected = S.selection.line === n;
    const row = h('div', {
      class: `cb-line${selected ? ' is-selected' : ''}${marker ? ` cb-marker-${marker}` : ''}`,
      'data-line': n,
    });
    const gutter = h('span', {
      class: `cb-gutter${pc >= 0 ? ' has-pc' : ''}`,
      'data-line': n,
      title: pc >= 0
        ? `Line ${n + 1}, bytecode pc ${pc} (0x${pc.toString(16)}) — click to toggle breakpoint, Shift+click for condition/logpoint`
        : `Line ${n + 1}`,
    },
      h('span', { class: 'cb-mark', 'aria-hidden': 'true' }),
      h('span', { class: 'cb-ln', text: String(n + 1) }),
      h('span', { class: 'cb-pc', text: pc >= 0 ? pc.toString(16).padStart(4, '0') : '' })
    );
    const code = h('code', { class: 'cb-text' });
    paintText(code, line, tokenizeViewLine(line, t.language), referencesOf(t, line), hits, n);
    row.append(gutter, code);
    return row;
  }

  function paintText(el, line, tokens, refs, hits, n) {
    if (line.length > 4000) { el.textContent = line.slice(0, 4000) + ' …'; return; }
    const kinds = new Array(line.length).fill('');
    const refAt = new Int16Array(line.length).fill(-1);
    const hitAt = new Uint8Array(line.length);
    for (const [s, e, k] of tokens) for (let i = s; i < e && i < line.length; i++) kinds[i] = k;
    refs.forEach((r, ri) => {
      for (let i = r.start; i < r.end && i < line.length; i++) {
        if (refAt[i] < 0 || (refs[refAt[i]].end - refs[refAt[i]].start) > (r.end - r.start)) refAt[i] = ri;
      }
    });
    for (const [s, e, current] of hits ?? []) for (let i = s; i < e && i < line.length; i++) hitAt[i] = current ? 2 : 1;
    let start = 0;
    for (let i = 1; i <= line.length; i++) {
      if (i < line.length && kinds[i] === kinds[start] && refAt[i] === refAt[start] && hitAt[i] === hitAt[start]) continue;
      const text = line.slice(start, i);
      const cls = [
        kinds[start] && `t-${kinds[start]}`,
        refAt[start] >= 0 && 'cb-ref',
        hitAt[start] && (hitAt[start] === 2 ? 'cb-hit is-current' : 'cb-hit'),
      ].filter(Boolean).join(' ');
      if (cls) {
        const span = h('span', { class: cls, text });
        if (refAt[start] >= 0) { span.dataset.ref = String(refAt[start]); span.dataset.line = String(n); }
        el.append(span);
      } else {
        el.append(text);
      }
      start = i;
    }
    if (!line.length) el.append(' ');
  }

  function referencesOf(t, line) {
    if (t.language === 'bytecode') return bytecodeReferences(line);
    if (t.language !== 'java' || !t.typeRefs) return [];
    const out = [];
    const commentIdx = line.indexOf('//');
    const code = commentIdx < 0 ? line : line.slice(0, commentIdx);
    for (const m of code.matchAll(/"(?:[^"\\]|\\.)*"|\b[A-Z][\w$]*\b/g)) {
      if (m[0][0] === '"') continue;
      const rawRef = t.typeRefs[m[0]];
      if (rawRef) out.push({ kind: 'class', descriptor: toDescriptor(rawRef), start: m.index, end: m.index + m[0].length });
    }
    return out;
  }

  view.addEventListener('click', (event) => {
    const gutter = event.target.closest?.('.cb-gutter');
    const lineEl = event.target.closest?.('.cb-line');
    if (!lineEl) return;
    const n = Number(lineEl.dataset.line);
    if (gutter) { emitGutter(n, event); return; }
    const refEl = event.target.closest?.('.cb-ref');
    if (refEl && !(win?.getSelection?.()?.toString?.())) {
      const t = currentText();
      const ref = referencesOf(t, t.lines[n])[Number(refEl.dataset.ref)];
      if (ref) { goToDefinition(ref); return; }
    }
    select(n);
  });

  view.addEventListener('dblclick', (event) => {
    const lineEl = event.target.closest?.('.cb-line');
    if (!lineEl) return;
    const n = Number(lineEl.dataset.line);
    if (!(n >= 0)) return;
    if (S.tab === 'java' && S.doc?.java) {
      const j = S.doc.java;
      const mIdx = j.methodOfLine?.[n] ?? -1;
      const m = mIdx >= 0 ? j.methods[mIdx] : null;
      if (m) {
        const pc = j.pcOfLine?.[n];
        setTab('bytecode').then(() => revealMethod(m.name, m.signature, pc >= 0 ? pc : null));
      }
    }
  });

  function select(n) {
    S.selection = { line: n };
    scheduleView();
  }

  function methodAtLine(n) {
    const d = S.doc;
    if (!d || d.kind !== 'class' || (S.tab !== 'bytecode' && S.tab !== 'java')) return null;
    const t = S.tab === 'java' ? d.java : d.bytecode;
    const idx = t?.methodOfLine?.[n] ?? -1;
    return idx >= 0 ? t.methods[idx] : null;
  }

  function emitGutter(n, event) {
    const t = currentText();
    const d = S.doc;
    const pc = t?.pcOfLine ? t.pcOfLine[n] : -1;
    const method = methodAtLine(n);
    const detail = {
      line: n + 1,
      pc: pc >= 0 ? pc : null,
      descriptor: d?.descriptor ?? null,
      className: d?.descriptor ? toDotted(d.descriptor) : null,
      path: d?.path ?? null,
      method: method ? { key: method.key, name: method.name, signature: method.signature } : null,
      tab: S.tab,
      shiftKey: Boolean(event?.shiftKey),
      altKey: Boolean(event?.altKey),
    };
    select(n);
    for (const fn of S.gutterListeners) {
      try { fn(detail); } catch (err) { trace(`Code browser: gutter listener failed: ${err?.message ?? err}`); }
    }
  }

  async function goToDefinition(ref) {
    if (ref.kind === 'class') {
      return open(ref.descriptor).catch(() => setNote(`${toDotted(ref.descriptor)} is not present in the JAR (JDK or runtime host class).`));
    }
    let owner = ref.descriptor;
    for (let depth = 0; depth < 10 && owner; depth++) {
      let infoRes;
      try {
        infoRes = await callCodeService('class-info', { descriptor: owner, className: toDotted(owner), internalName: toInternal(owner) });
      } catch {
        break;
      }
      const methods = infoRes?.methods || [];
      const fields = infoRes?.fields || [];
      const found = ref.kind === 'method'
        ? methods.find((m) => m.name === ref.name && (!ref.signature || (m.signature ?? m.descriptor) === ref.signature))
        : fields.find((f) => f.name === ref.name);
      if (found) {
        return open(owner, ref.kind === 'method' ? { method: { name: ref.name, signature: ref.signature } } : { field: ref.name });
      }
      const sup = infoRes?.superclass || infoRes?.superClass;
      owner = sup ? toDescriptor(sup) : null;
    }
    setNote(`${toDotted(ref.descriptor)}.${ref.name} is a JDK / host class not included in the JAR.`);
  }

  let noteTimer = null;
  function setNote(text) {
    meta.dataset.note = text;
    meta.textContent = text;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => { delete meta.dataset.note; renderHead(); }, 5000);
  }

  function renderHead() {
    const d = S.doc;
    backButton.disabled = S.history.length === 0;
    if (!d) {
      title.textContent = 'Code Browser';
      meta.textContent = S.attached ? 'Select a class or file on the left.' : '';
      for (const t of tabs) t.hidden = true;
      return;
    }
    if (meta.dataset.note) return;
    if (d.kind === 'class') {
      title.textContent = d.name;
      meta.textContent = `${d.file}${d.library ? ' · library' : ''}${d.bytecode ? ` · ${d.bytecode.methods.length} methods` : ''}`;
      for (const t of tabs) {
        t.hidden = false;
        t.setAttribute('aria-selected', String(t.dataset.tab === S.tab));
      }
    } else {
      title.textContent = d.path;
      meta.textContent = sizeText(d.size) || 'JAR resource';
      for (const t of tabs) t.hidden = true;
    }
  }

  for (const t of tabs) {
    t.addEventListener('click', () => {
      if (t.dataset.tab !== 'info') {
        S.preferred = t.dataset.tab;
        try { storage?.setItem?.(VIEW_KEY, t.dataset.tab); } catch { /* ignore */ }
      }
      setTab(t.dataset.tab).catch((err) => {
        if (err?.code !== 'left') setNote(err?.message || String(err));
      });
    });
  }

  async function setTab(tab, { keep = false } = {}) {
    S.tab = tab;
    S.fellBack = false;
    const d = S.doc;
    renderHead();
    closeFind(true);
    if (!d || d.kind !== 'class') return;
    if (tab === 'info') {
      renderInfo();
      showStage('info');
      return;
    }
    if (tab === 'java' && !d.java) {
      showStage('view');
      d.javaWait = { lines: ['// Decompiling JVM bytecode to Java…'], language: 'java' };
      scheduleView();
      try {
        await loadJava(d);
      } catch (err) {
        if (S.doc === d && S.tab === 'java' && err?.code !== 'left') {
          d.javaWait = {
            lines: [
              `// Java decompilation unavailable: ${err?.message ?? err}`,
              '// Switch to the Bytecode tab to inspect exact JVM instructions.',
            ],
            language: 'java',
          };
          scheduleView();
        }
        throw err;
      }
      if (S.doc !== d || S.tab !== tab) return;
    }
    showStage('view');
    if (!keep) {
      view.scrollTop = 0;
      S.selection = { line: -1 };
    }
    scheduleView();
    renderHead();
  }

  function loadJava(d) {
    if (d.java) return Promise.resolve(d.java);
    if (d.javaLoading) return d.javaLoading;
    d.javaLoading = (async () => {
      for (;;) {
        const out = await callCodeService('decompile', {
          descriptor: d.descriptor,
          className: toDotted(d.descriptor),
          internalName: toInternal(d.descriptor),
        });
        if (S.doc !== d) throw Object.assign(new Error('Class no longer open'), { code: 'left' });
        if (out?.done !== false) {
          d.java = normalizeDecompile(out, d.descriptor);
          d.javaWait = null;
          return d.java;
        }
        d.javaWait = {
          lines: [`// Decompiling… ${out.progress?.done ?? 0} of ${out.progress?.total ?? '?'} methods`],
          language: 'java',
        };
        scheduleView();
        await new Promise((r) => setTimeout(r, 0));
      }
    })().finally(() => { d.javaLoading = null; });
    return d.javaLoading;
  }

  function renderInfo() {
    const d = S.doc;
    const i = d?.info;
    if (!i) {
      info.replaceChildren(h('p', { class: 'cb-info-loading', text: 'Loading class metadata…' }));
      return;
    }
    const link = (cls) => h('button', {
      type: 'button',
      class: 'cb-link',
      text: toDotted(cls),
      onclick: () => open(cls).catch(() => {}),
    });
    const sup = i.superclass || i.superClass;
    const ifaces = Array.isArray(i.interfaces) ? i.interfaces : [];
    const anns = Array.isArray(i.annotations) ? i.annotations : [];
    const fields = Array.isArray(i.fields) ? i.fields : [];
    const methods = Array.isArray(i.methods) ? i.methods : [];

    const javaVer = i.javaRelease ?? i.classVersion;
    const dl = h('dl', { class: 'cb-dl' },
      ...[
        ['Class', `${i.flags || i.accessFlags || ''} ${i.name || d.name}`.trim()],
        ['Superclass', sup ? link(sup) : '—'],
        ['Interfaces', ifaces.length ? h('span', {}, ...ifaces.flatMap((x, idx) => [idx ? ', ' : '', link(x)])) : '—'],
        ['Source file', i.source || i.sourceFile || '—'],
        ['Bytecode', javaVer ? `Java ${javaVer}` : (d.file || '—')],
        ['Annotations', anns.length ? anns.map((a) => typeof a === 'string' ? a : (a.type || JSON.stringify(a))).join('\n') : '—'],
      ].flatMap(([k, v]) => [h('dt', { text: k }), h('dd', {}, v)])
    );

    const fieldRows = fields.map((f) => h('tr', {},
      h('td', { text: `${f.name} : ${f.type || f.descriptor || ''}` }),
      h('td', { text: f.flags || f.accessFlags || '' }),
      h('td', { text: f.value !== undefined && f.value !== null ? String(f.value) : '' })
    ));

    const methodRows = methods.map((m) => {
      const sig = m.signature ?? m.descriptor ?? '';
      return h('tr', {},
        h('td', {}, h('button', {
          type: 'button',
          class: 'cb-link',
          text: `${m.name}${sig}`,
          onclick: () => { setTab(S.preferred === 'bytecode' ? 'bytecode' : 'java').then(() => revealMethod(m.name, sig)); },
        })),
        h('td', { text: m.flags || m.accessFlags || '' }),
        h('td', { text: m.hasCode === false ? (m.native ? 'native' : 'abstract') : (m.codeLength ? `${m.codeLength} bytes` : 'bytecode') })
      );
    });

    info.replaceChildren(
      dl,
      h('h4', { text: `Fields (${fields.length})` }),
      fieldRows.length
        ? h('table', { class: 'cb-table' }, h('tbody', {}, ...fieldRows))
        : h('p', { class: 'cb-info-empty', text: 'No declared fields.' }),
      h('h4', { text: `Methods (${methods.length})` }),
      methodRows.length
        ? h('table', { class: 'cb-table' }, h('tbody', {}, ...methodRows))
        : h('p', { class: 'cb-info-empty', text: 'No declared methods.' })
    );
  }

  function findMethodInList(methods, name, signature) {
    if (!methods?.length || !name) return null;
    if (signature) {
      const exact = methods.find((m) => m.name === name && m.signature === signature);
      if (exact) return exact;
    }
    return methods.find((m) => m.name === name) || null;
  }

  function javaLineOfPc(j, key, pc) {
    const ck = canonicalMethodKey(key);
    let map = j.lineOfPc?.[ck];
    if (!map) {
      const spec = parseMethodSpec(ck);
      const match = spec ? findMethodInList(j.methods, spec.name, spec.signature) : null;
      if (match) map = j.lineOfPc?.[match.key];
    }
    if (!map) return null;
    if (map[pc] !== undefined) return map[pc];
    let best = -1;
    for (const p of Object.keys(map)) {
      const num = Number(p);
      if (num <= pc && num > best) best = num;
    }
    return best >= 0 ? map[best] : null;
  }

  function revealMethod(name, signature, pc = null) {
    const d = S.doc;
    if (!d || d.kind !== 'class') return false;
    if (S.tab === 'java' && d.java) {
      const m = findMethodInList(d.java.methods, name, signature);
      if (!m) return false;
      const line = pc !== null && pc !== undefined ? javaLineOfPc(d.java, m.key, Number(pc)) : null;
      reveal(line ?? m.startLine);
      return true;
    }
    const m = findMethodInList(d.bytecode?.methods, name, signature);
    if (!m) return false;
    let line = m.startLine;
    if (pc !== null && pc !== undefined) {
      const numPc = Number(pc);
      let best = null;
      for (const [p, l] of m.pcToLine) {
        if (p === numPc) { best = l; break; }
        if (p < numPc) best = l;
      }
      if (best !== null) line = best;
    }
    reveal(line);
    return true;
  }

  function reveal(n) {
    const t = currentText();
    if (!t || !t.lines.length) return;
    const clamped = Math.max(0, Math.min(t.lines.length - 1, n));
    viewSpacer.style.height = `${t.lines.length * LINE_H + 10}px`;
    const height = view.clientHeight || 360;
    const top = clamped * LINE_H;
    if (top < view.scrollTop || top > view.scrollTop + height - LINE_H * 2) {
      view.scrollTop = Math.max(0, top - Math.round(height / 3));
    }
    S.selection = { line: clamped };
    scheduleView();
  }

  // ---- Opening classes & files ----
  async function open(target, { method = null, pc = null, field = null, line = null, tab = null, push = true } = {}) {
    if (!S.attached) throw Object.assign(new Error('No JAR is loaded.'), { code: 'no-jar' });
    const text = String(target ?? '').trim();
    if (!text) throw new Error('open: specify a class or file path');
    const isClass = (text.startsWith('L') && text.endsWith(';'))
      || (!text.includes('/') && /^[\w$]+(?:\.[\w$]+)+$/.test(text) && !/\.(xml|txt|json|yml|yaml|properties|png|jpg|webp|jar|class|html|js|css|md|mf)$/i.test(text));
    const descriptor = isClass ? toDescriptor(text) : null;

    if (push && S.doc) {
      S.history.push({ target: S.doc.kind === 'class' ? S.doc.descriptor : S.doc.path, line: S.selection.line, tab: S.tab });
      if (S.history.length > 100) S.history.shift();
    }
    onEnsureVisible();

    if (descriptor) {
      const known = S.doc?.kind === 'class' && S.doc.descriptor === descriptor ? S.doc : null;
      if (!known) {
        title.textContent = toDotted(descriptor);
        meta.textContent = 'Reading class…';
        const out = await callCodeService('disassemble', {
          descriptor,
          className: toDotted(descriptor),
          internalName: toInternal(descriptor),
        });
        const norm = normalizeDisassembly(out, descriptor);
        S.doc = {
          kind: 'class',
          descriptor: norm.descriptor,
          name: norm.name,
          file: norm.file,
          library: norm.library,
          bytecode: norm.bytecode,
          java: null,
          javaWait: null,
          info: null,
        };
        S.markers.clear();
        callCodeService('class-info', {
          descriptor: norm.descriptor,
          className: toDotted(norm.descriptor),
          internalName: toInternal(norm.descriptor),
        }).then((ci) => {
          if (S.doc?.descriptor === norm.descriptor) {
            S.doc.info = ci;
            if (S.tab === 'info') renderInfo();
          }
        }).catch(() => {});
      }

      const wantTab = tab ?? (S.tab === 'info' || S.fellBack ? S.preferred : S.tab);
      S.tab = (wantTab === 'java' || wantTab === 'info') ? wantTab : 'bytecode';
      if (S.tab !== 'bytecode') {
        try {
          await setTab(S.tab, { keep: true });
        } catch (err) {
          if (err?.code === 'left') return S.doc;
          S.tab = 'bytecode';
          S.fellBack = true;
          showStage('view');
          renderHead();
          setNote(`Java decompiler fallback: ${err?.message ?? err}`);
        }
      } else {
        showStage('view');
        renderHead();
      }

      view.scrollTop = 0;
      S.selection = { line: -1 };
      const spec = parseMethodSpec(method);
      if (spec && S.tab !== 'info') {
        revealMethod(spec.name, spec.signature, pc);
      } else if (field && S.tab === 'java' && S.doc.java) {
        const idx = S.doc.java.lines.findIndex((l) => new RegExp(`\\b${field.replace(/[$]/g, '\\$')}\\s*(=|;)`).test(l));
        if (idx >= 0) reveal(idx);
      } else if (field && S.doc.bytecode) {
        const idx = S.doc.bytecode.lines.findIndex((l) => l.includes(field));
        if (idx >= 0) reveal(idx);
      } else if (line !== null && line !== undefined) {
        reveal(Number(line));
      }
      scheduleView();
      renderHead();
      notifyOpen();
      return S.doc;
    }

    title.textContent = text;
    meta.textContent = 'Reading file…';
    const file = await callCodeService('read-file', { path: text });
    const fileText = String(file?.text ?? '');
    S.doc = {
      kind: 'file',
      path: file?.path || text,
      size: file?.size ?? fileText.length,
      file: { lines: fileText.split('\n'), language: fileLanguage(file?.path || text, file?.kind) },
    };
    S.markers.clear();
    S.selection = { line: -1 };
    showStage('view');
    view.scrollTop = 0;
    if (line !== null && line !== undefined) reveal(Number(line));
    scheduleView();
    renderHead();
    notifyOpen();
    return S.doc;
  }

  function notifyOpen() {
    const sel = selection();
    for (const fn of S.openListeners) {
      try { fn(sel); } catch { /* ignore */ }
    }
  }

  backButton.addEventListener('click', () => back());
  async function back() {
    const last = S.history.pop();
    if (!last) return;
    await open(last.target, { line: last.line >= 0 ? last.line : null, tab: last.tab, push: false })
      .catch((err) => setNote(err?.message || String(err)));
  }

  root.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      openFind();
    } else if (event.altKey && event.key === 'ArrowLeft') {
      event.preventDefault();
      back();
    } else if (event.key === 'Escape' && !findBar.hidden && findBar.contains(event.target)) {
      event.preventDefault();
      closeFind();
    }
  });

  // ---- Find in file ----
  findButton.addEventListener('click', () => openFind());
  function openFind() {
    findBar.hidden = false;
    findInput.focus();
    findInput.select();
  }
  function closeFind(keepOpen = false) {
    if (!keepOpen) findBar.hidden = true;
    S.find = { query: '', hits: [], at: -1, hitsByLine: null };
    findCount.textContent = '';
    if (!keepOpen) findInput.value = '';
    else if (findInput.value) runFind(findInput.value);
    scheduleView();
  }
  let findTimer = null;
  findInput.addEventListener('input', () => {
    clearTimeout(findTimer);
    findTimer = setTimeout(() => runFind(findInput.value), 120);
  });
  findInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      findStep(event.shiftKey ? -1 : 1);
    }
  });

  function runFind(text) {
    const t = currentText();
    S.find = { query: text, hits: [], at: -1, hitsByLine: new Map() };
    if (!t || !text) { findCount.textContent = ''; scheduleView(); return; }
    const needle = text.toLowerCase();
    for (let n = 0; n < t.lines.length && S.find.hits.length < 10000; n++) {
      const hay = t.lines[n].toLowerCase();
      let at = hay.indexOf(needle);
      while (at >= 0) {
        S.find.hits.push([n, at, at + needle.length]);
        at = hay.indexOf(needle, at + needle.length);
      }
    }
    findStep(1, true);
  }

  function findStep(delta, fromStart = false) {
    const f = S.find;
    if (!f.hits.length) {
      findCount.textContent = f.query ? 'No matches' : '';
      f.hitsByLine = new Map();
      scheduleView();
      return;
    }
    if (fromStart) {
      const from = Math.max(0, Math.floor((view.scrollTop || 0) / LINE_H));
      f.at = f.hits.findIndex(([n]) => n >= from);
      if (f.at < 0) f.at = 0;
    } else {
      f.at = (f.at + delta + f.hits.length) % f.hits.length;
    }
    f.hitsByLine = new Map();
    for (let i = 0; i < f.hits.length; i++) {
      const [n, s, e] = f.hits[i];
      let bucket = f.hitsByLine.get(n);
      if (!bucket) f.hitsByLine.set(n, (bucket = []));
      bucket.push([s, e, i === f.at]);
    }
    findCount.textContent = `${f.at + 1} of ${f.hits.length}${f.hits.length >= 10000 ? '+' : ''}`;
    reveal(f.hits[f.at][0]);
  }

  // ---- Lifecycle ----
  async function attach({ fileName = null } = {}) {
    S.attached = true;
    S.jarFileName = fileName;
    S.treeLoaded.clear();
    S.tree = [];
    S.expanded.clear();
    S.files = null;
    S.fileExpanded.clear();
    S.doc = null;
    S.history = [];
    S.search = null;
    S.markers.clear();
    showStage('empty');
    empty.firstChild.textContent = 'Select a class or file on the left, or search across the JAR.';
    renderHead();
    if (isVisible()) {
      await rebuildTree().catch((err) => setSideStatus(err.message));
      if (S.side === 'files') await loadFiles().catch((err) => setSideStatus(err.message));
    }
  }

  function onShown() {
    if (S.attached && !S.tree.length) {
      rebuildTree().catch((err) => setSideStatus(err.message));
      if (S.side === 'files') loadFiles().catch((err) => setSideStatus(err.message));
    }
    scheduleList();
    scheduleView();
  }

  function reset() {
    S.attached = false;
    S.jarFileName = null;
    S.doc = null;
    S.tree = [];
    S.files = null;
    S.search = null;
    S.treeLoaded.clear();
    S.markers.clear();
    showStage('empty');
    empty.firstChild.textContent = 'Open a Micronaut JAR to browse its Java code & bytecode.';
    renderHead();
    scheduleList();
  }

  showStage('empty');
  renderHead();

  // ---- Public API helpers ----
  function selection() {
    const d = S.doc;
    if (!d) return null;
    const t = currentText();
    const n = S.selection.line;
    const m = n >= 0 ? methodAtLine(n) : null;
    return {
      kind: d.kind,
      descriptor: d.descriptor ?? null,
      className: d.descriptor ? toDotted(d.descriptor) : null,
      path: d.path ?? null,
      tab: d.kind === 'class' ? S.tab : 'file',
      line: n >= 0 ? n + 1 : null,
      pc: n >= 0 && t?.pcOfLine ? (t.pcOfLine[n] >= 0 ? t.pcOfLine[n] : null) : null,
      method: m ? { key: m.key, name: m.name, signature: m.signature } : null,
      text: n >= 0 && t ? t.lines[n] : null,
      selectedText: win?.getSelection?.()?.toString?.() || '',
    };
  }

  function documentView() {
    const d = S.doc;
    if (!d) return null;
    const t = currentText();
    const java = d.kind === 'class' && S.tab === 'java' && d.java ? d.java : null;
    const methods = java
      ? java.methods.map((m) => ({
          key: m.key,
          name: m.name,
          signature: m.signature,
          startLine: m.startLine + 1,
          endLine: m.endLine + 1,
          hasCode: m.hasCode,
          pcToLine: Object.entries(java.lineOfPc[m.key] ?? {})
            .map(([pc, l]) => [Number(pc), Number(l) + 1])
            .sort((a, b) => a[0] - b[0]),
        }))
      : (d.kind === 'class' && d.bytecode && S.tab !== 'java')
        ? d.bytecode.methods.map((m) => ({
            key: m.key,
            name: m.name,
            signature: m.signature,
            startLine: m.startLine + 1,
            endLine: m.endLine + 1,
            hasCode: m.hasCode,
            pcToLine: m.pcToLine.map(([pc, l]) => [pc, l + 1]),
          }))
        : [];
    return {
      kind: d.kind,
      descriptor: d.descriptor ?? null,
      className: d.descriptor ? toDotted(d.descriptor) : null,
      path: d.path ?? null,
      tab: d.kind === 'class' ? S.tab : 'file',
      lineCount: t?.lines.length ?? 0,
      methods,
    };
  }

  function locationAt(line) {
    const d = S.doc;
    if (!d || d.kind !== 'class') return null;
    const idx = Number(line) - 1;
    if (S.tab === 'java') {
      const map = d.java?.pcsOfLine?.[idx];
      if (!map) return null;
      const m = methodAtLine(idx);
      return {
        key: map[0],
        pc: map[1],
        line: Number(line),
        className: toDotted(d.descriptor),
        methodName: m?.name ?? null,
        signature: m?.signature ?? null,
      };
    }
    if (S.tab !== 'bytecode') return null;
    for (const m of d.bytecode.methods) {
      if (Number(line) < m.startLine + 1 || Number(line) > m.endLine + 1 || !m.hasCode) continue;
      const hit = m.pcToLine.find(([, l]) => l + 1 >= Number(line));
      if (hit) {
        return {
          key: m.key,
          pc: hit[0],
          line: hit[1] + 1,
          className: toDotted(d.descriptor),
          methodName: m.name,
          signature: m.signature,
        };
      }
    }
    return null;
  }

  function lineForPc(key, pc) {
    const d = S.doc;
    if (!d || d.kind !== 'class') return null;
    const ck = canonicalMethodKey(key);
    const numPc = Number(pc);
    if (S.tab === 'java') {
      const n = d.java ? javaLineOfPc(d.java, ck, numPc) : null;
      return n === null ? null : n + 1;
    }
    let m = d.bytecode?.methods.find((x) => x.key === ck);
    if (!m) {
      const spec = parseMethodSpec(ck);
      if (spec) m = findMethodInList(d.bytecode?.methods, spec.name, spec.signature);
    }
    if (!m) return null;
    let best = null;
    for (const [p, l] of m.pcToLine) {
      if (p === numPc) return l + 1;
      if (p < numPc) best = l + 1;
    }
    return best;
  }

  function pcForLine(line) {
    const d = documentView();
    if (!d) return null;
    const numLine = Number(line);
    if (d.tab === 'java') {
      const at = locationAt(numLine);
      return at ? { key: at.key, pc: at.pc } : null;
    }
    for (const m of d.methods ?? []) {
      if (numLine < m.startLine || numLine > m.endLine) continue;
      const hit = m.pcToLine.find(([, l]) => l === numLine);
      if (hit) return { key: m.key, pc: hit[0] };
    }
    return null;
  }

  function javaStatement(key, pc) {
    const d = S.doc;
    const j = d?.kind === 'class' && S.tab === 'java' ? d.java : null;
    if (!j) return null;
    const ck = canonicalMethodKey(key);
    if (ownerOfMethodKey(ck) !== d.descriptor) return null;
    const line = javaLineOfPc(j, ck, Number(pc));
    if (line === null) return null;
    const row = j.pcsOfLine?.[line];
    if (!row) return null;
    const map = j.lineOfPc?.[row[0]] ?? j.lineOfPc?.[ck] ?? {};
    const stops = [...new Set(Object.values(map))]
      .map((l) => j.pcsOfLine?.[l]?.[1])
      .filter((p) => p !== undefined);
    return { line: line + 1, pcs: row.slice(2), stops };
  }

  function setMarkers(markers) {
    if (!Array.isArray(markers)) throw new TypeError('setMarkers needs an array of { line, kind }');
    S.markers = new Map();
    for (const m of markers) {
      if (!Number.isInteger(m?.line) || m.line < 1) continue;
      const kind = m.kind !== undefined ? String(m.kind) : 'mark';
      if (!MARKER_KIND.test(kind)) continue;
      S.markers.set(m.line - 1, kind);
    }
    scheduleView();
  }

  const browser = {
    open,
    back,
    reveal,
    revealMethod,
    attach,
    onShown,
    reset,
    setTab,
    selection,
    document: documentView,
    locationAt,
    javaStatement,
    lineForPc,
    pcForLine,
    setMarkers,
    onGutterClick(fn) { S.gutterListeners.add(fn); return () => S.gutterListeners.delete(fn); },
    onOpen(fn) { S.openListeners.add(fn); return () => S.openListeners.delete(fn); },
    lineText(line) { const t = currentText(); return t?.lines[Number(line) - 1] ?? null; },
    prepareJava() {
      if (S.tab === 'java' && S.attached) return callCodeService('decompile-load', {}).catch(() => null);
      return Promise.resolve(null);
    },
    get state() { return S; },
    get body() { return body; },
    get stage() { return stage; },
    get view() { return view; },
    get root() { return root; },
  };

  return browser;
}

export function createCodeBrowserApi(browser) {
  const api = {
    async open(target, { method = null, pc = null, line = null, tab = null } = {}) {
      let spec = method;
      let resolvedTarget = target;
      if (typeof method === 'string') {
        const parsed = parseMethodSpec(method);
        spec = parsed;
        if (!resolvedTarget && parsed?.key) resolvedTarget = ownerOfMethodKey(parsed.key);
      }
      await browser.open(resolvedTarget, {
        method: spec,
        pc: pc === null || pc === undefined ? null : Number(pc),
        line: line === null || line === undefined ? null : Number(line) - 1,
        tab,
      });
      return browser.selection();
    },
    reveal(line) { browser.reveal(Number(line) - 1); return browser.selection(); },
    onGutterClick(fn) {
      if (typeof fn !== 'function') throw new TypeError('onGutterClick needs a function');
      return browser.onGutterClick(fn);
    },
    onOpen(fn) {
      if (typeof fn !== 'function') throw new TypeError('onOpen needs a function');
      return browser.onOpen(fn);
    },
    setMarkers(markers) {
      if (!Array.isArray(markers)) throw new TypeError('setMarkers needs an array of { line, kind }');
      for (const m of markers) {
        if (!Number.isInteger(m?.line) || m.line < 1 || (m.kind !== undefined && !MARKER_KIND.test(String(m.kind)))) {
          throw new TypeError(`Invalid marker ${JSON.stringify(m)}`);
        }
      }
      browser.setMarkers(markers);
    },
    currentSelection() { return browser.selection(); },
    document() { return browser.document(); },
    lineForPc(key, pc) { return browser.lineForPc(key, pc); },
    pcForLine(line) { return browser.pcForLine(line); },
    locationAt(line) { return browser.locationAt(line); },
    javaStatement(key, pc) { return browser.javaStatement(key, pc); },
    prepareJava() { return browser.prepareJava(); },
    lineText(line) { return browser.lineText(line); },
  };
  return Object.freeze(api);
}
