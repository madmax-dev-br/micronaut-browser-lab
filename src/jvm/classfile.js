// Full Java 8-21 (v45-v65) .class file binary parser, instruction decoder, debug tables,
// and structured bytecode disassembler with bidirectional line <-> pc maps.
// Pure ES module, zero dependencies, zero process.*.

import { formatMethodSignature, formatType } from './descriptors.js';

export const ACC = {
  PUBLIC: 0x0001,
  PRIVATE: 0x0002,
  PROTECTED: 0x0004,
  STATIC: 0x0008,
  FINAL: 0x0010,
  SUPER: 0x0020,
  SYNCHRONIZED: 0x0020,
  BRIDGE: 0x0040,
  VOLATILE: 0x0040,
  TRANSIENT: 0x0080,
  VARARGS: 0x0080,
  NATIVE: 0x0100,
  INTERFACE: 0x0200,
  ABSTRACT: 0x0400,
  STRICT: 0x0800,
  SYNTHETIC: 0x1000,
  ANNOTATION: 0x2000,
  ENUM: 0x4000,
  RECORD: 0x10000, // synthetic marker for classes with Record attribute
};

export const CP = {
  UTF8: 1,
  INTEGER: 3,
  FLOAT: 4,
  LONG: 5,
  DOUBLE: 6,
  CLASS: 7,
  STRING: 8,
  FIELDREF: 9,
  METHODREF: 10,
  INTERFACE_METHODREF: 11,
  NAME_AND_TYPE: 12,
  METHOD_HANDLE: 15,
  METHOD_TYPE: 16,
  DYNAMIC: 17,
  INVOKE_DYNAMIC: 18,
  MODULE: 19,
  PACKAGE: 20,
};

export const ATYPE_NAMES = {
  4: 'boolean',
  5: 'char',
  6: 'float',
  7: 'double',
  8: 'byte',
  9: 'short',
  10: 'int',
  11: 'long',
};

function decodeModifiedUtf8(bytes, off, len) {
  let out = '';
  const end = off + len;
  let i = off;
  while (i < end) {
    const a = bytes[i++];
    if (a < 0x80) {
      out += String.fromCharCode(a);
    } else if ((a & 0xe0) === 0xc0) {
      const b = bytes[i++];
      out += String.fromCharCode(((a & 0x1f) << 6) | (b & 0x3f));
    } else if ((a & 0xf0) === 0xe0) {
      const b = bytes[i++];
      const c = bytes[i++];
      out += String.fromCharCode(((a & 0x0f) << 12) | ((b & 0x3f) << 6) | (c & 0x3f));
    } else {
      out += String.fromCharCode(a);
    }
  }
  return out;
}

class Reader {
  constructor(bytes, off = 0) {
    this.b = bytes;
    this.v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.o = off;
  }
  u1() { return this.b[this.o++]; }
  u2() { const x = this.v.getUint16(this.o); this.o += 2; return x; }
  s2() { const x = this.v.getInt16(this.o); this.o += 2; return x; }
  u4() { const x = this.v.getUint32(this.o); this.o += 4; return x; }
  s4() { const x = this.v.getInt32(this.o); this.o += 4; return x; }
  f4() { const x = this.v.getFloat32(this.o); this.o += 4; return x; }
  f8() { const x = this.v.getFloat64(this.o); this.o += 8; return x; }
  i8() { const x = this.v.getBigInt64(this.o); this.o += 8; return x; }
  slice(n) { const s = this.b.subarray(this.o, this.o + n); this.o += n; return s; }
  skip(n) { this.o += n; }
}

function cpUtf8(cp, idx) {
  if (!idx) return null;
  const e = cp[idx];
  return e && e.tag === CP.UTF8 ? e.value : null;
}

function cpClassName(cp, idx) {
  if (!idx) return null;
  const e = cp[idx];
  if (!e || e.tag !== CP.CLASS) return null;
  return cpUtf8(cp, e.nameIndex);
}

function parseElementValue(r, cp) {
  const tag = String.fromCharCode(r.u1());
  switch (tag) {
    case 'B': case 'C': case 'I': case 'S': case 'Z': {
      const val = cp[r.u2()]?.value ?? 0;
      if (tag === 'Z') return val !== 0;
      if (tag === 'C') return String.fromCharCode(val);
      return val;
    }
    case 'D': case 'F': case 'J': case 's':
      return cp[r.u2()]?.value;
    case 'e': {
      const type = cpUtf8(cp, r.u2());
      const name = cpUtf8(cp, r.u2());
      return { enumType: type, name };
    }
    case 'c': {
      return { classDescriptor: cpUtf8(cp, r.u2()) };
    }
    case '@':
      return parseAnnotation(r, cp);
    case '[': {
      const n = r.u2();
      const arr = [];
      for (let i = 0; i < n; i++) arr.push(parseElementValue(r, cp));
      return arr;
    }
    default:
      throw new Error(`Unknown annotation element_value tag '${tag}'`);
  }
}

