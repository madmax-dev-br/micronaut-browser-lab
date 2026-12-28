'use strict';
// Pure Node.js JDWP binary wire protocol client implementing the exact apk-browser-lab debugger
// protocol contract (docs/DEBUGGER.md) over 127.0.0.1:<jdwpPort>. Zero external dependencies.

const net = require('node:net');

const HANDSHAKE = Buffer.from('JDWP-Handshake', 'ascii');
const FLAG_REPLY = 0x80;

// JDWP Command Sets & Commands
const CMD = {
  VM_VERSION: [1, 1],
  VM_CLASSES_BY_SIG: [1, 2],
  VM_ALL_CLASSES: [1, 3],
  VM_ALL_THREADS: [1, 4],
  VM_DISPOSE: [1, 6],
  VM_ID_SIZES: [1, 7],
  VM_SUSPEND: [1, 8],
  VM_RESUME: [1, 9],
  VM_CREATE_STRING: [1, 11],
  VM_CAPABILITIES_NEW: [1, 17],

  REF_SIGNATURE: [2, 1],
  REF_FIELDS: [2, 4],
  REF_METHODS: [2, 5],
  REF_GET_VALUES: [2, 6],
  REF_SOURCE_FILE: [2, 7],
  REF_INTERFACES: [2, 10],

  CLASS_SUPERCLASS: [3, 1],
  CLASS_INVOKE_METHOD: [3, 3],

  METHOD_LINE_TABLE: [6, 1],
  METHOD_VARIABLE_TABLE: [6, 2],
  METHOD_BYTECODES: [6, 3],

  OBJ_REF_TYPE: [9, 1],
  OBJ_GET_VALUES: [9, 2],
  OBJ_INVOKE_METHOD: [9, 6],

  STR_VALUE: [10, 1],

  THREAD_NAME: [11, 1],
  THREAD_SUSPEND: [11, 2],
  THREAD_RESUME: [11, 3],
  THREAD_STATUS: [11, 4],
  THREAD_FRAMES: [11, 6],
  THREAD_FRAME_COUNT: [11, 7],
  THREAD_SUSPEND_COUNT: [11, 12],
  THREAD_FORCE_EARLY_RETURN: [11, 14],

  ARRAY_LENGTH: [13, 1],
  ARRAY_GET_VALUES: [13, 2],

  EVENT_REQ_SET: [15, 1],
  EVENT_REQ_CLEAR: [15, 2],
  EVENT_REQ_CLEAR_ALL_BP: [15, 3],

  FRAME_GET_VALUES: [16, 1],
  FRAME_SET_VALUES: [16, 2],
  FRAME_THIS_OBJECT: [16, 3],
};

const EV = {
  SINGLE_STEP: 1,
  BREAKPOINT: 2,
  EXCEPTION: 4,
  THREAD_START: 6,
  THREAD_DEATH: 7,
  CLASS_PREPARE: 8,
  FIELD_ACCESS: 20,
  FIELD_MODIFICATION: 21,
  METHOD_ENTRY: 40,
  METHOD_EXIT: 41,
  VM_START: 90,
  VM_DEATH: 99,
};

const SUSPEND_NONE = 0;
const SUSPEND_EVENT_THREAD = 1;
const SUSPEND_ALL = 2;

const TAG = {
  ARRAY: 91,       // '['
  BYTE: 66,        // 'B'
  CHAR: 67,        // 'C'
  OBJECT: 76,      // 'L'
  FLOAT: 70,       // 'F'
  DOUBLE: 68,      // 'D'
  INT: 73,         // 'I'
  LONG: 74,        // 'J'
  SHORT: 83,       // 'S'
  VOID: 86,        // 'V'
  BOOLEAN: 90,     // 'Z'
  STRING: 115,     // 's'
  THREAD: 116,     // 't'
  THREAD_GROUP: 103, // 'g'
  CLASS_LOADER: 108, // 'l'
  CLASS_OBJECT: 99,  // 'c'
};

const OBJECT_TAGS = new Set([
  TAG.ARRAY, TAG.OBJECT, TAG.STRING, TAG.THREAD,
  TAG.THREAD_GROUP, TAG.CLASS_LOADER, TAG.CLASS_OBJECT,
]);

const THREAD_STATUS_NAMES = {
  0: 'zombie',
  1: 'running',
  2: 'sleeping',
  3: 'monitor',
  4: 'wait',
};

const RETURN_OPCODES = new Set([0xac, 0xad, 0xae, 0xaf, 0xb0, 0xb1]);

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

class BufWriter {
  constructor() { this.parts = []; }
  u8(v) { const b = Buffer.allocUnsafe(1); b.writeUInt8(v & 0xff, 0); this.parts.push(b); return this; }
  i8(v) { const b = Buffer.allocUnsafe(1); b.writeInt8(v, 0); this.parts.push(b); return this; }
  bool(v) { return this.u8(v ? 1 : 0); }
  u16(v) { const b = Buffer.allocUnsafe(2); b.writeUInt16BE(v & 0xffff, 0); this.parts.push(b); return this; }
  i16(v) { const b = Buffer.allocUnsafe(2); b.writeInt16BE(v, 0); this.parts.push(b); return this; }
  i32(v) { const b = Buffer.allocUnsafe(4); b.writeInt32BE(v | 0, 0); this.parts.push(b); return this; }
  u32(v) { const b = Buffer.allocUnsafe(4); b.writeUInt32BE(v >>> 0, 0); this.parts.push(b); return this; }
  i64(v) { const b = Buffer.allocUnsafe(8); b.writeBigInt64BE(BigInt(v), 0); this.parts.push(b); return this; }
  f32(v) { const b = Buffer.allocUnsafe(4); b.writeFloatBE(v, 0); this.parts.push(b); return this; }
  f64(v) { const b = Buffer.allocUnsafe(8); b.writeDoubleBE(v, 0); this.parts.push(b); return this; }
  id(v, size) {
    const big = BigInt(v || 0n);
    const b = Buffer.allocUnsafe(size);
    if (size === 8) b.writeBigUInt64BE(big, 0);
    else if (size === 4) b.writeUInt32BE(Number(big & 0xffffffffn), 0);
    else {
      for (let i = size - 1; i >= 0; i--) {
        b[i] = Number((big >> BigInt((size - 1 - i) * 8)) & 0xffn);
      }
    }
    this.parts.push(b);
    return this;
  }
  str(s) {
    const raw = Buffer.from(String(s ?? ''), 'utf8');
    this.u32(raw.length);
    this.parts.push(raw);
    return this;
  }
  location(loc, sizes) {
    this.u8(loc.typeTag || 1);
    this.id(loc.classID, sizes.refType);
    this.id(loc.methodID, sizes.method);
    this.i64(loc.index || 0n);
    return this;
  }
  taggedValue(tag, val, sizes) {
    this.u8(tag);
    switch (tag) {
      case TAG.VOID: break;
      case TAG.BOOLEAN: this.bool(Boolean(val)); break;
      case TAG.BYTE: this.i8(Number(val) || 0); break;
      case TAG.CHAR: {
        const ch = typeof val === 'string' && val.length ? val.charCodeAt(0) : (Number(val) || 0);
        this.u16(ch);
        break;
      }
      case TAG.SHORT: this.i16(Number(val) || 0); break;
      case TAG.INT: this.i32(Number(val) || 0); break;
      case TAG.LONG: this.i64(BigInt(val || 0)); break;
      case TAG.FLOAT: this.f32(Number(val) || 0); break;
      case TAG.DOUBLE: this.f64(Number(val) || 0); break;
      default: this.id(val || 0n, sizes.object); break;
    }
    return this;
  }
  toBuffer() { return Buffer.concat(this.parts); }
}

class BufReader {
  constructor(buf) { this.buf = buf; this.off = 0; }
  remaining() { return this.buf.length - this.off; }
  u8() { const v = this.buf.readUInt8(this.off); this.off += 1; return v; }
  i8() { const v = this.buf.readInt8(this.off); this.off += 1; return v; }
  bool() { return this.u8() !== 0; }
  u16() { const v = this.buf.readUInt16BE(this.off); this.off += 2; return v; }
  i16() { const v = this.buf.readInt16BE(this.off); this.off += 2; return v; }
  i32() { const v = this.buf.readInt32BE(this.off); this.off += 4; return v; }
  u32() { const v = this.buf.readUInt32BE(this.off); this.off += 4; return v; }
  i64() { const v = this.buf.readBigInt64BE(this.off); this.off += 8; return v; }
  f32() { const v = this.buf.readFloatBE(this.off); this.off += 4; return v; }
  f64() { const v = this.buf.readDoubleBE(this.off); this.off += 8; return v; }
  id(size) {
    let v;
    if (size === 8) { v = this.buf.readBigUInt64BE(this.off); this.off += 8; }
    else if (size === 4) { v = BigInt(this.buf.readUInt32BE(this.off)); this.off += 4; }
    else {
      v = 0n;
      for (let i = 0; i < size; i++) v = (v << 8n) | BigInt(this.buf[this.off++]);
    }
    return v;
  }
  str() {
    const len = this.u32();
    const s = this.buf.subarray(this.off, this.off + len).toString('utf8');
    this.off += len;
    return s;
  }
  location(sizes) {
    return {
      typeTag: this.u8(),
      classID: this.id(sizes.refType),
      methodID: this.id(sizes.method),
      index: this.i64(),
    };
  }
  untaggedValue(tag, sizes) {
    switch (tag) {
      case TAG.VOID: return { tag, value: undefined };
      case TAG.BOOLEAN: return { tag, value: this.bool() };
      case TAG.BYTE: return { tag, value: this.i8() };
      case TAG.CHAR: return { tag, value: String.fromCharCode(this.u16()) };
      case TAG.SHORT: return { tag, value: this.i16() };
      case TAG.INT: return { tag, value: this.i32() };
      case TAG.LONG: return { tag, value: this.i64() };
      case TAG.FLOAT: return { tag, value: this.f32() };
      case TAG.DOUBLE: return { tag, value: this.f64() };
      default: return { tag, objectID: this.id(sizes.object) };
    }
  }
  taggedValue(sizes) {
    const tag = this.u8();
    return this.untaggedValue(tag, sizes);
  }
}

function classNameToSig(className) {
  const s = String(className || '').trim();
  if (!s) return '';
  if (s.startsWith('L') && s.endsWith(';')) return s;
  return `L${s.replace(/\./g, '/')};`;
}

