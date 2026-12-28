// Readable JVM bytecode -> Java decompiler with exact bidirectional line <-> pc maps
// (modeled on apk-browser-lab's Java view, docs/CODE-BROWSER.md).
// Pure ES module: zero DOM dependencies, zero Node-only APIs, zero process.*.

import { ACC, CP, ATYPE_NAMES, decodeInstructions, formatFlags } from './classfile.js';
import { parseMethodDescriptor, isCategory2 } from './descriptors.js';

export const DECOMPILER_LIMITS = Object.freeze({
  sliceMs: 30,
  maxInstructions: 25000,
  maxBlocks: 4000,
  maxRegionDepth: 96,
});

const now = () => globalThis.performance?.now?.() ?? Date.now();

const PRIMITIVES = {
  V: 'void',
  Z: 'boolean',
  B: 'byte',
  S: 'short',
  C: 'char',
  I: 'int',
  J: 'long',
  F: 'float',
  D: 'double',
};

const KEYWORDS = new Set(
  'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null var record sealed permits'.split(' ')
);

// Operator precedence (higher = tighter binding)
const PREC = {
  PRIMARY: 15,
  POSTFIX: 14,
  UNARY: 13,
  CAST: 13,
  MUL: 12,
  ADD: 11,
  SHIFT: 10,
  REL: 9,
  EQ: 8,
  BIT_AND: 7,
  BIT_XOR: 6,
  BIT_OR: 5,
  LOG_AND: 4,
  LOG_OR: 3,
  TERNARY: 2,
  ASSIGN: 1,
};

function wrapPrec(expr, minPrec) {
  if (!expr) return '/* ? */';
  return expr.prec < minPrec ? `(${expr.text})` : expr.text;
}

function escapeJavaString(text) {
  let out = '"';
  for (const ch of String(text)) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (c === 10) out += '\\n';
    else if (c === 13) out += '\\r';
    else if (c === 9) out += '\\t';
    else if (c === 8) out += '\\b';
    else if (c === 12) out += '\\f';
    else if (c < 0x20 || (c >= 0x7f && c < 0xa0) || c === 0x2028 || c === 0x2029) {
      out += `\\u${c.toString(16).padStart(4, '0')}`;
    } else {
      out += ch;
    }
  }
  return out + '"';
}

function formatFloatLiteral(f) {
  if (Number.isNaN(f)) return 'Float.NaN';
  if (f === Infinity) return 'Float.POSITIVE_INFINITY';
  if (f === -Infinity) return 'Float.NEGATIVE_INFINITY';
  const s = String(f);
  return (s.includes('.') || s.includes('e') || s.includes('E')) ? `${s}f` : `${s}.0f`;
}

function formatDoubleLiteral(d) {
  if (Number.isNaN(d)) return 'Double.NaN';
  if (d === Infinity) return 'Double.POSITIVE_INFINITY';
  if (d === -Infinity) return 'Double.NEGATIVE_INFINITY';
  const s = String(d);
  return (s.includes('.') || s.includes('e') || s.includes('E')) ? `${s}d` : `${s}.0d`;
}

function formatLongLiteral(v) {
  const b = BigInt.asIntN(64, BigInt(v));
  if (b === 0x7fffffffffffffffn) return 'Long.MAX_VALUE';
  if (b === -0x8000000000000000n) return 'Long.MIN_VALUE';
  return `${b}L`;
}

function formatIntLiteral(v, type = 'I') {
  if (type === 'Z') return v ? 'true' : 'false';
  if (type === 'C') {
    const c = v & 0xffff;
    const esc = { 10: '\\n', 13: '\\r', 9: '\\t', 8: '\\b', 12: '\\f', 39: "\\'", 92: '\\\\' }[c];
    if (esc) return `'${esc}'`;
    return c >= 0x20 && c < 0x7f ? `'${String.fromCharCode(c)}'` : `'\\u${c.toString(16).padStart(4, '0')}'`;
  }
  const n = v | 0;
  if (n === 2147483647) return 'Integer.MAX_VALUE';
  if (n === -2147483648) return 'Integer.MIN_VALUE';
  return String(n);
}