function parseAnnotation(r, cp) {
  const typeDesc = cpUtf8(cp, r.u2());
  const numPairs = r.u2();
  const values = Object.create(null);
  for (let i = 0; i < numPairs; i++) {
    const key = cpUtf8(cp, r.u2());
    values[key] = parseElementValue(r, cp);
  }
  const type = typeDesc && typeDesc.startsWith('L') && typeDesc.endsWith(';')
    ? typeDesc.slice(1, -1)
    : typeDesc;
  return { type, descriptor: typeDesc, values };
}

function parseAnnotations(r, cp) {
  const count = r.u2();
  const list = [];
  for (let i = 0; i < count; i++) list.push(parseAnnotation(r, cp));
  return list;
}

function parseAttributes(r, cp) {
  const count = r.u2();
  const attrs = Object.create(null);
  for (let i = 0; i < count; i++) {
    const name = cpUtf8(cp, r.u2());
    const length = r.u4();
    const start = r.o;
    const end = start + length;
    switch (name) {
      case 'Code': {
        const maxStack = r.u2();
        const maxLocals = r.u2();
        const codeLen = r.u4();
        const code = r.slice(codeLen);
        const exCount = r.u2();
        const exceptionTable = [];
        for (let e = 0; e < exCount; e++) {
          const startPc = r.u2();
          const endPc = r.u2();
          const handlerPc = r.u2();
          const catchTypeIdx = r.u2();
          exceptionTable.push({
            startPc,
            endPc,
            handlerPc,
            catchType: catchTypeIdx === 0 ? null : cpClassName(cp, catchTypeIdx),
          });
        }
        const subAttrs = parseAttributes(r, cp);
        attrs.Code = {
          maxStack,
          maxLocals,
          code,
          exceptionTable,
          lineNumberTable: subAttrs.LineNumberTable || [],
          localVariableTable: subAttrs.LocalVariableTable || [],
          localVariableTypeTable: subAttrs.LocalVariableTypeTable || [],
        };
        break;
      }
      case 'LineNumberTable': {
        const n = r.u2();
        const table = attrs.LineNumberTable || [];
        for (let j = 0; j < n; j++) table.push({ startPc: r.u2(), line: r.u2() });
        attrs.LineNumberTable = table;
        break;
      }
      case 'LocalVariableTable': {
        const n = r.u2();
        const table = attrs.LocalVariableTable || [];
        for (let j = 0; j < n; j++) {
          table.push({
            startPc: r.u2(),
            length: r.u2(),
            name: cpUtf8(cp, r.u2()),
            descriptor: cpUtf8(cp, r.u2()),
            index: r.u2(),
          });
        }
        attrs.LocalVariableTable = table;
        break;
      }
      case 'LocalVariableTypeTable': {
        const n = r.u2();
        const table = attrs.LocalVariableTypeTable || [];
        for (let j = 0; j < n; j++) {
          table.push({
            startPc: r.u2(),
            length: r.u2(),
            name: cpUtf8(cp, r.u2()),
            signature: cpUtf8(cp, r.u2()),
            index: r.u2(),
          });
        }
        attrs.LocalVariableTypeTable = table;
        break;
      }
      case 'Exceptions': {
        const n = r.u2();
        const list = [];
        for (let j = 0; j < n; j++) {
          const cn = cpClassName(cp, r.u2());
          if (cn) list.push(cn);
        }
        attrs.Exceptions = list;
        break;
      }
      case 'ConstantValue':
        attrs.ConstantValue = cp[r.u2()];
        break;
      case 'Signature':
        attrs.Signature = cpUtf8(cp, r.u2());
        break;
      case 'SourceFile':
        attrs.SourceFile = cpUtf8(cp, r.u2());
        break;
      case 'RuntimeVisibleAnnotations':
        attrs.RuntimeVisibleAnnotations = parseAnnotations(r, cp);
        break;
      case 'RuntimeInvisibleAnnotations':
        attrs.RuntimeInvisibleAnnotations = parseAnnotations(r, cp);
        break;
      case 'RuntimeVisibleParameterAnnotations': {
        const np = r.u1();
        const params = [];
        for (let p = 0; p < np; p++) params.push(parseAnnotations(r, cp));
        attrs.RuntimeVisibleParameterAnnotations = params;
        break;
      }
      case 'RuntimeInvisibleParameterAnnotations': {
        const np = r.u1();
        const params = [];
        for (let p = 0; p < np; p++) params.push(parseAnnotations(r, cp));
        attrs.RuntimeInvisibleParameterAnnotations = params;
        break;
      }
      case 'AnnotationDefault':
        attrs.AnnotationDefault = parseElementValue(r, cp);
        break;
      case 'MethodParameters': {
        const np = r.u1();
        const params = [];
        for (let p = 0; p < np; p++) {
          const pNameIdx = r.u2();
          const pFlags = r.u2();
          params.push({ name: pNameIdx ? cpUtf8(cp, pNameIdx) : null, accessFlags: pFlags });
        }
        attrs.MethodParameters = params;
        break;
      }
      case 'BootstrapMethods': {
        const n = r.u2();
        const methods = [];
        for (let j = 0; j < n; j++) {
          const refIdx = r.u2();
          const argCount = r.u2();
          const args = [];
          for (let a = 0; a < argCount; a++) args.push(r.u2());
          methods.push({ methodRefIndex: refIdx, args });
        }
        attrs.BootstrapMethods = methods;
        break;
      }
      case 'Record': {
        const n = r.u2();
        const components = [];
        for (let j = 0; j < n; j++) {
          const cName = cpUtf8(cp, r.u2());
          const cDesc = cpUtf8(cp, r.u2());
          const cAttrs = parseAttributes(r, cp);
          components.push({
            name: cName,
            descriptor: cDesc,
            signature: cAttrs.Signature || null,
            annotations: [
              ...(cAttrs.RuntimeVisibleAnnotations || []),
              ...(cAttrs.RuntimeInvisibleAnnotations || []),
            ],
          });
        }
        attrs.Record = components;
        break;
      }
      case 'InnerClasses': {
        const n = r.u2();
        const list = [];
        for (let j = 0; j < n; j++) {
          const inner = cpClassName(cp, r.u2());
          const outer = cpClassName(cp, r.u2());
          const innerName = cpUtf8(cp, r.u2());
          const flags = r.u2();
          list.push({ inner, outer, innerName, accessFlags: flags });
        }
        attrs.InnerClasses = list;
        break;
      }
      default:
        r.o = end;
        break;
    }
    r.o = end;
  }
  return attrs;
}

