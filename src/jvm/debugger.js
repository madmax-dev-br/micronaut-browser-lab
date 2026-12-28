// Full JavaDebugger for Micronaut Browser Lab's JS JVM interpreter
// Modeled 1:1 on apk-browser-lab's docs/DEBUGGER.md & src/debugger.js.
// Zero hot-path overhead when detached (vm.debugger === null; clean detach restores everything).
// Pure ES module: zero DOM dependencies, zero Node-only APIs, zero process.*.

import {
  ACC,
  CP,
  parseClassFile,
  decodeInstructions,
  lineAtPc,
  pcsForLine,
  isLineStartPc,
  localsAtPc,
} from './classfile.js';
import { parseMethodDescriptor, isCategory2, formatType } from './descriptors.js';
import { JavaThrown, toInt32, toInt64, toFloat32 } from './runtime-types.js';

export const CODE_READS = new Set([
  'search',
  'class-tree',
  'class-info',
  'disassemble',
  'java-outline',
  'decompile',
  'decompile-drop',
  'decompile-load',
  'read-file',
  'files',
]);

export const DEBUG_LIMITS = Object.freeze({
  breakpoints: 500,
  expression: 2000,
  log: 4000,
  frames: 256,
  events: 64,
  steps: 2_000_000,
  inspectElements: 200,
});

export class DebuggerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DebuggerError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new DebuggerError(code, message);
};

const RETURN_OPS = new Set([0xac, 0xad, 0xae, 0xaf, 0xb0, 0xb1]);
const FIELD_READ_OPS = new Set([0xb2, 0xb4]);  // getstatic, getfield
const FIELD_WRITE_OPS = new Set([0xb3, 0xb5]); // putstatic, putfield

// ---- Name & Descriptor Helpers ----

export function normalizeClassInternal(input) {
  let s = String(input ?? '').trim();
  if (!s) fail('bad-args', 'Class name is required');
  if (s.startsWith('L') && s.endsWith(';')) s = s.slice(1, -1);
  return s.replace(/\./g, '/');
}

export function classDescriptor(input) {
  const s = String(input ?? '').trim();
  if (!s) fail('bad-args', 'Class name is required');
  if (s.startsWith('[') || (s.startsWith('L') && s.endsWith(';'))) return s;
  return `L${s.replace(/\./g, '/')};`;
}