function sigToClassName(sig) {
  if (!sig) return '';
  if (sig.startsWith('L') && sig.endsWith(';')) return sig.slice(1, -1).replace(/\//g, '.');
  if (sig.startsWith('[')) return `${sigToClassName(sig.slice(1))}[]`;
  const prim = { Z: 'boolean', B: 'byte', C: 'char', S: 'short', I: 'int', J: 'long', F: 'float', D: 'double', V: 'void' };
  return prim[sig] || sig;
}

function parseMethodKey(key) {
  // Supports "Lcom/example/Foo;->bar(I)V" or "com.example.Foo#bar(I)V"
  const s = String(key || '').trim();
  let m = s.match(/^L([^;]+);->([^(]+)(\([^)]*\).*)?$/);
  if (m) {
    return {
      className: m[1].replace(/\//g, '.'),
      methodName: m[2],
      signature: m[3] || null,
    };
  }
  m = s.match(/^([^#]+)#([^(]+)(\([^)]*\).*)?$/);
  if (m) {
    return {
      className: m[1].replace(/\//g, '.'),
      methodName: m[2],
      signature: m[3] || null,
    };
  }
  return null;
}

function formatMethodKey(className, methodName, signature) {
  return `L${String(className).replace(/\./g, '/')};->${methodName}${signature || ''}`;
}

function sigToTagByte(sig) {
  if (!sig || !sig.length) return TAG.OBJECT;
  const ch = sig.charCodeAt(0);
  if ([TAG.BYTE, TAG.CHAR, TAG.DOUBLE, TAG.FLOAT, TAG.INT, TAG.LONG, TAG.SHORT, TAG.BOOLEAN, TAG.VOID].includes(ch)) {
    return ch;
  }
  if (ch === TAG.ARRAY) return TAG.ARRAY;
  if (sig === 'Ljava/lang/String;') return TAG.STRING;
  return TAG.OBJECT;
}

function evalHitCondition(cond, hits) {
  if (!cond) return true;
  const s = String(cond).trim();
  if (!s) return true;
  let m;
  if ((m = s.match(/^>=\s*(\d+)$/))) return hits >= Number(m[1]);
  if ((m = s.match(/^>\s*(\d+)$/))) return hits > Number(m[1]);
  if ((m = s.match(/^<=\s*(\d+)$/))) return hits <= Number(m[1]);
  if ((m = s.match(/^<\s*(\d+)$/))) return hits < Number(m[1]);
  if ((m = s.match(/^==\s*(\d+)$/))) return hits === Number(m[1]);
  if ((m = s.match(/^%\s*(\d+)$/))) return Number(m[1]) > 0 && hits % Number(m[1]) === 0;
  if ((m = s.match(/^(\d+)$/))) return hits === Number(m[1]);
  return true;
}

// ---- Read-Only Java Expression Parser (matches docs/DEBUGGER.md) ----

function tokenizeExpr(src) {
  const tokens = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (/\s/.test(ch)) { i++; continue; }
    const two = src.slice(i, i + 2);
    if (['&&', '||', '==', '!=', '<=', '>='].includes(two)) {
      tokens.push({ t: 'op', v: two });
      i += 2;
      continue;
    }
    if ('+-*/%<>!~?:.()[],'.includes(ch)) {
      tokens.push({ t: 'punc', v: ch });
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      let s = '';
      while (i < n && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < n) {
          i++;
          const esc = src[i++];
          s += ({ n: '\n', r: '\r', t: '\t', '\\': '\\', '"': '"' }[esc] ?? esc);
        } else s += src[i++];
      }
      if (src[i] !== '"') throw codedError('bad-expression', 'Unterminated string literal');
      i++;
      tokens.push({ t: 'str', v: s });
      continue;
    }
    if (ch === "'") {
      i++;
      let c = src[i++];
      if (c === '\\' && i < n) {
        const esc = src[i++];
        c = ({ n: '\n', r: '\r', t: '\t', '\\': '\\', "'": "'" }[esc] ?? esc);
      }
      if (src[i] !== "'") throw codedError('bad-expression', 'Invalid char literal');
      i++;
      tokens.push({ t: 'char', v: c });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let start = i;
      while (i < n && /[0-9.]/.test(src[i])) i++;
      if (i < n && /[eE]/.test(src[i])) {
        i++;
        if (i < n && /[+-]/.test(src[i])) i++;
        while (i < n && /[0-9]/.test(src[i])) i++;
      }
      let suffix = '';
      if (i < n && /[lLfFdD]/.test(src[i])) suffix = src[i++];
      const raw = src.slice(start, i - suffix.length);
      if (suffix === 'l' || suffix === 'L') tokens.push({ t: 'long', v: BigInt(raw) });
      else if (suffix === 'f' || suffix === 'F') tokens.push({ t: 'float', v: parseFloat(raw) });
      else if (raw.includes('.') || suffix === 'd' || suffix === 'D') tokens.push({ t: 'double', v: parseFloat(raw) });
      else tokens.push({ t: 'int', v: parseInt(raw, 10) });
      continue;
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      let start = i;
      while (i < n && /[a-zA-Z0-9_$]/.test(src[i])) i++;
      const ident = src.slice(start, i);
      if (ident === 'true') tokens.push({ t: 'bool', v: true });
      else if (ident === 'false') tokens.push({ t: 'bool', v: false });
      else if (ident === 'null') tokens.push({ t: 'null', v: null });
      else tokens.push({ t: 'id', v: ident });
      continue;
    }
    throw codedError('bad-expression', `Unexpected token '${ch}' in expression`);
  }
  return tokens;
}

function parseExprAst(src) {
  const tokens = tokenizeExpr(src);
  let pos = 0;
  const peek = () => tokens[pos] || null;
  const eat = (t, v) => {
    const tk = tokens[pos];
    if (!tk || tk.t !== t || (v !== undefined && tk.v !== v)) return null;
    pos++;
    return tk;
  };
  const expect = (t, v) => {
    const tk = eat(t, v);
    if (!tk) throw codedError('bad-expression', `Expected '${v ?? t}' in expression`);
    return tk;
  };

  function parseTernary() {
    let node = parseOr();
    if (eat('punc', '?')) {
      const whenTrue = parseTernary();
      expect('punc', ':');
      const whenFalse = parseTernary();
      node = { kind: 'ternary', test: node, whenTrue, whenFalse };
    }
    return node;
  }
  function parseOr() {
    let left = parseAnd();
    while (eat('op', '||')) left = { kind: 'bin', op: '||', left, right: parseAnd() };
    return left;
  }
  function parseAnd() {
    let left = parseEq();
    while (eat('op', '&&')) left = { kind: 'bin', op: '&&', left, right: parseEq() };
    return left;
  }
  function parseEq() {
    let left = parseRel();
    let tk;
    while ((tk = eat('op', '==') || eat('op', '!='))) {
      left = { kind: 'bin', op: tk.v, left, right: parseRel() };
    }
    return left;
  }
  function parseRel() {
    let left = parseAdd();
    let tk;
    while ((tk = eat('op', '<=') || eat('op', '>=') || eat('punc', '<') || eat('punc', '>'))) {
      left = { kind: 'bin', op: tk.v, left, right: parseAdd() };
    }
    return left;
  }
  function parseAdd() {
    let left = parseMul();
    let tk;
    while ((tk = eat('punc', '+') || eat('punc', '-'))) {
      left = { kind: 'bin', op: tk.v, left, right: parseMul() };
    }
    return left;
  }
  function parseMul() {
    let left = parseUnary();
    let tk;
    while ((tk = eat('punc', '*') || eat('punc', '/') || eat('punc', '%'))) {
      left = { kind: 'bin', op: tk.v, left, right: parseUnary() };
    }
    return left;
  }
  function parseUnary() {
    const tk = eat('punc', '-') || eat('punc', '+') || eat('punc', '!') || eat('punc', '~');
    if (tk) return { kind: 'unary', op: tk.v, arg: parseUnary() };
    return parsePostfix();
  }
  function parsePostfix() {
    let node = parsePrimary();
    for (;;) {
      if (eat('punc', '.')) {
        const prop = expect('id').v;
        if (peek()?.t === 'punc' && peek()?.v === '(') {
          throw codedError('unsupported', 'Method calls are not supported in evaluate; use invoke');
        }
        node = { kind: 'member', object: node, property: prop };
      } else if (eat('punc', '[')) {
        const idx = parseTernary();
        expect('punc', ']');
        node = { kind: 'index', object: node, index: idx };
      } else if (peek()?.t === 'punc' && peek()?.v === '(') {
        throw codedError('unsupported', 'Method calls are not supported in evaluate; use invoke');
      } else {
        break;
      }
    }
    return node;
  }
  function parsePrimary() {
    const tk = peek();
    if (!tk) throw codedError('bad-expression', 'Unexpected end of expression');
    if (eat('punc', '(')) {
      const inner = parseTernary();
      expect('punc', ')');
      return inner;
    }
    if (['int', 'long', 'float', 'double', 'str', 'char', 'bool', 'null'].includes(tk.t)) {
      pos++;
      return { kind: 'lit', type: tk.t, value: tk.v };
    }
    if (tk.t === 'id') {
      pos++;
      return { kind: 'id', name: tk.v };
    }
    throw codedError('bad-expression', `Unexpected token '${tk.v}'`);
  }

  const ast = parseTernary();
  if (pos !== tokens.length) {
    throw codedError('bad-expression', `Unexpected trailing token '${tokens[pos].v}'`);
  }
  return ast;
}

class JdwpClient {
  constructor({ host = '127.0.0.1', port, onEvent = () => {}, onTrace = () => {} } = {}) {
    this.host = host;
    this.port = port;
    this.onEvent = onEvent;
    this.onTrace = onTrace;

    this.socket = null;
    this.connected = false;
    this.attached = false;
    this.disposed = false;
    this.nextPacketId = 1;
    this.pending = new Map(); // packetId -> { resolve, reject, timer }
    this.rxBuf = Buffer.alloc(0);
    this.handshakeDone = false;

    this.sizes = { field: 8, method: 8, object: 8, refType: 8, frame: 8 };
    this.capabilities = {};

    // Debugger state
    this.suspendDefault = 'all';
    this.paused = false;
    this.heldThreads = new Set(); // threadId string -> BigInt string
    this.stops = new Map(); // threadIdStr -> stopInfo
    this.lastStoppedThread = null;
    this.nextBpId = 1;
    this.breakpoints = new Map(); // bpId -> bpRecord
    this.reqToBp = new Map(); // jdwpRequestId -> { bpId, kind, ... }
    this.pendingClassPrepares = new Map(); // jdwpReqId -> Set<bpId>
    this.activeSteps = new Map(); // jdwpReqId -> stepSpec
    this.activeRunTos = new Map(); // jdwpReqId -> runToSpec
    this.lastReportedExceptionByThread = new Map(); // threadIdStr -> exception objectID (prevents duplicate pause on framework rethrow)
    this.threadStartReqId = null;
    this.threadDeathReqId = null;
    this.vmDeathReqId = null;

    // Metadata caches (cleared on disconnect)
    this.refSigCache = new Map(); // refTypeID(str) -> sig
    this.sourceFileCache = new Map(); // refTypeID(str) -> sourceFile
    this.methodsCache = new Map(); // refTypeID(str) -> Map<methodID(str), methodInfo>
    this.fieldsCache = new Map(); // refTypeID(str) -> FieldInfo[]
    this.lineTableCache = new Map(); // `${classID}:${methodID}` -> lines[]
    this.varTableCache = new Map(); // `${classID}:${methodID}` -> slots[]
    this.handleMap = new Map(); // "obj:<hex>" -> { objectID: BigInt, tag: number }
    this.eventQueue = Promise.resolve();
  }

  async connect({ timeoutMs = 15000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastErr = null;
    while (Date.now() < deadline) {
      try {
        await this._connectOnce();
        await this._initProtocol();
        return;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    throw new Error(`Failed to connect to JDWP on ${this.host}:${this.port}: ${lastErr?.message || 'timeout'}`);
  }

  _connectOnce() {
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.port, this.host);
      let settled = false;
      const fail = (err) => {
        if (!settled) {
          settled = true;
          sock.destroy();
          reject(err);
        }
      };

      sock.once('error', fail);
      sock.once('connect', () => {
        sock.setNoDelay(true);
        sock.write(HANDSHAKE);
      });

      let hsBuf = Buffer.alloc(0);
      const onData = (chunk) => {
        if (!this.handshakeDone) {
          hsBuf = Buffer.concat([hsBuf, chunk]);
          if (hsBuf.length < HANDSHAKE.length) return;
          if (!hsBuf.subarray(0, HANDSHAKE.length).equals(HANDSHAKE)) {
            fail(new Error('Invalid JDWP handshake response'));
            return;
          }
          this.handshakeDone = true;
          this.socket = sock;
          this.connected = true;
          const rest = hsBuf.subarray(HANDSHAKE.length);
          sock.off('data', onData);
          sock.on('data', (c) => this._onSocketData(c));
          sock.on('close', () => this._onSocketClose());
          sock.on('error', () => this._onSocketClose());
          if (rest.length) this._onSocketData(rest);
          settled = true;
          resolve();
        }
      };
      sock.on('data', onData);
    });
  }

  async _initProtocol() {
    const idReply = await this._sendCommand(CMD.VM_ID_SIZES);
    const r = new BufReader(idReply);
    this.sizes = {
      field: r.i32(),
      method: r.i32(),
      object: r.i32(),
      refType: r.i32(),
      frame: r.i32(),
    };
    try {
      const capReply = await this._sendCommand(CMD.VM_CAPABILITIES_NEW);
      const cr = new BufReader(capReply);
      this.capabilities = {
        canWatchFieldModification: cr.bool(),
        canWatchFieldAccess: cr.bool(),
        canGetBytecodes: cr.bool(),
        canGetSyntheticAttribute: cr.bool(),
        canGetOwnedMonitorInfo: cr.bool(),
        canGetCurrentContendedMonitor: cr.bool(),
        canGetMonitorInfo: cr.bool(),
        canRedefineClasses: cr.bool(),
        canAddMethod: cr.bool(),
        canUnrestrictedlyRedefineClasses: cr.bool(),
        canPopFrames: cr.bool(),
        canUseInstanceFilters: cr.bool(),
        canGetSourceDebugExtension: cr.bool(),
        canRequestVMDeathEvent: cr.bool(),
        canSetDefaultStratum: cr.bool(),
        canGetInstanceInfo: cr.bool(),
        canRequestMonitorEvents: cr.bool(),
        canGetMonitorFrameInfo: cr.bool(),
        canUseSourceNameFilters: cr.bool(),
        canGetConstantPool: cr.bool(),
        canForceEarlyReturn: cr.bool(),
      };
    } catch { /* capabilities optional */ }
  }

  _onSocketData(chunk) {
    this.rxBuf = this.rxBuf.length ? Buffer.concat([this.rxBuf, chunk]) : chunk;
    while (this.rxBuf.length >= 11) {
      const len = this.rxBuf.readUInt32BE(0);
      if (len < 11 || this.rxBuf.length < len) break;
      const packet = Buffer.from(this.rxBuf.subarray(0, len));
      this.rxBuf = this.rxBuf.subarray(len);
      this._handlePacket(packet);
    }
  }

  _handlePacket(packet) {
    const id = packet.readUInt32BE(4);
    const flags = packet.readUInt8(8);
    const body = packet.subarray(11);

    if ((flags & FLAG_REPLY) !== 0) {
      const errCode = packet.readUInt16BE(9);
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      clearTimeout(p.timer);
      if (errCode !== 0) {
        const err = new Error(`JDWP error ${errCode}`);
        err.jdwpCode = errCode;
        p.reject(err);
      } else {
        p.resolve(body);
      }
      return;
    }

    const cmdSet = packet.readUInt8(9);
    const cmd = packet.readUInt8(10);
    if (cmdSet === 64 && cmd === 100) {
      // Queue composite event handling in strict FIFO order
      this.eventQueue = this.eventQueue
        .then(() => this._handleCompositeEvent(body))
        .catch(() => {});
    }
  }

  _onSocketClose() {
    const wasConnected = this.connected;
    this.connected = false;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(codedError('detached', 'JDWP connection closed'));
    }
    if (wasConnected && this.attached) {
      this.attached = false;
      this.paused = false;
      this.heldThreads.clear();
      this.stops.clear();
      this.onEvent({ type: 'detached' });
    }
  }

  _sendCommand([cmdSet, cmd], payloadBuf = Buffer.alloc(0), timeoutMs = 15000) {
    if (!this.connected || !this.socket || this.socket.destroyed) {
      return Promise.reject(codedError('not-attached', 'JDWP socket is not connected'));
    }
    const id = this.nextPacketId++;
    const totalLen = 11 + payloadBuf.length;
    const header = Buffer.allocUnsafe(11);
    header.writeUInt32BE(totalLen, 0);
    header.writeUInt32BE(id, 4);
    header.writeUInt8(0x00, 8);
    header.writeUInt8(cmdSet, 9);
    header.writeUInt8(cmd, 10);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(codedError('timeout', `JDWP command (${cmdSet},${cmd}) timed out`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(payloadBuf.length ? Buffer.concat([header, payloadBuf]) : header);
    });
  }

  async resumeInitialVm() {
    await this._sendCommand(CMD.VM_RESUME);
  }

  async close() {
    this.disposed = true;
    try {
      if (this.connected) {
        if (this.attached) await this.cmdDetach().catch(() => {});
        await this._sendCommand(CMD.VM_DISPOSE, Buffer.alloc(0), 2000).catch(() => {});
      }
    } finally {
      if (this.socket && !this.socket.destroyed) {
        this.socket.destroy();
      }
      this.connected = false;
      this.attached = false;
    }
  }

  // ---- High-level Debugger Command Dispatcher (exact docs/DEBUGGER.md contract) ----

  async dispatch(cmd, args = {}) {
    switch (cmd) {
      case 'attach': return await this.cmdAttach(args);
      case 'detach': return await this.cmdDetach();
      case 'state': return this.cmdState();
      case 'set-breakpoint': return await this.cmdSetBreakpoint(args);
      case 'remove-breakpoint': return await this.cmdRemoveBreakpoint(args);
      case 'enable-breakpoint': return await this.cmdEnableBreakpoint(args);
      case 'breakpoints': return this.cmdBreakpoints();
      case 'pause': return await this.cmdPause(args);
      case 'resume': return await this.cmdResume(args);
      case 'step': return await this.cmdStep(args);
      case 'run-to': return await this.cmdRunTo(args);
      case 'threads': return await this.cmdThreads();
      case 'frames': return await this.cmdFrames(args);
      case 'locals': return await this.cmdLocals(args);
      case 'evaluate': return await this.cmdEvaluate(args);
      case 'set-local': return await this.cmdSetLocal(args);
      case 'return': return await this.cmdReturn(args);
      case 'invoke': return await this.cmdInvoke(args);
      case 'inspect':
      case 'field': return await this.cmdInspect(args);
      default:
        throw codedError('unsupported', `Unknown debug command: ${cmd}`);
    }
  }

  _requireAttached() {
    if (!this.attached) throw codedError('not-attached', 'Debugger is not attached');
  }

  _resolveThreadId(threadArg) {
    const tid = threadArg !== undefined && threadArg !== null && threadArg !== ''
      ? String(threadArg)
      : (this.lastStoppedThread || [...this.heldThreads][0] || null);
    if (!tid) throw codedError('no-thread', 'No stopped thread selected');
    try {
      return { idStr: tid, idBig: BigInt(tid) };
    } catch {
      throw codedError('bad-args', `Invalid thread id: ${tid}`);
    }
  }

  cmdState() {
    return {
      attached: this.attached,
      engine: 'local-java',
      paused: this.paused,
      held: [...this.heldThreads],
      inPlace: false,
      channel: false,
      breakpoints: this.cmdBreakpoints(),
      stops: [...this.stops.values()],
    };
  }

  async cmdAttach(args = {}) {
    if (args.suspend === 'all' || args.suspend === 'thread') {
      this.suspendDefault = args.suspend;
    }
    if (!this.attached) {
      this.attached = true;
      // Subscribe to thread lifecycle and VM death without suspending VM
      try {
        this.threadStartReqId = await this._setEventRequest(EV.THREAD_START, SUSPEND_NONE, []);
        this.threadDeathReqId = await this._setEventRequest(EV.THREAD_DEATH, SUSPEND_NONE, []);
        this.vmDeathReqId = await this._setEventRequest(EV.VM_DEATH, SUSPEND_NONE, []);
      } catch { /* optional */ }
      this.onTrace('DEBUG attach (local-java JDWP)');
    }
    return this.cmdState();
  }

  async cmdDetach() {
    if (!this.attached) return { detached: true };
    const wasPaused = this.paused;
    for (const bp of [...this.breakpoints.values()]) {
      await this._disarmBreakpoint(bp).catch(() => {});
    }
    this.breakpoints.clear();
    this.reqToBp.clear();
    for (const reqId of [...this.pendingClassPrepares.keys()]) {
      await this._clearEventRequest(EV.CLASS_PREPARE, reqId).catch(() => {});
    }
    this.pendingClassPrepares.clear();
    for (const reqId of [...this.activeSteps.keys()]) {
      await this._clearEventRequest(EV.SINGLE_STEP, reqId).catch(() => {});
    }
    this.activeSteps.clear();
    for (const reqId of [...this.activeRunTos.keys()]) {
      await this._clearEventRequest(EV.BREAKPOINT, reqId).catch(() => {});
    }
    this.activeRunTos.clear();

    if (this.threadStartReqId) {
      await this._clearEventRequest(EV.THREAD_START, this.threadStartReqId).catch(() => {});
      this.threadStartReqId = null;
    }
    if (this.threadDeathReqId) {
      await this._clearEventRequest(EV.THREAD_DEATH, this.threadDeathReqId).catch(() => {});
      this.threadDeathReqId = null;
    }
    if (this.vmDeathReqId) {
      await this._clearEventRequest(EV.VM_DEATH, this.vmDeathReqId).catch(() => {});
      this.vmDeathReqId = null;
    }
    await this._sendCommand(CMD.EVENT_REQ_CLEAR_ALL_BP).catch(() => {});

    if (wasPaused || this.heldThreads.size > 0) {
      await this._sendCommand(CMD.VM_RESUME).catch(() => {});
    }
    this.paused = false;
    this.heldThreads.clear();
    this.stops.clear();
    this.lastStoppedThread = null;
    this.attached = false;
    this.onTrace('DEBUG detach');
    this.onEvent({ type: 'detached' });
    return { detached: true };
  }

  cmdBreakpoints() {
    return [...this.breakpoints.values()].map((bp) => this._formatBreakpoint(bp));
  }

  _formatBreakpoint(bp) {
    return {
      id: bp.id,
      type: bp.type,
      where: bp.where,
      className: bp.className || null,
      line: bp.line ?? null,
      method: bp.method || null,
      pc: bp.pc ?? null,
      field: bp.field || null,
      access: bp.access || null,
      exceptionClass: bp.exceptionClass || null,
      caught: bp.caught,
      uncaught: bp.uncaught,
      enabled: bp.enabled,
      condition: bp.condition || null,
      hitCondition: bp.hitCondition || null,
      logMessage: bp.logMessage || null,
      suspend: bp.suspend,
      thread: bp.thread || null,
      resolved: bp.resolved,
      verified: bp.verified,
      message: bp.message || null,
      hits: bp.hits,
      locations: bp.locations,
    };
  }

  async cmdSetBreakpoint(args = {}) {
    if (!this.attached) await this.cmdAttach();
    const spec = args.breakpoint || args;
    if (!spec || typeof spec !== 'object') throw codedError('bad-args', 'Missing breakpoint specification');

    let type = spec.type;
    if (!type) {
      if (spec.exceptionClass !== undefined || spec.caught !== undefined || spec.uncaught !== undefined) type = 'exception';
      else if (spec.field) type = 'field';
      else if (spec.pc !== undefined && spec.method) type = 'location';
      else type = 'line';
    }

    const id = spec.id ? String(spec.id) : `bp-${this.nextBpId++}`;
    if (this.breakpoints.has(id)) {
      await this._disarmBreakpoint(this.breakpoints.get(id)).catch(() => {});
    }

    const bp = {
      id,
      type,
      className: spec.className ? String(spec.className).replace(/\//g, '.') : null,
      line: spec.line !== undefined ? Number(spec.line) : null,
      method: spec.method ? String(spec.method) : null,
      signature: spec.signature ? String(spec.signature) : null,
      pc: spec.pc !== undefined ? Number(spec.pc) : null,
      field: spec.field ? String(spec.field) : null,
      access: spec.access || 'any',
      exceptionClass: spec.exceptionClass ? String(spec.exceptionClass).replace(/\//g, '.') : null,
      caught: spec.caught !== undefined ? Boolean(spec.caught) : true,
      uncaught: spec.uncaught !== undefined ? Boolean(spec.uncaught) : true,
      enabled: spec.enabled !== false,
      condition: spec.condition ? String(spec.condition) : null,
      hitCondition: spec.hitCondition ? String(spec.hitCondition) : null,
      logMessage: spec.logMessage ? String(spec.logMessage) : null,
      suspend: spec.suspend === 'thread' ? 'thread' : (spec.suspend === 'all' ? 'all' : this.suspendDefault),
      thread: spec.thread ? String(spec.thread) : null,
      resolved: false,
      verified: true,
      message: null,
      hits: 0,
      locations: [],
      jdwpRequests: [], // [{ eventKind, reqId }]
      where: '',
    };

    if (bp.method && !bp.className) {
      const parsed = parseMethodKey(bp.method);
      if (parsed) {
        bp.className = parsed.className;
        bp.methodName = parsed.methodName;
        bp.signature = parsed.signature || bp.signature;
      }
    } else if (bp.method && bp.className) {
      const parsed = parseMethodKey(bp.method);
      bp.methodName = parsed ? parsed.methodName : bp.method;
      if (parsed && parsed.signature) bp.signature = parsed.signature;
    }

    bp.where = this._describeBreakpointWhere(bp);
    this.breakpoints.set(id, bp);

    if (bp.enabled) {
      await this._armBreakpoint(bp);
    }

    this.onTrace(`DEBUG breakpoint set ${bp.id} ${bp.where}`);
    return this._formatBreakpoint(bp);
  }

  _describeBreakpointWhere(bp) {
    if (bp.type === 'line') return `${bp.className}:${bp.line}`;
    if (bp.type === 'location') return `${bp.method}@${bp.pc}`;
    if (bp.type === 'entry') return `entry ${bp.method || `${bp.className}#${bp.methodName}`}`;
    if (bp.type === 'exit') return `exit ${bp.method || `${bp.className}#${bp.methodName}`}`;
    if (bp.type === 'exception') return `exception ${bp.exceptionClass || '*'}`;
    if (bp.type === 'field') return `field ${bp.className}.${bp.field} (${bp.access})`;
    return bp.type;
  }

  async cmdRemoveBreakpoint(args = {}) {
    this._requireAttached();
    const id = String(args.id || '');
    const bp = this.breakpoints.get(id);
    if (!bp) return { removed: false };
    await this._disarmBreakpoint(bp);
    this.breakpoints.delete(id);
    this.onTrace(`DEBUG breakpoint removed ${id}`);
    return { removed: true };
  }

  async cmdEnableBreakpoint(args = {}) {
    this._requireAttached();
    const id = String(args.id || '');
    const bp = this.breakpoints.get(id);
    if (!bp) throw codedError('bad-args', `Unknown breakpoint: ${id}`);
    const next = Boolean(args.enabled);
    if (next !== bp.enabled) {
      bp.enabled = next;
      if (next) await this._armBreakpoint(bp);
      else await this._disarmBreakpoint(bp);
      this.onTrace(`DEBUG breakpoint ${next ? 'enabled' : 'disabled'} ${id}`);
    }
    return this._formatBreakpoint(bp);
  }

  async _disarmBreakpoint(bp) {
    for (const r of bp.jdwpRequests) {
      this.reqToBp.delete(r.reqId);
      await this._clearEventRequest(r.eventKind, r.reqId).catch(() => {});
    }
    bp.jdwpRequests = [];
    for (const [prepReqId, set] of [...this.pendingClassPrepares]) {
      set.delete(bp.id);
      if (set.size === 0) {
        this.pendingClassPrepares.delete(prepReqId);
        await this._clearEventRequest(EV.CLASS_PREPARE, prepReqId).catch(() => {});
      }
    }
  }

  async _armBreakpoint(bp) {
    await this._disarmBreakpoint(bp);
    bp.locations = [];
    bp.resolved = false;
    bp.verified = true;
    bp.message = null;

    const suspendPolicy = bp.suspend === 'thread' ? SUSPEND_EVENT_THREAD : SUSPEND_ALL;
    const threadMods = bp.thread ? [{ kind: 2, threadID: BigInt(bp.thread) }] : [];

    if (bp.type === 'exception') {
      let exRefId = 0n;
      if (bp.exceptionClass) {
        const classes = await this._classesBySignature(classNameToSig(bp.exceptionClass));
        if (classes.length === 0) {
          await this._watchClassPrepare(bp.exceptionClass, bp.id);
          bp.message = `Pending load of ${bp.exceptionClass}`;
          return;
        }
        exRefId = classes[0].typeID;
      }
      const reqId = await this._setEventRequest(EV.EXCEPTION, suspendPolicy, [
        ...threadMods,
        { kind: 8, exceptionOrNull: exRefId, caught: bp.caught, uncaught: bp.uncaught },
      ]);
      bp.jdwpRequests.push({ eventKind: EV.EXCEPTION, reqId });
      this.reqToBp.set(reqId, { bpId: bp.id, kind: 'exception' });
      bp.resolved = true;
      return;
    }

    if (!bp.className) {
      bp.verified = false;
      bp.message = 'Missing className';
      return;
    }

    const classes = await this._classesBySignature(classNameToSig(bp.className));
    if (classes.length === 0) {
      await this._watchClassPrepare(bp.className, bp.id);
      bp.message = `Pending load of ${bp.className}`;
      return;
    }

    if (bp.type === 'field') {
      const cls = classes[0];
      const fields = await this._getFields(cls.typeID);
      const fld = fields.find((f) => f.name === bp.field);
      if (!fld) {
        bp.verified = false;
        bp.message = `Field '${bp.field}' not found on ${bp.className}`;
        return;
      }
      const watchRead = bp.access === 'read' || bp.access === 'any';
      const watchWrite = bp.access === 'write' || bp.access === 'any';
      if (watchRead) {
        const reqId = await this._setEventRequest(EV.FIELD_ACCESS, suspendPolicy, [
          ...threadMods,
          { kind: 9, declaring: cls.typeID, fieldID: fld.fieldID },
        ]);
        bp.jdwpRequests.push({ eventKind: EV.FIELD_ACCESS, reqId });
        this.reqToBp.set(reqId, { bpId: bp.id, kind: 'field-read' });
      }
      if (watchWrite) {
        const reqId = await this._setEventRequest(EV.FIELD_MODIFICATION, suspendPolicy, [
          ...threadMods,
          { kind: 9, declaring: cls.typeID, fieldID: fld.fieldID },
        ]);
        bp.jdwpRequests.push({ eventKind: EV.FIELD_MODIFICATION, reqId });
        this.reqToBp.set(reqId, { bpId: bp.id, kind: 'field-write' });
      }
      bp.resolved = true;
      return;
    }

    // Resolve code locations for line / location / entry / exit
    const sites = [];
    for (const cls of classes) {
      const source = await this._getSourceFile(cls.typeID);
      const methods = await this._getMethods(cls.typeID);

      for (const m of methods.values()) {
        if (bp.methodName && m.name !== bp.methodName) continue;
        if (bp.signature && m.signature !== bp.signature) continue;

        if (bp.type === 'location') {
          const pc = BigInt(bp.pc ?? 0);
          const line = await this._lineForPc(cls.typeID, m.methodID, pc);
          sites.push({ typeTag: cls.refTypeTag, classID: cls.typeID, methodID: m.methodID, index: pc, m, line, source });
        } else if (bp.type === 'entry') {
          const lines = await this._getLineTable(cls.typeID, m.methodID);
          const firstPc = lines.length ? lines[0].codeIndex : 0n;
          const firstLine = lines.length ? lines[0].lineNumber : -1;
          sites.push({ typeTag: cls.refTypeTag, classID: cls.typeID, methodID: m.methodID, index: firstPc, m, line: firstLine, source });
        } else if (bp.type === 'exit') {
          const retPcs = await this._findReturnPcs(cls.typeID, m.methodID);
          for (const pc of retPcs) {
            const line = await this._lineForPc(cls.typeID, m.methodID, pc);
            sites.push({ typeTag: cls.refTypeTag, classID: cls.typeID, methodID: m.methodID, index: pc, m, line, source });
          }
        } else if (bp.type === 'line') {
          const lines = await this._getLineTable(cls.typeID, m.methodID);
          const matching = lines.filter((l) => l.lineNumber === bp.line);
          if (matching.length > 0) {
            sites.push({
              typeTag: cls.refTypeTag,
              classID: cls.typeID,
              methodID: m.methodID,
              index: matching[0].codeIndex,
              m,
              line: matching[0].lineNumber,
              source,
            });
          }
        }
      }
    }

    if (sites.length === 0) {
      bp.verified = false;
      bp.message = bp.type === 'line'
        ? `No executable code at ${bp.className}:${bp.line}`
        : `No matching location found for ${bp.where}`;
      return;
    }

    for (const s of sites) {
      const reqId = await this._setEventRequest(EV.BREAKPOINT, suspendPolicy, [
        ...threadMods,
        { kind: 7, location: { typeTag: s.typeTag, classID: s.classID, methodID: s.methodID, index: s.index } },
      ]);
      bp.jdwpRequests.push({ eventKind: EV.BREAKPOINT, reqId });
      this.reqToBp.set(reqId, { bpId: bp.id, kind: bp.type });
      bp.locations.push({
        method: formatMethodKey(bp.className, s.m.name, s.m.signature),
        className: bp.className,
        methodName: s.m.name,
        signature: s.m.signature,
        pc: Number(s.index),
        line: s.line,
        source: s.source,
      });
    }
    bp.resolved = true;
    bp.verified = true;
  }

  async _watchClassPrepare(className, bpId) {
    // Arm CLASS_PREPARE with SUSPEND_ALL so we can resolve & arm the breakpoint before the class runs
    const reqId = await this._setEventRequest(EV.CLASS_PREPARE, SUSPEND_ALL, [
      { kind: 5, classPattern: className },
    ]);
    let set = this.pendingClassPrepares.get(reqId);
    if (!set) {
      set = new Set();
      this.pendingClassPrepares.set(reqId, set);
    }
    set.add(bpId);
  }

  async cmdPause(args = {}) {
    this._requireAttached();
    if (args.thread) {
      const { idStr, idBig } = this._resolveThreadId(args.thread);
      const w = new BufWriter().id(idBig, this.sizes.object);
      await this._sendCommand(CMD.THREAD_SUSPEND, w.toBuffer());
      this.heldThreads.add(idStr);
      this.paused = true;
      this.lastStoppedThread = idStr;
      const loc = await this._topLocationOfThread(idBig);
      const name = await this._threadName(idBig);
      const stopInfo = { thread: idStr, threadName: name, reason: 'pause', reasons: [{ reason: 'pause' }], location: loc, mode: 'parked', held: true, suspend: 'thread' };
      this.stops.set(idStr, stopInfo);
      this.onTrace(`DEBUG pause thread ${idStr}`);
      this.onEvent({ type: 'paused', ...stopInfo, threads: await this.cmdThreads() });
    } else {
      await this._sendCommand(CMD.VM_SUSPEND);
      const threads = await this._allThreadIds();
      this.heldThreads.clear();
      for (const tid of threads) this.heldThreads.add(tid.toString());
      this.paused = true;
      const firstId = threads[0];
      const firstStr = firstId ? firstId.toString() : null;
      this.lastStoppedThread = firstStr;
      const loc = firstId ? await this._topLocationOfThread(firstId) : null;
      const name = firstId ? await this._threadName(firstId) : 'main';
      if (firstStr) {
        this.stops.set(firstStr, { thread: firstStr, threadName: name, reason: 'pause', reasons: [{ reason: 'pause' }], location: loc, mode: 'parked', held: true, suspend: 'all' });
      }
      this.onTrace('DEBUG pause all');
      this.onEvent({
        type: 'paused',
        thread: firstStr,
        threadName: name,
        reason: 'pause',
        reasons: [{ reason: 'pause' }],
        location: loc,
        mode: 'parked',
        held: true,
        suspend: 'all',
        threads: await this.cmdThreads(),
      });
    }
    return this.cmdState();
  }

  async cmdResume(args = {}) {
    this._requireAttached();
    if (args.thread) {
      const { idStr, idBig } = this._resolveThreadId(args.thread);
      const w = new BufWriter().id(idBig, this.sizes.object);
      await this._sendCommand(CMD.THREAD_RESUME, w.toBuffer());
      this.heldThreads.delete(idStr);
      this.stops.delete(idStr);
      if (this.heldThreads.size === 0) {
        this.paused = false;
        this.lastStoppedThread = null;
      }
      this.onTrace(`DEBUG resume thread ${idStr}`);
      this.onEvent({ type: 'resumed', thread: idStr, reason: 'resume' });
    } else {
      this.paused = false;
      this.heldThreads.clear();
      this.stops.clear();
      this.lastStoppedThread = null;
      await this._sendCommand(CMD.VM_RESUME);
      this.onTrace('DEBUG resume all');
      this.onEvent({ type: 'resumed', thread: null, reason: 'resume' });
    }
    return this.cmdState();
  }

  async cmdStep(args = {}) {
    this._requireAttached();
    if (!this.paused) throw codedError('not-paused', 'VM is not paused');
    const { idStr, idBig } = this._resolveThreadId(args.thread);
    const kind = args.kind || 'over'; // 'into' | 'over' | 'out'
    if (!['into', 'over', 'out'].includes(kind)) {
      throw codedError('bad-args', `Invalid step kind: ${kind}`);
    }
    const unit = (args.pcs && args.stops) ? 'statement' : (args.unit || 'line');

    // Clear existing step request on this thread if any
    for (const [rid, spec] of [...this.activeSteps]) {
      if (spec.threadIdStr === idStr) {
        this.activeSteps.delete(rid);
        await this._clearEventRequest(EV.SINGLE_STEP, rid).catch(() => {});
      }
    }

    const from = await this._topLocationOfThread(idBig);
    const fromDepth = await this._frameCount(idBig);
    const stepSize = (unit === 'instruction' || unit === 'statement') ? 0 : 1; // MIN=0, LINE=1
    const stepDepth = kind === 'into' ? 0 : kind === 'out' ? 2 : 1; // INTO=0, OVER=1, OUT=2

    const reqId = await this._setEventRequest(EV.SINGLE_STEP, SUSPEND_ALL, [
      { kind: 10, threadID: idBig, size: stepSize, depth: stepDepth },
    ]);

    this.activeSteps.set(reqId, {
      reqId,
      threadIdStr: idStr,
      threadID: idBig,
      kind,
      unit,
      from,
      fromDepth,
      pcs: Array.isArray(args.pcs) ? new Set(args.pcs.map(Number)) : null,
      stops: Array.isArray(args.stops) ? new Set(args.stops.map(Number)) : null,
      method: args.method || from?.method || null,
    });

    this.paused = false;
    this.heldThreads.clear();
    this.stops.clear();
    await this._sendCommand(CMD.VM_RESUME);
    this.onTrace(`DEBUG step ${kind} (${unit}) on thread ${idStr}`);
    this.onEvent({ type: 'resumed', thread: idStr, reason: 'step' });
    return { stepping: true, kind, unit, from };
  }

  async cmdRunTo(args = {}) {
    this._requireAttached();
    const threadId = args.thread ? this._resolveThreadId(args.thread).idBig : null;
    let className = args.className ? String(args.className).replace(/\//g, '.') : null;
    let methodName = null;
    let signature = args.signature || null;
    if (args.method) {
      const parsed = parseMethodKey(args.method);
      if (parsed) {
        className = parsed.className;
        methodName = parsed.methodName;
        signature = parsed.signature || signature;
      } else {
        methodName = args.method;
      }
    }
    if (!className) throw codedError('bad-args', 'run-to requires { method, pc } or { className, line }');
    const classes = await this._classesBySignature(classNameToSig(className));
    if (classes.length === 0) throw codedError('bad-args', `Class not loaded: ${className}`);

    const sites = [];
    for (const cls of classes) {
      const methods = await this._getMethods(cls.typeID);
      const source = await this._getSourceFile(cls.typeID);
      for (const m of methods.values()) {
        if (methodName && m.name !== methodName) continue;
        if (signature && m.signature !== signature) continue;
        if (args.pc !== undefined) {
          const pc = BigInt(args.pc);
          sites.push({ typeTag: cls.refTypeTag, classID: cls.typeID, methodID: m.methodID, index: pc, m, line: await this._lineForPc(cls.typeID, m.methodID, pc), source });
        } else if (args.line !== undefined) {
          const lines = await this._getLineTable(cls.typeID, m.methodID);
          const match = lines.find((l) => l.lineNumber === Number(args.line));
          if (match) {
            sites.push({ typeTag: cls.refTypeTag, classID: cls.typeID, methodID: m.methodID, index: match.codeIndex, m, line: match.lineNumber, source });
          }
        }
      }
    }
    if (sites.length === 0) throw codedError('bad-args', 'No executable site found for run-to');

    const reqIds = [];
    const modsBase = threadId ? [{ kind: 2, threadID: threadId }] : [];
    for (const s of sites) {
      const reqId = await this._setEventRequest(EV.BREAKPOINT, SUSPEND_ALL, [
        ...modsBase,
        { kind: 7, location: { typeTag: s.typeTag, classID: s.classID, methodID: s.methodID, index: s.index } },
      ]);
      reqIds.push(reqId);
    }
    for (const reqId of reqIds) {
      this.activeRunTos.set(reqId, { allReqIds: reqIds });
    }

    if (this.paused) {
      this.paused = false;
      this.heldThreads.clear();
      this.stops.clear();
      await this._sendCommand(CMD.VM_RESUME);
      this.onEvent({ type: 'resumed', thread: threadId ? threadId.toString() : null, reason: 'run-to' });
    }
    this.onTrace(`DEBUG run-to ${className}:${args.line ?? args.pc}`);
    return {
      running: true,
      sites: sites.map((s) => ({
        method: formatMethodKey(className, s.m.name, s.m.signature),
        pc: Number(s.index),
        line: s.line,
        source: s.source,
      })),
    };
  }

  async cmdThreads() {
    this._requireAttached();
    const ids = await this._allThreadIds();
    const out = [];
    for (const tid of ids) {
      const idStr = tid.toString();
      try {
        const name = await this._threadName(tid);
        const st = await this._threadStatus(tid);
        const suspended = st.suspendStatus === 1 || this.heldThreads.has(idStr);
        let frames = 0;
        let location = null;
        if (suspended) {
          frames = await this._frameCount(tid).catch(() => 0);
          if (frames > 0) location = await this._topLocationOfThread(tid).catch(() => null);
        }
        out.push({
          id: idStr,
          name,
          state: THREAD_STATUS_NAMES[st.threadStatus] || 'running',
          held: suspended,
          daemon: name !== 'main',
          main: name === 'main',
          stop: this.stops.get(idStr) || null,
          frames,
          location,
          blocked: st.threadStatus === 3 || st.threadStatus === 4,
        });
      } catch { /* thread may have exited */ }
    }
    return out;
  }

  async cmdFrames(args = {}) {
    this._requireAttached();
    const { idStr, idBig } = this._resolveThreadId(args.thread);
    const total = await this._frameCount(idBig);
    const start = Math.max(0, Number(args.start) || 0);
    const count = args.count !== undefined ? Math.min(Number(args.count), total - start) : (total - start);
    if (count <= 0) return { thread: idStr, total, frames: [] };

    const rawFrames = await this._getFramesRaw(idBig, start, count);
    const frames = [];
    for (let i = 0; i < rawFrames.length; i++) {
      const f = rawFrames[i];
      const loc = await this._describeLocation(f.location);
      let receiver = null;
      try {
        const thisObj = await this._frameThisObject(idBig, f.frameID);
        if (thisObj && thisObj.objectID !== 0n) {
          receiver = await this._renderValue(thisObj);
        }
      } catch { /* static/native frame */ }
      frames.push({
        index: start + i,
        method: loc.method,
        className: loc.className,
        methodName: loc.methodName,
        signature: loc.signature,
        pc: loc.pc,
        line: loc.line,
        source: loc.source,
        receiver,
      });
    }
    return { thread: idStr, total, frames };
  }

  async _getFrameContext(threadArg, frameIndex = 0) {
    const { idStr, idBig } = this._resolveThreadId(threadArg);
    const idx = Math.max(0, Number(frameIndex) || 0);
    const rawFrames = await this._getFramesRaw(idBig, idx, 1);
    if (!rawFrames.length) throw codedError('no-frame', `Frame ${idx} not found on thread ${idStr}`);
    return { threadIdStr: idStr, threadID: idBig, frame: rawFrames[0] };
  }

  async cmdLocals(args = {}) {
    this._requireAttached();
    const { threadID, frame } = await this._getFrameContext(args.thread, args.frame || 0);
    const loc = await this._describeLocation(frame.location);
    const pc = frame.location.index;

    const varInfo = await this._getVariableTable(frame.location.classID, frame.location.methodID);
    const activeSlots = varInfo.slots.filter((s) => pc >= s.codeIndex && pc <= (s.codeIndex + BigInt(s.length)));

    const locals = [];
    const registers = [];

    if (activeSlots.length > 0) {
      const values = await this._frameGetValues(threadID, frame.frameID, activeSlots.map((s) => ({
        slot: s.slot,
        sigbyte: sigToTagByte(s.signature),
      })));

      for (let i = 0; i < activeSlots.length; i++) {
        const slotInfo = activeSlots[i];
        const rendered = await this._renderValue(values[i]);
        const isParam = slotInfo.slot < varInfo.argCnt;
        locals.push({
          name: slotInfo.name,
          type: sigToClassName(slotInfo.signature),
          signature: slotInfo.signature,
          register: `v${slotInfo.slot}`,
          slot: slotInfo.slot,
          kind: slotInfo.name === 'this' ? 'this' : (isParam ? 'param' : 'local'),
          value: rendered,
        });
        registers.push({
          register: `v${slotInfo.slot}`,
          alias: slotInfo.name,
          value: rendered,
        });
      }
    }

    // Ensure `this` is present if instance method and not already in VariableTable
    if (!locals.some((l) => l.name === 'this')) {
      try {
        const thisObj = await this._frameThisObject(threadID, frame.frameID);
        if (thisObj && thisObj.objectID !== 0n) {
          const rendered = await this._renderValue(thisObj);
          locals.unshift({
            name: 'this',
            type: loc.className,
            signature: classNameToSig(loc.className),
            register: 'v0',
            slot: 0,
            kind: 'this',
            value: rendered,
          });
          registers.unshift({ register: 'v0', alias: 'this', value: rendered });
        }
      } catch { /* static method */ }
    }

    return {
      location: loc,
      debugInfo: varInfo.hasDebugInfo,
      locals,
      registers,
    };
  }

  async cmdSetLocal(args = {}) {
    this._requireAttached();
    const { threadID, frame } = await this._getFrameContext(args.thread, args.frame || 0);
    const name = String(args.name || '').trim();
    if (!name) throw codedError('bad-args', 'Missing local variable name');

    const varInfo = await this._getVariableTable(frame.location.classID, frame.location.methodID);
    const pc = frame.location.index;
    let target = varInfo.slots.find((s) => s.name === name && pc >= s.codeIndex && pc <= s.codeIndex + BigInt(s.length));
    if (!target) {
      const m = name.match(/^[vp](\d+)$/);
      if (m) {
        const slotNum = Number(m[1]);
        target = varInfo.slots.find((s) => s.slot === slotNum && pc >= s.codeIndex && pc <= s.codeIndex + BigInt(s.length))
          || { slot: slotNum, name, signature: inferSigFromJsValue(args.value) };
      }
    }
    if (!target) throw codedError('bad-args', `Local variable '${name}' not in scope`);

    const tagged = await this._jsToTaggedValue(args.value, target.signature);
    const w = new BufWriter()
      .id(threadID, this.sizes.object)
      .id(frame.frameID, this.sizes.frame)
      .i32(1)
      .i32(target.slot)
      .taggedValue(tagged.tag, tagged.raw, this.sizes);
    await this._sendCommand(CMD.FRAME_SET_VALUES, w.toBuffer());

    const rendered = await this._renderValue(
      OBJECT_TAGS.has(tagged.tag) ? { tag: tagged.tag, objectID: tagged.raw } : { tag: tagged.tag, value: tagged.raw }
    );
    this.onTrace(`DEBUG set local ${name} = ${JSON.stringify(rendered)}`);
    return {
      name: target.name,
      register: `v${target.slot}`,
      type: sigToClassName(target.signature),
      value: rendered,
    };
  }

  async cmdEvaluate(args = {}) {
    this._requireAttached();
    const expression = String(args.expression ?? '').trim();
    if (!expression) throw codedError('bad-expression', 'Empty expression');
    const ast = parseExprAst(expression);
    const { threadID, frame } = await this._getFrameContext(args.thread, args.frame || 0);
    const evalVal = await this._evalAst(ast, threadID, frame);
    const rendered = evalVal.rawJdwp ? await this._renderValue(evalVal.rawJdwp) : evalVal.jsValue;
    const handle = rendered && typeof rendered === 'object' && rendered.$handle ? rendered.$handle : undefined;
    return {
      expression,
      type: evalVal.type,
      value: rendered,
      ...(handle ? { handle } : {}),
    };
  }

  async _evalAst(node, threadID, frame) {
    if (node.kind === 'lit') {
      const tMap = { int: 'int', long: 'long', float: 'float', double: 'double', str: 'java.lang.String', char: 'char', bool: 'boolean', null: 'null' };
      return { type: tMap[node.type] || 'Object', jsValue: node.type === 'long' ? Number(node.value) : node.value, bigVal: node.type === 'long' ? node.value : undefined };
    }

    if (node.kind === 'id') {
      return await this._resolveIdentifier(node.name, threadID, frame);
    }

    if (node.kind === 'member') {
      // Check if it's a static class.FIELD chain first if left side is an unresolved package/class chain
      const dotted = this._tryExtractDottedPath(node);
      let leftVal = null;
      let leftErr = null;
      try {
        leftVal = await this._evalAst(node.object, threadID, frame);
      } catch (e) {
        leftErr = e;
      }

      if (leftVal && leftVal.rawJdwp && OBJECT_TAGS.has(leftVal.rawJdwp.tag)) {
        if (leftVal.rawJdwp.objectID === 0n) {
          throw codedError('bad-expression', `NullPointerException accessing .${node.property}`);
        }
        if (node.property === 'length' && leftVal.rawJdwp.tag === TAG.ARRAY) {
          const len = await this._arrayLength(leftVal.rawJdwp.objectID);
          return { type: 'int', jsValue: len };
        }
        return await this._readInstanceField(leftVal.rawJdwp.objectID, node.property);
      }
      if (leftVal && typeof leftVal.jsValue === 'string' && node.property === 'length') {
        return { type: 'int', jsValue: leftVal.jsValue.length };
      }

      // Static field resolution: pkg.Class.FIELD
      if (dotted && dotted.length >= 2) {
        const fieldName = dotted[dotted.length - 1];
        const clsName = dotted.slice(0, -1).join('.');
        const staticVal = await this._tryReadStaticField(clsName, fieldName);
        if (staticVal) return staticVal;
      }
      throw leftErr || codedError('bad-expression', `Cannot access property '${node.property}'`);
    }

    if (node.kind === 'index') {
      const arr = await this._evalAst(node.object, threadID, frame);
      const idx = await this._evalAst(node.index, threadID, frame);
      const i = Number(idx.jsValue);
      if (!arr.rawJdwp || arr.rawJdwp.tag !== TAG.ARRAY || arr.rawJdwp.objectID === 0n) {
        throw codedError('bad-expression', 'Target is not a non-null array');
      }
      const len = await this._arrayLength(arr.rawJdwp.objectID);
      if (!Number.isInteger(i) || i < 0 || i >= len) {
        throw codedError('bad-expression', `ArrayIndexOutOfBoundsException: ${i} (length ${len})`);
      }
      const elems = await this._arrayGetValues(arr.rawJdwp.objectID, i, 1);
      return await this._jdwpToEvalVal(elems[0]);
    }

    if (node.kind === 'unary') {
      const a = await this._evalAst(node.arg, threadID, frame);
      if (node.op === '!') return { type: 'boolean', jsValue: !a.jsValue };
      if (node.op === '-') return { type: a.type, jsValue: -Number(a.jsValue) };
      if (node.op === '+') return { type: a.type, jsValue: +Number(a.jsValue) };
      if (node.op === '~') return { type: 'int', jsValue: ~(Number(a.jsValue) | 0) };
    }

    if (node.kind === 'ternary') {
      const cond = await this._evalAst(node.test, threadID, frame);
      return cond.jsValue
        ? await this._evalAst(node.whenTrue, threadID, frame)
        : await this._evalAst(node.whenFalse, threadID, frame);
    }

    if (node.kind === 'bin') {
      if (node.op === '&&') {
        const l = await this._evalAst(node.left, threadID, frame);
        if (!l.jsValue) return { type: 'boolean', jsValue: false };
        const r = await this._evalAst(node.right, threadID, frame);
        return { type: 'boolean', jsValue: Boolean(r.jsValue) };
      }
      if (node.op === '||') {
        const l = await this._evalAst(node.left, threadID, frame);
        if (l.jsValue) return { type: 'boolean', jsValue: true };
        const r = await this._evalAst(node.right, threadID, frame);
        return { type: 'boolean', jsValue: Boolean(r.jsValue) };
      }

      const l = await this._evalAst(node.left, threadID, frame);
      const r = await this._evalAst(node.right, threadID, frame);

      if (node.op === '+') {
        if (l.type === 'java.lang.String' || r.type === 'java.lang.String') {
          return { type: 'java.lang.String', jsValue: String(l.jsValue) + String(r.jsValue) };
        }
        return this._numResult(l, r, Number(l.jsValue) + Number(r.jsValue));
      }
      if (node.op === '-') return this._numResult(l, r, Number(l.jsValue) - Number(r.jsValue));
      if (node.op === '*') return this._numResult(l, r, Number(l.jsValue) * Number(r.jsValue));
      if (node.op === '/') {
        const isFloat = l.type === 'double' || r.type === 'double' || l.type === 'float' || r.type === 'float';
        if (!isFloat && Number(r.jsValue) === 0) throw codedError('bad-expression', 'ArithmeticException: / by zero');
        const res = isFloat ? Number(l.jsValue) / Number(r.jsValue) : Math.trunc(Number(l.jsValue) / Number(r.jsValue));
        return this._numResult(l, r, res);
      }
      if (node.op === '%') return this._numResult(l, r, Number(l.jsValue) % Number(r.jsValue));
      if (node.op === '<') return { type: 'boolean', jsValue: Number(l.jsValue) < Number(r.jsValue) };
      if (node.op === '<=') return { type: 'boolean', jsValue: Number(l.jsValue) <= Number(r.jsValue) };
      if (node.op === '>') return { type: 'boolean', jsValue: Number(l.jsValue) > Number(r.jsValue) };
      if (node.op === '>=') return { type: 'boolean', jsValue: Number(l.jsValue) >= Number(r.jsValue) };
      if (node.op === '==' || node.op === '!=') {
        let eq;
        if (l.rawJdwp && r.rawJdwp && OBJECT_TAGS.has(l.rawJdwp.tag) && OBJECT_TAGS.has(r.rawJdwp.tag)) {
          eq = l.rawJdwp.objectID === r.rawJdwp.objectID;
        } else if (l.type === 'null' && r.rawJdwp && OBJECT_TAGS.has(r.rawJdwp.tag)) {
          eq = r.rawJdwp.objectID === 0n;
        } else if (r.type === 'null' && l.rawJdwp && OBJECT_TAGS.has(l.rawJdwp.tag)) {
          eq = l.rawJdwp.objectID === 0n;
        } else {
          eq = l.jsValue === r.jsValue;
        }
        return { type: 'boolean', jsValue: node.op === '==' ? eq : !eq };
      }
    }

    throw codedError('bad-expression', 'Unsupported expression node');
  }

  _numResult(l, r, value) {
    if (l.type === 'double' || r.type === 'double') return { type: 'double', jsValue: value };
    if (l.type === 'float' || r.type === 'float') return { type: 'float', jsValue: Math.fround(value) };
    if (l.type === 'long' || r.type === 'long') return { type: 'long', jsValue: Math.trunc(value) };
    return { type: 'int', jsValue: value | 0 };
  }

  _tryExtractDottedPath(node) {
    const parts = [];
    let cur = node;
    while (cur && cur.kind === 'member') {
      parts.unshift(cur.property);
      cur = cur.object;
    }
    if (cur && cur.kind === 'id') {
      parts.unshift(cur.name);
      return parts;
    }
    return null;
  }

  async _resolveIdentifier(name, threadID, frame) {
    // 1. Check `this`
    if (name === 'this') {
      const thisObj = await this._frameThisObject(threadID, frame.frameID);
      if (!thisObj || thisObj.objectID === 0n) throw codedError('bad-expression', "'this' is not available in static method");
      return await this._jdwpToEvalVal(thisObj);
    }

    // 2. Check active local variables / parameters by name or vN / pN
    const varInfo = await this._getVariableTable(frame.location.classID, frame.location.methodID);
    const pc = frame.location.index;
    let slot = varInfo.slots.find((s) => s.name === name && pc >= s.codeIndex && pc <= s.codeIndex + BigInt(s.length));
    if (!slot) {
      const m = name.match(/^[vp](\d+)$/);
      if (m) {
        const sn = Number(m[1]);
        slot = varInfo.slots.find((s) => s.slot === sn && pc >= s.codeIndex && pc <= s.codeIndex + BigInt(s.length));
      }
    }
    if (slot) {
      const vals = await this._frameGetValues(threadID, frame.frameID, [{ slot: slot.slot, sigbyte: sigToTagByte(slot.signature) }]);
      return await this._jdwpToEvalVal(vals[0], slot.signature);
    }

    // 3. Check instance field on `this`
    try {
      const thisObj = await this._frameThisObject(threadID, frame.frameID);
      if (thisObj && thisObj.objectID !== 0n) {
        const fldVal = await this._readInstanceField(thisObj.objectID, name);
        if (fldVal) return fldVal;
      }
    } catch { /* not an instance field */ }

    // 4. Check static field on current class
    const curSig = await this._getRefSignature(frame.location.classID);
    const staticVal = await this._tryReadStaticField(sigToClassName(curSig), name);
    if (staticVal) return staticVal;

    throw codedError('bad-expression', `Unknown identifier: ${name}`);
  }

  async _readInstanceField(objectID, fieldName) {
    let refTypeID = await this._objectRefType(objectID);
    while (refTypeID && refTypeID !== 0n) {
      const fields = await this._getFields(refTypeID);
      const fld = fields.find((f) => f.name === fieldName && (f.modBits & 0x0008) === 0);
      if (fld) {
        const w = new BufWriter().id(objectID, this.sizes.object).i32(1).id(fld.fieldID, this.sizes.field);
        const rep = await this._sendCommand(CMD.OBJ_GET_VALUES, w.toBuffer());
        const r = new BufReader(rep);
        const cnt = r.i32();
        if (cnt > 0) return await this._jdwpToEvalVal(r.taggedValue(this.sizes), fld.signature);
      }
      refTypeID = await this._superclass(refTypeID);
    }
    throw codedError('bad-expression', `Field '${fieldName}' not found`);
  }

  async _tryReadStaticField(className, fieldName) {
    const classes = await this._classesBySignature(classNameToSig(className));
    if (!classes.length) return null;
    // Never trigger class init; check status bit 4 (INITIALIZED)
    const cls = classes[0];
    if ((cls.status & 4) === 0) {
      throw codedError('bad-expression', `Class ${className} is not initialized`);
    }
    const fields = await this._getFields(cls.typeID);
    const fld = fields.find((f) => f.name === fieldName && (f.modBits & 0x0008) !== 0);
    if (!fld) return null;
    const w = new BufWriter().id(cls.typeID, this.sizes.refType).i32(1).id(fld.fieldID, this.sizes.field);
    const rep = await this._sendCommand(CMD.REF_GET_VALUES, w.toBuffer());
    const r = new BufReader(rep);
    const cnt = r.i32();
    if (cnt > 0) return await this._jdwpToEvalVal(r.taggedValue(this.sizes), fld.signature);
    return null;
  }

  async _jdwpToEvalVal(tv, sigHint = '') {
    if (!tv) return { type: 'null', jsValue: null };
    if (OBJECT_TAGS.has(tv.tag)) {
      if (tv.objectID === 0n) return { type: 'null', jsValue: null, rawJdwp: tv };
      if (tv.tag === TAG.STRING) {
        const s = await this._stringValue(tv.objectID);
        return { type: 'java.lang.String', jsValue: s, rawJdwp: tv };
      }
      const rt = await this._objectRefType(tv.objectID);
      const sig = await this._getRefSignature(rt);
      if (sig === 'Ljava/lang/String;') {
        const s = await this._stringValue(tv.objectID);
        return { type: 'java.lang.String', jsValue: s, rawJdwp: tv };
      }
      const rendered = await this._renderValue(tv);
      return { type: sigToClassName(sig || sigHint), jsValue: rendered, rawJdwp: tv };
    }
    const tMap = {
      [TAG.BOOLEAN]: 'boolean',
      [TAG.BYTE]: 'byte',
      [TAG.CHAR]: 'char',
      [TAG.SHORT]: 'short',
      [TAG.INT]: 'int',
      [TAG.LONG]: 'long',
      [TAG.FLOAT]: 'float',
      [TAG.DOUBLE]: 'double',
      [TAG.VOID]: 'void',
    };
    const jsValue = tv.tag === TAG.LONG ? Number(tv.value) : tv.value;
    return { type: tMap[tv.tag] || 'Object', jsValue, rawJdwp: tv };
  }

  async cmdReturn(args = {}) {
    this._requireAttached();
    if (!this.paused) throw codedError('not-paused', 'Thread must be paused for force-early-return');
    const { idStr, idBig } = this._resolveThreadId(args.thread);
    const rawFrames = await this._getFramesRaw(idBig, 0, 1);
    if (!rawFrames.length) throw codedError('no-frame', 'No frame on thread');
    const loc = await this._describeLocation(rawFrames[0].location);
    const retSig = loc.signature.slice(loc.signature.indexOf(')') + 1) || 'V';
    const tagged = retSig === 'V'
      ? { tag: TAG.VOID, raw: undefined }
      : await this._jsToTaggedValue(args.value, retSig);

    const w = new BufWriter()
      .id(idBig, this.sizes.object)
      .taggedValue(tagged.tag, tagged.raw, this.sizes);
    await this._sendCommand(CMD.THREAD_FORCE_EARLY_RETURN, w.toBuffer());
    this.onTrace(`DEBUG early return on thread ${idStr} from ${loc.method}`);
    return {
      thread: idStr,
      method: loc.method,
      returns: sigToClassName(retSig),
      value: retSig === 'V' ? undefined : args.value,
    };
  }

  async cmdInvoke(args = {}) {
    this._requireAttached();
    const { idBig } = this._resolveThreadId(args.thread);
    const methodName = String(args.method || '');
    if (!methodName) throw codedError('bad-args', 'Missing method name');

    let receiverObjId = null;
    let refTypeID = null;

    if (args.receiver) {
      const h = this.handleMap.get(String(args.receiver));
      if (!h) throw codedError('bad-args', `Unknown receiver handle: ${args.receiver}`);
      receiverObjId = h.objectID;
      refTypeID = await this._objectRefType(receiverObjId);
    } else if (args.className) {
      const classes = await this._classesBySignature(classNameToSig(args.className));
      if (!classes.length) throw codedError('bad-args', `Class not loaded: ${args.className}`);
      refTypeID = classes[0].typeID;
    } else {
      throw codedError('bad-args', 'invoke requires className or receiver handle');
    }

    const method = await this._findMethodInHierarchy(refTypeID, methodName, args.signature || null, (args.args || []).length);
    if (!method) throw codedError('bad-args', `Method '${methodName}' not found`);

    const paramSigs = parseParamSigs(method.signature);
    const argList = Array.isArray(args.args) ? args.args : [];
    const taggedArgs = [];
    for (let i = 0; i < paramSigs.length; i++) {
      taggedArgs.push(await this._jsToTaggedValue(argList[i], paramSigs[i]));
    }

    const w = new BufWriter();
    if (receiverObjId !== null) {
      w.id(receiverObjId, this.sizes.object).id(idBig, this.sizes.object).id(method.ownerClassID, this.sizes.refType).id(method.methodID, this.sizes.method);
    } else {
      w.id(method.ownerClassID, this.sizes.refType).id(idBig, this.sizes.object).id(method.methodID, this.sizes.method);
    }
    w.i32(taggedArgs.length);
    for (const ta of taggedArgs) w.taggedValue(ta.tag, ta.raw, this.sizes);
    w.i32(1); // INVOKE_SINGLE_THREADED

    const rep = await this._sendCommand(receiverObjId !== null ? CMD.OBJ_INVOKE_METHOD : CMD.CLASS_INVOKE_METHOD, w.toBuffer());
    const r = new BufReader(rep);
    const retVal = r.taggedValue(this.sizes);
    const excVal = r.taggedValue(this.sizes);

    if (excVal.objectID && excVal.objectID !== 0n) {
      const excRendered = await this._renderException(excVal.objectID);
      return { exception: excRendered };
    }
    const rendered = await this._renderValue(retVal);
    const retSig = method.signature.slice(method.signature.indexOf(')') + 1);
    const ownerSig = await this._getRefSignature(method.ownerClassID);
    const handle = rendered && typeof rendered === 'object' && rendered.$handle ? rendered.$handle : undefined;
    this.onTrace(`DEBUG invoke ${sigToClassName(ownerSig)}.${method.name}`);
    return {
      value: rendered,
      returns: sigToClassName(retSig),
      method: formatMethodKey(sigToClassName(ownerSig), method.name, method.signature),
      ...(handle ? { handle } : {}),
    };
  }

  async cmdInspect(args = {}) {
    this._requireAttached();
    const handleKey = String(args.handle || '');
    const entry = this.handleMap.get(handleKey);
    if (!entry) throw codedError('bad-args', `Unknown object handle: ${handleKey}`);

    let currentObjId = entry.objectID;
    let currentTag = entry.tag;

    // Optional dotted path traversal (for `field` command)
    if (args.path) {
      for (const seg of String(args.path).split('.').filter(Boolean)) {
        const res = await this._readInstanceField(currentObjId, seg);
        if (res.rawJdwp && OBJECT_TAGS.has(res.rawJdwp.tag) && res.rawJdwp.objectID !== 0n) {
          currentObjId = res.rawJdwp.objectID;
          currentTag = res.rawJdwp.tag;
        } else {
          return { handle: handleKey, path: args.path, value: res.jsValue, type: res.type };
        }
      }
    }

    if (currentTag === TAG.ARRAY) {
      const len = await this._arrayLength(currentObjId);
      const limit = Math.min(len, Number(args.options?.maxElements) || 100);
      const elems = limit > 0 ? await this._arrayGetValues(currentObjId, 0, limit) : [];
      const renderedElems = [];
      for (const el of elems) renderedElems.push(await this._renderValue(el));
      const rt = await this._objectRefType(currentObjId);
      const sig = await this._getRefSignature(rt);
      const typeName = sigToClassName(sig);
      return {
        handle: handleKey,
        $handle: handleKey,
        type: typeName,
        $type: typeName,
        kind: 'array',
        $kind: 'array',
        length: len,
        size: len,
        elements: renderedElems,
      };
    }

    const rt = await this._objectRefType(currentObjId);
    const sig = await this._getRefSignature(rt);
    if (sig === 'Ljava/lang/String;') {
      return { handle: handleKey, type: 'java.lang.String', kind: 'string', value: await this._stringValue(currentObjId) };
    }

    // Collect all instance fields up superclass chain
    const allFields = [];
    const seen = new Set();
    let cur = rt;
    while (cur && cur !== 0n) {
      const flds = await this._getFields(cur);
      for (const f of flds) {
        if ((f.modBits & 0x0008) !== 0) continue; // skip static
        if (!seen.has(f.name)) {
          seen.add(f.name);
          allFields.push(f);
        }
      }
      cur = await this._superclass(cur);
    }

    const fieldsOut = {};
    if (allFields.length > 0) {
      const w = new BufWriter().id(currentObjId, this.sizes.object).i32(allFields.length);
      for (const f of allFields) w.id(f.fieldID, this.sizes.field);
      const rep = await this._sendCommand(CMD.OBJ_GET_VALUES, w.toBuffer());
      const r = new BufReader(rep);
      const count = r.i32();
      for (let i = 0; i < count && i < allFields.length; i++) {
        const tv = r.taggedValue(this.sizes);
        const val = await this._renderValue(tv);
        fieldsOut[allFields[i].name] = val;
      }
    }

    const typeName = sigToClassName(sig);
    return {
      handle: handleKey,
      $handle: handleKey,
      type: typeName,
      $type: typeName,
      kind: 'object',
      fields: fieldsOut,
    };
  }

  // ---- Composite Event Handling ----

  async _handleCompositeEvent(body) {
    const r = new BufReader(body);
    const suspendPolicy = r.u8();
    const count = r.i32();

    const parsedEvents = [];
    for (let i = 0; i < count; i++) {
      const eventKind = r.u8();
      const reqId = r.i32();
      if (eventKind === EV.VM_START) {
        parsedEvents.push({ eventKind, reqId, threadID: r.id(this.sizes.object) });
      } else if (eventKind === EV.SINGLE_STEP || eventKind === EV.BREAKPOINT || eventKind === EV.METHOD_ENTRY || eventKind === EV.METHOD_EXIT) {
        parsedEvents.push({ eventKind, reqId, threadID: r.id(this.sizes.object), location: r.location(this.sizes) });
      } else if (eventKind === EV.EXCEPTION) {
        const threadID = r.id(this.sizes.object);
        const location = r.location(this.sizes);
        const exception = r.taggedValue(this.sizes);
        const catchLocation = r.location(this.sizes);
        parsedEvents.push({ eventKind, reqId, threadID, location, exception, catchLocation });
      } else if (eventKind === EV.THREAD_START || eventKind === EV.THREAD_DEATH) {
        parsedEvents.push({ eventKind, reqId, threadID: r.id(this.sizes.object) });
      } else if (eventKind === EV.CLASS_PREPARE) {
        const threadID = r.id(this.sizes.object);
        const refTypeTag = r.u8();
        const typeID = r.id(this.sizes.refType);
        const signature = r.str();
        const status = r.i32();
        parsedEvents.push({ eventKind, reqId, threadID, refTypeTag, typeID, signature, status });
      } else if (eventKind === EV.FIELD_ACCESS) {
        const threadID = r.id(this.sizes.object);
        const location = r.location(this.sizes);
        const refTypeTag = r.u8();
        const typeID = r.id(this.sizes.refType);
        const fieldID = r.id(this.sizes.field);
        const object = r.taggedValue(this.sizes);
        parsedEvents.push({ eventKind, reqId, threadID, location, refTypeTag, typeID, fieldID, object });
      } else if (eventKind === EV.FIELD_MODIFICATION) {
        const threadID = r.id(this.sizes.object);
        const location = r.location(this.sizes);
        const refTypeTag = r.u8();
        const typeID = r.id(this.sizes.refType);
        const fieldID = r.id(this.sizes.field);
        const object = r.taggedValue(this.sizes);
        const valueToBe = r.taggedValue(this.sizes);
        parsedEvents.push({ eventKind, reqId, threadID, location, refTypeTag, typeID, fieldID, object, valueToBe });
      } else if (eventKind === EV.VM_DEATH) {
        parsedEvents.push({ eventKind, reqId });
      } else {
        // Unknown event kind; cannot parse further in this composite packet
        break;
      }
    }

    let shouldStayPaused = false;
    let stopReason = null;
    const stopReasons = [];
    let stopThreadID = null;
    let stopLocation = null;
    let stopException = null;
    let conditionError = null;

    for (const ev of parsedEvents) {
      if (ev.eventKind === EV.VM_START) {
        // Handled by initial startup resume
        continue;
      }

      if (ev.eventKind === EV.VM_DEATH) {
        this.attached = false;
        this.paused = false;
        this.heldThreads.clear();
        this.stops.clear();
        this.onEvent({ type: 'detached' });
        return;
      }

      if (ev.eventKind === EV.THREAD_START) {
        this.onEvent({ type: 'thread-started', thread: ev.threadID.toString() });
        continue;
      }

      if (ev.eventKind === EV.THREAD_DEATH) {
        this.onEvent({ type: 'thread-ended', thread: ev.threadID.toString() });
        continue;
      }

      if (ev.eventKind === EV.CLASS_PREPARE) {
        const bpIds = this.pendingClassPrepares.get(ev.reqId);
        this.pendingClassPrepares.delete(ev.reqId);
        await this._clearEventRequest(EV.CLASS_PREPARE, ev.reqId).catch(() => {});
        if (bpIds) {
          for (const bpId of bpIds) {
            const bp = this.breakpoints.get(bpId);
            if (bp && bp.enabled) {
              await this._armBreakpoint(bp).catch(() => {});
              if (bp.resolved) {
                this.onTrace(`DEBUG breakpoint resolved ${bp.id} ${bp.where}`);
                this.onEvent({ type: 'breakpoint-resolved', breakpoint: this._formatBreakpoint(bp) });
              }
            }
          }
        }
        continue;
      }

      // Check run-to one-shot breakpoint
      if (ev.eventKind === EV.BREAKPOINT && this.activeRunTos.has(ev.reqId)) {
        const rt = this.activeRunTos.get(ev.reqId);
        for (const rid of rt.allReqIds) {
          this.activeRunTos.delete(rid);
          await this._clearEventRequest(EV.BREAKPOINT, rid).catch(() => {});
        }
        shouldStayPaused = true;
        stopReason = stopReason || 'run-to';
        stopReasons.push({ reason: 'run-to' });
        stopThreadID = ev.threadID;
        stopLocation = await this._describeLocation(ev.location);
        continue;
      }

      // Check active step request
      if (ev.eventKind === EV.SINGLE_STEP && this.activeSteps.has(ev.reqId)) {
        const step = this.activeSteps.get(ev.reqId);
        const loc = await this._describeLocation(ev.location);
        let doneStepping = true;

        if (step.unit === 'statement' && step.pcs && step.stops) {
          const curDepth = await this._frameCount(ev.threadID).catch(() => step.fromDepth);
          if (curDepth === step.fromDepth && loc.method === step.method) {
            if (step.pcs.has(loc.pc) || !step.stops.has(loc.pc)) {
              doneStepping = false;
            }
          }
        }

        if (doneStepping) {
          this.activeSteps.delete(ev.reqId);
          await this._clearEventRequest(EV.SINGLE_STEP, ev.reqId).catch(() => {});
          shouldStayPaused = true;
          stopReason = stopReason || 'step';
          stopReasons.push({ reason: 'step', kind: step.kind, unit: step.unit });
          stopThreadID = ev.threadID;
          stopLocation = loc;
        }
        continue;
      }

      // Check user breakpoints / exception breakpoints / field watchpoints
      const mapping = this.reqToBp.get(ev.reqId);
      if (!mapping) continue;
      const bp = this.breakpoints.get(mapping.bpId);
      if (!bp || !bp.enabled) continue;

      const loc = await this._describeLocation(ev.location);
      const threadStr = ev.threadID.toString();

      let excObj = null;
      if (ev.eventKind === EV.EXCEPTION) {
        if (this.lastReportedExceptionByThread.get(threadStr) === ev.exception.objectID) {
          continue;
        }
        const caught = ev.catchLocation && ev.catchLocation.classID !== 0n;
        const catchLoc = caught ? await this._describeLocation(ev.catchLocation) : null;
        excObj = await this._renderException(ev.exception.objectID, caught, catchLoc);
      }

      // Evaluate condition if configured
      let condMatched = true;
      let condErrMsg = null;
      if (bp.condition) {
        try {
          const rawFrames = await this._getFramesRaw(ev.threadID, 0, 1);
          if (rawFrames.length) {
            const ast = parseExprAst(bp.condition);
            const res = await this._evalAst(ast, ev.threadID, rawFrames[0]);
            condMatched = Boolean(res.jsValue);
          }
        } catch (err) {
          condMatched = true; // Stop on condition error per docs/DEBUGGER.md
          condErrMsg = err.message || String(err);
        }
      }

      if (!condMatched) continue;

      bp.hits++;
      if (!evalHitCondition(bp.hitCondition, bp.hits)) continue;

      // Logpoint: interpolate {expr}, emit log event, NEVER stop
      if (bp.logMessage) {
        const rawFrames = await this._getFramesRaw(ev.threadID, 0, 1).catch(() => []);
        const renderedMsg = await this._formatLogMessage(bp.logMessage, ev.threadID, rawFrames[0] || null);
        this.onTrace(`DEBUG logpoint ${bp.id}: ${renderedMsg}`);
        this.onEvent({
          type: 'log',
          breakpoint: bp.id,
          thread: threadStr,
          location: loc,
          message: renderedMsg,
        });
        continue;
      }

      if (ev.eventKind === EV.EXCEPTION) {
        this.lastReportedExceptionByThread.set(threadStr, ev.exception.objectID);
        this.onEvent({
          type: 'exception',
          thread: threadStr,
          exception: excObj,
          location: loc,
          stopped: true,
        });
        stopException = excObj;
      }

      shouldStayPaused = true;
      const reason = ev.eventKind === EV.EXCEPTION ? 'exception' : 'breakpoint';
      stopReason = stopReason || reason;
      stopReasons.push({ type: reason, reason, id: bp.id, breakpoint: bp.id });
      stopThreadID = ev.threadID;
      stopLocation = loc;
      if (condErrMsg) conditionError = condErrMsg;
    }

    if (!shouldStayPaused) {
      // Auto-resume if VM suspended for a non-stopping event (CLASS_PREPARE, false condition, logpoint, etc.)
      if (suspendPolicy === SUSPEND_ALL) {
        await this._sendCommand(CMD.VM_RESUME).catch(() => {});
      } else if (suspendPolicy === SUSPEND_EVENT_THREAD && parsedEvents[0]?.threadID) {
        const w = new BufWriter().id(parsedEvents[0].threadID, this.sizes.object);
        await this._sendCommand(CMD.THREAD_RESUME, w.toBuffer()).catch(() => {});
      }
      return;
    }

    const threadStr = stopThreadID ? stopThreadID.toString() : null;
    const threadName = stopThreadID ? await this._threadName(stopThreadID).catch(() => 'thread') : 'main';
    this.paused = true;
    this.lastStoppedThread = threadStr;
    if (suspendPolicy === SUSPEND_ALL) {
      const allIds = await this._allThreadIds().catch(() => []);
      this.heldThreads.clear();
      for (const tid of allIds) this.heldThreads.add(tid.toString());
    } else if (threadStr) {
      this.heldThreads.add(threadStr);
    }

    const stopInfo = {
      thread: threadStr,
      threadName,
      reason: stopReason,
      reasons: stopReasons,
      location: stopLocation,
      mode: 'parked',
      held: true,
      suspend: suspendPolicy === SUSPEND_EVENT_THREAD ? 'thread' : 'all',
      ...(stopException ? { exception: stopException } : {}),
      ...(conditionError ? { conditionError } : {}),
    };
    if (threadStr) this.stops.set(threadStr, stopInfo);

    this.onTrace(
      `DEBUG stop ${threadStr} ${stopReason} at ${stopLocation?.method || '?'}@${stopLocation?.pc ?? 0} line ${stopLocation?.line ?? -1} (parked, suspend ${stopInfo.suspend})`
    );
    const threads = await this.cmdThreads().catch(() => []);
    this.onEvent({ type: 'paused', ...stopInfo, threads });
  }

  async _formatLogMessage(template, threadID, frame) {
    let out = '';
    let i = 0;
    while (i < template.length) {
      const open = template.indexOf('{', i);
      if (open < 0) { out += template.slice(i); break; }
      out += template.slice(i, open);
      const close = template.indexOf('}', open + 1);
      if (close < 0) { out += template.slice(open); break; }
      const expr = template.slice(open + 1, close).trim();
      if (frame && expr) {
        try {
          const ast = parseExprAst(expr);
          const val = await this._evalAst(ast, threadID, frame);
          const rendered = val.rawJdwp ? await this._renderValue(val.rawJdwp) : val.jsValue;
          out += typeof rendered === 'object' && rendered !== null ? JSON.stringify(rendered) : String(rendered);
        } catch (err) {
          out += `<err:${err.message}>`;
        }
      }
      i = close + 1;
    }
    return out;
  }

  // ---- Low-level JDWP Helpers ----

  async _setEventRequest(eventKind, suspendPolicy, modifiers) {
    const w = new BufWriter().u8(eventKind).u8(suspendPolicy).i32(modifiers.length);
    for (const m of modifiers) {
      w.u8(m.kind);
      if (m.kind === 2) w.id(m.threadID, this.sizes.object);
      else if (m.kind === 4) w.id(m.clazz, this.sizes.refType);
      else if (m.kind === 5) w.str(m.classPattern);
      else if (m.kind === 7) w.location(m.location, this.sizes);
      else if (m.kind === 8) w.id(m.exceptionOrNull || 0n, this.sizes.refType).bool(m.caught).bool(m.uncaught);
      else if (m.kind === 9) w.id(m.declaring, this.sizes.refType).id(m.fieldID, this.sizes.field);
      else if (m.kind === 10) w.id(m.threadID, this.sizes.object).i32(m.size).i32(m.depth);
    }
    const rep = await this._sendCommand(CMD.EVENT_REQ_SET, w.toBuffer());
    return new BufReader(rep).i32();
  }

  async _clearEventRequest(eventKind, reqId) {
    const w = new BufWriter().u8(eventKind).i32(reqId);
    await this._sendCommand(CMD.EVENT_REQ_CLEAR, w.toBuffer());
  }

  async _classesBySignature(sig) {
    const w = new BufWriter().str(sig);
    const rep = await this._sendCommand(CMD.VM_CLASSES_BY_SIG, w.toBuffer());
    const r = new BufReader(rep);
    const count = r.i32();
    const out = [];
    for (let i = 0; i < count; i++) {
      out.push({
        refTypeTag: r.u8(),
        typeID: r.id(this.sizes.refType),
        status: r.i32(),
      });
    }
    return out;
  }

  async _allThreadIds() {
    const rep = await this._sendCommand(CMD.VM_ALL_THREADS);
    const r = new BufReader(rep);
    const count = r.i32();
    const out = [];
    for (let i = 0; i < count; i++) out.push(r.id(this.sizes.object));
    return out;
  }

  async _threadName(threadID) {
    const w = new BufWriter().id(threadID, this.sizes.object);
    const rep = await this._sendCommand(CMD.THREAD_NAME, w.toBuffer());
    return new BufReader(rep).str();
  }

  async _threadStatus(threadID) {
    const w = new BufWriter().id(threadID, this.sizes.object);
    const rep = await this._sendCommand(CMD.THREAD_STATUS, w.toBuffer());
    const r = new BufReader(rep);
    return { threadStatus: r.i32(), suspendStatus: r.i32() };
  }

  async _frameCount(threadID) {
    const w = new BufWriter().id(threadID, this.sizes.object);
    const rep = await this._sendCommand(CMD.THREAD_FRAME_COUNT, w.toBuffer());
    return new BufReader(rep).i32();
  }

  async _getFramesRaw(threadID, start, length) {
    const w = new BufWriter().id(threadID, this.sizes.object).i32(start).i32(length);
    const rep = await this._sendCommand(CMD.THREAD_FRAMES, w.toBuffer());
    const r = new BufReader(rep);
    const count = r.i32();
    const frames = [];
    for (let i = 0; i < count; i++) {
      frames.push({
        frameID: r.id(this.sizes.frame),
        location: r.location(this.sizes),
      });
    }
    return frames;
  }

  async _topLocationOfThread(threadID) {
    const frames = await this._getFramesRaw(threadID, 0, 1);
    if (!frames.length) return null;
    return await this._describeLocation(frames[0].location);
  }

  async _frameThisObject(threadID, frameID) {
    const w = new BufWriter().id(threadID, this.sizes.object).id(frameID, this.sizes.frame);
    const rep = await this._sendCommand(CMD.FRAME_THIS_OBJECT, w.toBuffer());
    return new BufReader(rep).taggedValue(this.sizes);
  }

  async _frameGetValues(threadID, frameID, slotSpecs) {
    const w = new BufWriter().id(threadID, this.sizes.object).id(frameID, this.sizes.frame).i32(slotSpecs.length);
    for (const s of slotSpecs) {
      w.i32(s.slot).u8(s.sigbyte);
    }
    const rep = await this._sendCommand(CMD.FRAME_GET_VALUES, w.toBuffer());
    const r = new BufReader(rep);
    const count = r.i32();
    const out = [];
    for (let i = 0; i < count; i++) out.push(r.taggedValue(this.sizes));
    return out;
  }

  async _getRefSignature(refTypeID) {
    const key = refTypeID.toString();
    if (this.refSigCache.has(key)) return this.refSigCache.get(key);
    const w = new BufWriter().id(refTypeID, this.sizes.refType);
    const rep = await this._sendCommand(CMD.REF_SIGNATURE, w.toBuffer());
    const sig = new BufReader(rep).str();
    this.refSigCache.set(key, sig);
    return sig;
  }

  async _getSourceFile(refTypeID) {
    const key = refTypeID.toString();
    if (this.sourceFileCache.has(key)) return this.sourceFileCache.get(key);
    try {
      const w = new BufWriter().id(refTypeID, this.sizes.refType);
      const rep = await this._sendCommand(CMD.REF_SOURCE_FILE, w.toBuffer());
      const sf = new BufReader(rep).str();
      this.sourceFileCache.set(key, sf);
      return sf;
    } catch {
      this.sourceFileCache.set(key, null);
      return null;
    }
  }

  async _superclass(refTypeID) {
    try {
      const w = new BufWriter().id(refTypeID, this.sizes.refType);
      const rep = await this._sendCommand(CMD.CLASS_SUPERCLASS, w.toBuffer());
      return new BufReader(rep).id(this.sizes.refType);
    } catch {
      return 0n;
    }
  }

  async _getMethods(refTypeID) {
    const key = refTypeID.toString();
    if (this.methodsCache.has(key)) return this.methodsCache.get(key);
    const w = new BufWriter().id(refTypeID, this.sizes.refType);
    const rep = await this._sendCommand(CMD.REF_METHODS, w.toBuffer());
    const r = new BufReader(rep);
    const count = r.i32();
    const map = new Map();
    for (let i = 0; i < count; i++) {
      const methodID = r.id(this.sizes.method);
      const name = r.str();
      const signature = r.str();
      const modBits = r.i32();
      map.set(methodID.toString(), { methodID, name, signature, modBits });
    }
    this.methodsCache.set(key, map);
    return map;
  }

  async _findMethodInHierarchy(refTypeID, name, signature, argCount) {
    let cur = refTypeID;
    while (cur && cur !== 0n) {
      const methods = await this._getMethods(cur);
      for (const m of methods.values()) {
        if (m.name !== name) continue;
        if (signature && m.signature !== signature) continue;
        if (!signature && parseParamSigs(m.signature).length !== argCount) continue;
        return { ...m, ownerClassID: cur };
      }
      cur = await this._superclass(cur);
    }
    return null;
  }

  async _getFields(refTypeID) {
    const key = refTypeID.toString();
    if (this.fieldsCache.has(key)) return this.fieldsCache.get(key);
    const w = new BufWriter().id(refTypeID, this.sizes.refType);
    const rep = await this._sendCommand(CMD.REF_FIELDS, w.toBuffer());
    const r = new BufReader(rep);
    const count = r.i32();
    const out = [];
    for (let i = 0; i < count; i++) {
      out.push({
        fieldID: r.id(this.sizes.field),
        name: r.str(),
        signature: r.str(),
        modBits: r.i32(),
      });
    }
    this.fieldsCache.set(key, out);
    return out;
  }

  async _getLineTable(refTypeID, methodID) {
    const key = `${refTypeID}:${methodID}`;
    if (this.lineTableCache.has(key)) return this.lineTableCache.get(key);
    try {
      const w = new BufWriter().id(refTypeID, this.sizes.refType).id(methodID, this.sizes.method);
      const rep = await this._sendCommand(CMD.METHOD_LINE_TABLE, w.toBuffer());
      const r = new BufReader(rep);
      r.i64(); // start
      r.i64(); // end
      const count = r.i32();
      const lines = [];
      for (let i = 0; i < count; i++) {
        lines.push({ codeIndex: r.i64(), lineNumber: r.i32() });
      }
      this.lineTableCache.set(key, lines);
      return lines;
    } catch {
      this.lineTableCache.set(key, []);
      return [];
    }
  }

  async _lineForPc(refTypeID, methodID, pc) {
    const lines = await this._getLineTable(refTypeID, methodID);
    let best = -1;
    for (const l of lines) {
      if (l.codeIndex <= pc) best = l.lineNumber;
      else break;
    }
    return best;
  }

  async _getVariableTable(refTypeID, methodID) {
    const key = `${refTypeID}:${methodID}`;
    if (this.varTableCache.has(key)) return this.varTableCache.get(key);
    try {
      const w = new BufWriter().id(refTypeID, this.sizes.refType).id(methodID, this.sizes.method);
      const rep = await this._sendCommand(CMD.METHOD_VARIABLE_TABLE, w.toBuffer());
      const r = new BufReader(rep);
      const argCnt = r.i32();
      const count = r.i32();
      const slots = [];
      for (let i = 0; i < count; i++) {
        slots.push({
          codeIndex: r.i64(),
          name: r.str(),
          signature: r.str(),
          length: r.i32(),
          slot: r.i32(),
        });
      }
      const res = { hasDebugInfo: true, argCnt, slots };
      this.varTableCache.set(key, res);
      return res;
    } catch {
      const res = { hasDebugInfo: false, argCnt: 0, slots: [] };
      this.varTableCache.set(key, res);
      return res;
    }
  }

  async _findReturnPcs(refTypeID, methodID) {
    try {
      const w = new BufWriter().id(refTypeID, this.sizes.refType).id(methodID, this.sizes.method);
      const rep = await this._sendCommand(CMD.METHOD_BYTECODES, w.toBuffer());
      const r = new BufReader(rep);
      const len = r.i32();
      const bytes = rep.subarray(r.off, r.off + len);
      const pcs = [];
      // Scan JVM instruction boundaries cleanly
      let pc = 0;
      while (pc < bytes.length) {
        const op = bytes[pc];
        if (RETURN_OPCODES.has(op)) pcs.push(BigInt(pc));
        pc += jvmInstrLength(bytes, pc);
      }
      return pcs;
    } catch {
      return [];
    }
  }

  async _describeLocation(loc) {
    if (!loc || loc.classID === 0n) {
      return { method: null, className: null, methodName: null, signature: null, pc: -1, line: -1, source: null };
    }
    const sig = await this._getRefSignature(loc.classID);
    const className = sigToClassName(sig);
    const methods = await this._getMethods(loc.classID);
    const m = methods.get(loc.methodID.toString()) || { name: '?', signature: '()V' };
    const line = await this._lineForPc(loc.classID, loc.methodID, loc.index);
    const source = await this._getSourceFile(loc.classID);
    return {
      method: formatMethodKey(className, m.name, m.signature),
      className,
      methodName: m.name,
      signature: m.signature,
      pc: Number(loc.index),
      line,
      source,
    };
  }

  async _objectRefType(objectID) {
    const w = new BufWriter().id(objectID, this.sizes.object);
    const rep = await this._sendCommand(CMD.OBJ_REF_TYPE, w.toBuffer());
    const r = new BufReader(rep);
    r.u8(); // refTypeTag
    return r.id(this.sizes.refType);
  }

  async _stringValue(objectID) {
    const w = new BufWriter().id(objectID, this.sizes.object);
    const rep = await this._sendCommand(CMD.STR_VALUE, w.toBuffer());
    return new BufReader(rep).str();
  }

  async _createString(text) {
    const w = new BufWriter().str(text);
    const rep = await this._sendCommand(CMD.VM_CREATE_STRING, w.toBuffer());
    return new BufReader(rep).id(this.sizes.object);
  }

  async _arrayLength(arrayID) {
    const w = new BufWriter().id(arrayID, this.sizes.object);
    const rep = await this._sendCommand(CMD.ARRAY_LENGTH, w.toBuffer());
    return new BufReader(rep).i32();
  }

  async _arrayGetValues(arrayID, firstIndex, length) {
    const w = new BufWriter().id(arrayID, this.sizes.object).i32(firstIndex).i32(length);
    const rep = await this._sendCommand(CMD.ARRAY_GET_VALUES, w.toBuffer());
    const r = new BufReader(rep);
    const compTag = r.u8();
    const count = r.i32();
    const out = [];
    const isObj = OBJECT_TAGS.has(compTag);
    for (let i = 0; i < count; i++) {
      out.push(isObj ? r.taggedValue(this.sizes) : r.untaggedValue(compTag, this.sizes));
    }
    return out;
  }

  _registerHandle(objectID, tag) {
    const key = `obj:${objectID.toString(16)}`;
    this.handleMap.set(key, { objectID, tag });
    return key;
  }

  async _renderValue(tv) {
    if (!tv) return null;
    if (tv.tag === TAG.VOID) return undefined;
    if (!OBJECT_TAGS.has(tv.tag)) {
      if (tv.tag === TAG.LONG) {
        const n = Number(tv.value);
        return Number.isSafeInteger(n) ? n : tv.value.toString();
      }
      return tv.value;
    }
    if (!tv.objectID || tv.objectID === 0n) return null;
    if (tv.tag === TAG.STRING) {
      return await this._stringValue(tv.objectID).catch(() => '<String>');
    }
    try {
      const rt = await this._objectRefType(tv.objectID);
      const sig = await this._getRefSignature(rt);
      if (sig === 'Ljava/lang/String;') {
        return await this._stringValue(tv.objectID);
      }
      const handle = this._registerHandle(tv.objectID, tv.tag);
      const typeName = sigToClassName(sig);
      if (tv.tag === TAG.ARRAY) {
        const len = await this._arrayLength(tv.objectID).catch(() => 0);
        return { $type: typeName, $handle: handle, $kind: 'array', length: len, size: len };
      }
      return { $type: typeName, $handle: handle };
    } catch {
      const handle = this._registerHandle(tv.objectID, tv.tag);
      return { $type: 'java.lang.Object', $handle: handle };
    }
  }

  async _renderException(objectID, caught = true, catchLocation = null) {
    const rt = await this._objectRefType(objectID);
    const sig = await this._getRefSignature(rt);
    let message = null;
    try {
      const msgVal = await this._readInstanceField(objectID, 'detailMessage');
      if (typeof msgVal?.jsValue === 'string') message = msgVal.jsValue;
    } catch { /* no detailMessage */ }
    return {
      type: sigToClassName(sig),
      message,
      caught,
      catchLocation,
      handle: this._registerHandle(objectID, TAG.OBJECT),
    };
  }

  async _jsToTaggedValue(val, sig) {
    const tag = sigToTagByte(sig);
    if (val === null || val === undefined) {
      if (OBJECT_TAGS.has(tag)) return { tag: TAG.OBJECT, raw: 0n };
      return { tag, raw: 0 };
    }
    if (sig === 'Ljava/lang/String;' || (typeof val === 'string' && tag === TAG.OBJECT)) {
      const strId = await this._createString(String(val));
      return { tag: TAG.STRING, raw: strId };
    }
    if (typeof val === 'string' && val.startsWith('obj:') && this.handleMap.has(val)) {
      const h = this.handleMap.get(val);
      return { tag: h.tag, raw: h.objectID };
    }
    if (tag === TAG.LONG) return { tag, raw: BigInt(String(val).trim().replace(/[lL]$/, '')) };
    if (tag === TAG.BOOLEAN) return { tag, raw: val === true || val === 'true' || val === 1 || val === '1' };
    if (tag === TAG.INT || tag === TAG.SHORT || tag === TAG.BYTE) return { tag, raw: parseInt(String(val), 10) || 0 };
    if (tag === TAG.FLOAT || tag === TAG.DOUBLE) return { tag, raw: parseFloat(String(val)) || 0 };
    if (tag === TAG.CHAR) return { tag, raw: typeof val === 'string' && val.length ? val.charCodeAt(0) : (Number(val) || 0) };
    return { tag, raw: val };
  }
}

function inferSigFromJsValue(v) {
  if (typeof v === 'boolean') return 'Z';
  if (typeof v === 'string') return 'Ljava/lang/String;';
  if (typeof v === 'number') return Number.isInteger(v) ? 'I' : 'D';
  return 'Ljava/lang/Object;';
}

function parseParamSigs(methodSig) {
  const out = [];
  const start = methodSig.indexOf('(');
  const end = methodSig.indexOf(')');
  if (start < 0 || end < 0) return out;
  let i = start + 1;
  while (i < end) {
    let s = '';
    while (methodSig[i] === '[') s += methodSig[i++];
    if (methodSig[i] === 'L') {
      const semi = methodSig.indexOf(';', i);
      s += methodSig.slice(i, semi + 1);
      i = semi + 1;
    } else {
      s += methodSig[i++];
    }
    out.push(s);
  }
  return out;
}

// Accurate JVM bytecode instruction length table for scanning return opcodes
function jvmInstrLength(code, pc) {
  const op = code[pc];
  if (op === 0xaa) { // tableswitch
    const pad = (4 - ((pc + 1) % 4)) % 4;
    const base = pc + 1 + pad;
    const low = code.readInt32BE(base + 4);
    const high = code.readInt32BE(base + 8);
    return (base - pc) + 12 + (high - low + 1) * 4;
  }
  if (op === 0xab) { // lookupswitch
    const pad = (4 - ((pc + 1) % 4)) % 4;
    const base = pc + 1 + pad;
    const npairs = code.readInt32BE(base + 4);
    return (base - pc) + 8 + npairs * 8;
  }
  if (op === 0xc4) { // wide
    const sub = code[pc + 1];
    return sub === 0x84 ? 6 : 4;
  }
  const len2 = new Set([0x10, 0x12, 0x15, 0x16, 0x17, 0x18, 0x19, 0x36, 0x37, 0x38, 0x39, 0x3a, 0xa9, 0xbc]);
  const len3 = new Set([
    0x11, 0x13, 0x14, 0x84, 0x99, 0x9a, 0x9b, 0x9c, 0x9d, 0x9e, 0x9f, 0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6,
    0xa7, 0xa8, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xbb, 0xbd, 0xc0, 0xc1, 0xc6, 0xc7,
  ]);
  const len4 = new Set([0xc5]);
  const len5 = new Set([0xb9, 0xba, 0xc8, 0xc9]);
  if (len2.has(op)) return 2;
  if (len3.has(op)) return 3;
  if (len4.has(op)) return 4;
  if (len5.has(op)) return 5;
  return 1;
}

module.exports = { JdwpClient, parseExprAst, evalHitCondition };