/** Tracks simple class names vs package imports and builds typeRefs for clickable navigation. */
class TypeNamer {
  constructor(selfInternal) {
    this.selfInternal = selfInternal;
    const slash = selfInternal.lastIndexOf('/');
    this.pkg = slash > 0 ? selfInternal.slice(0, slash).replace(/\//g, '.') : '';
    this.taken = new Map(); // simpleName -> dotted top-level class name
    this.imports = new Set();
    this.claimInternal(this.topInternal(selfInternal));
  }

  topInternal(internal) {
    const slash = internal.lastIndexOf('/');
    const dollar = internal.indexOf('$', slash + 1);
    return dollar > 0 ? internal.slice(0, dollar) : internal;
  }

  claimInternal(topInternal) {
    const slash = topInternal.lastIndexOf('/');
    const simple = slash >= 0 ? topInternal.slice(slash + 1) : topInternal;
    const dotted = topInternal.replace(/\//g, '.');
    const existing = this.taken.get(simple);
    if (existing !== undefined) {
      return existing === dotted ? simple : null;
    }
    this.taken.set(simple, dotted);
    const pkg = slash > 0 ? topInternal.slice(0, slash).replace(/\//g, '.') : '';
    if (pkg && pkg !== this.pkg && pkg !== 'java.lang') {
      this.imports.add(dotted);
    }
    return simple;
  }

  nameInternal(internal) {
    if (!internal) return 'Object';
    if (internal.startsWith('[')) return this.nameDescriptor(internal);
    const top = this.topInternal(internal);
    const simple = this.claimInternal(top);
    const rest = internal.slice(top.length);
    if (!rest) return simple ?? top.replace(/\//g, '.');
    const parts = rest.split('$').slice(1);
    const cleanNested = parts.every((p) => /^[A-Za-z_][\w]*$/.test(p));
    const base = simple ?? top.replace(/\//g, '.');
    return cleanNested ? `${base}.${parts.join('.')}` : `${base}${rest}`;
  }

  nameDescriptor(desc) {
    if (!desc) return 'Object';
    let dims = 0;
    while (desc[dims] === '[') dims++;
    const base = desc.slice(dims);
    let text = PRIMITIVES[base];
    if (!text) {
      if (base.startsWith('L') && base.endsWith(';')) {
        text = this.nameInternal(base.slice(1, -1));
      } else {
        text = this.nameInternal(base);
      }
    }
    return text + '[]'.repeat(dims);
  }

  typeRefs() {
    const refs = {};
    for (const [simple, dotted] of this.taken) {
      refs[simple] = `L${dotted.replace(/\./g, '/')};`;
    }
    return refs;
  }
}

function simpleTypeName(desc) {
  if (!desc) return 'obj';
  let d = desc;
  while (d.startsWith('[')) d = d.slice(1);
  if (d.startsWith('L') && d.endsWith(';')) d = d.slice(1, -1);
  const slash = d.lastIndexOf('/');
  let s = slash >= 0 ? d.slice(slash + 1) : d;
  const dollar = s.lastIndexOf('$');
  if (dollar >= 0 && dollar + 1 < s.length) s = s.slice(dollar + 1);
  return s || 'obj';
}

function fallbackVarName(desc) {
  if (!desc) return 'v';
  if (desc.startsWith('[')) return `${fallbackVarName(desc.slice(1))}Arr`;
  const prim = { Z: 'flag', B: 'b', S: 's', C: 'ch', I: 'i', J: 'l', F: 'f', D: 'd' }[desc];
  if (prim) return prim;
  if (desc === 'Ljava/lang/String;') return 'str';
  if (desc === 'Ljava/lang/Object;') return 'obj';
  if (desc === 'Ljava/lang/Class;') return 'cls';
  if (desc === 'Ljava/lang/Throwable;') return 'th';
  let simple = simpleTypeName(desc).replace(/[^\w$]/g, '');
  if (!simple || /^\d/.test(simple)) return 'obj';
  if (/Exception$|Error$/.test(simple)) return 'ex';
  const candidate = simple[0].toLowerCase() + simple.slice(1);
  return KEYWORDS.has(candidate) ? `${candidate}Val` : candidate;
}

function formatAnnotationValue(val, namer) {
  if (Array.isArray(val)) {
    if (val.length === 1) return formatAnnotationValue(val[0], namer);
    return `{${val.map((v) => formatAnnotationValue(v, namer)).join(', ')}}`;
  }
  if (typeof val === 'string') return escapeJavaString(val);
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  if (typeof val === 'bigint') return formatLongLiteral(val);
  if (val && typeof val === 'object') {
    if (val.classDescriptor) return `${namer.nameDescriptor(val.classDescriptor)}.class`;
    if (val.enumType) return `${namer.nameDescriptor(val.enumType)}.${val.name}`;
    if (val.type) return formatJavaAnnotation(val, namer);
  }
  return String(val);
}

function formatJavaAnnotation(ann, namer) {
  const name = namer.nameInternal(ann.type);
  const entries = Object.entries(ann.values || {});
  if (!entries.length) return `@${name}`;
  if (entries.length === 1 && entries[0][0] === 'value') {
    return `@${name}(${formatAnnotationValue(entries[0][1], namer)})`;
  }
  return `@${name}(${entries.map(([k, v]) => `${k} = ${formatAnnotationValue(v, namer)}`).join(', ')})`;
}

function formatConstantValue(val, desc) {
  if (val === undefined) return null;
  if (desc === 'Ljava/lang/String;' || typeof val === 'string') return escapeJavaString(val);
  if (desc === 'Z') return val ? 'true' : 'false';
  if (desc === 'C') return formatIntLiteral(val, 'C');
  if (desc === 'J' || typeof val === 'bigint') return formatLongLiteral(val);
  if (desc === 'F') return formatFloatLiteral(val);
  if (desc === 'D') return formatDoubleLiteral(val);
  return String(val);
}

// ---- Expression & Statement helpers ----

function mkExpr(text, { prec = PREC.PRIMARY, type = null, pcs = [], isConst = false, constVal = undefined, isNew = false, newType = null, isSb = false, sbParts = null, cmpOp = null, cmpLeft = null, cmpRight = null } = {}) {
  const pcSet = pcs instanceof Set ? new Set(pcs) : new Set(pcs);
  return { text, prec, type, pcs: pcSet, isConst, constVal, isNew, newType, isSb, sbParts, cmpOp, cmpLeft, cmpRight };
}

function unionPcs(...items) {
  const out = new Set();
  for (const it of items) {
    if (it === null || it === undefined) continue;
    if (typeof it === 'number') out.add(it);
    else if (it instanceof Set || Array.isArray(it)) {
      for (const p of it) out.add(p);
    } else if (it.pcs) {
      for (const p of it.pcs) out.add(p);
    }
  }
  return out;
}

const NEGATE_CMP = {
  '==': '!=',
  '!=': '==',
  '<': '>=',
  '>=': '<',
  '>': '<=',
  '<=': '>',
};

function negateCondition(cond) {
  if (!cond) return mkExpr('true');
  if (cond.cmpOp && NEGATE_CMP[cond.cmpOp]) {
    const op = NEGATE_CMP[cond.cmpOp];
    const prec = (op === '==' || op === '!=') ? PREC.EQ : PREC.REL;
    return mkExpr(`${wrapPrec(cond.cmpLeft, prec)} ${op} ${wrapPrec(cond.cmpRight, prec)}`, {
      prec,
      type: 'Z',
      pcs: cond.pcs,
      cmpOp: op,
      cmpLeft: cond.cmpLeft,
      cmpRight: cond.cmpRight,
    });
  }
  if (cond.text.startsWith('!') && cond.prec === PREC.UNARY && !cond.text.startsWith('!=')) {
    return mkExpr(cond.text.slice(1).replace(/^\((.*)\)$/, '$1'), { prec: PREC.PRIMARY, type: 'Z', pcs: cond.pcs });
  }
  return mkExpr(`!${wrapPrec(cond, PREC.UNARY)}`, { prec: PREC.UNARY, type: 'Z', pcs: cond.pcs });
}

function makeCompareCond(op, left, right, pc) {
  // Fuse lcmp / fcmp* / dcmp* with zero comparisons: cmp(a, b) < 0 -> a < b
  if (left?.cmpOp === 'CMP' && right?.isConst && right.constVal === 0) {
    const prec = (op === '==' || op === '!=') ? PREC.EQ : PREC.REL;
    return mkExpr(`${wrapPrec(left.cmpLeft, prec)} ${op} ${wrapPrec(left.cmpRight, prec)}`, {
      prec,
      type: 'Z',
      pcs: unionPcs(left, right, pc),
      cmpOp: op,
      cmpLeft: left.cmpLeft,
      cmpRight: left.cmpRight,
    });
  }
  // Simplify boolean == 0 / != 0
  if (left?.type === 'Z' && right?.isConst && right.constVal === 0) {
    if (op === '!=') return mkExpr(left.text, { prec: left.prec, type: 'Z', pcs: unionPcs(left, right, pc) });
    if (op === '==') return negateCondition(mkExpr(left.text, { prec: left.prec, type: 'Z', pcs: unionPcs(left, right, pc) }));
  }
  const prec = (op === '==' || op === '!=') ? PREC.EQ : PREC.REL;
  return mkExpr(`${wrapPrec(left, prec)} ${op} ${wrapPrec(right, prec)}`, {
    prec,
    type: 'Z',
    pcs: unionPcs(left, right, pc),
    cmpOp: op,
    cmpLeft: left,
    cmpRight: right,
  });
}

// ---- Variable naming scope per method ----

class VarScope {
  constructor(cf, method, namer) {
    this.cf = cf;
    this.method = method;
    this.namer = namer;
    this.isStatic = (method.accessFlags & ACC.STATIC) !== 0;
    this.parsed = parseMethodDescriptor(method.descriptor);
    this.lvt = method.code?.localVariableTable || [];
    this.usedNames = new Set();
    this.slotCache = new Map(); // `${slot}:${name}` -> safeName
    this.fallbackBySlot = new Map(); // slot -> { name, type }
    this.declaredSlots = new Set();
    this.params = [];

    let slot = 0;
    if (!this.isStatic) {
      this.usedNames.add('this');
      this.declaredSlots.add(0);
      slot = 1;
    }
    const paramMeta = method.parameters || [];
    for (let i = 0; i < this.parsed.params.length; i++) {
      const desc = this.parsed.params[i];
      const lvtEntry = this.lvt.find((e) => e.index === slot && e.startPc === 0);
      const rawName = lvtEntry?.name || paramMeta[i]?.name || fallbackVarName(desc);
      const safe = this._allocateName(rawName);
      this.params.push({ slot, name: safe, type: desc, annotations: method.parameterAnnotations?.[i] || [] });
      this.fallbackBySlot.set(slot, { name: safe, type: desc });
      this.declaredSlots.add(slot);
      slot += isCategory2(desc) ? 2 : 1;
    }
  }

  _allocateName(base) {
    let clean = String(base || 'v').replace(/[^\w$]/g, '');
    if (!clean || /^\d/.test(clean) || KEYWORDS.has(clean)) clean = `v_${clean || '0'}`;
    if (!this.usedNames.has(clean)) {
      this.usedNames.add(clean);
      return clean;
    }
    let k = 2;
    while (this.usedNames.has(`${clean}${k}`)) k++;
    const finalName = `${clean}${k}`;
    this.usedNames.add(finalName);
    return finalName;
  }

  lookup(slot, pc, hintType = null) {
    if (!this.isStatic && slot === 0) {
      return { name: 'this', type: `L${this.cf.thisClass};`, isParam: true };
    }
    const param = this.params.find((p) => p.slot === slot);
    if (param) {
      // Check if LVT reuses this slot later under a different name
      const lvt = this.lvt.find((e) => e.index === slot && pc >= e.startPc && pc <= e.startPc + e.length);
      if (!lvt || lvt.name === param.name) {
        return { name: param.name, type: param.type, isParam: true };
      }
    }
    // Look in LocalVariableTable at pc (or next pc for store instructions whose LVT starts right after the store)
    const lvt = this.lvt.find((e) => e.index === slot && pc >= e.startPc && pc <= e.startPc + e.length)
      || this.lvt.find((e) => e.index === slot && e.startPc > pc && e.startPc <= pc + 4);
    if (lvt && lvt.name) {
      const cacheKey = `${slot}:${lvt.startPc}:${lvt.name}`;
      let safe = this.slotCache.get(cacheKey);
      if (!safe) {
        safe = this.usedNames.has(lvt.name) ? this._allocateName(lvt.name) : (this.usedNames.add(lvt.name), lvt.name);
        this.slotCache.set(cacheKey, safe);
      }
      return { name: safe, type: lvt.descriptor || hintType || 'Ljava/lang/Object;', isParam: false };
    }
    let fb = this.fallbackBySlot.get(slot);
    if (!fb) {
      const type = hintType || 'Ljava/lang/Object;';
      fb = { name: this._allocateName(fallbackVarName(type)), type };
      this.fallbackBySlot.set(slot, fb);
    } else if (hintType && fb.type === 'Ljava/lang/Object;') {
      fb.type = hintType;
    }
    return { name: fb.name, type: fb.type, isParam: false };
  }
}

// ---- CFG Construction & Dominators ----

function isUnconditionalJump(op) {
  return op === 0xa7 || op === 0xc8; // goto, goto_w
}

function isConditionalBranch(op) {
  return (op >= 0x99 && op <= 0xa6) || op === 0xc6 || op === 0xc7;
}

function isReturnOrThrow(op) {
  return (op >= 0xac && op <= 0xb1) || op === 0xbf || op === 0xa9;
}

function isSwitch(op) {
  return op === 0xaa || op === 0xab;
}

function buildBasicBlocks(instructions, exceptionTable) {
  if (!instructions.length) return { blocks: [], blockByPc: new Map() };
  const leaders = new Set([instructions[0].pc]);
  const pcIndex = new Map();
  instructions.forEach((ins, i) => pcIndex.set(ins.pc, i));

  for (let i = 0; i < instructions.length; i++) {
    const ins = instructions[i];
    const nextIns = instructions[i + 1];
    if (isConditionalBranch(ins.op) || isUnconditionalJump(ins.op) || ins.op === 0xa8 || ins.op === 0xc9) {
      if (pcIndex.has(ins.target)) leaders.add(ins.target);
      if (nextIns) leaders.add(nextIns.pc);
    } else if (isSwitch(ins.op)) {
      if (pcIndex.has(ins.defaultTarget)) leaders.add(ins.defaultTarget);
      for (const c of ins.cases || []) {
        if (pcIndex.has(c.target)) leaders.add(c.target);
      }
      if (nextIns) leaders.add(nextIns.pc);
    } else if (isReturnOrThrow(ins.op)) {
      if (nextIns) leaders.add(nextIns.pc);
    }
  }

  for (const ex of exceptionTable || []) {
    if (pcIndex.has(ex.startPc)) leaders.add(ex.startPc);
    if (pcIndex.has(ex.endPc)) leaders.add(ex.endPc);
    if (pcIndex.has(ex.handlerPc)) leaders.add(ex.handlerPc);
  }

  const sortedLeaders = [...leaders].sort((a, b) => a - b);
  const blocks = [];
  const blockByPc = new Map();

  for (let b = 0; b < sortedLeaders.length; b++) {
    const startPc = sortedLeaders[b];
    const startIdx = pcIndex.get(startPc);
    const nextLeaderPc = b + 1 < sortedLeaders.length ? sortedLeaders[b + 1] : Infinity;
    const insns = [];
    for (let i = startIdx; i < instructions.length && instructions[i].pc < nextLeaderPc; i++) {
      insns.push(instructions[i]);
    }
    const blk = {
      id: b,
      startPc,
      endPc: insns.length ? insns[insns.length - 1].endPc : startPc,
      insns,
      succs: [],
      preds: [],
      stmts: [],
      branch: null,
      fallthrough: null,
      exHandler: null,
    };
    blocks.push(blk);
    blockByPc.set(startPc, blk);
  }

  // Link normal CFG edges
  for (let b = 0; b < blocks.length; b++) {
    const blk = blocks[b];
    const last = blk.insns[blk.insns.length - 1];
    const fallthrough = b + 1 < blocks.length ? blocks[b + 1] : null;
    if (!last) continue;

    const addEdge = (targetBlk) => {
      if (!targetBlk) return;
      if (!blk.succs.includes(targetBlk)) blk.succs.push(targetBlk);
      if (!targetBlk.preds.includes(blk)) targetBlk.preds.push(blk);
    };

    if (isUnconditionalJump(last.op)) {
      addEdge(blockByPc.get(last.target));
    } else if (isConditionalBranch(last.op)) {
      blk.fallthrough = fallthrough;
      addEdge(fallthrough);
      addEdge(blockByPc.get(last.target));
    } else if (isSwitch(last.op)) {
      for (const c of last.cases || []) addEdge(blockByPc.get(c.target));
      addEdge(blockByPc.get(last.defaultTarget));
    } else if (isReturnOrThrow(last.op)) {
      // terminal
    } else {
      blk.fallthrough = fallthrough;
      addEdge(fallthrough);
    }
  }

  // Mark exception handler entry blocks
  for (const ex of exceptionTable || []) {
    const hBlk = blockByPc.get(ex.handlerPc);
    if (hBlk && !hBlk.exHandler) {
      hBlk.exHandler = { catchType: ex.catchType };
    }
  }

  return { blocks, blockByPc };
}

function computeRPO(blocks, startBlk) {
  const visited = new Set();
  const post = [];
  const dfs = (b) => {
    visited.add(b);
    for (const s of b.succs) {
      if (!visited.has(s)) dfs(s);
    }
    post.push(b);
  };
  if (startBlk) dfs(startBlk);
  // Also visit exception handler blocks not reachable via normal edges
  for (const b of blocks) {
    if (!visited.has(b)) dfs(b);
  }
  post.reverse();
  return post;
}

function computeDominators(rpo) {
  const index = new Map();
  rpo.forEach((b, i) => index.set(b, i));
  const idom = new Map();
  if (!rpo.length) return idom;
  idom.set(rpo[0], rpo[0]);

  const intersect = (b1, b2) => {
    let f1 = b1;
    let f2 = b2;
    while (f1 !== f2) {
      while (index.get(f1) > index.get(f2)) f1 = idom.get(f1);
      while (index.get(f2) > index.get(f1)) f2 = idom.get(f2);
    }
    return f1;
  };

  let changed = true;
  let guard = 0;
  while (changed && guard++ < 200) {
    changed = false;
    for (let i = 1; i < rpo.length; i++) {
      const b = rpo[i];
      let newIdom = null;
      for (const p of b.preds) {
        if (idom.has(p)) {
          newIdom = newIdom === null ? p : intersect(p, newIdom);
        }
      }
      if (newIdom === null) {
        // Unreachable via normal flow (e.g. catch handler): self-root
        newIdom = b;
      }
      if (idom.get(b) !== newIdom) {
        idom.set(b, newIdom);
        changed = true;
      }
    }
  }
  return idom;
}

function dominates(idom, a, b) {
  let cur = b;
  let guard = 0;
  while (cur && guard++ < 5000) {
    if (cur === a) return true;
    const parent = idom.get(cur);
    if (!parent || parent === cur) return false;
    cur = parent;
  }
  return false;
}

function computePostDominators(blocks) {
  const EXIT = { id: -1, succs: [], preds: [] };
  const revSuccs = new Map();
  const revPreds = new Map();
  revSuccs.set(EXIT, []);
  revPreds.set(EXIT, []);
  for (const b of blocks) {
    revSuccs.set(b, [...b.preds]);
    revPreds.set(b, [...b.succs]);
    if (!b.succs.length) {
      revSuccs.get(EXIT).push(b);
      revPreds.get(b).push(EXIT);
    }
  }
  const visited = new Set();
  const post = [];
  const dfs = (n) => {
    visited.add(n);
    for (const s of revSuccs.get(n) || []) {
      if (!visited.has(s)) dfs(s);
    }
    post.push(n);
  };
  dfs(EXIT);
  for (const b of blocks) {
    if (!visited.has(b)) dfs(b);
  }
  post.reverse();

  const index = new Map();
  post.forEach((n, i) => index.set(n, i));
  const ipdom = new Map();
  ipdom.set(EXIT, EXIT);

  const intersect = (a, b) => {
    let f1 = a;
    let f2 = b;
    while (f1 !== f2) {
      while (index.get(f1) > index.get(f2)) f1 = ipdom.get(f1);
      while (index.get(f2) > index.get(f1)) f2 = ipdom.get(f2);
    }
    return f1;
  };

  let changed = true;
  let guard = 0;
  while (changed && guard++ < 200) {
    changed = false;
    for (let i = 1; i < post.length; i++) {
      const n = post[i];
      let next = null;
      for (const p of revPreds.get(n) || []) {
        if (ipdom.has(p)) {
          next = next === null ? p : intersect(p, next);
        }
      }
      if (next === null) next = EXIT;
      if (ipdom.get(n) !== next) {
        ipdom.set(n, next);
        changed = true;
      }
    }
  }
  return { ipdom, EXIT };
}

// ---- Symbolic Bytecode Stack Decompilation per Basic Block ----

function decompileBlocks(cf, method, blocks, blockByPc, scope, namer) {
  const cp = cf.constantPool;
  const rpo = computeRPO(blocks, blocks[0]);
  const entryStacks = new Map();
  let stackMergeCounter = 0;

  if (blocks.length) entryStacks.set(blocks[0], []);
  for (const b of blocks) {
    if (b.exHandler) {
      const catchDesc = b.exHandler.catchType ? `L${b.exHandler.catchType};` : 'Ljava/lang/Throwable;';
      const exVar = scope._allocateName(fallbackVarName(catchDesc));
      b.exHandler.varName = exVar;
      b.exHandler.typeName = namer.nameDescriptor(catchDesc);
      entryStacks.set(b, [mkExpr(exVar, { prec: PREC.PRIMARY, type: catchDesc, pcs: [b.startPc] })]);
    }
  }

  const pop = (stack) => (stack.length ? stack.pop() : mkExpr('/* stack? */'));

  function formatInvokeDynamic(ins, callArgs, parsedDesc) {
    const indy = ins.cpEntry;
    const bsm = cf.bootstrapMethods?.[indy?.bootstrapMethodAttrIndex];
    if (!bsm) return mkExpr(`/* invokedynamic ${indy?.name || '?'} */`, { type: parsedDesc.ret, pcs: unionPcs(...callArgs, ins.pc) });
    const mh = cp[bsm.methodRefIndex];
    const bsmOwner = mh?.target?.className;
    const bsmName = mh?.target?.name;

    if (bsmOwner === 'java/lang/invoke/StringConcatFactory') {
      const pcs = unionPcs(...callArgs, ins.pc);
      if (bsmName === 'makeConcatWithConstants') {
        const recipe = cp[bsm.args[0]]?.value ?? '';
        const staticConsts = bsm.args.slice(1).map((i) => cp[i]?.value ?? '');
        let dynIdx = 0;
        let constIdx = 0;
        let lit = '';
        const parts = [];
        const flushLit = () => {
          if (lit.length) {
            parts.push(mkExpr(escapeJavaString(lit), { prec: PREC.PRIMARY, type: 'Ljava/lang/String;' }));
            lit = '';
          }
        };
        for (let i = 0; i < recipe.length; i++) {
          const ch = recipe.charCodeAt(i);
          if (ch === 1) {
            flushLit();
            parts.push(callArgs[dynIdx++] || mkExpr('""', { type: 'Ljava/lang/String;' }));
          } else if (ch === 2) {
            lit += String(staticConsts[constIdx++] ?? '');
          } else {
            lit += recipe[i];
          }
        }
        flushLit();
        if (!parts.length) return mkExpr('""', { prec: PREC.PRIMARY, type: 'Ljava/lang/String;', pcs });
        const text = parts.map((p) => wrapPrec(p, PREC.ADD)).join(' + ');
        return mkExpr(text, { prec: parts.length > 1 ? PREC.ADD : parts[0].prec, type: 'Ljava/lang/String;', pcs });
      }
      const text = callArgs.map((a) => wrapPrec(a, PREC.ADD)).join(' + ');
      return mkExpr(text || '""', { prec: callArgs.length > 1 ? PREC.ADD : PREC.PRIMARY, type: 'Ljava/lang/String;', pcs });
    }

    if (bsmOwner === 'java/lang/invoke/LambdaMetafactory') {
      const implMh = cp[bsm.args[1]];
      const implTarget = implMh?.target;
      const samType = cp[bsm.args[2]] || cp[bsm.args[0]];
      const samParsed = samType?.descriptor ? parseMethodDescriptor(samType.descriptor) : { params: [], ret: 'V' };
      const pcs = unionPcs(...callArgs, ins.pc);
      if (implTarget) {
        const isSyntheticLambda = implTarget.name.startsWith('lambda$');
        const ownerText = namer.nameInternal(implTarget.className);
        if (!isSyntheticLambda && callArgs.length === 0) {
          const text = implMh.refKind === 8 ? `${ownerText}::new` : `${ownerText}::${implTarget.name}`;
          return mkExpr(text, { prec: PREC.PRIMARY, type: parsedDesc.ret, pcs });
        }
        if (!isSyntheticLambda && callArgs.length === 1 && implMh.refKind !== 6) {
          return mkExpr(`${wrapPrec(callArgs[0], PREC.POSTFIX)}::${implTarget.name}`, { prec: PREC.PRIMARY, type: parsedDesc.ret, pcs });
        }
        const pNames = samParsed.params.map((t, i) => `${fallbackVarName(t)}${i || ''}`);
        const pList = pNames.length === 1 ? pNames[0] : `(${pNames.join(', ')})`;
        const allArgs = [...callArgs.map((a) => a.text), ...pNames];
        let body;
        if (implMh.refKind === 6) {
          body = `${implTarget.className === cf.thisClass ? '' : `${ownerText}.`}${implTarget.name}(${allArgs.join(', ')})`;
        } else if (implMh.refKind === 8) {
          body = `new ${ownerText}(${allArgs.join(', ')})`;
        } else {
          const recv = allArgs[0] || 'this';
          body = `${recv}.${implTarget.name}(${allArgs.slice(1).join(', ')})`;
        }
        return mkExpr(`${pList} -> ${body}`, { prec: PREC.ASSIGN, type: parsedDesc.ret, pcs });
      }
    }

    if (bsmOwner === 'java/lang/runtime/ObjectMethods' && bsmName === 'bootstrap') {
      const pcs = unionPcs(...callArgs, ins.pc);
      const names = (cp[bsm.args[1]]?.value || '').split(';').filter(Boolean);
      if (indy.name === 'toString') {
        return mkExpr(`/* record toString(${names.join(', ')}) */ super.toString()`, { prec: PREC.POSTFIX, type: 'Ljava/lang/String;', pcs });
      }
      if (indy.name === 'equals') {
        return mkExpr(`/* record equals(${names.join(', ')}) */ Objects.equals(this, ${callArgs[1]?.text || 'other'})`, { prec: PREC.POSTFIX, type: 'Z', pcs });
      }
      if (indy.name === 'hashCode') {
        return mkExpr(`/* record hashCode(${names.join(', ')}) */ Objects.hash(${names.map((n) => `this.${n}`).join(', ')})`, { prec: PREC.POSTFIX, type: 'I', pcs });
      }
    }

    const pcs = unionPcs(...callArgs, ins.pc);
    return mkExpr(`${indy?.name || 'invokedynamic'}(${callArgs.map((a) => a.text).join(', ')})`, { prec: PREC.POSTFIX, type: parsedDesc.ret, pcs });
  }

  for (const blk of rpo) {
    const stack = (entryStacks.get(blk) || []).slice();
    const stmts = [];
    blk.stmts = stmts;

    const emitStmt = (text, pcs) => {
      stmts.push({ text, pcs: unionPcs(pcs) });
    };

    for (let idx = 0; idx < blk.insns.length; idx++) {
      const ins = blk.insns[idx];
      const op = ins.op;
      const pc = ins.pc;

      // Constants
      if (op === 0x00) continue; // nop
      if (op === 0x01) { stack.push(mkExpr('null', { type: 'null', pcs: [pc], isConst: true, constVal: null })); continue; }
      if (op >= 0x02 && op <= 0x08) { const v = op - 0x03; stack.push(mkExpr(String(v), { type: 'I', pcs: [pc], isConst: true, constVal: v })); continue; }
      if (op === 0x09 || op === 0x0a) { const v = op === 0x09 ? 0n : 1n; stack.push(mkExpr(formatLongLiteral(v), { type: 'J', pcs: [pc], isConst: true, constVal: v })); continue; }
      if (op >= 0x0b && op <= 0x0d) { const v = op - 0x0b; stack.push(mkExpr(formatFloatLiteral(v), { type: 'F', pcs: [pc], isConst: true, constVal: v })); continue; }
      if (op === 0x0e || op === 0x0f) { const v = op - 0x0e; stack.push(mkExpr(formatDoubleLiteral(v), { type: 'D', pcs: [pc], isConst: true, constVal: v })); continue; }
      if (op === 0x10 || op === 0x11) { stack.push(mkExpr(formatIntLiteral(ins.value), { type: 'I', pcs: [pc], isConst: true, constVal: ins.value })); continue; }
      if (op === 0x12 || op === 0x13 || op === 0x14) {
        const e = ins.cpEntry;
        if (!e) { stack.push(mkExpr('null', { pcs: [pc] })); continue; }
        if (e.tag === CP.STRING) stack.push(mkExpr(escapeJavaString(e.value), { type: 'Ljava/lang/String;', pcs: [pc], isConst: true, constVal: e.value }));
        else if (e.tag === CP.INTEGER) stack.push(mkExpr(formatIntLiteral(e.value), { type: 'I', pcs: [pc], isConst: true, constVal: e.value }));
        else if (e.tag === CP.FLOAT) stack.push(mkExpr(formatFloatLiteral(e.value), { type: 'F', pcs: [pc], isConst: true, constVal: e.value }));
        else if (e.tag === CP.LONG) stack.push(mkExpr(formatLongLiteral(e.value), { type: 'J', pcs: [pc], isConst: true, constVal: e.value }));
        else if (e.tag === CP.DOUBLE) stack.push(mkExpr(formatDoubleLiteral(e.value), { type: 'D', pcs: [pc], isConst: true, constVal: e.value }));
        else if (e.tag === CP.CLASS) stack.push(mkExpr(`${namer.nameInternal(e.name)}.class`, { type: 'Ljava/lang/Class;', pcs: [pc] }));
        else stack.push(mkExpr(`/* cp#${ins.cpIndex} */`, { pcs: [pc] }));
        continue;
      }

      // Loads
      if ((op >= 0x15 && op <= 0x2d) || (op === 0xc4 && ins.wideOp >= 0x15 && ins.wideOp <= 0x19)) {
        let slot;
        let hint = null;
        if (op === 0xc4) { slot = ins.localIndex; hint = ['I', 'J', 'F', 'D', 'Ljava/lang/Object;'][ins.wideOp - 0x15]; }
        else if (op <= 0x19) { slot = ins.localIndex; hint = ['I', 'J', 'F', 'D', 'Ljava/lang/Object;'][op - 0x15]; }
        else {
          const grp = Math.floor((op - 0x1a) / 4);
          slot = (op - 0x1a) % 4;
          hint = ['I', 'J', 'F', 'D', 'Ljava/lang/Object;'][grp];
        }
        const info = scope.lookup(slot, pc, hint);
        stack.push(mkExpr(info.name, { type: info.type, pcs: [pc] }));
        continue;
      }

      // Array loads
      if (op >= 0x2e && op <= 0x35) {
        const index = pop(stack);
        const arr = pop(stack);
        const elemType = arr.type?.startsWith('[') ? arr.type.slice(1) : ['I', 'J', 'F', 'D', 'Ljava/lang/Object;', 'B', 'C', 'S'][op - 0x2e];
        stack.push(mkExpr(`${wrapPrec(arr, PREC.POSTFIX)}[${index.text}]`, { prec: PREC.POSTFIX, type: elemType, pcs: unionPcs(arr, index, pc) }));
        continue;
      }

      // Stores
      if ((op >= 0x36 && op <= 0x4e) || (op === 0xc4 && ins.wideOp >= 0x36 && ins.wideOp <= 0x3a)) {
        let slot;
        let hint = null;
        if (op === 0xc4) { slot = ins.localIndex; hint = ['I', 'J', 'F', 'D', 'Ljava/lang/Object;'][ins.wideOp - 0x36]; }
        else if (op <= 0x3a) { slot = ins.localIndex; hint = ['I', 'J', 'F', 'D', 'Ljava/lang/Object;'][op - 0x36]; }
        else {
          const grp = Math.floor((op - 0x3b) / 4);
          slot = (op - 0x3b) % 4;
          hint = ['I', 'J', 'F', 'D', 'Ljava/lang/Object;'][grp];
        }
        const val = pop(stack);
        const valType = (val.type && val.type !== 'null') ? val.type : hint;
        const info = scope.lookup(slot, pc, valType);
        const rhsText = val.isConst && (info.type === 'Z' || info.type === 'C') && typeof val.constVal === 'number'
          ? formatIntLiteral(val.constVal, info.type)
          : val.text;
        // Skip redundant self-assignment from catch handler entry (e.g. astore_N of caught exception already named)
        if (rhsText === info.name && blk.exHandler && stmts.length === 0) {
          scope.declaredSlots.add(slot);
          continue;
        }
        const firstDecl = !scope.declaredSlots.has(slot);
        if (firstDecl) scope.declaredSlots.add(slot);
        const declPrefix = firstDecl ? `${namer.nameDescriptor(info.type)} ` : '';
        emitStmt(`${declPrefix}${info.name} = ${rhsText};`, unionPcs(val, pc));
        continue;
      }

      // Array stores
      if (op >= 0x4f && op <= 0x56) {
        const val = pop(stack);
        const index = pop(stack);
        const arr = pop(stack);
        emitStmt(`${wrapPrec(arr, PREC.POSTFIX)}[${index.text}] = ${val.text};`, unionPcs(arr, index, val, pc));
        continue;
      }

      // Stack manipulation
      if (op === 0x57 || op === 0x58) { // pop, pop2
        const top = pop(stack);
        if (op === 0x58 && top.type !== 'J' && top.type !== 'D') pop(stack);
        if (top && !top.isConst && top.prec === PREC.POSTFIX && top.text.includes('(')) {
          emitStmt(`${top.text};`, unionPcs(top, pc));
        }
        continue;
      }
      if (op === 0x59) { // dup
        const top = stack[stack.length - 1];
        stack.push(top ? { ...top, pcs: new Set(top.pcs) } : mkExpr('/* dup */', { pcs: [pc] }));
        continue;
      }
      if (op === 0x5a) { const a = pop(stack), b = pop(stack); stack.push(a, b, a); continue; }
      if (op === 0x5b) { const a = pop(stack), b = pop(stack); if (b.type === 'J' || b.type === 'D') stack.push(a, b, a); else { const c = pop(stack); stack.push(a, c, b, a); } continue; }
      if (op === 0x5c) { const a = stack[stack.length - 1]; if (a && (a.type === 'J' || a.type === 'D')) stack.push(a); else { const b = stack[stack.length - 2]; stack.push(b, a); } continue; }
      if (op === 0x5d) { const a = pop(stack), b = pop(stack); if (a.type === 'J' || a.type === 'D') stack.push(a, b, a); else { const c = pop(stack); stack.push(b, a, c, b, a); } continue; }
      if (op === 0x5e) { const a = pop(stack), b = pop(stack); stack.push(b, a, b, a); continue; }
      if (op === 0x5f) { const a = pop(stack), b = pop(stack); stack.push(a, b); continue; }

      // Binary arithmetic / bitwise / shifts
      if (op >= 0x60 && op <= 0x83) {
        if (op >= 0x74 && op <= 0x77) { // neg
          const a = pop(stack);
          const t = ['I', 'J', 'F', 'D'][op - 0x74];
          stack.push(mkExpr(`-${wrapPrec(a, PREC.UNARY)}`, { prec: PREC.UNARY, type: t, pcs: unionPcs(a, pc) }));
          continue;
        }
        const b = pop(stack);
        const a = pop(stack);
        let sym, prec, t;
        if (op <= 0x63) { sym = '+'; prec = PREC.ADD; t = ['I', 'J', 'F', 'D'][op - 0x60]; }
        else if (op <= 0x67) { sym = '-'; prec = PREC.ADD; t = ['I', 'J', 'F', 'D'][op - 0x64]; }
        else if (op <= 0x6b) { sym = '*'; prec = PREC.MUL; t = ['I', 'J', 'F', 'D'][op - 0x68]; }
        else if (op <= 0x6f) { sym = '/'; prec = PREC.MUL; t = ['I', 'J', 'F', 'D'][op - 0x6c]; }
        else if (op <= 0x73) { sym = '%'; prec = PREC.MUL; t = ['I', 'J', 'F', 'D'][op - 0x70]; }
        else if (op <= 0x79) { sym = '<<'; prec = PREC.SHIFT; t = op === 0x78 ? 'I' : 'J'; }
        else if (op <= 0x7b) { sym = '>>'; prec = PREC.SHIFT; t = op === 0x7a ? 'I' : 'J'; }
        else if (op <= 0x7d) { sym = '>>>'; prec = PREC.SHIFT; t = op === 0x7c ? 'I' : 'J'; }
        else if (op <= 0x7f) { sym = '&'; prec = PREC.BIT_AND; t = op === 0x7e ? 'I' : 'J'; }
        else if (op <= 0x81) { sym = '|'; prec = PREC.BIT_OR; t = op === 0x80 ? 'I' : 'J'; }
        else { sym = '^'; prec = PREC.BIT_XOR; t = op === 0x82 ? 'I' : 'J'; }
        const rightPrec = (sym === '-' || sym === '/' || sym === '%' || sym === '<<' || sym === '>>' || sym === '>>>') ? prec + 1 : prec;
        stack.push(mkExpr(`${wrapPrec(a, prec)} ${sym} ${wrapPrec(b, rightPrec)}`, { prec, type: t, pcs: unionPcs(a, b, pc) }));
        continue;
      }

      // iinc
      if (op === 0x84 || (op === 0xc4 && ins.wideOp === 0x84)) {
        const info = scope.lookup(ins.localIndex, pc, 'I');
        const d = ins.delta;
        const text = d === 1 ? `${info.name}++;` : d === -1 ? `${info.name}--;` : d > 0 ? `${info.name} += ${d};` : `${info.name} -= ${-d};`;
        emitStmt(text, [pc]);
        continue;
      }

      // Primitive conversions
      if (op >= 0x85 && op <= 0x93) {
        const a = pop(stack);
        const targets = ['J', 'F', 'D', 'I', 'F', 'D', 'I', 'J', 'D', 'I', 'J', 'F', 'B', 'C', 'S'];
        const to = targets[op - 0x85];
        stack.push(mkExpr(`(${PRIMITIVES[to]}) ${wrapPrec(a, PREC.CAST)}`, { prec: PREC.CAST, type: to, pcs: unionPcs(a, pc) }));
        continue;
      }

      // Comparisons (lcmp, fcmpl, fcmpg, dcmpl, dcmpg)
      if (op >= 0x94 && op <= 0x98) {
        const b = pop(stack);
        const a = pop(stack);
        stack.push(mkExpr(`Double.compare(${a.text}, ${b.text})`, {
          prec: PREC.POSTFIX,
          type: 'I',
          pcs: unionPcs(a, b, pc),
          cmpOp: 'CMP',
          cmpLeft: a,
          cmpRight: b,
        }));
        continue;
      }

      // Conditional branches
      if (isConditionalBranch(op)) {
        let cond;
        if (op >= 0x99 && op <= 0x9e) {
          const ops = ['==', '!=', '<', '>=', '>', '<='];
          const a = pop(stack);
          cond = makeCompareCond(ops[op - 0x99], a, mkExpr('0', { type: 'I', isConst: true, constVal: 0 }), pc);
        } else if (op >= 0x9f && op <= 0xa6) {
          const ops = ['==', '!=', '<', '>=', '>', '<=', '==', '!='];
          const b = pop(stack);
          const a = pop(stack);
          cond = makeCompareCond(ops[op - 0x9f], a, b, pc);
        } else {
          const a = pop(stack);
          cond = makeCompareCond(op === 0xc6 ? '==' : '!=', a, mkExpr('null', { type: 'null', isConst: true, constVal: null }), pc);
        }
        blk.branch = { kind: 'cond', cond, trueTarget: blockByPc.get(ins.target), falseTarget: blk.fallthrough, pc };
        continue;
      }

      if (isUnconditionalJump(op)) {
        blk.branch = { kind: 'goto', target: blockByPc.get(ins.target), pc };
        continue;
      }

      if (isSwitch(op)) {
        const key = pop(stack);
        blk.branch = {
          kind: 'switch',
          expr: key,
          cases: (ins.cases || []).map((c) => ({ key: c.key, target: blockByPc.get(c.target) })),
          defaultTarget: blockByPc.get(ins.defaultTarget),
          pc,
          pcs: unionPcs(key, pc),
        };
        continue;
      }

      // Returns
      if (op >= 0xac && op <= 0xb0) {
        const val = pop(stack);
        const retType = scope.parsed.ret;
        const valText = val.isConst && (retType === 'Z' || retType === 'C') && typeof val.constVal === 'number'
          ? formatIntLiteral(val.constVal, retType)
          : val.text;
        emitStmt(`return ${valText};`, unionPcs(val, pc));
        blk.branch = { kind: 'return', pc };
        continue;
      }
      if (op === 0xb1) {
        blk.branch = { kind: 'return-void', pc };
        emitStmt('return;', [pc]);
        continue;
      }

      // Fields
      if (op === 0xb2) { // getstatic
        const ref = ins.cpEntry;
        const owner = ref.className === cf.thisClass ? '' : `${namer.nameInternal(ref.className)}.`;
        stack.push(mkExpr(`${owner}${ref.name}`, { prec: PREC.POSTFIX, type: ref.descriptor, pcs: [pc] }));
        continue;
      }
      if (op === 0xb3) { // putstatic
        const ref = ins.cpEntry;
        const val = pop(stack);
        const owner = ref.className === cf.thisClass ? '' : `${namer.nameInternal(ref.className)}.`;
        const rhs = val.isConst && (ref.descriptor === 'Z' || ref.descriptor === 'C') ? formatIntLiteral(val.constVal, ref.descriptor) : val.text;
        emitStmt(`${owner}${ref.name} = ${rhs};`, unionPcs(val, pc));
        continue;
      }
      if (op === 0xb4) { // getfield
        const ref = ins.cpEntry;
        const obj = pop(stack);
        stack.push(mkExpr(`${wrapPrec(obj, PREC.POSTFIX)}.${ref.name}`, { prec: PREC.POSTFIX, type: ref.descriptor, pcs: unionPcs(obj, pc) }));
        continue;
      }
      if (op === 0xb5) { // putfield
        const ref = ins.cpEntry;
        const val = pop(stack);
        const obj = pop(stack);
        const rhs = val.isConst && (ref.descriptor === 'Z' || ref.descriptor === 'C') ? formatIntLiteral(val.constVal, ref.descriptor) : val.text;
        emitStmt(`${wrapPrec(obj, PREC.POSTFIX)}.${ref.name} = ${rhs};`, unionPcs(obj, val, pc));
        continue;
      }

      // Method invocations
      if (op >= 0xb6 && op <= 0xb9) {
        const ref = ins.cpEntry;
        const parsed = parseMethodDescriptor(ref.descriptor);
        const args = new Array(parsed.params.length);
        for (let i = parsed.params.length - 1; i >= 0; i--) {
          const arg = pop(stack);
          const pType = parsed.params[i];
          if (arg.isConst && (pType === 'Z' || pType === 'C') && typeof arg.constVal === 'number') {
            args[i] = mkExpr(formatIntLiteral(arg.constVal, pType), { type: pType, pcs: arg.pcs, isConst: true, constVal: arg.constVal });
          } else {
            args[i] = arg;
          }
        }
        const isStatic = op === 0xb8;
        const recv = isStatic ? null : pop(stack);
        const argText = args.map((a) => a.text).join(', ');
        const pcs = unionPcs(recv, ...args, pc);

        // Constructor call: new Foo; dup; invokespecial Foo.<init>
        if (op === 0xb7 && ref.name === '<init>') {
          if (recv?.isNew) {
            // Check StringBuilder initialization
            const isSb = ref.className === 'java/lang/StringBuilder' || ref.className === 'java/lang/StringBuffer';
            const ctorExpr = mkExpr(`new ${namer.nameInternal(ref.className)}(${argText})`, {
              prec: PREC.POSTFIX,
              type: `L${ref.className};`,
              pcs,
              isSb,
              sbParts: isSb ? (args.length ? [args[0]] : []) : null,
            });
            // If `new` was dup'd onto the stack, replace the matching uninitialized ref on top of stack
            if (stack.length && stack[stack.length - 1].isNew && stack[stack.length - 1].newType === recv.newType) {
              stack[stack.length - 1] = ctorExpr;
            } else {
              emitStmt(`${ctorExpr.text};`, pcs);
            }
          } else if (recv?.text === 'this') {
            if (ref.className === cf.thisClass) {
              emitStmt(`this(${argText});`, pcs);
            } else if (!(ref.className === 'java/lang/Object' && args.length === 0)) {
              emitStmt(`super(${argText});`, pcs);
            }
          } else {
            emitStmt(`${recv?.text || 'this'}.<init>(${argText});`, pcs);
          }
          continue;
        }

        // StringBuilder append / toString folding
        if (!isStatic && recv?.isSb && ref.name === 'append' && args.length === 1) {
          stack.push(mkExpr(`${recv.text}.append(${argText})`, {
            prec: PREC.POSTFIX,
            type: recv.type,
            pcs,
            isSb: true,
            sbParts: [...(recv.sbParts || []), args[0]],
          }));
          continue;
        }
        if (!isStatic && recv?.isSb && ref.name === 'toString' && args.length === 0 && recv.sbParts?.length) {
          const parts = recv.sbParts;
          const text = parts.map((p) => wrapPrec(p, PREC.ADD)).join(' + ');
          stack.push(mkExpr(text, { prec: parts.length > 1 ? PREC.ADD : parts[0].prec, type: 'Ljava/lang/String;', pcs }));
          continue;
        }

        let callText;
        if (isStatic) {
          const owner = ref.className === cf.thisClass ? '' : `${namer.nameInternal(ref.className)}.`;
          callText = `${owner}${ref.name}(${argText})`;
        } else if (op === 0xb7 && recv?.text === 'this' && ref.className !== cf.thisClass) {
          callText = `super.${ref.name}(${argText})`;
        } else {
          const target = recv?.text === 'this' ? 'this.' : `${wrapPrec(recv, PREC.POSTFIX)}.`;
          callText = `${target}${ref.name}(${argText})`;
        }

        if (parsed.ret === 'V') {
          emitStmt(`${callText};`, pcs);
        } else {
          stack.push(mkExpr(callText, { prec: PREC.POSTFIX, type: parsed.ret, pcs }));
        }
        continue;
      }

      // invokedynamic
      if (op === 0xba) {
        const indy = ins.cpEntry;
        const parsed = parseMethodDescriptor(indy.descriptor);
        const args = new Array(parsed.params.length);
        for (let i = parsed.params.length - 1; i >= 0; i--) args[i] = pop(stack);
        const expr = formatInvokeDynamic(ins, args, parsed);
        if (parsed.ret === 'V') emitStmt(`${expr.text};`, expr.pcs);
        else stack.push(expr);
        continue;
      }

      // Object & array creation
      if (op === 0xbb) { // new
        const clsName = ins.cpEntry?.name || 'java/lang/Object';
        stack.push(mkExpr(`new ${namer.nameInternal(clsName)}()`, { prec: PREC.POSTFIX, type: `L${clsName};`, pcs: [pc], isNew: true, newType: clsName }));
        continue;
      }
      if (op === 0xbc) { // newarray
        const count = pop(stack);
        const elemName = ATYPE_NAMES[ins.atype] || 'int';
        const elemDesc = { boolean: 'Z', char: 'C', float: 'F', double: 'D', byte: 'B', short: 'S', int: 'I', long: 'J' }[elemName] || 'I';
        stack.push(mkExpr(`new ${elemName}[${count.text}]`, { prec: PREC.POSTFIX, type: `[${elemDesc}`, pcs: unionPcs(count, pc) }));
        continue;
      }
      if (op === 0xbd) { // anewarray
        const count = pop(stack);
        const raw = ins.cpEntry?.name || 'java/lang/Object';
        const elemDesc = raw.startsWith('[') ? raw : `L${raw};`;
        const typeText = namer.nameInternal(raw);
        stack.push(mkExpr(`new ${typeText}[${count.text}]`, { prec: PREC.POSTFIX, type: `[${elemDesc}`, pcs: unionPcs(count, pc) }));
        continue;
      }
      if (op === 0xbe) { // arraylength
        const arr = pop(stack);
        stack.push(mkExpr(`${wrapPrec(arr, PREC.POSTFIX)}.length`, { prec: PREC.POSTFIX, type: 'I', pcs: unionPcs(arr, pc) }));
        continue;
      }
      if (op === 0xbf) { // athrow
        const ex = pop(stack);
        emitStmt(`throw ${ex.text};`, unionPcs(ex, pc));
        blk.branch = { kind: 'throw', pc };
        continue;
      }
      if (op === 0xc0) { // checkcast
        const raw = ins.cpEntry?.name || 'java/lang/Object';
        const desc = raw.startsWith('[') ? raw : `L${raw};`;
        const obj = pop(stack);
        stack.push(mkExpr(`(${namer.nameDescriptor(desc)}) ${wrapPrec(obj, PREC.CAST)}`, { prec: PREC.CAST, type: desc, pcs: unionPcs(obj, pc) }));
        continue;
      }
      if (op === 0xc1) { // instanceof
        const raw = ins.cpEntry?.name || 'java/lang/Object';
        const desc = raw.startsWith('[') ? raw : `L${raw};`;
        const obj = pop(stack);
        stack.push(mkExpr(`${wrapPrec(obj, PREC.REL)} instanceof ${namer.nameDescriptor(desc)}`, { prec: PREC.REL, type: 'Z', pcs: unionPcs(obj, pc) }));
        continue;
      }
      if (op === 0xc2) {
        const obj = pop(stack);
        emitStmt(`/* monitorenter(${obj.text}) */`, unionPcs(obj, pc));
        continue;
      }
      if (op === 0xc3) {
        const obj = pop(stack);
        emitStmt(`/* monitorexit(${obj.text}) */`, unionPcs(obj, pc));
        continue;
      }
      if (op === 0xc5) { // multianewarray
        const dims = [];
        for (let i = 0; i < ins.dims; i++) dims.unshift(pop(stack));
        const raw = ins.cpEntry?.name || '[[Ljava/lang/Object;';
        let base = raw;
        while (base.startsWith('[')) base = base.slice(1);
        const baseName = namer.nameDescriptor(base);
        stack.push(mkExpr(`new ${baseName}${dims.map((d) => `[${d.text}]`).join('')}`, { prec: PREC.POSTFIX, type: raw, pcs: unionPcs(...dims, pc) }));
        continue;
      }
    }

    // Propagate stack state to successors; introduce temp locals for non-empty stack merges (e.g. ternary)
    for (const succ of blk.succs) {
      if (!entryStacks.has(succ)) {
        if (stack.length > 0 && succ.preds.length > 1) {
          const temps = [];
          for (const item of stack) {
            const tmpName = scope._allocateName(`tmp${++stackMergeCounter}`);
            const tName = namer.nameDescriptor(item.type || 'Ljava/lang/Object;');
            stmts.push({ text: `${tName} ${tmpName} = ${item.text};`, pcs: unionPcs(item) });
            temps.push(mkExpr(tmpName, { prec: PREC.PRIMARY, type: item.type, pcs: [] }));
          }
          entryStacks.set(succ, temps);
          succ._mergeTemps = temps;
        } else {
          entryStacks.set(succ, stack.slice());
        }
      } else if (succ._mergeTemps && stack.length === succ._mergeTemps.length) {
        for (let i = 0; i < stack.length; i++) {
          stmts.push({ text: `${succ._mergeTemps[i].text} = ${stack[i].text};`, pcs: unionPcs(stack[i]) });
        }
      }
    }
  }
}

// ---- Structured Control Flow Emission ----

function findNaturalLoops(blocks, idom) {
  const loops = new Map(); // headerBlock -> { header, body: Set<Block>, tails: Block[] }
  for (const b of blocks) {
    for (const succ of b.succs) {
      if (dominates(idom, succ, b)) {
        let loop = loops.get(succ);
        if (!loop) {
          loop = { header: succ, body: new Set([succ]), tails: [] };
          loops.set(succ, loop);
        }
        loop.tails.push(b);
        const work = [b];
        while (work.length) {
          const cur = work.pop();
          if (loop.body.has(cur)) continue;
          loop.body.add(cur);
          for (const p of cur.preds) {
            if (!loop.body.has(p)) work.push(p);
          }
        }
      }
    }
  }
  return loops;
}

function structureMethod(cf, method, instructions, blocks, blockByPc, namer) {
  const rpo = computeRPO(blocks, blocks[0]);
  const idom = computeDominators(rpo);
  const { ipdom, EXIT } = computePostDominators(blocks);
  const loops = findNaturalLoops(blocks, idom);

  // Group exception table entries by [startPc, endPc)
  const tryGroups = [];
  const exByRange = new Map();
  for (const ex of method.code.exceptionTable || []) {
    // Skip synthetic monitor-exit catch-alls where handler == startPc
    if (ex.handlerPc >= ex.startPc && ex.handlerPc < ex.endPc) continue;
    const key = `${ex.startPc}:${ex.endPc}`;
    let grp = exByRange.get(key);
    if (!grp) {
      grp = { startPc: ex.startPc, endPc: ex.endPc, handlers: [] };
      exByRange.set(key, grp);
      tryGroups.push(grp);
    }
    if (!grp.handlers.some((h) => h.handlerPc === ex.handlerPc && h.catchType === ex.catchType)) {
      grp.handlers.push(ex);
    }
  }
  tryGroups.sort((a, b) => a.startPc - b.startPc || b.endPc - a.endPc);

  const outLines = [];
  const visited = new Set();
  const activeTries = new Set();
  const isVoid = parseMethodDescriptor(method.descriptor).ret === 'V';

  const emitLine = (indent, text, pcs = []) => {
    const arr = [...unionPcs(pcs)].sort((a, b) => a - b);
    outLines.push({ indent, text, pcs: arr, first: arr.length ? arr[0] : null });
  };

  function emitStmts(blk, indent) {
    for (let i = 0; i < blk.stmts.length; i++) {
      const s = blk.stmts[i];
      emitLine(indent, s.text, s.pcs);
    }
  }

  function emitRegion(blk, stopBlk, indent, loopCtx, depth) {
    if (!blk || blk === stopBlk || blk === EXIT) return;
    if (depth > DECOMPILER_LIMITS.maxRegionDepth) throw new Error('CFG nesting exceeded limit');

    let cur = blk;
    let guard = 0;
    while (cur && cur !== stopBlk && cur !== EXIT && guard++ < DECOMPILER_LIMITS.maxBlocks) {
      if (loopCtx && cur === loopCtx.header && visited.has(cur)) {
        emitLine(indent, 'continue;', []);
        return;
      }
      if (loopCtx && cur === loopCtx.exit) {
        emitLine(indent, 'break;', []);
        return;
      }
      if (visited.has(cur)) return;

      // Check if a try-catch block begins at cur.startPc
      const tryGrp = tryGroups.find((g) => g.startPc === cur.startPc && !activeTries.has(g));
      if (tryGrp) {
        activeTries.add(tryGrp);
        const endBlk = blockByPc.get(tryGrp.endPc) || stopBlk;
        // Find post-catch merge block if handlers jump to a common exit
        let afterTry = endBlk;
        const handlerBlocks = tryGrp.handlers.map((h) => blockByPc.get(h.handlerPc)).filter(Boolean);
        // Check if endBlk is itself a goto jumping past catch handlers
        const tryLastBlock = blocks.find((b) => b.endPc === tryGrp.endPc);
        if (tryLastBlock?.branch?.kind === 'goto' && tryLastBlock.branch.target) {
          afterTry = tryLastBlock.branch.target;
        }
        emitLine(indent, 'try {', []);
        emitRegion(cur, endBlk === afterTry ? afterTry : endBlk, indent + 1, loopCtx, depth + 1);
        for (const h of tryGrp.handlers) {
          const hBlk = blockByPc.get(h.handlerPc);
          if (!hBlk) continue;
          const catchType = h.catchType ? namer.nameInternal(h.catchType) : 'Throwable';
          const varName = hBlk.exHandler?.varName || 'ex';
          emitLine(indent, `} catch (${catchType} ${varName}) {`, [h.handlerPc]);
          const hStop = afterTry && afterTry !== hBlk ? afterTry : stopBlk;
          emitRegion(hBlk, hStop, indent + 1, loopCtx, depth + 1);
        }
        emitLine(indent, '}', []);
        cur = afterTry !== cur ? afterTry : null;
        continue;
      }

      // Check if cur is a natural loop header
      const loop = loops.get(cur);
      if (loop && (!loopCtx || loopCtx.header !== cur)) {
        // Find loop exit block (first successor of a loop block that lies outside loop.body)
        let exitBlk = null;
        for (const b of loop.body) {
          for (const s of b.succs) {
            if (!loop.body.has(s)) {
              exitBlk = s;
              break;
            }
          }
          if (exitBlk) break;
        }

        // Pattern 1: while (cond) { ... } where header branches directly to exitBlk
        if (cur.branch?.kind === 'cond' && (cur.branch.trueTarget === exitBlk || cur.branch.falseTarget === exitBlk)) {
          visited.add(cur);
          emitStmts(cur, indent);
          const bodyStart = cur.branch.trueTarget === exitBlk ? cur.branch.falseTarget : cur.branch.trueTarget;
          const cond = cur.branch.trueTarget === exitBlk ? negateCondition(cur.branch.cond) : cur.branch.cond;
          emitLine(indent, `while (${cond.text}) {`, unionPcs(cond, cur.branch.pc));
          emitRegion(bodyStart, cur, indent + 1, { header: cur, exit: exitBlk, body: loop.body }, depth + 1);
          emitLine(indent, '}', []);
          cur = exitBlk;
          continue;
        }

        // Pattern 2: do { ... } while (cond); when single tail branches back to header
        const singleTail = loop.tails.length === 1 ? loop.tails[0] : null;
        if (singleTail && singleTail.branch?.kind === 'cond' && (singleTail.branch.trueTarget === cur || singleTail.branch.falseTarget === cur)) {
          emitLine(indent, 'do {', []);
          emitRegion(cur, singleTail, indent + 1, { header: cur, exit: exitBlk, body: loop.body }, depth + 1);
          if (!visited.has(singleTail)) {
            visited.add(singleTail);
            emitStmts(singleTail, indent + 1);
          }
          const cond = singleTail.branch.trueTarget === cur ? singleTail.branch.cond : negateCondition(singleTail.branch.cond);
          emitLine(indent, `} while (${cond.text});`, unionPcs(cond, singleTail.branch.pc));
          cur = singleTail.branch.trueTarget === cur ? singleTail.branch.falseTarget : singleTail.branch.trueTarget;
          continue;
        }

        // Pattern 3: generic while (true)
        emitLine(indent, 'while (true) {', []);
        emitRegion(cur, exitBlk || stopBlk, indent + 1, { header: cur, exit: exitBlk, body: loop.body }, depth + 1);
        emitLine(indent, '}', []);
        cur = exitBlk;
        continue;
      }

      visited.add(cur);
      emitStmts(cur, indent);

      const br = cur.branch;
      if (!br) {
        cur = cur.fallthrough;
        continue;
      }
      if (br.kind === 'return' || br.kind === 'return-void' || br.kind === 'throw') {
        return;
      }
      if (br.kind === 'goto') {
        if (loopCtx && br.target === loopCtx.header) {
          emitLine(indent, 'continue;', [br.pc]);
          return;
        }
        if (loopCtx && br.target === loopCtx.exit) {
          emitLine(indent, 'break;', [br.pc]);
          return;
        }
        cur = br.target;
        continue;
      }
      if (br.kind === 'cond') {
        const merge = ipdom.get(cur);
        const mergeBlk = merge === EXIT ? stopBlk : merge;
        // javac typically compiles `if (cond) { then } else { else }` as: branch-if-false -> else; fallthrough -> then
        const thenBlk = br.falseTarget;
        const elseBlk = br.trueTarget;
        const cond = negateCondition(br.cond);

        const hasThen = thenBlk && thenBlk !== mergeBlk && thenBlk !== stopBlk && !visited.has(thenBlk);
        const hasElse = elseBlk && elseBlk !== mergeBlk && elseBlk !== stopBlk && !visited.has(elseBlk);

        if (hasThen && hasElse) {
          emitLine(indent, `if (${cond.text}) {`, unionPcs(cond, br.pc));
          emitRegion(thenBlk, mergeBlk, indent + 1, loopCtx, depth + 1);
          emitLine(indent, '} else {', []);
          emitRegion(elseBlk, mergeBlk, indent + 1, loopCtx, depth + 1);
          emitLine(indent, '}', []);
        } else if (hasThen) {
          emitLine(indent, `if (${cond.text}) {`, unionPcs(cond, br.pc));
          emitRegion(thenBlk, mergeBlk, indent + 1, loopCtx, depth + 1);
          emitLine(indent, '}', []);
        } else if (hasElse) {
          emitLine(indent, `if (${br.cond.text}) {`, unionPcs(br.cond, br.pc));
          emitRegion(elseBlk, mergeBlk, indent + 1, loopCtx, depth + 1);
          emitLine(indent, '}', []);
        } else {
          // Branch into loop continue/break
          if (loopCtx && elseBlk === loopCtx.exit) {
            emitLine(indent, `if (${br.cond.text}) { break; }`, unionPcs(br.cond, br.pc));
          } else if (loopCtx && elseBlk === loopCtx.header) {
            emitLine(indent, `if (${br.cond.text}) { continue; }`, unionPcs(br.cond, br.pc));
          }
        }
        cur = mergeBlk;
        continue;
      }
      if (br.kind === 'switch') {
        const merge = ipdom.get(cur);
        const mergeBlk = merge === EXIT ? stopBlk : merge;
        emitLine(indent, `switch (${br.expr.text}) {`, br.pcs);
        // Group case keys by target block
        const byTarget = new Map();
        for (const c of br.cases) {
          if (c.target === br.defaultTarget) continue;
          let list = byTarget.get(c.target);
          if (!list) byTarget.set(c.target, list = []);
          list.push(c.key);
        }
        for (const [targetBlk, keys] of byTarget) {
          for (const k of keys) emitLine(indent + 1, `case ${k}:`, []);
          emitRegion(targetBlk, mergeBlk, indent + 2, { header: null, exit: mergeBlk }, depth + 1);
          if (outLines.length && !/\b(return|throw|break)\b/.test(outLines[outLines.length - 1].text)) {
            emitLine(indent + 2, 'break;', []);
          }
        }
        if (br.defaultTarget && br.defaultTarget !== mergeBlk && !visited.has(br.defaultTarget)) {
          emitLine(indent + 1, 'default:', []);
          emitRegion(br.defaultTarget, mergeBlk, indent + 2, { header: null, exit: mergeBlk }, depth + 1);
        }
        emitLine(indent, '}', []);
        cur = mergeBlk;
        continue;
      }
      return;
    }
  }

  if (blocks.length) {
    emitRegion(blocks[0], null, 0, null, 0);
  }

  // Strip redundant trailing `return;` in void methods, moving its PC onto closing brace
  let endPcs = [];
  if (isVoid && outLines.length && outLines[outLines.length - 1].indent === 0 && outLines[outLines.length - 1].text === 'return;') {
    endPcs = outLines.pop().pcs;
  }
  return { lines: outLines, endPcs, ok: true, fallback: null, reason: null };
}

function gotoFallback(blocks, reason) {
  const lines = [{ indent: 0, text: `// Unstructured fallback (${reason})`, pcs: [], first: null }];
  for (const blk of blocks) {
    if (blk.preds.length > 0 || blk.exHandler) {
      lines.push({ indent: 0, text: `L_${blk.startPc}:`, pcs: [blk.startPc], first: blk.startPc });
    }
    for (const s of blk.stmts) {
      const pcs = [...unionPcs(s.pcs)].sort((a, b) => a - b);
      lines.push({ indent: 1, text: s.text, pcs, first: pcs.length ? pcs[0] : null });
    }
    const br = blk.branch;
    if (br?.kind === 'cond') {
      const pcs = [...unionPcs(br.cond, br.pc)].sort((a, b) => a - b);
      lines.push({ indent: 1, text: `if (${br.cond.text}) goto L_${br.trueTarget?.startPc ?? 0};`, pcs, first: pcs[0] ?? br.pc });
    } else if (br?.kind === 'goto') {
      lines.push({ indent: 1, text: `goto L_${br.target?.startPc ?? 0};`, pcs: [br.pc], first: br.pc });
    } else if (br?.kind === 'switch') {
      const pcs = [...unionPcs(br.pcs)].sort((a, b) => a - b);
      lines.push({ indent: 1, text: `switch (${br.expr.text}) { /* ${br.cases.length} cases, default -> L_${br.defaultTarget?.startPc ?? 0} */ }`, pcs, first: pcs[0] ?? br.pc });
    }
  }
  return { lines, endPcs: [], ok: false, fallback: 'goto', reason };
}

function decompileMethod(cf, method, namer) {
  const scope = new VarScope(cf, method, namer);
  if (!method.code) {
    return { params: scope.params, lines: [], endPcs: [], allPcs: [], ok: true, fallback: null, reason: null };
  }
  const instructions = decodeInstructions(method.code, cf.constantPool);
  const allPcs = instructions.map((i) => i.pc);
  if (instructions.length > DECOMPILER_LIMITS.maxInstructions) {
    const { blocks } = buildBasicBlocks(instructions, method.code.exceptionTable);
    return { params: scope.params, ...gotoFallback(blocks, `method too large (${instructions.length} instructions)`), allPcs };
  }
  const { blocks, blockByPc } = buildBasicBlocks(instructions, method.code.exceptionTable);
  if (blocks.length > DECOMPILER_LIMITS.maxBlocks) {
    return { params: scope.params, ...gotoFallback(blocks, `too many basic blocks (${blocks.length})`), allPcs };
  }
  decompileBlocks(cf, method, blocks, blockByPc, scope, namer);
  try {
    const structured = structureMethod(cf, method, instructions, blocks, blockByPc, namer);
    return { params: scope.params, ...structured, allPcs };
  } catch (err) {
    return { params: scope.params, ...gotoFallback(blocks, err?.message || 'irreducible control flow'), allPcs };
  }
}

// ---- Public API: createDecompileJob & decompileClass ----

export function createDecompileJob(cf, { modified = new Set() } = {}) {
  const namer = new TypeNamer(cf.thisClass);
  const ownerDesc = `L${cf.thisClass};`;
  const list = cf.methods || [];
  const outs = [];
  let at = 0;
  let totalMs = 0;

  const job = {
    get done() { return at >= list.length; },
    get progress() { return { done: at, total: list.length }; },
    step(budgetMs = DECOMPILER_LIMITS.sliceMs) {
      const start = now();
      while (at < list.length) {
        const m = list[at];
        const t0 = now();
        let out;
        try {
          out = decompileMethod(cf, m, namer);
        } catch (err) {
          out = {
            params: [],
            lines: [{ indent: 0, text: `// Decompiler error: ${err?.message || err}`, pcs: [], first: null }],
            endPcs: [],
            allPcs: [],
            ok: false,
            fallback: 'error',
            reason: err?.message || String(err),
          };
        }
        out.ms = now() - t0;
        outs.push(out);
        at++;
        if (now() - start >= budgetMs) break;
      }
      totalMs += now() - start;
      return at >= list.length;
    },
    result() {
      while (!job.done) job.step(1e9);

      const isInterface = (cf.accessFlags & ACC.INTERFACE) !== 0;
      const isAnnotation = (cf.accessFlags & ACC.ANNOTATION) !== 0;
      const isEnum = (cf.accessFlags & ACC.ENUM) !== 0;
      const isRecord = Boolean(cf.recordComponents?.length);
      const simple = namer.nameInternal(cf.thisClass).split('.').pop();

      // Claim class-level types first so imports are complete
      const classAnnotations = (cf.annotations || []).map((a) => formatJavaAnnotation(a, namer));
      const superText = (!isInterface && !isEnum && !isRecord && cf.superClass && cf.superClass !== 'java/lang/Object')
        ? namer.nameInternal(cf.superClass)
        : null;
      const interfaces = (cf.interfaces || [])
        .filter((i) => !(isAnnotation && i === 'java/lang/annotation/Annotation'))
        .map((i) => namer.nameInternal(i));

      const recordHeader = isRecord
        ? `(${cf.recordComponents.map((rc) => {
          const anns = (rc.annotations || []).map((a) => `${formatJavaAnnotation(a, namer)} `).join('');
          return `${anns}${namer.nameDescriptor(rc.descriptor)} ${rc.name}`;
        }).join(', ')})`
        : '';

      const recordFieldNames = new Set((cf.recordComponents || []).map((rc) => rc.name));

      const fieldBlocks = [];
      for (const f of cf.fields || []) {
        if (isRecord && !(f.accessFlags & ACC.STATIC) && recordFieldNames.has(f.name)) continue;
        const flines = [];
        for (const a of f.annotations || []) flines.push(formatJavaAnnotation(a, namer));
        const fl = formatFlags(f.accessFlags, false);
        const typeStr = namer.nameDescriptor(f.descriptor);
        const init = formatConstantValue(f.constantValue, f.descriptor);
        flines.push(`${fl ? fl + ' ' : ''}${typeStr} ${f.name}${init !== null ? ` = ${init}` : ''};`);
        fieldBlocks.push(flines);
      }

      const bodies = list.map((m, i) => {
        const out = outs[i];
        const key = `${ownerDesc}->${m.name}${m.descriptor}`;
        const mlines = [];
        const isClinit = m.name === '<clinit>';
        const isInit = m.name === '<init>';
        for (const a of m.annotations || []) mlines.push({ text: formatJavaAnnotation(a, namer) });

        const varargs = Boolean(m.accessFlags & ACC.VARARGS) && out.params.length > 0 && out.params[out.params.length - 1].type.startsWith('[');
        const paramsText = out.params.map((p, pi) => {
          const pAnns = (p.annotations || []).map((a) => `${formatJavaAnnotation(a, namer)} `).join('');
          const tName = (varargs && pi === out.params.length - 1)
            ? `${namer.nameDescriptor(p.type.slice(1))}...`
            : namer.nameDescriptor(p.type);
          return `${pAnns}${tName} ${p.name}`;
        }).join(', ');

        const rawFlags = formatFlags(m.accessFlags, true).split(' ').filter(Boolean);
        const flags = rawFlags.filter((fl) => !(isInterface && (fl === 'public' || fl === 'abstract')));
        const retType = parseMethodDescriptor(m.descriptor).ret;

        let decl;
        if (isClinit) {
          decl = 'static';
        } else if (isInit) {
          decl = [...flags.filter((f) => f !== 'static'), `${simple}(${paramsText})`].join(' ');
        } else {
          const defPrefix = (isInterface && m.code && !(m.accessFlags & ACC.STATIC) && !(m.accessFlags & ACC.PRIVATE)) ? ['default'] : [];
          decl = [...defPrefix, ...flags, namer.nameDescriptor(retType), `${m.name}(${paramsText})`].join(' ');
        }
        if (m.exceptions?.length) {
          decl += ` throws ${m.exceptions.map((e) => namer.nameInternal(e)).join(', ')}`;
        }
        const notes = [
          (m.accessFlags & ACC.SYNTHETIC) ? 'synthetic' : null,
          (m.accessFlags & ACC.BRIDGE) ? 'bridge' : null,
        ].filter(Boolean);
        const noteSuffix = notes.length ? ` /* ${notes.join(', ')} */` : '';

        if (modified.has(key)) {
          mlines.push({ text: '// Modified by user rule/override' });
        }

        if (!m.code) {
          mlines.push({ text: `${decl};${noteSuffix}` });
        } else {
          mlines.push({ text: `${decl} {${noteSuffix}` });
          for (const l of out.lines) {
            mlines.push({ text: `${'    '.repeat(l.indent + 1)}${l.text}`, pcs: l.pcs, first: l.first });
          }
          const endPcs = out.endPcs || [];
          mlines.push({ text: '}', pcs: endPcs, first: endPcs.length ? Math.min(...endPcs) : null });
        }
        return { key, method: m, mlines, out };
      });

      // Assemble full file lines and exact bidirectional pc <-> line maps
      const lines = [];
      const pcsOfLine = [];
      const lineOfPc = {};
      const methods = [];

      const put = (text, map = null) => {
        lines.push(text);
        pcsOfLine.push(map);
      };

      put('// Decompiled from JVM bytecode (src/jvm/decompiler.js) — readable Java; see Bytecode tab for exact instructions.');
      if (cf.sourceFile) put(`// Source file: ${cf.sourceFile}`);
      if (namer.pkg) {
        put(`package ${namer.pkg};`);
        put('');
      }
      const imports = [...namer.imports].sort();
      if (imports.length) {
        for (const imp of imports) put(`import ${imp};`);
        put('');
      }
      for (const a of classAnnotations) put(a);

      const kind = isAnnotation ? '@interface' : isInterface ? 'interface' : isEnum ? 'enum' : isRecord ? 'record' : 'class';
      const classFlagParts = formatFlags(cf.accessFlags, false).split(' ').filter(Boolean)
        .filter((f) => !(isInterface && f === 'abstract') && !((isEnum || isRecord) && f === 'final'));
      let header = [...classFlagParts, kind, `${simple}${recordHeader}`].join(' ');
      if (superText) header += ` extends ${superText}`;
      if (interfaces.length) header += ` ${isInterface ? 'extends' : 'implements'} ${interfaces.join(', ')}`;
      put(`${header} {`);

      for (const fb of fieldBlocks) {
        for (const l of fb) put(`    ${l}`);
      }

      for (const b of bodies) {
        if (lines[lines.length - 1] !== `${header} {`) put('');
        const startLine = lines.length;
        const map = (lineOfPc[b.key] = {});

        for (const l of b.mlines) {
          if (!l.pcs?.length) {
            put(`    ${l.text}`);
            continue;
          }
          const lineIdx = lines.length;
          const uniquePcs = [...new Set(l.pcs)].sort((x, y) => x - y);
          const firstPc = l.first ?? uniquePcs[0];
          put(`    ${l.text}`, [b.key, firstPc, ...uniquePcs]);
          for (const pc of uniquePcs) {
            if (map[pc] === undefined) map[pc] = lineIdx;
          }
        }

        // Fill any folded/orphan instruction PCs to the closest preceding emitted PC's line
        if (b.out.allPcs?.length) {
          const emittedPcs = Object.keys(map).map(Number).sort((a, c) => a - c);
          if (emittedPcs.length) {
            for (const pc of b.out.allPcs) {
              if (map[pc] !== undefined) continue;
              let best = emittedPcs[0];
              for (const ep of emittedPcs) {
                if (ep <= pc) best = ep;
                else break;
              }
              map[pc] = map[best];
            }
          } else if (lines.length > startLine) {
            for (const pc of b.out.allPcs) map[pc] = startLine;
          }
        }

        const pcToLine = Object.entries(map)
          .map(([pcStr, line]) => [Number(pcStr), line])
          .sort((a, c) => a[0] - c[0]);

        methods.push({
          key: b.key,
          name: b.method.name,
          descriptor: b.method.descriptor,
          signature: b.method.descriptor,
          startLine,
          endLine: lines.length - 1,
          hasCode: Boolean(b.method.code),
          ok: b.out.ok,
          fallback: b.out.fallback,
          reason: b.out.reason,
          pcToLine,
          ms: Math.round((b.out.ms || 0) * 10) / 10,
        });
      }

      put('}');

      const methodOfLine = new Int32Array(lines.length).fill(-1);
      methods.forEach((m, i) => {
        for (let l = m.startLine; l <= m.endLine; l++) methodOfLine[l] = i;
      });

      const failed = methods.filter((m) => m.fallback);
      return {
        text: lines.join('\n'),
        lines,
        lineCount: lines.length,
        pcsOfLine,
        lineOfPc,
        methodOfLine,
        methods,
        typeRefs: namer.typeRefs(),
        stats: {
          methods: methods.length,
          structured: methods.length - failed.length,
          goto: failed.filter((m) => m.fallback === 'goto').length,
          ms: Math.round(totalMs * 10) / 10,
        },
      };
    },
  };

  return job;
}

export function decompileClass(cf, options = {}) {
  return createDecompileJob(cf, options).result();
}