export function dotted(descOrInternal) {
  if (!descOrInternal) return '';
  let s = String(descOrInternal);
  if (s.startsWith('L') && s.endsWith(';')) s = s.slice(1, -1);
  return s.replace(/\//g, '.');
}

export function methodKeyOf(internalOwner, name, descriptor) {
  return `L${internalOwner};->${name}${descriptor}`;
}

export function describeMethodKey(key) {
  const at = key.indexOf('->');
  return at < 0 ? key : `${dotted(key.slice(0, at))}.${key.slice(at + 2)}`;
}

/**
 * Parses method references:
 * - 'Lpkg/Class;->foo(I)V'
 * - 'pkg/Class->foo(I)V'
 * - 'pkg.Class#foo(I)V' or 'pkg.Class#foo'
 * - { className, method|name, descriptor|signature }
 */
export function parseMethodRef(spec) {
  if (typeof spec === 'string') {
    const s = spec.trim();
    const arrow = /^(\[*L[^;]+;|[^->#]+)->([^(\s]+)(\([^)]*\)\S*)?$/.exec(s);
    if (arrow) {
      return {
        owner: normalizeClassInternal(arrow[1]),
        name: arrow[2],
        descriptor: arrow[3] ?? null,
      };
    }
    const hash = /^([^#]+)#([^(\s]+)(\([^)]*\)\S*)?$/.exec(s);
    if (hash) {
      return {
        owner: normalizeClassInternal(hash[1]),
        name: hash[2],
        descriptor: hash[3] ?? null,
      };
    }
    fail('bad-args', `Invalid method ref: ${s.slice(0, 200)} (expected Lpkg/Class;->name(Params)Ret)`);
  }
  if (spec && typeof spec === 'object') {
    const owner = normalizeClassInternal(spec.className ?? spec.class ?? spec.owner ?? '');
    const rawMethod = String(spec.method ?? spec.name ?? '').trim();
    if (!rawMethod) fail('bad-args', 'Method name is required');
    const paren = rawMethod.indexOf('(');
    const name = paren >= 0 ? rawMethod.slice(0, paren) : rawMethod;
    const inlineDesc = paren >= 0 ? rawMethod.slice(paren) : null;
    const descRaw = spec.descriptor ?? spec.signature ?? inlineDesc;
    const descriptor = descRaw ? String(descRaw).replace(/\s+/g, '') : null;
    return { owner, name, descriptor };
  }
  fail('bad-args', 'Expected method ref "Lpkg/Class;->name(Params)Ret" or { className, method, descriptor }');
}

// ---- Read-only Java Expression Parser (modeled on apk-web/src/debugger.js) ----

const TOKEN_RE = /\s*(?:(\d+\.\d*(?:[eE][+-]?\d+)?[fFdD]?|\d+[eE][+-]?\d+[fFdD]?|0[xX][0-9a-fA-F]+[lL]?|\d+[lLfFdD]?)|("(?:[^"\\]|\\.)*")|('(?:[^'\\]|\\.)')|([A-Za-z_$][\w$]*)|(>>>|<<|>>|==|!=|<=|>=|&&|\|\||[-+*/%<>!~&^|()[\].,?:]))/y;

function tokenize(text) {
  const out = [];
  TOKEN_RE.lastIndex = 0;
  let at = 0;
  while (at < text.length) {
    if (/^\s*$/.test(text.slice(at))) break;
    TOKEN_RE.lastIndex = at;
    const m = TOKEN_RE.exec(text);
    if (!m) fail('bad-expression', `Unexpected text at ${at}: ${text.slice(at, at + 20)}`);
    at = TOKEN_RE.lastIndex;
    if (m[1] !== undefined) out.push({ kind: 'number', text: m[1] });
    else if (m[2] !== undefined) out.push({ kind: 'string', value: JSON.parse(m[2]) });
    else if (m[3] !== undefined) {
      const inner = m[3].slice(1, -1).replace(/"/g, '\\"');
      out.push({ kind: 'char', value: JSON.parse(`"${inner}"`) });
    } else if (m[4] !== undefined) out.push({ kind: 'name', text: m[4] });
    else out.push({ kind: 'op', text: m[5] });
  }
  return out;
}

function numberLiteral(text) {
  const lower = text.toLowerCase();
  if (/^0x/.test(lower)) {
    const isLong = lower.endsWith('l');
    const big = BigInt(isLong ? lower.slice(0, -1) : lower);
    return isLong
      ? { type: 'J', value: BigInt.asIntN(64, big) }
      : { type: 'I', value: Number(BigInt.asIntN(32, big)) | 0 };
  }
  if (lower.endsWith('l')) return { type: 'J', value: BigInt.asIntN(64, BigInt(lower.slice(0, -1))) };
  if (lower.endsWith('f')) return { type: 'F', value: Math.fround(Number(lower.slice(0, -1))) };
  if (lower.endsWith('d') || /[.e]/.test(lower)) return { type: 'D', value: Number(lower.replace(/d$/, '')) };
  const n = Number(lower);
  return Number.isSafeInteger(n) && n >= -2147483648 && n <= 2147483647
    ? { type: 'I', value: n | 0 }
    : { type: 'J', value: BigInt.asIntN(64, BigInt(lower)) };
}

export function parseExpression(text) {
  const source = String(text ?? '');
  if (!source.trim()) fail('bad-expression', 'Empty expression');
  if (source.length > DEBUG_LIMITS.expression) fail('bad-expression', 'Expression too long');
  const tokens = tokenize(source);
  let i = 0;
  const peek = () => tokens[i];
  const next = () => tokens[i++];
  const isOp = (t, ...ops) => t && t.kind === 'op' && ops.includes(t.text);
  const expect = (op) => {
    const t = next();
    if (!isOp(t, op)) fail('bad-expression', `Expected "${op}"`);
  };
  const binary = (sub, ops) => () => {
    let left = sub();
    while (isOp(peek(), ...ops)) {
      const op = next().text;
      left = { kind: 'binary', op, left, right: sub() };
    }
    return left;
  };
  const primary = () => {
    const t = next();
    if (!t) fail('bad-expression', 'Unexpected end of expression');
    if (t.kind === 'number') return { kind: 'literal', value: numberLiteral(t.text) };
    if (t.kind === 'string') return { kind: 'literal', value: { type: 'Ljava/lang/String;', value: t.value } };
    if (t.kind === 'char') return { kind: 'literal', value: { type: 'C', value: t.value.charCodeAt(0) } };
    if (t.kind === 'name') {
      if (t.text === 'true' || t.text === 'false') {
        return { kind: 'literal', value: { type: 'Z', value: t.text === 'true' ? 1 : 0 } };
      }
      if (t.text === 'null') return { kind: 'literal', value: { type: 'null', value: null } };
      return { kind: 'name', name: t.text };
    }
    if (isOp(t, '(')) {
      const inner = ternary();
      expect(')');
      return inner;
    }
    fail('bad-expression', `Unexpected "${t.text ?? t.kind}"`);
  };
  const postfix = (node) => {
    for (;;) {
      if (isOp(peek(), '.')) {
        next();
        const t = next();
        if (!t || t.kind !== 'name') fail('bad-expression', 'Expected a field name after "."');
        if (isOp(peek(), '(')) {
          fail('unsupported', `Method calls are not evaluated (${t.text}(...)): use the debugger's invoke command`);
        }
        node = { kind: 'member', object: node, name: t.text };
        continue;
      }
      if (isOp(peek(), '[')) {
        next();
        const index = ternary();
        expect(']');
        node = { kind: 'index', object: node, index };
        continue;
      }
      if (isOp(peek(), '(')) {
        fail('unsupported', 'Method calls are not evaluated: use the debugger\'s invoke command');
      }
      return node;
    }
  };
  const unary = () => {
    if (isOp(peek(), '-', '+', '!', '~')) {
      const op = next().text;
      return { kind: 'unary', op, operand: unary() };
    }
    return postfix(primary());
  };
  const mul = binary(unary, ['*', '/', '%']);
  const add = binary(mul, ['+', '-']);
  const shift = binary(add, ['<<', '>>', '>>>']);
  const rel = binary(shift, ['<', '<=', '>', '>=']);
  const eq = binary(rel, ['==', '!=']);
  const bitAnd = binary(eq, ['&']);
  const bitXor = binary(bitAnd, ['^']);
  const bitOr = binary(bitXor, ['|']);
  const logAnd = binary(bitOr, ['&&']);
  const logOr = binary(logAnd, ['||']);
  const ternary = () => {
    const test = logOr();
    if (!isOp(peek(), '?')) return test;
    next();
    const yes = ternary();
    expect(':');
    return { kind: 'conditional', test, yes, no: ternary() };
  };
  const tree = ternary();
  if (i < tokens.length) fail('bad-expression', `Unexpected "${tokens[i].text ?? tokens[i].kind}"`);
  return tree;
}

function parseHitCondition(text) {
  const source = String(text).trim();
  const match = /^(>=|==|%|>)?\s*(\d+)$/.exec(source);
  if (!match) fail('bad-args', `Hit condition must be "N", ">= N", "> N", "== N", or "% N" (got ${source.slice(0, 40)})`);
  const n = Number(match[2]);
  const op = match[1] ?? '>=';
  if (op === '%' && n === 0) fail('bad-args', 'Hit condition "% 0" is invalid');
  return {
    text: match[1] ? `${op} ${n}` : String(n),
    test: (hits) => (op === '>=' ? hits >= n : op === '>' ? hits > n : op === '==' ? hits === n : hits % n === 0),
  };
}

function parseLogMessage(text) {
  const parts = [];
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf('{', at);
    if (open < 0) {
      parts.push(text.slice(at));
      break;
    }
    if (open > at) parts.push(text.slice(at, open));
    const close = text.indexOf('}', open);
    if (close < 0) fail('bad-args', 'Log message has an unclosed "{"');
    parts.push(parseExpression(text.slice(open + 1, close)));
    at = close + 1;
  }
  return parts;
}

// ---- Evaluator Type Helpers ----

const isReferenceType = (type) => type === 'null' || (typeof type === 'string' && (type[0] === 'L' || type[0] === '['));

function promoteNumeric(a, b) {
  for (const t of ['D', 'F', 'J']) {
    if (a.type === t || b.type === t) return t;
  }
  return 'I';
}

function asNumeric(val, type) {
  const v = val.value;
  if (type === 'J') return typeof v === 'bigint' ? v : BigInt(Math.trunc(Number(v)));
  if (type === 'D' || type === 'F') return Number(v);
  return Number(v) | 0;
}

function isTruthy(val) {
  if (!val) return false;
  if (val.type === 'Z' || val.type === 'I' || val.type === 'B' || val.type === 'S' || val.type === 'C') {
    return Number(val.value) !== 0;
  }
  if (val.type === 'J') return val.value !== 0n;
  if (val.type === 'F' || val.type === 'D') return val.value !== 0 && !Number.isNaN(val.value);
  return val.value !== null && val.value !== undefined;
}

function shortText(rendered) {
  if (rendered === null || rendered === undefined) return 'null';
  if (typeof rendered === 'string') return rendered;
  if (typeof rendered !== 'object') return String(rendered);
  if (rendered.$kind === 'array') return `${rendered.$type}[${rendered.size}]`;
  return rendered.$type
    ? `${rendered.$type}${rendered.$handle ? ` (${rendered.$handle})` : ''}`
    : JSON.stringify(rendered).slice(0, 200);
}

// ---- JavaDebugger ----

export class JavaDebugger {
  constructor(vm, { onEvent = () => {}, channel = null, suspend = 'all', codeService = null, snapshotOnly = false } = {}) {
    if (!vm) fail('no-vm', 'No JVM instance is running.');
    this.vm = vm;
    this.onEvent = onEvent;
    this.channel = channel;
    this.defaultSuspend = suspend === 'thread' ? 'thread' : 'all';
    this.codeService = codeService;
    this.snapshotOnly = snapshotOnly;

    this.attached = false;
    this.breakpoints = new Map();       // id -> bp
    this.nextId = 1;
    this.sites = new Map();             // `${methodKey}@${pc}` -> site
    this.pendingByOwner = new Map();    // internalOwner -> Set<bp>
    this.exceptionBreakpoints = new Set();
    this.fieldWatches = new Set();
    this.touchedMethods = new Set();    // methods with _debugMask attached (cleaned on detach)

    // Single main thread ("1") for JS JVM, plus registry for any synthetic/worker threads
    this.mainThread = { id: '1', name: 'main', daemon: false, main: true, state: 'running' };
    this.threadsMap = new Map([['1', this.mainThread]]);

    this.held = new Set();              // Set<threadId>
    this.stops = new Map();             // threadId -> stopRecord
    this.stepsByThread = new Map();     // threadId -> stepRecord
    this.returns = new Map();           // threadId -> { frame, value }
    this.reportedThrows = new WeakSet();
    this.parkWaiters = new Map();       // threadId -> () => void

    // Fast-path flags checked by interpreter.js
    this.stepping = false;
    this.pauseRequested = false;
    this.hasPendingReturn = false;

    this.hitsSuspended = 0;
    this.syncDepth = 0;

    // Object handle registry for inspect / set-local / invoke
    this.handles = new Map();           // `h${obj.id}` -> JavaObject | JavaArray
    this.stats = { hits: 0, logs: 0, stops: 0, steps: 0, snapshots: 0, commands: 0 };
  }

  get engine() {
    return 'browser-js';
  }

  trace(action, detail = '') {
    this.vm.trace?.(`DEBUG ${action}${detail ? ' ' + detail : ''}`);
  }

  emit(event) {
    try {
      this.onEvent(event);
    } catch {
      /* listener error must not break VM */
    }
  }

  // ---- Handle Registry & Value Rendering ----

  registerHandle(obj) {
    if (!obj || typeof obj !== 'object' || obj.id === undefined) return null;
    const h = `h${obj.id}`;
    this.handles.set(h, obj);
    return h;
  }

  resolveHandle(handleStr) {
    const obj = this.handles.get(String(handleStr));
    if (!obj) fail('no-handle', `Unknown object handle: ${handleStr}`);
    return obj;
  }

  inferJvmValueType(val) {
    if (val === null || val === undefined) return 'null';
    if (typeof val === 'boolean') return 'Z';
    if (typeof val === 'bigint') return 'J';
    if (typeof val === 'number') return Number.isInteger(val) ? 'I' : 'D';
    if (typeof val === 'string') return 'Ljava/lang/String;';
    if (val.kind === 'array') return val.className;
    if (val.kind === 'object') return `L${val.className};`;
    return 'Ljava/lang/Object;';
  }

  toTypedValue(val, declaredDesc = null) {
    const desc = declaredDesc || this.inferJvmValueType(val);
    if (val === null || val === undefined) {
      if (desc.length === 1 && desc !== 'V') {
        return { type: desc, value: desc === 'J' ? 0n : 0 };
      }
      return { type: desc === 'V' ? 'null' : desc, value: null };
    }
    if (desc === 'Ljava/lang/String;' || (val.kind === 'object' && val.className === 'java/lang/String')) {
      return { type: 'Ljava/lang/String;', value: typeof val === 'string' ? val : val.nativeData };
    }
    if (desc === 'Z') return { type: 'Z', value: val ? 1 : 0 };
    if (desc === 'B' || desc === 'S' || desc === 'C' || desc === 'I') return { type: desc, value: Number(val) | 0 };
    if (desc === 'J') return { type: 'J', value: typeof val === 'bigint' ? BigInt.asIntN(64, val) : BigInt(Math.trunc(Number(val))) };
    if (desc === 'F') return { type: 'F', value: Math.fround(Number(val)) };
    if (desc === 'D') return { type: 'D', value: Number(val) };
    return { type: this.inferJvmValueType(val), value: val };
  }

  renderTyped(typed, { depth = 1 } = {}) {
    if (!typed || typed.type === 'null' || typed.value === null || typed.value === undefined) return null;
    switch (typed.type) {
      case 'Z': return Boolean(typed.value);
      case 'C': return String.fromCharCode(Number(typed.value) & 0xffff);
      case 'B': case 'S': case 'I': return Number(typed.value) | 0;
      case 'J': {
        const b = BigInt.asIntN(64, BigInt(typed.value));
        return b >= BigInt(Number.MIN_SAFE_INTEGER) && b <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(b)
          : String(b);
      }
      case 'F': case 'D': return Number.isFinite(typed.value) ? typed.value : String(typed.value);
      case 'Ljava/lang/String;':
        return typeof typed.value === 'string' ? typed.value : (typed.value?.nativeData ?? null);
      default:
        return this.renderJvmObject(typed.value, { depth });
    }
  }

  renderJvmObject(obj, { depth = 1 } = {}) {
    if (obj === null || obj === undefined) return null;
    if (typeof obj === 'string') return obj;
    if (typeof obj === 'number' || typeof obj === 'boolean') return obj;
    if (typeof obj === 'bigint') {
      return obj >= BigInt(Number.MIN_SAFE_INTEGER) && obj <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(obj)
        : String(obj);
    }
    if (obj.kind === 'object' && obj.className === 'java/lang/String') {
      return obj.nativeData;
    }
    const handle = this.registerHandle(obj);
    if (obj.kind === 'array') {
      const out = {
        $kind: 'array',
        $type: formatType(obj.className),
        $handle: handle,
        size: obj.data.length,
      };
      if (depth > 0) {
        const limit = Math.min(obj.data.length, 32);
        const preview = [];
        for (let i = 0; i < limit; i++) {
          preview.push(this.renderTyped(this.toTypedValue(obj.data[i], obj.elementType), { depth: depth - 1 }));
        }
        out.preview = preview;
      }
      return out;
    }
    if (obj.kind === 'object') {
      const out = {
        $type: dotted(obj.className),
        $handle: handle,
      };
      if (obj.nativeData !== undefined && obj.nativeData !== null) {
        if (typeof obj.nativeData === 'string' || typeof obj.nativeData === 'number' || typeof obj.nativeData === 'boolean') {
          out.value = obj.nativeData;
        } else if (typeof obj.nativeData === 'bigint') {
          out.value = String(obj.nativeData);
        } else if (Array.isArray(obj.nativeData.items)) {
          out.$kind = 'collection';
          out.size = obj.nativeData.items.length;
        } else if (obj.nativeData.entries instanceof Map) {
          out.$kind = 'map';
          out.size = obj.nativeData.entries.size;
        }
      }
      if (depth > 0 && obj.fields) {
        const preview = {};
        let count = 0;
        for (const [k, v] of Object.entries(obj.fields)) {
          if (count++ >= 12) break;
          preview[k] = this.renderTyped(this.toTypedValue(v), { depth: depth - 1 });
        }
        if (count > 0) out.fields = preview;
      }
      return out;
    }
    return String(obj);
  }

  // ---- Attach / Detach / State ----

  attach() {
    if (this.vm.debugger === this && this.attached) return this.state();
    if (this.vm.debugger !== null && this.vm.debugger !== this) {
      fail('busy', 'Another debugger is already attached to this JVM.');
    }
    this.vm.debugger = this;
    this.attached = true;
    // Resolve any pre-registered breakpoints on already-loaded classes
    for (const cls of this.vm.classes.values()) {
      if (!cls.isHost) this.onClassLoaded(cls);
    }
    this.trace('attach', `engine ${this.engine}${this.channel ? ', in-place channel active' : ', async parked mode'}`);
    return this.state();
  }

  detach() {
    if (!this.attached) return { detached: true };
    for (const m of this.touchedMethods) {
      m._debugMask = null;
    }
    this.touchedMethods.clear();
    this.sites.clear();
    this.breakpoints.clear();
    this.pendingByOwner.clear();
    this.exceptionBreakpoints.clear();
    this.fieldWatches.clear();
    this.stepsByThread.clear();
    this.returns.clear();
    this.stepping = false;
    this.pauseRequested = false;
    this.hasPendingReturn = false;

    this.held.clear();
    this.stops.clear();
    this.mainThread.state = 'running';
    for (const wake of this.parkWaiters.values()) wake();
    this.parkWaiters.clear();

    this.vm.debugger = null;
    this.attached = false;
    this.trace('detach');
    this.emit({ type: 'detached' });
    return { detached: true };
  }

  state() {
    return {
      attached: this.attached,
      engine: this.engine,
      paused: this.stops.size > 0 || this.held.size > 0,
      held: [...this.held],
      inPlace: this.syncDepth > 0,
      channel: this.channel !== null,
      breakpoints: [...this.breakpoints.values()].map((bp) => this.describeBreakpoint(bp)),
      stops: [...this.stops.entries()].map(([tid, stop]) => ({ thread: tid, ...stop.summary })),
    };
  }

  // ---- Class Loading Hook & Breakpoint Site Management ----

  onClassLoaded(clsMeta) {
    if (!this.attached || !clsMeta || clsMeta.isHost || !clsMeta.classFile) return;
    const owner = clsMeta.name;
    const pending = this.pendingByOwner.get(owner);
    if (pending && pending.size) {
      for (const bp of pending) {
        this._armBreakpointInClass(bp, clsMeta, true);
      }
    }
    if (this.fieldWatches.size) {
      for (const bp of this.fieldWatches) {
        this._armFieldWatchInClass(bp, clsMeta, true);
      }
    }
  }

  _ensureMask(method) {
    if (!method._debugMask && method.code?.code) {
      method._debugMask = new Uint8Array(method.code.code.length);
      this.touchedMethods.add(method);
    }
    return method._debugMask;
  }

  _siteFor(clsMeta, method, pc) {
    const key = methodKeyOf(clsMeta.name, method.name, method.descriptor);
    const siteKey = `${key}@${pc}`;
    let site = this.sites.get(siteKey);
    if (!site) {
      site = { siteKey, key, clsMeta, method, pc, reasons: new Set(), armed: false };
      this.sites.set(siteKey, site);
    }
    return site;
  }

  _armSite(site) {
    if (site.armed) return;
    const mask = this._ensureMask(site.method);
    if (mask && site.pc >= 0 && site.pc < mask.length) {
      mask[site.pc] = 1;
      site.armed = true;
    }
  }

  _maybeDisarmSite(site) {
    if (!site.armed) return;
    for (const r of site.reasons) {
      if (r.enabled !== false) return;
    }
    if (site.method._debugMask && site.pc >= 0 && site.pc < site.method._debugMask.length) {
      site.method._debugMask[site.pc] = 0;
    }
    site.armed = false;
  }

  _maybeDropSite(site) {
    this._maybeDisarmSite(site);
    if (!site.reasons.size) {
      this.sites.delete(site.siteKey);
      // If method has no armed sites left, release _debugMask so hot path stays zero-cost!
      const mask = site.method._debugMask;
      if (mask) {
        let any = false;
        for (let i = 0; i < mask.length; i++) {
          if (mask[i]) { any = true; break; }
        }
        if (!any) {
          site.method._debugMask = null;
          this.touchedMethods.delete(site.method);
        }
      }
    }
  }

  _locationOf(clsMeta, method, pc) {
    const owner = clsMeta.name;
    const key = methodKeyOf(owner, method.name, method.descriptor);
    const lnt = method.code?.lineNumberTable;
    return {
      method: key,
      className: dotted(owner),
      methodName: method.name,
      descriptor: method.descriptor,
      signature: method.descriptor,
      pc,
      line: lineAtPc(lnt, pc),
      source: clsMeta.sourceFile ?? null,
    };
  }

  _pcsForBreakpointInMethod(bp, clsMeta, method) {
    if (!method.code?.code?.length) return [];
    if (bp.type === 'line') {
      if (bp.methodName && method.name !== bp.methodName) return [];
      return pcsForLine(method.code.lineNumberTable, bp.line);
    }
    if (method.name !== bp.name) return [];
    if (bp.descriptor && method.descriptor !== bp.descriptor && !(bp.descriptor.endsWith(')') && method.descriptor.startsWith(bp.descriptor))) {
      return [];
    }
    if (bp.type === 'location') {
      return bp.pc >= 0 && bp.pc < method.code.code.length ? [bp.pc] : [];
    }
    if (bp.type === 'entry') {
      return [0];
    }
    if (bp.type === 'exit') {
      const insns = decodeInstructions(method.code, clsMeta.classFile.constantPool);
      return insns.filter((i) => RETURN_OPS.has(i.op)).map((i) => i.pc);
    }
    return [];
  }

  _armBreakpointInClass(bp, clsMeta, emitIfNewlyResolved = false) {
    let added = false;
    for (const method of clsMeta.methods.values()) {
      if (method.isNativeHost || !method.code) continue;
      const pcs = this._pcsForBreakpointInMethod(bp, clsMeta, method);
      if (!pcs.length) continue;
      const mKey = methodKeyOf(clsMeta.name, method.name, method.descriptor);
      for (const pc of pcs) {
        const site = this._siteFor(clsMeta, method, pc);
        if (!site.reasons.has(bp)) {
          site.reasons.add(bp);
          added = true;
          if (bp.enabled) this._armSite(site);
        }
        if (!bp.locations.some((l) => l.method === mKey && l.pc === pc)) {
          bp.locations.push(this._locationOf(clsMeta, method, pc));
        }
      }
    }
    if (added && !bp.resolved) {
      bp.resolved = true;
      bp.verified = true;
      bp.message = null;
      this.trace('breakpoint resolved', `${bp.id} at ${bp.locations.map((l) => `${describeMethodKey(l.method)}@${l.pc}`).join(', ')}`);
      if (emitIfNewlyResolved) {
        this.emit({ type: 'breakpoint-resolved', breakpoint: this.describeBreakpoint(bp) });
      }
    }
    return added;
  }

  _armFieldWatchInClass(bp, clsMeta, emitIfNewlyResolved = false) {
    if (!clsMeta.classFile) return false;
    const cp = clsMeta.classFile.constantPool;
    let added = false;
    for (const method of clsMeta.methods.values()) {
      if (method.isNativeHost || !method.code) continue;
      const insns = decodeInstructions(method.code, cp);
      const mKey = methodKeyOf(clsMeta.name, method.name, method.descriptor);
      for (const ins of insns) {
        const isRead = FIELD_READ_OPS.has(ins.op);
        const isWrite = FIELD_WRITE_OPS.has(ins.op);
        if (!isRead && !isWrite) continue;
        if (bp.access === 'read' && !isRead) continue;
        if (bp.access === 'write' && !isWrite) continue;
        const ref = ins.cpEntry;
        if (!ref || ref.name !== bp.field) continue;
        const ownerMatch = ref.className === bp.owner
          || this.vm.isAssignableFrom(ref.className, bp.owner)
          || this.vm.isAssignableFrom(bp.owner, ref.className);
        if (!ownerMatch) continue;
        const site = this._siteFor(clsMeta, method, ins.pc);
        if (!site.reasons.has(bp)) {
          site.reasons.add(bp);
          added = true;
          if (bp.enabled) this._armSite(site);
        }
        if (!bp.locations.some((l) => l.method === mKey && l.pc === ins.pc)) {
          bp.locations.push(this._locationOf(clsMeta, method, ins.pc));
        }
      }
    }
    if (added && !bp.resolved) {
      bp.resolved = true;
      bp.verified = true;
      bp.message = null;
      this.trace('breakpoint resolved', `${bp.id} field ${dotted(bp.owner)}.${bp.field}`);
      if (emitIfNewlyResolved) {
        this.emit({ type: 'breakpoint-resolved', breakpoint: this.describeBreakpoint(bp) });
      }
    }
    return added;
  }

  // ---- Breakpoint Commands ----

  setBreakpoint(spec = {}) {
    if (this.breakpoints.size >= DEBUG_LIMITS.breakpoints) {
      fail('limit', `At most ${DEBUG_LIMITS.breakpoints} breakpoints allowed.`);
    }
    const type = spec.type ?? (
      spec.line !== undefined ? 'line'
      : spec.pc !== undefined ? 'location'
      : spec.exceptionClass !== undefined || spec.caught !== undefined || spec.uncaught !== undefined ? 'exception'
      : spec.field !== undefined ? 'field'
      : null
    );
    if (!['line', 'location', 'entry', 'exit', 'exception', 'field'].includes(type)) {
      fail('bad-args', 'Breakpoint type must be line, location, entry, exit, exception, or field');
    }

    const bp = {
      id: spec.id !== undefined ? String(spec.id) : `bp${this.nextId++}`,
      type,
      enabled: spec.enabled !== false,
      hits: 0,
      locations: [],
      resolved: false,
      verified: true,
      message: null,
      condition: null,
      conditionText: null,
      hitCondition: null,
      logMessage: null,
      logText: undefined,
      suspend: spec.suspend === 'thread' ? 'thread' : spec.suspend === 'all' ? 'all' : this.defaultSuspend,
      thread: spec.thread !== undefined && spec.thread !== null ? String(spec.thread) : null,
    };

    if (this.breakpoints.has(bp.id)) fail('bad-args', `Breakpoint ${bp.id} already exists`);
    if (spec.condition !== undefined && spec.condition !== null && String(spec.condition).trim()) {
      bp.conditionText = String(spec.condition);
      bp.condition = parseExpression(bp.conditionText);
    }
    if (spec.hitCondition !== undefined && spec.hitCondition !== null && String(spec.hitCondition).trim()) {
      bp.hitCondition = parseHitCondition(spec.hitCondition);
    }
    if (spec.logMessage !== undefined && spec.logMessage !== null) {
      const text = String(spec.logMessage);
      if (text.length > DEBUG_LIMITS.log) fail('bad-args', 'Log message too long');
      bp.logMessage = parseLogMessage(text);
      bp.logText = text;
    }

    if (type === 'exception') {
      bp.exceptionClass = spec.exceptionClass ? normalizeClassInternal(spec.exceptionClass) : null;
      bp.caught = spec.caught !== false;
      bp.uncaught = spec.uncaught !== false;
      bp.resolved = true;
      this.breakpoints.set(bp.id, bp);
      this.exceptionBreakpoints.add(bp);
    } else if (type === 'field') {
      bp.owner = normalizeClassInternal(spec.className ?? spec.class ?? '');
      bp.field = String(spec.field ?? '').trim();
      if (!bp.field) fail('bad-args', 'Field name is required');
      bp.access = spec.access === 'read' ? 'read' : spec.access === 'write' ? 'write' : 'any';
      this.breakpoints.set(bp.id, bp);
      this.fieldWatches.add(bp);
      for (const cls of this.vm.classes.values()) {
        if (!cls.isHost) this._armFieldWatchInClass(bp, cls, false);
      }
      if (!bp.resolved) {
        bp.message = `pending: waiting for class bytecode accessing ${dotted(bp.owner)}.${bp.field}`;
      }
    } else {
      if (type === 'line') {
        bp.owner = normalizeClassInternal(spec.className ?? spec.class ?? '');
        bp.line = Number(spec.line);
        if (!Number.isInteger(bp.line) || bp.line < 1) fail('bad-args', 'line must be a positive integer');
        bp.methodName = spec.method ? String(spec.method) : null;
      } else {
        const ref = parseMethodRef(spec.method ?? spec);
        bp.owner = ref.owner;
        bp.name = ref.name;
        bp.descriptor = ref.descriptor;
        if (type === 'location') {
          bp.pc = Number(spec.pc);
          if (!Number.isInteger(bp.pc) || bp.pc < 0) fail('bad-args', 'pc must be a non-negative integer');
        }
      }

      this.breakpoints.set(bp.id, bp);
      let set = this.pendingByOwner.get(bp.owner);
      if (!set) this.pendingByOwner.set(bp.owner, set = new Set());
      set.add(bp);

      const loaded = this.vm.classes.get(bp.owner);
      if (loaded && !loaded.isHost) {
        this._armBreakpointInClass(bp, loaded, false);
        if (!bp.locations.length) {
          bp.verified = false;
          bp.message = type === 'line'
            ? `No executable code at line ${bp.line} in ${dotted(bp.owner)}`
            : `No matching method with code in ${dotted(bp.owner)}: ${bp.name}${bp.descriptor ?? ''}`;
        }
      } else if (this.vm.jar?.has(`${bp.owner}.class`)) {
        // Verify against JAR classfile without initializing or loading into vm.classes
        try {
          const cf = parseClassFile(this.vm.jar.readClassBytes(bp.owner));
          const fakeMeta = { name: bp.owner, classFile: cf, sourceFile: cf.sourceFile };
          let foundAny = false;
          for (const m of cf.methods) {
            if (this._pcsForBreakpointInMethod(bp, fakeMeta, m).length) {
              foundAny = true;
              break;
            }
          }
          if (!foundAny) {
            bp.verified = false;
            bp.message = type === 'line'
              ? `No executable code at line ${bp.line} in ${dotted(bp.owner)}`
              : `No matching method with code in ${dotted(bp.owner)}: ${bp.name}${bp.descriptor ?? ''}`;
          } else {
            bp.message = 'pending: class not loaded yet (will arm when loaded)';
          }
        } catch {
          bp.message = 'pending: class not loaded yet';
        }
      } else {
        bp.message = `${dotted(bp.owner)} is not loaded yet (pending)`;
      }
    }

    this.trace(
      'breakpoint set',
      `${bp.id} ${this.describeWhere(bp)}${bp.conditionText ? ` if ${bp.conditionText}` : ''}${bp.logText !== undefined ? ` log "${bp.logText}"` : ''}${bp.resolved ? '' : ' (pending)'}`
    );
    return this.describeBreakpoint(bp);
  }

  removeBreakpoint(id) {
    const bp = this.breakpoints.get(String(id));
    if (!bp) fail('no-breakpoint', `No breakpoint ${id}`);
    this.breakpoints.delete(bp.id);
    this.exceptionBreakpoints.delete(bp);
    this.fieldWatches.delete(bp);
    this.pendingByOwner.get(bp.owner)?.delete(bp);
    for (const site of [...this.sites.values()]) {
      if (site.reasons.delete(bp)) this._maybeDropSite(site);
    }
    this.trace('breakpoint removed', `${bp.id} (${bp.hits} hits)`);
    return { removed: bp.id };
  }

  enableBreakpoint(id, enabled = true) {
    const bp = this.breakpoints.get(String(id));
    if (!bp) fail('no-breakpoint', `No breakpoint ${id}`);
    bp.enabled = Boolean(enabled);
    for (const site of this.sites.values()) {
      if (site.reasons.has(bp)) {
        if (bp.enabled) this._armSite(site);
        else this._maybeDisarmSite(site);
      }
    }
    this.trace(bp.enabled ? 'breakpoint enabled' : 'breakpoint disabled', bp.id);
    return this.describeBreakpoint(bp);
  }

  listBreakpoints() {
    return [...this.breakpoints.values()].map((bp) => this.describeBreakpoint(bp));
  }

  describeWhere(bp) {
    if (bp.type === 'line') return `${dotted(bp.owner)}:${bp.line}`;
    if (bp.type === 'exception') {
      const mode = bp.caught && bp.uncaught ? '' : bp.caught ? ' caught' : ' uncaught';
      return `exception ${bp.exceptionClass ? dotted(bp.exceptionClass) : '(any)'}${mode}`;
    }
    if (bp.type === 'field') return `field ${dotted(bp.owner)}.${bp.field} (${bp.access})`;
    return `${bp.type} ${dotted(bp.owner)}.${bp.name}${bp.descriptor ?? ''}${bp.type === 'location' ? ` pc ${bp.pc}` : ''}`;
  }

  describeBreakpoint(bp) {
    return {
      id: bp.id,
      type: bp.type,
      where: this.describeWhere(bp),
      enabled: bp.enabled,
      resolved: bp.resolved,
      verified: bp.verified,
      message: bp.message,
      hits: bp.hits,
      suspend: bp.suspend,
      ...(bp.thread ? { thread: bp.thread } : {}),
      ...(bp.conditionText ? { condition: bp.conditionText } : {}),
      ...(bp.hitCondition ? { hitCondition: bp.hitCondition.text } : {}),
      ...(bp.logText !== undefined ? { logMessage: bp.logText } : {}),
      locations: bp.locations.map((l) => ({ ...l })),
    };
  }

  wantsExceptions() {
    if (this.hitsSuspended > 0) return false;
    for (const bp of this.exceptionBreakpoints) {
      if (bp.enabled) return true;
    }
    return false;
  }

  // ---- Interpreter Hooks ----

  _whereOf(frame, pc) {
    const key = methodKeyOf(frame.cls.name, frame.method.name, frame.method.descriptor);
    const lnt = frame.method.code?.lineNumberTable;
    return {
      thread: this.mainThread.id,
      frame,
      cls: frame.cls,
      methodObj: frame.method,
      method: key,
      pc,
      depth: this.vm.activeFrames.length,
      line: lineAtPc(lnt, pc),
      lineStart: isLineStartPc(lnt, pc),
      hasLines: Boolean(lnt && lnt.length),
      location: this._locationOf(frame.cls, frame.method, pc),
    };
  }

  async _onInstruction(frame) {
    if (!this.attached || this.hitsSuspended > 0) return undefined;
    const tid = this.mainThread.id;

    // 1. Pending force-early-return on this frame?
    const earlyBefore = this._takeReturn(tid, frame);
    if (earlyBefore !== undefined) return earlyBefore;

    const pc = frame.pc;
    const where = this._whereOf(frame, pc);
    const reasons = [];
    let suspend = 'thread';

    // 2. Check pause request
    if (this.pauseRequested) {
      this.pauseRequested = false;
      reasons.push({ type: 'pause' });
      suspend = 'all';
    }

    // 3. Check armed sites at (method, pc)
    if (frame.method._debugMask?.[pc]) {
      const site = this.sites.get(`${where.method}@${pc}`);
      if (site) {
        for (const reason of [...site.reasons]) {
          if (reason.kind === 'run-to') {
            if (reason.thread === tid) {
              reasons.push({ type: 'run-to' });
              suspend = 'all';
              this._dropTemp(reason);
            }
            continue;
          }
          if (!reason.enabled) continue;
          const verdict = this._testBreakpoint(reason, tid, where);
          if (verdict === 'stop') {
            reasons.push({ type: 'breakpoint', id: reason.id });
            if (reason.suspend === 'all') suspend = 'all';
          }
        }
      }
    }

    // 4. Check active step on this thread
    if (!reasons.length && this.stepping) {
      const step = this.stepsByThread.get(tid);
      if (step && this._stepWants(step, where) === 'stop') {
        reasons.push({ type: 'step' });
        suspend = 'all';
      }
    }

    if (!reasons.length) return undefined;

    await this._stopThread(tid, frame, where, reasons, suspend, null, reasons[0].type);

    // After resuming from the stop, check if force-early-return was requested while paused!
    const earlyAfter = this._takeReturn(tid, frame);
    if (earlyAfter !== undefined) return earlyAfter;

    return undefined;
  }

  async _onException(frame, thrown) {
    if (!this.attached || this.hitsSuspended > 0) return;
    if (this.reportedThrows.has(thrown)) return;
    this.reportedThrows.add(thrown);

    const tid = this.mainThread.id;
    const pc = frame.lastPc;
    const where = this._whereOf(frame, pc);
    const exObj = thrown.javaObject;
    const exClass = exObj?.className || 'java/lang/Throwable';
    const exMsg = this.vm.readString(exObj?.fields?.detailMessage) || exObj?.nativeData?.message || null;
    const exHandle = this.registerHandle(exObj);
    const catchInfo = this._findCatchLocation(exObj);
    const exception = {
      descriptor: classDescriptor(exClass),
      internalName: exClass,
      type: dotted(exClass),
      message: exMsg,
      caught: catchInfo !== null,
      ...(catchInfo ? { catchLocation: catchInfo.location } : {}),
      handle: exHandle,
    };

    const reasons = [];
    let suspend = 'thread';
    for (const bp of this.exceptionBreakpoints) {
      if (!bp.enabled) continue;
      if (bp.thread && bp.thread !== tid) continue;
      if (bp.exceptionClass && !this.vm.isAssignableFrom(exClass, bp.exceptionClass)) continue;
      if (catchInfo ? !bp.caught : !bp.uncaught) continue;
      const verdict = this._testBreakpoint(bp, tid, where);
      if (verdict === 'stop') {
        reasons.push({ type: 'exception', id: bp.id });
        if (bp.suspend === 'all') suspend = 'all';
      }
    }

    this.emit({
      type: 'exception',
      thread: tid,
      exception: {
        type: exception.type,
        message: exception.message,
        caught: exception.caught,
        handle: exception.handle,
      },
      location: where.location,
      stopped: reasons.length > 0,
    });

    if (reasons.length) {
      await this._stopThread(tid, frame, where, reasons, suspend, exception, 'exception');
    }
  }

  _findCatchLocation(exObj) {
    const frames = this.vm.activeFrames;
    for (let i = frames.length - 1; i >= 0; i--) {
      const f = frames[i];
      const table = f.method.code?.exceptionTable;
      if (!table?.length) continue;
      const pc = f.lastPc;
      for (const h of table) {
        if (pc >= h.startPc && pc < h.endPc) {
          if (h.catchType === null || this.vm.isInstanceOf(exObj, h.catchType)) {
            return {
              depth: i + 1,
              pc: h.handlerPc,
              location: this._locationOf(f.cls, f.method, h.handlerPc),
            };
          }
        }
      }
    }
    return null;
  }

  _testBreakpoint(bp, tid, where) {
    if (bp.thread && bp.thread !== tid) return 'go';
    let conditionError = null;
    if (bp.condition) {
      try {
        const val = this._evaluateTree(bp.condition, where.frame, where.pc);
        if (!isTruthy(val)) return 'go';
      } catch (err) {
        conditionError = String(err?.message ?? err);
      }
    }
    bp.hits++;
    this.stats.hits++;
    if (bp.hitCondition && !bp.hitCondition.test(bp.hits)) return 'go';
    if (bp.logMessage && conditionError === null) {
      const text = bp.logMessage
        .map((part) => (typeof part === 'string' ? part : this._logExprValue(part, where.frame, where.pc)))
        .join('');
      this.stats.logs++;
      this.vm.log?.('I', 'Debugger', text);
      this.trace('logpoint', `${bp.id} ${describeMethodKey(where.method)}@${where.pc}: ${text.slice(0, 300)}`);
      this.emit({
        type: 'log',
        breakpoint: bp.id,
        thread: tid,
        location: where.location,
        message: text,
      });
      return 'go';
    }
    if (conditionError !== null) {
      where.conditionError = { breakpoint: bp.id, message: conditionError };
    }
    return 'stop';
  }

  _logExprValue(tree, frame, pc) {
    try {
      const val = this._evaluateTree(tree, frame, pc);
      return shortText(this.renderTyped(val, { depth: 0 }));
    } catch (err) {
      return `<${err?.message ?? err}>`;
    }
  }

  // ---- Suspension (in-place SAB / async parked / snapshot) ----

  async _stopThread(tid, frame, where, reasons, suspend, exception, kind) {
    this.stats.stops++;
    this._endStep(tid);

    const mode = this.snapshotOnly || this.syncDepth > 0
      ? 'snapshot'
      : this.channel !== null
        ? 'in-place'
        : 'parked';

    const summary = {
      reason: reasons[0].type,
      reasons,
      location: where.location,
      mode,
      ...(exception ? {
        exception: {
          type: exception.type,
          message: exception.message,
          caught: exception.caught,
          handle: exception.handle,
          ...(exception.catchLocation ? { catchLocation: exception.catchLocation } : {}),
        },
      } : {}),
      ...(where.conditionError ? { conditionError: where.conditionError } : {}),
    };

    const stop = { summary, frame, pc: where.pc, kind, exception };
    this.stops.set(tid, stop);

    if (mode === 'snapshot') {
      this.stats.snapshots++;
      const frameList = this.frames(tid, { count: 32 }).frames;
      this.trace('stop', `${tid} ${summary.reason} at ${describeMethodKey(where.method)}@${where.pc} (snapshot)`);
      this.emit({
        type: 'paused',
        thread: tid,
        threadName: this.mainThread.name,
        ...summary,
        held: false,
        suspend,
        why: this.syncDepth > 0
          ? 're-entrant stop while already held in place'
          : 'snapshot mode configured without hold channel',
        frames: frameList,
        threads: this._threadsSummary(),
      });
      this.stops.delete(tid);
      this.emit({ type: 'resumed', thread: tid, reason: 'snapshot' });
      return;
    }

    this.held.add(tid);
    this.mainThread.state = 'suspended';
    this.trace(
      'stop',
      `${tid} ${summary.reason}${reasons.filter((r) => r.id).map((r) => ' ' + r.id).join('')} at ${describeMethodKey(where.method)}@${where.pc} line ${where.location.line ?? '?'} (${mode}, suspend ${suspend})`
    );
    this.emit({
      type: 'paused',
      thread: tid,
      threadName: this.mainThread.name,
      ...summary,
      held: true,
      suspend,
      threads: this._threadsSummary(),
    });

    if (mode === 'in-place') {
      await this._holdInPlace(tid);
    } else {
      await this._parkAsync(tid);
    }
  }

  async _holdInPlace(tid) {
    this.syncDepth++;
    try {
      while (this.attached && this.held.has(tid)) {
        let command;
        try {
          command = this.channel.receive(this.state());
        } catch (err) {
          this.trace('channel failed', String(err?.message ?? err));
          this._resumeAll('channel failed');
          break;
        }
        if (command === null || command === undefined) {
          this._resumeAll('channel closed');
          break;
        }
        let outcome;
        try {
          const out = this.execute(command.name ?? command.type, command.args ?? command);
          const resolved = out && typeof out.then === 'function' ? await out : out;
          outcome = { result: resolved };
        } catch (err) {
          outcome = { error: { code: err?.code ?? 'failed', message: String(err?.message ?? err) } };
        }
        try {
          this.channel.reply?.(command.id ?? null, outcome);
        } catch {
          /* disconnected */
        }
      }
    } finally {
      this.syncDepth--;
    }
  }

  _parkAsync(tid) {
    return new Promise((resolve) => {
      if (!this.attached || !this.held.has(tid)) {
        resolve();
        return;
      }
      this.parkWaiters.set(tid, resolve);
    });
  }

  _wakeThread(tid) {
    const wake = this.parkWaiters.get(tid);
    if (wake) {
      this.parkWaiters.delete(tid);
      wake();
    }
  }

  // ---- Command Dispatcher ----

  execute(name, args = {}) {
    this.stats.commands++;
    const cmd = String(name ?? '').replace(/^debug-/, '');
    switch (cmd) {
      case 'attach': return this.attach();
      case 'detach': return this.detach();
      case 'state': return this.state();
      case 'set-breakpoint': case 'setBreakpoint': return this.setBreakpoint(args.breakpoint ?? args);
      case 'remove-breakpoint': case 'removeBreakpoint': return this.removeBreakpoint(args.id);
      case 'enable-breakpoint': case 'enableBreakpoint': return this.enableBreakpoint(args.id, args.enabled !== false);
      case 'breakpoints': return this.listBreakpoints();
      case 'pause': return this.pause(args);
      case 'resume': return this.resume(args);
      case 'step': return this.step(args);
      case 'run-to': case 'runTo': return this.runTo(args);
      case 'threads': return this.threads();
      case 'frames': return this.frames(args.thread, args);
      case 'locals': return this.locals(args.thread, args.frame ?? 0, args);
      case 'evaluate': return this.evaluate(args.thread, args.frame ?? 0, args.expression, args);
      case 'set-local': case 'setLocal': return this.setLocal(args.thread, args.frame ?? 0, args.name, args.value);
      case 'return': case 'early-return': case 'earlyReturn': return this.earlyReturn(args);
      case 'invoke': return this.invoke(args);
      case 'inspect': return this.inspect(args);
      case 'field': return this.inspect(args);
      case 'code': {
        if (typeof this.codeService !== 'function') {
          fail('unsupported', 'Code service is not attached to this debugger.');
        }
        const op = String(args.op ?? '');
        if (!CODE_READS.has(op)) {
          fail('debugger-paused', `"${op.slice(0, 40)}" is not a read-only code-service operation while paused.`);
        }
        return this.codeService(op, args.args ?? {});
      }
      default:
        fail('bad-command', `Unknown debugger command: ${cmd.slice(0, 40)}`);
    }
  }

  // ---- Execution Control Commands ----

  _resolveThreadId(id) {
    if (id === undefined || id === null || id === '') return this.mainThread.id;
    const text = String(id);
    if (this.threadsMap.has(text)) return text;
    for (const [tid, t] of this.threadsMap) {
      if (t.name === text) return tid;
    }
    fail('no-thread', `No live thread ${text}`);
  }

  pause(args = {}) {
    const tid = this._resolveThreadId(args.thread);
    this.trace('pause', args.thread !== undefined ? tid : 'all threads');
    if (this.vm.activeFrames.length > 0 && !this.held.has(tid)) {
      this.pauseRequested = true;
      return this.state();
    }
    this.held.add(tid);
    this.mainThread.state = 'suspended';
    if (!this.stops.has(tid)) {
      const top = this.vm.activeFrames[this.vm.activeFrames.length - 1] || null;
      this.stops.set(tid, {
        summary: {
          reason: 'pause',
          reasons: [{ type: 'pause' }],
          location: top ? this._locationOf(top.cls, top.method, top.lastPc) : null,
          mode: 'parked',
        },
        frame: top,
        pc: top ? top.lastPc : 0,
        kind: 'pause',
      });
    }
    this.emit({
      type: 'paused',
      reason: 'pause',
      thread: tid,
      threadName: this.mainThread.name,
      held: true,
      suspend: args.thread !== undefined ? 'thread' : 'all',
      threads: this._threadsSummary(),
    });
    return this.state();
  }

  resume(args = {}) {
    if (args.thread !== undefined && args.thread !== null) {
      const tid = this._resolveThreadId(args.thread);
      this.held.delete(tid);
      this.stops.delete(tid);
      this.mainThread.state = 'running';
      this.trace('resume', tid);
      this.emit({ type: 'resumed', thread: tid, reason: 'resume' });
      this._wakeThread(tid);
      return this.state();
    }
    this._resumeAll('resume');
    return this.state();
  }

  _resumeAll(reason) {
    const woken = [...this.held];
    this.held.clear();
    this.stops.clear();
    this.mainThread.state = 'running';
    this.trace('resume', reason === 'resume' ? 'all threads' : reason);
    this.emit({ type: 'resumed', thread: null, reason });
    for (const tid of woken) this._wakeThread(tid);
  }

  step(args = {}) {
    const tid = this._resolveThreadId(args.thread);
    const stop = this.stops.get(tid);
    if (!stop && !this.held.has(tid)) fail('not-paused', `Thread ${tid} is not paused`);
    const top = this.vm.activeFrames[this.vm.activeFrames.length - 1];
    if (!top) fail('no-frames', `Thread ${tid} has no active Java frames to step in`);

    const kind = ['into', 'over', 'out'].includes(args.kind) ? args.kind : 'over';
    let unit = args.unit === 'instruction' ? 'instruction' : args.unit === 'statement' ? 'statement' : 'line';
    const pc = stop?.pc ?? top.lastPc;
    const fromLoc = this._locationOf(top.cls, top.method, pc);
    const step = {
      thread: tid,
      kind,
      unit,
      depth: this.vm.activeFrames.length,
      frame: top,
      method: fromLoc.method,
      line: fromLoc.line,
      pc,
      pcs: null,
      stops: null,
      started: true, // the currently paused instruction runs immediately on return from _onInstruction
      count: 0,
    };

    if (Array.isArray(args.pcs) && args.pcs.length && unit !== 'instruction' && (args.method === undefined || args.method === fromLoc.method)) {
      const toSet = (list) => new Set(list.slice(0, 65536).map(Number).filter((x) => Number.isInteger(x) && x >= 0));
      step.pcs = toSet(args.pcs);
      step.pcs.add(pc);
      step.stops = Array.isArray(args.stops) && args.stops.length ? toSet(args.stops) : null;
      step.unit = unit = 'statement';
    }

    this.stepsByThread.set(tid, step);
    this.stepping = true;
    this.stats.steps++;
    this.trace('step', `${tid} ${kind} ${unit} from ${describeMethodKey(fromLoc.method)}@${pc} line ${fromLoc.line ?? '?'}`);

    this.held.delete(tid);
    this.stops.delete(tid);
    this.mainThread.state = 'running';
    this.emit({ type: 'resumed', thread: tid, reason: 'step' });
    this._wakeThread(tid);

    return { stepping: tid, kind, unit, from: fromLoc };
  }

  _stepWants(step, where) {
    if (++step.count > DEBUG_LIMITS.steps) {
      this.trace('step', `${step.thread}: step limit (${DEBUG_LIMITS.steps}) reached`);
      return 'stop';
    }
    const depth = where.depth;
    if (step.kind === 'out') return depth < step.depth ? 'stop' : 'go';
    if (depth < step.depth) return 'stop';
    if (depth > step.depth) return step.kind === 'into' ? 'stop' : 'go';
    if (step.unit === 'instruction' || where.frame !== step.frame) return 'stop';
    if (step.pcs) {
      if (step.pcs.has(where.pc)) return 'go';
      if (step.stops !== null && !step.stops.has(where.pc)) return 'go';
      return 'stop';
    }
    if (!where.hasLines) return 'stop';
    if (where.line !== step.line && where.lineStart) return 'stop';
    if (where.line !== step.line && where.line !== null && step.line !== null) return 'stop';
    return 'go';
  }

  _endStep(tid) {
    if (!this.stepsByThread.has(tid)) return;
    this.stepsByThread.delete(tid);
    this.stepping = this.stepsByThread.size > 0;
  }

  runTo(args = {}) {
    const tid = this._resolveThreadId(args.thread);
    const reason = { kind: 'run-to', thread: tid, enabled: true, sites: [] };
    const bp = { type: args.line !== undefined ? 'line' : 'location', enabled: true };
    if (bp.type === 'line') {
      bp.owner = normalizeClassInternal(args.className ?? args.class ?? '');
      bp.line = Number(args.line);
      bp.methodName = args.method ? String(args.method) : null;
    } else {
      const ref = parseMethodRef(args.method ?? args);
      bp.owner = ref.owner;
      bp.name = ref.name;
      bp.descriptor = ref.descriptor;
      bp.pc = Number(args.pc ?? 0);
    }

    const clsMeta = this.vm.loadClassSync(bp.owner);
    if (clsMeta && !clsMeta.isHost) {
      for (const method of clsMeta.methods.values()) {
        if (method.isNativeHost || !method.code) continue;
        for (const pc of this._pcsForBreakpointInMethod(bp, clsMeta, method)) {
          const site = this._siteFor(clsMeta, method, pc);
          site.reasons.add(reason);
          reason.sites.push(site);
          this._armSite(site);
        }
      }
    }
    if (!reason.sites.length) {
      fail('no-location', 'run-to: no executable code found at target location');
    }

    this.trace(
      'run-to',
      `${tid} ${bp.type === 'line' ? `${dotted(bp.owner)}:${bp.line}` : `${dotted(bp.owner)}.${bp.name}${bp.descriptor ?? ''}@${bp.pc}`}`
    );
    this._resumeAll('run-to');
    return { running: tid, sites: reason.sites.length };
  }

  _dropTemp(reason) {
    for (const site of reason.sites ?? []) {
      site.reasons.delete(reason);
      this._maybeDropSite(site);
    }
    reason.sites = [];
  }

  // ---- Inspection Commands ----

  _threadInfo(t) {
    const stop = this.stops.get(t.id);
    return {
      id: t.id,
      name: t.name,
      state: this.held.has(t.id) ? 'suspended' : t.state,
      held: this.held.has(t.id),
      daemon: Boolean(t.daemon),
      main: Boolean(t.main),
      ...(stop ? { stop: stop.summary } : {}),
    };
  }

  _threadsSummary() {
    return [...this.threadsMap.values()].map((t) => this._threadInfo(t));
  }

  threads() {
    this.trace('threads');
    return [...this.threadsMap.values()].map((t) => {
      const info = this._threadInfo(t);
      const top = this.vm.activeFrames[this.vm.activeFrames.length - 1] || null;
      return {
        ...info,
        frames: this.vm.activeFrames.length,
        location: top ? this._locationOf(top.cls, top.method, top.lastPc) : null,
        blocked: this.held.has(t.id) ? 'debugger' : null,
      };
    });
  }

  frames(id, { start = 0, count = DEBUG_LIMITS.frames, values = true } = {}) {
    const tid = this._resolveThreadId(id);
    this.trace('frames', tid);
    const active = this.vm.activeFrames;
    const total = active.length;
    const out = [];
    const maxCount = Math.min(Number(count) || DEBUG_LIMITS.frames, DEBUG_LIMITS.frames);
    const from = Math.max(0, Number(start) | 0);
    for (let idx = from; idx < total && out.length < maxCount; idx++) {
      const frame = active[total - 1 - idx];
      const pc = idx === 0 && this.stops.has(tid) ? this.stops.get(tid).pc : frame.lastPc;
      const entry = {
        index: idx,
        ...this._locationOf(frame.cls, frame.method, pc),
      };
      if (values && !(frame.method.accessFlags & ACC.STATIC) && frame.receiver) {
        entry.receiver = this.renderJvmObject(frame.receiver, { depth: 0 });
      }
      out.push(entry);
    }
    return { thread: tid, total, frames: out };
  }

  _frameAt(tid, index = 0) {
    const idx = Number(index) | 0;
    const active = this.vm.activeFrames;
    if (idx < 0 || idx >= active.length) {
      fail('no-frame', `Thread ${tid} has no frame ${idx}`);
    }
    const frame = active[active.length - 1 - idx];
    const pc = idx === 0 && this.stops.has(tid) ? this.stops.get(tid).pc : frame.lastPc;
    return { frame, pc, idx };
  }

  _buildParamSlots(method, clsName) {
    const isStatic = (method.accessFlags & ACC.STATIC) !== 0;
    const parsed = parseMethodDescriptor(method.descriptor);
    const paramMeta = method.parameters || [];
    const out = [];
    let slot = 0;
    if (!isStatic) {
      out.push({ slot: 0, name: 'this', descriptor: `L${clsName};`, kind: 'this' });
      slot = 1;
    }
    for (let i = 0; i < parsed.params.length; i++) {
      const desc = parsed.params[i];
      out.push({
        slot,
        name: paramMeta[i]?.name || `arg${i}`,
        descriptor: desc,
        kind: 'parameter',
      });
      slot += isCategory2(desc) ? 2 : 1;
    }
    return out;
  }

  locals(id, index = 0, { depth = 1, registers = true } = {}) {
    const tid = this._resolveThreadId(id);
    const { frame, pc, idx } = this._frameAt(tid, index);
    this.trace('locals', `${tid}#${idx}`);

    const codeObj = frame.method.code;
    const lvtLive = localsAtPc(codeObj, pc);
    const hasDebugInfo = Boolean(codeObj?.localVariableTable?.length);
    const paramSlots = this._buildParamSlots(frame.method, frame.cls.name);

    const named = [];
    const seenSlots = new Set();

    // 1. Live LocalVariableTable entries
    for (const entry of lvtLive) {
      const raw = frame.locals[entry.index];
      const typed = this.toTypedValue(raw, entry.descriptor);
      const isParam = paramSlots.some((p) => p.slot === entry.index);
      const kind = entry.name === 'this' ? 'this' : isParam ? 'parameter' : 'local';
      named.push({
        name: entry.name,
        type: formatType(entry.descriptor),
        descriptor: entry.descriptor,
        slot: entry.index,
        register: `v${entry.index}`,
        kind,
        value: this.renderTyped(typed, { depth }),
      });
      seenSlots.add(entry.index);
    }

    // 2. Parameters / `this` not already covered by LVT
    for (const p of paramSlots) {
      if (seenSlots.has(p.slot)) continue;
      const raw = frame.locals[p.slot];
      const typed = this.toTypedValue(raw, p.descriptor);
      named.push({
        name: p.name,
        type: formatType(p.descriptor),
        descriptor: p.descriptor,
        slot: p.slot,
        register: `v${p.slot}`,
        kind: p.kind,
        value: this.renderTyped(typed, { depth }),
      });
      seenSlots.add(p.slot);
    }

    // 3. Fallback for unnamed live slots if no LVT
    const maxLocals = codeObj?.maxLocals ?? frame.locals.length;
    if (!hasDebugInfo) {
      for (let s = 0; s < maxLocals; s++) {
        if (seenSlots.has(s) || frame.locals[s] === undefined) continue;
        const typed = this.toTypedValue(frame.locals[s]);
        named.push({
          name: `slot${s}`,
          type: typed.type === 'null' ? 'Object' : formatType(typed.type),
          descriptor: typed.type,
          slot: s,
          register: `v${s}`,
          kind: 'local',
          value: this.renderTyped(typed, { depth }),
        });
        seenSlots.add(s);
      }
    }

    const out = {
      thread: tid,
      frame: idx,
      location: this._locationOf(frame.cls, frame.method, pc),
      debugInfo: hasDebugInfo,
      locals: named,
    };

    if (registers) {
      out.registers = [];
      for (let s = 0; s < maxLocals; s++) {
        const raw = frame.locals[s];
        const typed = raw === undefined ? null : this.toTypedValue(raw);
        const pInfo = paramSlots.find((p) => p.slot === s);
        out.registers.push({
          slot: s,
          register: `v${s}`,
          ...(pInfo ? { alias: `p${s}` } : {}),
          value: typed ? this.renderTyped(typed, { depth: 0 }) : null,
        });
      }
    }
    return out;
  }

  // ---- Read-only Expression Evaluation ----

  evaluate(id, index = 0, expression, { depth = 1 } = {}) {
    const tid = this._resolveThreadId(id);
    const { frame, pc, idx } = this._frameAt(tid, index);
    const tree = parseExpression(expression);
    const typed = this._evaluateTree(tree, frame, pc);
    this.trace('evaluate', `${tid}#${idx}: ${String(expression).slice(0, 200)}`);
    const rendered = this.renderTyped(typed, { depth });
    const handle = (typed.value && typeof typed.value === 'object' && typed.value.id !== undefined && typed.value.className !== 'java/lang/String')
      ? this.registerHandle(typed.value)
      : undefined;
    return {
      expression: String(expression),
      type: typed.type === 'null' ? 'null' : formatType(typed.type),
      value: rendered,
      ...(handle ? { handle } : {}),
    };
  }

  _lookupName(name, frame, pc) {
    if (name === 'this') {
      if (frame.method.accessFlags & ACC.STATIC) fail('bad-expression', 'A static method has no "this"');
      return this.toTypedValue(frame.locals[0], `L${frame.cls.name};`);
    }
    const lvtLive = localsAtPc(frame.method.code, pc);
    const matchLvt = [...lvtLive].reverse().find((e) => e.name === name);
    if (matchLvt) {
      return this.toTypedValue(frame.locals[matchLvt.index], matchLvt.descriptor);
    }
    const paramSlots = this._buildParamSlots(frame.method, frame.cls.name);
    const matchParam = paramSlots.find((p) => p.name === name);
    if (matchParam) {
      return this.toTypedValue(frame.locals[matchParam.slot], matchParam.descriptor);
    }
    const slotMatch = /^(?:v|p|slot)(\d+)$/.exec(name);
    if (slotMatch) {
      const s = Number(slotMatch[1]);
      const maxLocals = frame.method.code?.maxLocals ?? frame.locals.length;
      if (s >= maxLocals) fail('bad-expression', `No local slot ${name} (maxLocals=${maxLocals})`);
      const decl = lvtLive.find((e) => e.index === s) || paramSlots.find((p) => p.slot === s);
      return this.toTypedValue(frame.locals[s], decl?.descriptor || null);
    }
    // Unqualified instance field of `this`
    if (!(frame.method.accessFlags & ACC.STATIC) && frame.locals[0]) {
      const selfTyped = this.toTypedValue(frame.locals[0], `L${frame.cls.name};`);
      const fieldVal = this._readFieldOf(selfTyped, name, true);
      if (fieldVal) return fieldVal;
    }
    // Unqualified static field of current class
    if (frame.cls.initialized && name in frame.cls.staticFields) {
      const fMeta = frame.cls.fields?.get(name);
      return this.toTypedValue(frame.cls.staticFields[name], fMeta?.descriptor || null);
    }
    return { type: 'class-path', path: [name] };
  }

  _readFieldOf(object, name, soft = false) {
    if (object.type === 'class-path') {
      return { type: 'class-path', path: [...object.path, name] };
    }
    if (object.value === null || object.value === undefined) {
      fail('null', `NullPointerException: reading "${name}" of null`);
    }
    const val = object.value;
    if (typeof val === 'string' || (val.kind === 'object' && val.className === 'java/lang/String')) {
      if (name === 'length') fail('unsupported', 'String.length() is a method call: use invoke');
      if (soft) return null;
      fail('bad-expression', `java.lang.String has no readable field "${name}"`);
    }
    if (val.kind === 'array') {
      if (name === 'length') return { type: 'I', value: val.data.length };
      if (soft) return null;
      fail('bad-expression', `Array has no field "${name}"`);
    }
    if (val.kind === 'object') {
      if (val.fields && Object.prototype.hasOwnProperty.call(val.fields, name)) {
        // Look up declared field descriptor along class hierarchy
        let desc = null;
        let cur = this.vm.classes.get(val.className);
        while (cur) {
          const fm = cur.fields?.get(name);
          if (fm) { desc = fm.descriptor; break; }
          cur = cur.superClass ? this.vm.classes.get(cur.superClass) : null;
        }
        return this.toTypedValue(val.fields[name], desc);
      }
      if (soft) return null;
      fail('bad-expression', `${dotted(val.className)} has no field "${name}"`);
    }
    if (soft) return null;
    fail('bad-expression', `Cannot read field "${name}" of primitive value`);
  }

  _resolveClassPath(val) {
    if (val.type !== 'class-path') return val;
    for (let cut = val.path.length - 1; cut >= 1; cut--) {
      const clsInternal = val.path.slice(0, cut).join('/');
      const cls = this.vm.classes.get(clsInternal);
      if (!cls) continue;
      if (!cls.initialized) {
        fail('uninitialized', `Class ${dotted(clsInternal)} is not initialized yet (read-only evaluation will not run <clinit>)`);
      }
      const rest = val.path.slice(cut);
      const firstField = rest[0];
      let cur = cls;
      let foundVal;
      let foundDesc = null;
      let found = false;
      while (cur) {
        if (Object.prototype.hasOwnProperty.call(cur.staticFields, firstField)) {
          foundVal = cur.staticFields[firstField];
          foundDesc = cur.fields?.get(firstField)?.descriptor || null;
          found = true;
          break;
        }
        cur = cur.superClass ? this.vm.classes.get(cur.superClass) : null;
      }
      if (!found) {
        fail('bad-expression', `${dotted(clsInternal)} has no static field "${firstField}"`);
      }
      let typed = this.toTypedValue(foundVal, foundDesc);
      for (let k = 1; k < rest.length; k++) {
        typed = this._readFieldOf(typed, rest[k], false);
      }
      return typed;
    }
    fail('bad-expression', `Unknown name: ${val.path.join('.')}`);
  }

  _evaluateTree(tree, frame, pc) {
    const run = (node) => {
      switch (node.kind) {
        case 'literal': return node.value;
        case 'name': return this._lookupName(node.name, frame, pc);
        case 'member': {
          const obj = run(node.object);
          if (obj.type === 'class-path') {
            const extended = { type: 'class-path', path: [...obj.path, node.name] };
            try {
              return this._resolveClassPath(extended);
            } catch (err) {
              if (err?.code === 'bad-expression' && /Unknown name/.test(err.message)) return extended;
              throw err;
            }
          }
          return this._readFieldOf(obj, node.name, false);
        }
        case 'index': {
          const obj = this._resolveClassPath(run(node.object));
          const idx = this._resolveClassPath(run(node.index));
          if (obj.value === null || obj.value === undefined) {
            fail('null', 'NullPointerException: indexing null');
          }
          if (obj.value.kind !== 'array') fail('bad-expression', 'Target is not an array');
          const i = Number(idx.value);
          if (!Number.isInteger(i) || i < 0 || i >= obj.value.data.length) {
            fail('bounds', `ArrayIndexOutOfBoundsException: index=${i}, length=${obj.value.data.length}`);
          }
          return this.toTypedValue(obj.value.data[i], obj.value.elementType);
        }
        case 'unary': {
          const v = this._resolveClassPath(run(node.operand));
          if (node.op === '!') return { type: 'Z', value: isTruthy(v) ? 0 : 1 };
          const t = promoteNumeric(v, { type: 'I' });
          const n = asNumeric(v, t);
          if (node.op === '+') return { type: t, value: n };
          if (node.op === '~') {
            if (t === 'J') return { type: 'J', value: BigInt.asIntN(64, ~n) };
            if (t === 'I') return { type: 'I', value: (~n) | 0 };
            fail('bad-expression', '"~" requires an integer operand');
          }
          return {
            type: t,
            value: t === 'J' ? BigInt.asIntN(64, -n) : t === 'I' ? (-n) | 0 : t === 'F' ? Math.fround(-n) : -n,
          };
        }
        case 'conditional':
          return isTruthy(this._resolveClassPath(run(node.test)))
            ? this._resolveClassPath(run(node.yes))
            : this._resolveClassPath(run(node.no));
        case 'binary': {
          if (node.op === '&&') {
            return { type: 'Z', value: isTruthy(this._resolveClassPath(run(node.left))) && isTruthy(this._resolveClassPath(run(node.right))) ? 1 : 0 };
          }
          if (node.op === '||') {
            return { type: 'Z', value: isTruthy(this._resolveClassPath(run(node.left))) || isTruthy(this._resolveClassPath(run(node.right))) ? 1 : 0 };
          }
          const left = this._resolveClassPath(run(node.left));
          const right = this._resolveClassPath(run(node.right));
          return this._binaryOp(node.op, left, right);
        }
        default:
          fail('bad-expression', `Unsupported AST node: ${node.kind}`);
      }
    };
    return this._resolveClassPath(run(tree));
  }

  _stringOf(typed) {
    if (!typed || typed.type === 'null' || typed.value === null || typed.value === undefined) return 'null';
    if (typed.type === 'Ljava/lang/String;') return typeof typed.value === 'string' ? typed.value : (typed.value?.nativeData ?? 'null');
    if (typed.type === 'Z') return typed.value ? 'true' : 'false';
    if (typed.type === 'C') return String.fromCharCode(Number(typed.value) & 0xffff);
    if (!isReferenceType(typed.type)) return String(typed.value);
    const rendered = this.renderTyped(typed, { depth: 0 });
    return typeof rendered === 'string' ? rendered : shortText(rendered);
  }

  _binaryOp(op, left, right) {
    if (op === '+' && (left.type === 'Ljava/lang/String;' || right.type === 'Ljava/lang/String;')) {
      return { type: 'Ljava/lang/String;', value: this._stringOf(left) + this._stringOf(right) };
    }
    if (op === '==' || op === '!=') {
      let equal;
      if (isReferenceType(left.type) || isReferenceType(right.type)) {
        const a = left.value;
        const b = right.value;
        if (a == null || b == null) equal = (a == null) && (b == null);
        else if (typeof a === 'string' && typeof b === 'string') equal = a === b;
        else equal = a === b;
      } else {
        const t = promoteNumeric(left, right);
        equal = asNumeric(left, t) === asNumeric(right, t);
      }
      return { type: 'Z', value: (op === '==') === equal ? 1 : 0 };
    }
    if (isReferenceType(left.type) || isReferenceType(right.type)) {
      fail('bad-expression', `Operator "${op}" requires numeric operands`);
    }
    const t = promoteNumeric(left, right);
    const x = asNumeric(left, t);
    const y = asNumeric(right, t);
    if (['<', '<=', '>', '>='].includes(op)) {
      const res = op === '<' ? x < y : op === '<=' ? x <= y : op === '>' ? x > y : x >= y;
      return { type: 'Z', value: res ? 1 : 0 };
    }
    if (t === 'J') {
      if ((op === '/' || op === '%') && y === 0n) fail('arithmetic', 'ArithmeticException: / by zero');
      let r;
      if (op === '+') r = x + y;
      else if (op === '-') r = x - y;
      else if (op === '*') r = x * y;
      else if (op === '/') r = x / y;
      else if (op === '%') r = x % y;
      else if (op === '&') r = x & y;
      else if (op === '|') r = x | y;
      else if (op === '^') r = x ^ y;
      else if (op === '<<') r = x << BigInt(Number(y) & 63);
      else if (op === '>>') r = x >> BigInt(Number(y) & 63);
      else if (op === '>>>') r = BigInt.asUintN(64, x) >> BigInt(Number(y) & 63);
      else fail('bad-expression', `Unsupported operator ${op}`);
      return { type: 'J', value: BigInt.asIntN(64, r) };
    }
    if (t === 'I') {
      if ((op === '/' || op === '%') && y === 0) fail('arithmetic', 'ArithmeticException: / by zero');
      let r;
      if (op === '+') r = (x + y) | 0;
      else if (op === '-') r = (x - y) | 0;
      else if (op === '*') r = Math.imul(x, y);
      else if (op === '/') r = x === -2147483648 && y === -1 ? x : (Math.trunc(x / y) | 0);
      else if (op === '%') r = y === -1 ? 0 : (x % y) | 0;
      else if (op === '&') r = x & y;
      else if (op === '|') r = x | y;
      else if (op === '^') r = x ^ y;
      else if (op === '<<') r = x << (y & 31);
      else if (op === '>>') r = x >> (y & 31);
      else if (op === '>>>') r = (x >>> (y & 31)) | 0;
      else fail('bad-expression', `Unsupported operator ${op}`);
      return { type: 'I', value: r | 0 };
    }
    const r = op === '+' ? x + y : op === '-' ? x - y : op === '*' ? x * y : op === '/' ? x / y : x % y;
    return { type: t, value: t === 'F' ? Math.fround(r) : r };
  }

  // ---- Mutation & Control: set-local, return, invoke, inspect ----

  _convertInputToJvm(desc, value) {
    if (desc === 'V') return undefined;
    if (isReferenceType(desc)) {
      if (value === null || value === undefined) return null;
      if (typeof value === 'string' && /^h\d+$/.test(value)) {
        const obj = this.resolveHandle(value);
        if (desc !== 'Ljava/lang/Object;') {
          const targetInternal = desc.startsWith('L') && desc.endsWith(';') ? desc.slice(1, -1) : desc;
          if (!this.vm.isInstanceOf(obj, targetInternal)) {
            fail('bad-args', `${dotted(obj.className)} is not assignable to ${formatType(desc)}`);
          }
        }
        return obj;
      }
      if (typeof value === 'string' && (desc === 'Ljava/lang/String;' || desc === 'Ljava/lang/Object;' || desc === 'Ljava/lang/CharSequence;')) {
        return this.vm.newString(value);
      }
      if (typeof value === 'object' && value.kind) return value;
      fail('bad-args', `${formatType(desc)} expects null, a string (for String), or an object handle`);
    }
    if (desc === 'Z') {
      if (value === true || value === 1) return 1;
      if (value === false || value === 0) return 0;
      fail('bad-args', 'boolean expects true or false');
    }
    if (desc === 'J') {
      try { return toInt64(typeof value === 'bigint' ? value : BigInt(value)); }
      catch { fail('bad-args', 'long expects an integer'); }
    }
    if (desc === 'F') {
      const n = Number(value);
      if (typeof value === 'boolean' || Number.isNaN(n)) fail('bad-args', 'float expects a number');
      return toFloat32(n);
    }
    if (desc === 'D') {
      const n = Number(value);
      if (typeof value === 'boolean' || Number.isNaN(n)) fail('bad-args', 'double expects a number');
      return n;
    }
    if (desc === 'C' && typeof value === 'string' && value.length === 1) {
      return value.charCodeAt(0) & 0xffff;
    }
    const n = Number(value);
    if (typeof value === 'boolean' || !Number.isInteger(n)) fail('bad-args', `${formatType(desc)} expects an integer`);
    if (desc === 'B') return (n << 24) >> 24;
    if (desc === 'S') return (n << 16) >> 16;
    if (desc === 'C') return n & 0xffff;
    return toInt32(n);
  }

  setLocal(id, index = 0, name, value) {
    const tid = this._resolveThreadId(id);
    if (!this.stops.has(tid) && !this.held.has(tid)) fail('not-paused', `Thread ${tid} is not paused`);
    const { frame, pc, idx } = this._frameAt(tid, index);
    const text = String(name ?? '').trim();
    if (!text) fail('bad-args', 'Local name is required');
    if (text === 'this') fail('bad-args', 'Cannot overwrite "this"');

    const lvtLive = localsAtPc(frame.method.code, pc);
    const paramSlots = this._buildParamSlots(frame.method, frame.cls.name);
    let slot = -1;
    let desc = null;

    const slotMatch = /^(?:v|p|slot)(\d+)$/.exec(text);
    if (slotMatch) {
      slot = Number(slotMatch[1]);
      const decl = lvtLive.find((e) => e.index === slot) || paramSlots.find((p) => p.slot === slot);
      desc = decl?.descriptor || null;
    } else {
      const found = [...lvtLive].reverse().find((e) => e.name === text) || paramSlots.find((p) => p.name === text);
      if (!found) fail('bad-args', `No local "${text}" in scope at pc ${pc}`);
      slot = found.index ?? found.slot;
      desc = found.descriptor;
    }

    const maxLocals = frame.method.code?.maxLocals ?? frame.locals.length;
    if (slot < 0 || slot >= maxLocals) fail('bad-args', `Local slot ${slot} out of bounds (maxLocals=${maxLocals})`);

    if (!desc) {
      desc = typeof value === 'boolean' ? 'Z'
        : typeof value === 'bigint' ? 'J'
        : typeof value === 'number' ? (Number.isInteger(value) ? 'I' : 'D')
        : typeof value === 'string' ? 'Ljava/lang/String;'
        : 'Ljava/lang/Object;';
    }

    const jvmVal = this._convertInputToJvm(desc, value);
    frame.locals[slot] = jvmVal;
    const typed = this.toTypedValue(jvmVal, desc);
    const rendered = this.renderTyped(typed, { depth: 0 });
    this.trace('set local', `${tid}#${idx} ${text} (v${slot}) = ${shortText(rendered)}`);
    return { name: text, slot, register: `v${slot}`, type: formatType(desc), value: rendered };
  }

  earlyReturn(args = {}) {
    const tid = this._resolveThreadId(args.thread);
    const stop = this.stops.get(tid);
    if (!stop && !this.held.has(tid)) fail('not-paused', `Thread ${tid} is not paused`);
    if (stop?.kind === 'exception') {
      fail('unsupported', 'Force-early-return is not supported from an exception stop');
    }
    const top = this.vm.activeFrames[this.vm.activeFrames.length - 1];
    if (!top) fail('no-frames', `Thread ${tid} has no active Java frame`);
    if (top.method.name === '<clinit>') fail('unsupported', 'A static initializer (<clinit>) cannot return early');

    const retDesc = parseMethodDescriptor(top.method.descriptor).ret;
    const jvmVal = retDesc === 'V' ? undefined : this._convertInputToJvm(retDesc, args.value);
    const typed = retDesc === 'V' ? { type: 'V', value: undefined } : this.toTypedValue(jvmVal, retDesc);
    this.returns.set(tid, { frame: top, value: jvmVal });
    this.hasPendingReturn = true;

    const key = methodKeyOf(top.cls.name, top.method.name, top.method.descriptor);
    const rendered = retDesc === 'V' ? null : this.renderTyped(typed, { depth: 0 });
    this.trace('early return', `${tid} ${describeMethodKey(key)} returns ${retDesc === 'V' ? 'void' : shortText(rendered)}`);
    return { thread: tid, method: key, returns: formatType(retDesc), value: rendered };
  }

  _takeReturn(tid, frame) {
    const entry = this.returns.get(tid);
    if (!entry || entry.frame !== frame) return undefined;
    this.returns.delete(tid);
    this.hasPendingReturn = this.returns.size > 0;
    return entry;
  }

  async invoke(args = {}) {
    const tid = this._resolveThreadId(args.thread);
    if (!this.held.has(tid) && !this.stops.has(tid)) {
      fail('not-paused', `Thread ${tid} is not paused: invoke runs on a paused thread`);
    }
    const receiverHandle = args.receiver ?? args.handle ?? null;
    const receiver = receiverHandle ? this.resolveHandle(receiverHandle) : null;
    const className = args.className
      ? normalizeClassInternal(args.className)
      : receiver?.className || fail('bad-args', 'Specify className or receiver handle');
    const methodName = String(args.method ?? '').trim();
    if (!methodName) fail('bad-args', 'Method name is required');

    const rawArgs = Array.isArray(args.args) ? args.args : [];
    const cls = await this.vm.ensureInitialized(className);
    let descriptor = args.descriptor ?? args.signature ?? null;

    if (!descriptor) {
      // Find overload matching name and arg count
      let cur = cls;
      while (cur && !descriptor) {
        for (const m of cur.methods.values()) {
          if (m.name !== methodName || !m.descriptor) continue;
          const p = parseMethodDescriptor(m.descriptor);
          if (p.params.length === rawArgs.length) {
            descriptor = m.descriptor;
            break;
          }
        }
        cur = cur.superClass ? this.vm.loadClassSync(cur.superClass) : null;
      }
      if (!descriptor) {
        fail('no-method', `No method ${dotted(className)}.${methodName} matching ${rawArgs.length} argument(s)`);
      }
    }

    const parsed = parseMethodDescriptor(descriptor);
    const jvmArgs = parsed.params.map((pDesc, i) => this._convertInputToJvm(pDesc, rawArgs[i]));
    const isStatic = receiver === null;

    this.trace('invoke', `${tid} ${dotted(className)}.${methodName}${descriptor}`);
    this.hitsSuspended++;
    try {
      const result = await this.vm.invoke(className, methodName, descriptor, receiver, jvmArgs, isStatic);
      const typed = parsed.ret === 'V' ? { type: 'V', value: undefined } : this.toTypedValue(result, parsed.ret);
      const rendered = parsed.ret === 'V' ? null : this.renderTyped(typed, { depth: 1 });
      const handle = (result && typeof result === 'object' && result.id !== undefined && result.className !== 'java/lang/String')
        ? this.registerHandle(result)
        : undefined;
      return {
        method: methodKeyOf(className, methodName, descriptor),
        returns: formatType(parsed.ret),
        value: rendered,
        ...(handle ? { handle } : {}),
      };
    } catch (err) {
      if (err instanceof JavaThrown) {
        const exObj = err.javaObject;
        return {
          exception: {
            type: dotted(exObj?.className || 'java/lang/Throwable'),
            message: this.vm.readString(exObj?.fields?.detailMessage) || exObj?.nativeData?.message || err.message,
            handle: this.registerHandle(exObj),
          },
        };
      }
      throw err;
    } finally {
      this.hitsSuspended--;
    }
  }

  inspect(args = {}) {
    const handleStr = String(args.handle ?? '');
    let target = this.resolveHandle(handleStr);
    const depth = Number(args.options?.depth ?? args.depth ?? 1);
    const maxElements = Math.min(Number(args.options?.limit ?? DEBUG_LIMITS.inspectElements), DEBUG_LIMITS.inspectElements);

    // Optional path navigation: e.g. 'items.0.title' or ['items', 0, 'title']
    const rawPath = args.path;
    const segments = Array.isArray(rawPath)
      ? rawPath.map(String)
      : typeof rawPath === 'string' && rawPath.trim()
        ? rawPath.split('.').filter(Boolean)
        : [];

    for (const seg of segments) {
      if (target === null || target === undefined) fail('null', `Null while traversing path segment "${seg}"`);
      if (target.kind === 'array') {
        if (seg === 'length') return { handle: handleStr, path: segments.join('.'), value: target.data.length };
        const i = Number(seg);
        if (!Number.isInteger(i) || i < 0 || i >= target.data.length) fail('bounds', `Index ${seg} out of bounds`);
        target = target.data[i];
      } else if (target.kind === 'object') {
        if (target.fields && seg in target.fields) {
          target = target.fields[seg];
        } else if (Array.isArray(target.nativeData?.items) && /^\d+$/.test(seg)) {
          target = target.nativeData.items[Number(seg)];
        } else {
          fail('bad-args', `Field "${seg}" not found on ${dotted(target.className)}`);
        }
      } else {
        fail('bad-args', `Cannot traverse "${seg}" on primitive value`);
      }
    }

    if (target === null || target === undefined || typeof target !== 'object' || !target.kind) {
      return { handle: handleStr, value: this.renderTyped(this.toTypedValue(target), { depth }) };
    }

    const h = this.registerHandle(target);
    if (target.kind === 'array') {
      const elements = [];
      const count = Math.min(target.data.length, maxElements);
      for (let i = 0; i < count; i++) {
        elements.push(this.renderTyped(this.toTypedValue(target.data[i], target.elementType), { depth: Math.max(0, depth - 1) }));
      }
      return {
        $kind: 'array',
        $type: formatType(target.className),
        $handle: h,
        size: target.data.length,
        truncated: target.data.length > count,
        elements,
      };
    }

    if (target.className === 'java/lang/String') {
      return { $type: 'java.lang.String', $handle: h, value: target.nativeData, length: target.nativeData.length };
    }

    const fields = {};
    if (target.fields) {
      for (const [k, v] of Object.entries(target.fields)) {
        fields[k] = this.renderTyped(this.toTypedValue(v), { depth: Math.max(0, depth - 1) });
      }
    }

    const out = {
      $type: dotted(target.className),
      $handle: h,
      fields,
    };

    if (target.nativeData !== undefined && target.nativeData !== null) {
      if (Array.isArray(target.nativeData.items)) {
        out.$kind = 'collection';
        out.size = target.nativeData.items.length;
        out.items = target.nativeData.items
          .slice(0, maxElements)
          .map((el) => this.renderTyped(this.toTypedValue(el), { depth: Math.max(0, depth - 1) }));
      } else if (target.nativeData.entries instanceof Map) {
        out.$kind = 'map';
        out.size = target.nativeData.entries.size;
        out.entries = [...target.nativeData.entries.values()]
          .slice(0, maxElements)
          .map((e) => ({
            key: this.renderTyped(this.toTypedValue(e.key), { depth: 0 }),
            value: this.renderTyped(this.toTypedValue(e.value), { depth: Math.max(0, depth - 1) }),
          }));
      } else if (typeof target.nativeData !== 'object') {
        out.value = typeof target.nativeData === 'bigint' ? String(target.nativeData) : target.nativeData;
      }
    }

    return out;
  }
}