export function parseClassFile(bytes) {
  const r = new Reader(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  const magic = r.u4();
  if (magic !== 0xcafebabe) {
    throw new Error(`Invalid class file magic: 0x${magic.toString(16)}`);
  }
  const minorVersion = r.u2();
  const majorVersion = r.u2();
  const cpCount = r.u2();
  const cp = new Array(cpCount);

  for (let i = 1; i < cpCount; i++) {
    const tag = r.u1();
    switch (tag) {
      case CP.UTF8: {
        const len = r.u2();
        const val = decodeModifiedUtf8(r.b, r.o, len);
        r.skip(len);
        cp[i] = { tag, value: val };
        break;
      }
      case CP.INTEGER:
        cp[i] = { tag, value: r.s4() };
        break;
      case CP.FLOAT:
        cp[i] = { tag, value: Math.fround(r.f4()) };
        break;
      case CP.LONG:
        cp[i] = { tag, value: r.i8() };
        i++; // Long takes 2 slots
        break;
      case CP.DOUBLE:
        cp[i] = { tag, value: r.f8() };
        i++; // Double takes 2 slots
        break;
      case CP.CLASS:
        cp[i] = { tag, nameIndex: r.u2() };
        break;
      case CP.STRING:
        cp[i] = { tag, stringIndex: r.u2() };
        break;
      case CP.FIELDREF:
      case CP.METHODREF:
      case CP.INTERFACE_METHODREF:
        cp[i] = { tag, classIndex: r.u2(), nameAndTypeIndex: r.u2() };
        break;
      case CP.NAME_AND_TYPE:
        cp[i] = { tag, nameIndex: r.u2(), descriptorIndex: r.u2() };
        break;
      case CP.METHOD_HANDLE:
        cp[i] = { tag, refKind: r.u1(), refIndex: r.u2() };
        break;
      case CP.METHOD_TYPE:
        cp[i] = { tag, descriptorIndex: r.u2() };
        break;
      case CP.DYNAMIC:
      case CP.INVOKE_DYNAMIC:
        cp[i] = { tag, bootstrapMethodAttrIndex: r.u2(), nameAndTypeIndex: r.u2() };
        break;
      case CP.MODULE:
      case CP.PACKAGE:
        cp[i] = { tag, nameIndex: r.u2() };
        break;
      default:
        throw new Error(`Unsupported constant pool tag ${tag} at index ${i}`);
    }
  }

  // Pre-resolve common constant pool references for fast execution
  for (let i = 1; i < cpCount; i++) {
    const e = cp[i];
    if (!e) continue;
    if (e.tag === CP.CLASS) {
      e.name = cpUtf8(cp, e.nameIndex);
    } else if (e.tag === CP.STRING) {
      e.value = cpUtf8(cp, e.stringIndex);
    } else if (e.tag === CP.NAME_AND_TYPE) {
      e.name = cpUtf8(cp, e.nameIndex);
      e.descriptor = cpUtf8(cp, e.descriptorIndex);
    } else if (e.tag === CP.METHOD_TYPE) {
      e.descriptor = cpUtf8(cp, e.descriptorIndex);
    }
  }
  for (let i = 1; i < cpCount; i++) {
    const e = cp[i];
    if (!e) continue;
    if (e.tag === CP.FIELDREF || e.tag === CP.METHODREF || e.tag === CP.INTERFACE_METHODREF) {
      e.className = cp[e.classIndex]?.name;
      const nat = cp[e.nameAndTypeIndex];
      e.name = nat?.name;
      e.descriptor = nat?.descriptor;
    } else if (e.tag === CP.INVOKE_DYNAMIC || e.tag === CP.DYNAMIC) {
      const nat = cp[e.nameAndTypeIndex];
      e.name = nat?.name;
      e.descriptor = nat?.descriptor;
    } else if (e.tag === CP.METHOD_HANDLE) {
      e.target = cp[e.refIndex];
    }
  }

  const accessFlags = r.u2();
  const thisClass = cpClassName(cp, r.u2());
  const superClass = cpClassName(cp, r.u2());
  const ifaceCount = r.u2();
  const interfaces = [];
  for (let i = 0; i < ifaceCount; i++) interfaces.push(cpClassName(cp, r.u2()));

  const fieldCount = r.u2();
  const fields = [];
  for (let i = 0; i < fieldCount; i++) {
    const flags = r.u2();
    const name = cpUtf8(cp, r.u2());
    const descriptor = cpUtf8(cp, r.u2());
    const attrs = parseAttributes(r, cp);
    fields.push({
      accessFlags: flags,
      name,
      descriptor,
      signature: attrs.Signature || null,
      constantValue: attrs.ConstantValue ? attrs.ConstantValue.value : undefined,
      annotations: [
        ...(attrs.RuntimeVisibleAnnotations || []),
        ...(attrs.RuntimeInvisibleAnnotations || []),
      ],
    });
  }

  const methodCount = r.u2();
  const methods = [];
  for (let i = 0; i < methodCount; i++) {
    const flags = r.u2();
    const name = cpUtf8(cp, r.u2());
    const descriptor = cpUtf8(cp, r.u2());
    const attrs = parseAttributes(r, cp);
    methods.push({
      accessFlags: flags,
      name,
      descriptor,
      key: `${name}${descriptor}`,
      signature: attrs.Signature || null,
      code: attrs.Code || null,
      exceptions: attrs.Exceptions || [],
      parameters: attrs.MethodParameters || [],
      annotations: [
        ...(attrs.RuntimeVisibleAnnotations || []),
        ...(attrs.RuntimeInvisibleAnnotations || []),
      ],
      parameterAnnotations: attrs.RuntimeVisibleParameterAnnotations || attrs.RuntimeInvisibleParameterAnnotations || [],
      annotationDefault: attrs.AnnotationDefault,
    });
  }

  const classAttrs = parseAttributes(r, cp);

  return {
    majorVersion,
    minorVersion,
    javaRelease: majorVersion >= 45 ? majorVersion - 44 : 1,
    accessFlags: classAttrs.Record ? (accessFlags | ACC.RECORD) : accessFlags,
    thisClass,
    superClass,
    interfaces,
    constantPool: cp,
    fields,
    methods,
    sourceFile: classAttrs.SourceFile || null,
    signature: classAttrs.Signature || null,
    bootstrapMethods: classAttrs.BootstrapMethods || [],
    recordComponents: classAttrs.Record || null,
    innerClasses: classAttrs.InnerClasses || [],
    annotations: [
      ...(classAttrs.RuntimeVisibleAnnotations || []),
      ...(classAttrs.RuntimeInvisibleAnnotations || []),
    ],
  };
}

// ---- Debug table helpers (LineNumberTable & LocalVariableTable) ----

/** Returns the 1-based source line number covering `pc`, or null if no LineNumberTable covers it. */
export function lineAtPc(lineNumberTable, pc) {
  if (!lineNumberTable || !lineNumberTable.length) return null;
  let line = null;
  let bestStart = -1;
  for (let i = 0; i < lineNumberTable.length; i++) {
    const entry = lineNumberTable[i];
    if (entry.startPc <= pc && entry.startPc >= bestStart) {
      bestStart = entry.startPc;
      line = entry.line;
    }
  }
  return line;
}

/** Returns all start PCs for `line` in `lineNumberTable`. */
export function pcsForLine(lineNumberTable, line) {
  if (!lineNumberTable || !lineNumberTable.length) return [];
  const out = [];
  for (let i = 0; i < lineNumberTable.length; i++) {
    if (lineNumberTable[i].line === line) out.push(lineNumberTable[i].startPc);
  }
  return out;
}

/** True when `pc` is an explicit entry start in `lineNumberTable`. */
export function isLineStartPc(lineNumberTable, pc) {
  if (!lineNumberTable || !lineNumberTable.length) return false;
  for (let i = 0; i < lineNumberTable.length; i++) {
    if (lineNumberTable[i].startPc === pc) return true;
  }
  return false;
}

/** Returns all LocalVariableTable entries live at `pc` (with optional generic signature from LocalVariableTypeTable). */
export function localsAtPc(codeObj, pc) {
  const lvt = codeObj?.localVariableTable;
  if (!lvt || !lvt.length) return [];
  const lvtt = codeObj?.localVariableTypeTable || [];
  const out = [];
  for (let i = 0; i < lvt.length; i++) {
    const e = lvt[i];
    if (pc >= e.startPc && pc <= e.startPc + e.length) {
      const generic = lvtt.find(
        (t) => t.index === e.index && t.name === e.name && t.startPc === e.startPc && t.length === e.length
      );
      out.push({
        index: e.index,
        name: e.name,
        descriptor: e.descriptor,
        signature: generic ? generic.signature : null,
        startPc: e.startPc,
        length: e.length,
      });
    }
  }
  return out;
}

// ---- Bytecode Instruction Decoder & Disassembler ----

export const OPCODE_NAMES = [
  'nop','aconst_null','iconst_m1','iconst_0','iconst_1','iconst_2','iconst_3','iconst_4','iconst_5',
  'lconst_0','lconst_1','fconst_0','fconst_1','fconst_2','dconst_0','dconst_1',
  'bipush','sipush','ldc','ldc_w','ldc2_w',
  'iload','lload','fload','dload','aload',
  'iload_0','iload_1','iload_2','iload_3','lload_0','lload_1','lload_2','lload_3',
  'fload_0','fload_1','fload_2','fload_3','dload_0','dload_1','dload_2','dload_3',
  'aload_0','aload_1','aload_2','aload_3',
  'iaload','laload','faload','daload','aaload','baload','caload','saload',
  'istore','lstore','fstore','dstore','astore',
  'istore_0','istore_1','istore_2','istore_3','lstore_0','lstore_1','lstore_2','lstore_3',
  'fstore_0','fstore_1','fstore_2','fstore_3','dstore_0','dstore_1','dstore_2','dstore_3',
  'astore_0','astore_1','astore_2','astore_3',
  'iastore','lastore','fastore','dastore','aastore','bastore','castore','sastore',
  'pop','pop2','dup','dup_x1','dup_x2','dup2','dup2_x1','dup2_x2','swap',
  'iadd','ladd','fadd','dadd','isub','lsub','fsub','dsub','imul','lmul','fmul','dmul',
  'idiv','ldiv','fdiv','ddiv','irem','lrem','frem','drem','ineg','lneg','fneg','dneg',
  'ishl','lshl','ishr','lshr','iushr','lushr','iand','land','ior','lor','ixor','lxor','iinc',
  'i2l','i2f','i2d','l2i','l2f','l2d','f2i','f2l','f2d','d2i','d2l','d2f','i2b','i2c','i2s',
  'lcmp','fcmpl','fcmpg','dcmpl','dcmpg',
  'ifeq','ifne','iflt','ifge','ifgt','ifle',
  'if_icmpeq','if_icmpne','if_icmplt','if_icmpge','if_icmpgt','if_icmple','if_acmpeq','if_acmpne',
  'goto','jsr','ret','tableswitch','lookupswitch','ireturn','lreturn','freturn','dreturn','areturn','return',
  'getstatic','putstatic','getfield','putfield','invokevirtual','invokespecial','invokestatic','invokeinterface','invokedynamic',
  'new','newarray','anewarray','arraylength','athrow','checkcast','instanceof','monitorenter','monitorexit',
  'wide','multianewarray','ifnull','ifnonnull','goto_w','jsr_w',
];

export function formatCpEntry(cp, idx) {
  const e = cp[idx];
  if (!e) return `#${idx}`;
  switch (e.tag) {
    case CP.CLASS: return e.name;
    case CP.STRING: return JSON.stringify(e.value);
    case CP.INTEGER:
    case CP.FLOAT:
    case CP.DOUBLE: return String(e.value);
    case CP.LONG: return `${e.value}L`;
    case CP.FIELDREF:
    case CP.METHODREF:
    case CP.INTERFACE_METHODREF:
      return `${e.className}.${e.name}:${e.descriptor}`;
    case CP.INVOKE_DYNAMIC:
      return `bsm#${e.bootstrapMethodAttrIndex} ${e.name}:${e.descriptor}`;
    default:
      return `#${idx}`;
  }
}

/**
 * Decodes all JVM bytecode instructions of a method's Code attribute into structured records.
 * Used by disassembleClassStructured, JavaDebugger, and the Java bytecode decompiler.
 */
export function decodeInstructions(codeObj, cp) {
  if (!codeObj || !codeObj.code) return [];
  const c = codeObj.code;
  const v = new DataView(c.buffer, c.byteOffset, c.byteLength);
  const out = [];
  let pc = 0;

  while (pc < c.length) {
    const start = pc;
    const op = c[pc++];
    const name = OPCODE_NAMES[op] || `op_0x${op.toString(16)}`;
    const ins = { pc: start, op, name };
    let arg = '';

    if (op === 16) { // bipush
      ins.value = v.getInt8(pc);
      pc += 1;
      arg = String(ins.value);
    } else if ((op >= 21 && op <= 25) || (op >= 54 && op <= 58) || op === 169) {
      ins.localIndex = c[pc++];
      arg = String(ins.localIndex);
    } else if (op === 188) { // newarray
      ins.atype = c[pc++];
      arg = ATYPE_NAMES[ins.atype] || String(ins.atype);
    } else if (op === 18) { // ldc
      ins.cpIndex = c[pc++];
      ins.cpEntry = cp[ins.cpIndex] || null;
      arg = `#${ins.cpIndex} // ${formatCpEntry(cp, ins.cpIndex)}`;
    } else if (op === 17) { // sipush
      ins.value = v.getInt16(pc);
      pc += 2;
      arg = String(ins.value);
    } else if (op === 19 || op === 20 || (op >= 178 && op <= 184) || op === 187 || op === 189 || op === 192 || op === 193) {
      ins.cpIndex = v.getUint16(pc);
      ins.cpEntry = cp[ins.cpIndex] || null;
      pc += 2;
      arg = `#${ins.cpIndex} // ${formatCpEntry(cp, ins.cpIndex)}`;
    } else if ((op >= 153 && op <= 168) || op === 198 || op === 199) {
      const off = v.getInt16(pc);
      pc += 2;
      ins.target = start + off;
      arg = `${ins.target}`;
    } else if (op === 132) { // iinc
      ins.localIndex = c[pc];
      ins.delta = v.getInt8(pc + 1);
      pc += 2;
      arg = `${ins.localIndex}, ${ins.delta}`;
    } else if (op === 185) { // invokeinterface
      ins.cpIndex = v.getUint16(pc);
      ins.cpEntry = cp[ins.cpIndex] || null;
      ins.count = c[pc + 2];
      pc += 4;
      arg = `#${ins.cpIndex}, ${ins.count} // ${formatCpEntry(cp, ins.cpIndex)}`;
    } else if (op === 186) { // invokedynamic
      ins.cpIndex = v.getUint16(pc);
      ins.cpEntry = cp[ins.cpIndex] || null;
      pc += 4;
      arg = `#${ins.cpIndex} // ${formatCpEntry(cp, ins.cpIndex)}`;
    } else if (op === 197) { // multianewarray
      ins.cpIndex = v.getUint16(pc);
      ins.cpEntry = cp[ins.cpIndex] || null;
      ins.dims = c[pc + 2];
      pc += 3;
      arg = `#${ins.cpIndex}, ${ins.dims} // ${formatCpEntry(cp, ins.cpIndex)}`;
    } else if (op === 200 || op === 201) { // goto_w, jsr_w
      const off = v.getInt32(pc);
      pc += 4;
      ins.target = start + off;
      arg = `${ins.target}`;
    } else if (op === 170) { // tableswitch
      pc = (pc + 3) & ~3;
      const def = start + v.getInt32(pc); pc += 4;
      const low = v.getInt32(pc); pc += 4;
      const high = v.getInt32(pc); pc += 4;
      const count = high - low + 1;
      const cases = [];
      for (let i = 0; i < count; i++) {
        const off = v.getInt32(pc);
        pc += 4;
        cases.push({ key: low + i, target: start + off });
      }
      ins.defaultTarget = def;
      ins.low = low;
      ins.high = high;
      ins.cases = cases;
      arg = `${low}..${high} default:${def}`;
    } else if (op === 171) { // lookupswitch
      pc = (pc + 3) & ~3;
      const def = start + v.getInt32(pc); pc += 4;
      const npairs = v.getInt32(pc); pc += 4;
      const cases = [];
      for (let i = 0; i < npairs; i++) {
        const match = v.getInt32(pc);
        const off = v.getInt32(pc + 4);
        pc += 8;
        cases.push({ key: match, target: start + off });
      }
      ins.defaultTarget = def;
      ins.cases = cases;
      arg = `${npairs} pairs default:${def}`;
    } else if (op === 196) { // wide
      const wop = c[pc++];
      ins.wideOp = wop;
      ins.localIndex = v.getUint16(pc);
      pc += 2;
      if (wop === 132) {
        ins.delta = v.getInt16(pc);
        pc += 2;
        arg = `iinc ${ins.localIndex}, ${ins.delta}`;
      } else {
        arg = `${OPCODE_NAMES[wop] || wop} ${ins.localIndex}`;
      }
    }

    ins.endPc = pc;
    ins.length = pc - start;
    ins.argText = arg;
    ins.text = `${String(start).padStart(4, ' ')}: ${name}${arg ? ' ' + arg : ''}`;
    out.push(ins);
  }
  return out;
}

export function disassembleCode(codeObj, cp) {
  return decodeInstructions(codeObj, cp).map((ins) => ins.text);
}

export function formatFlags(flags, isMethod = false) {
  const out = [];
  if (flags & ACC.PUBLIC) out.push('public');
  if (flags & ACC.PROTECTED) out.push('protected');
  if (flags & ACC.PRIVATE) out.push('private');
  if (flags & ACC.STATIC) out.push('static');
  if (flags & ACC.FINAL) out.push('final');
  if (isMethod && (flags & ACC.SYNCHRONIZED)) out.push('synchronized');
  if (!isMethod && (flags & ACC.VOLATILE)) out.push('volatile');
  if (!isMethod && (flags & ACC.TRANSIENT)) out.push('transient');
  if (flags & ACC.ABSTRACT && !(flags & ACC.INTERFACE)) out.push('abstract');
  if (isMethod && (flags & ACC.NATIVE)) out.push('native');
  return out.join(' ');
}

export function formatAnnotation(ann) {
  const shortName = ann.type.split('/').pop();
  const entries = Object.entries(ann.values || {});
  if (!entries.length) return `@${shortName}`;
  const fmtVal = (v) => {
    if (Array.isArray(v)) return `{${v.map(fmtVal).join(', ')}}`;
    if (v && typeof v === 'object') {
      if (v.classDescriptor) return `${formatType(v.classDescriptor)}.class`;
      if (v.enumType) return `${formatType(v.enumType)}.${v.name}`;
      if (v.type) return formatAnnotation(v);
      return JSON.stringify(v);
    }
    return JSON.stringify(v);
  };
  return `@${shortName}(${entries.map(([k, v]) => `${k}=${fmtVal(v)}`).join(', ')})`;
}

/**
 * Disassembles a single method with line <-> pc mapping.
 */
export function disassembleMethodStructured(cf, m) {
  const ownerDesc = `L${cf.thisClass};`;
  const key = `${ownerDesc}->${m.name}${m.descriptor}`;
  const lines = [];
  const pcOfLine = [];
  const pcToLine = [];

  const push = (text, pc = -1) => {
    const idx = lines.length;
    lines.push(text);
    pcOfLine.push(pc);
    if (pc >= 0) pcToLine.push([pc, idx]);
  };

  for (const ann of m.annotations) push(`  ${formatAnnotation(ann)}`);
  const fl = formatFlags(m.accessFlags, true);
  const throwsText = m.exceptions?.length
    ? ` throws ${m.exceptions.map((e) => e.replace(/\//g, '.')).join(', ')}`
    : '';
  push(`  ${fl ? fl + ' ' : ''}${formatMethodSignature(m.name, m.descriptor)}${throwsText}`);

  if (m.code) {
    push(`    // max_stack=${m.code.maxStack}, max_locals=${m.code.maxLocals}`);
    const instructions = decodeInstructions(m.code, cf.constantPool);
    const lnt = m.code.lineNumberTable || [];
    const lineStarts = new Map();
    for (const e of lnt) lineStarts.set(e.startPc, e.line);

    for (const ins of instructions) {
      const srcLine = lineStarts.get(ins.pc);
      if (srcLine !== undefined) {
        push(`    // line ${srcLine}`);
      }
      push(`    ${ins.text}`, ins.pc);
      if (ins.cases && ins.cases.length) {
        for (const c of ins.cases) {
          push(`        case ${c.key}: goto ${c.target}`);
        }
        push(`        default: goto ${ins.defaultTarget}`);
      }
    }
    if (m.code.exceptionTable.length) {
      push('    Exception table:');
      for (const ex of m.code.exceptionTable) {
        push(`      [${ex.startPc}..${ex.endPc}) -> ${ex.handlerPc} catch ${ex.catchType || 'any'}`);
      }
    }
  }

  return {
    key,
    name: m.name,
    descriptor: m.descriptor,
    signature: m.descriptor,
    genericSignature: m.signature || null,
    flags: formatFlags(m.accessFlags, true),
    accessFlags: m.accessFlags,
    hasCode: Boolean(m.code),
    maxStack: m.code?.maxStack ?? 0,
    maxLocals: m.code?.maxLocals ?? 0,
    codeLength: m.code?.code?.length ?? 0,
    lines,
    pcOfLine,
    pcToLine,
    lineNumberTable: m.code?.lineNumberTable || [],
    localVariableTable: m.code?.localVariableTable || [],
    localVariableTypeTable: m.code?.localVariableTypeTable || [],
  };
}

/**
 * Full structured class disassembly with exact pcOfLine, methodOfLine, and methods[].pcToLine tables.
 * Lines are 0-based (matching apk-browser-lab's Code Service contract).
 */
export function disassembleClassStructured(cf) {
  const lines = [];
  const pcOfLineArr = [];
  const methodOfLineArr = [];
  const methods = [];

  const push = (text, pc = -1, mIdx = -1) => {
    lines.push(text);
    pcOfLineArr.push(pc);
    methodOfLineArr.push(mIdx);
  };

  push(`// Compiled from ${cf.sourceFile || '<unknown>'} (Java ${cf.javaRelease}, classfile v${cf.majorVersion}.${cf.minorVersion})`);
  for (const ann of cf.annotations) push(formatAnnotation(ann));
  const kind = (cf.accessFlags & ACC.ANNOTATION) ? '@interface'
    : (cf.accessFlags & ACC.INTERFACE) ? 'interface'
    : (cf.accessFlags & ACC.ENUM) ? 'enum'
    : cf.recordComponents ? 'record'
    : 'class';
  const hdr = [
    formatFlags(cf.accessFlags),
    kind,
    cf.thisClass.replace(/\//g, '.'),
    cf.superClass && cf.superClass !== 'java/lang/Object' ? `extends ${cf.superClass.replace(/\//g, '.')}` : '',
    cf.interfaces.length ? `implements ${cf.interfaces.map((i) => i.replace(/\//g, '.')).join(', ')}` : '',
  ].filter(Boolean).join(' ');
  push(`${hdr} {`);

  if (cf.fields.length) {
    push('');
    for (const f of cf.fields) {
      for (const ann of f.annotations) push(`  ${formatAnnotation(ann)}`);
      const fl = formatFlags(f.accessFlags);
      const initVal = f.constantValue !== undefined
        ? ` = ${typeof f.constantValue === 'string' ? JSON.stringify(f.constantValue) : typeof f.constantValue === 'bigint' ? `${f.constantValue}L` : String(f.constantValue)}`
        : '';
      push(`  ${fl ? fl + ' ' : ''}${formatType(f.descriptor)} ${f.name}${initVal};`);
    }
  }

  for (let mIdx = 0; mIdx < cf.methods.length; mIdx++) {
    const m = cf.methods[mIdx];
    push('');
    const startLine = lines.length;
    const dm = disassembleMethodStructured(cf, m);
    const pcToLine = [];
    for (let i = 0; i < dm.lines.length; i++) {
      const globalLine = lines.length;
      const pc = dm.pcOfLine[i];
      push(dm.lines[i], pc, mIdx);
      if (pc >= 0) pcToLine.push([pc, globalLine]);
    }
    const endLine = lines.length - 1;
    methods.push({
      key: dm.key,
      name: dm.name,
      descriptor: dm.descriptor,
      signature: dm.signature,
      genericSignature: dm.genericSignature,
      flags: dm.flags,
      accessFlags: dm.accessFlags,
      startLine,
      endLine,
      hasCode: dm.hasCode,
      maxStack: dm.maxStack,
      maxLocals: dm.maxLocals,
      codeLength: dm.codeLength,
      pcToLine,
      lineNumberTable: dm.lineNumberTable,
      localVariableTable: dm.localVariableTable,
      localVariableTypeTable: dm.localVariableTypeTable,
    });
  }

  push('}');

  return {
    text: lines.join('\n'),
    lineCount: lines.length,
    pcOfLine: Int32Array.from(pcOfLineArr),
    methodOfLine: Int32Array.from(methodOfLineArr),
    methods,
  };
}

/**
 * Legacy string disassembly helper (kept 100% compatible with existing callers/tests).
 */
export function disassembleClass(cf) {
  return disassembleClassStructured(cf).text;
}
