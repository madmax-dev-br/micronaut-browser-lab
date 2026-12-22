// JVM runtime value types, heap accounting, and control/diagnostic errors.

export class JavaThrown extends Error {
  constructor(javaObject, javaStack = []) {
    const detail = javaObject?.fields?.detailMessage?.nativeData
      || javaObject?.nativeData?.message
      || '';
    const cls = javaObject?.className || 'java/lang/Throwable';
    super(detail ? `${cls.replace(/\//g, '.')}: ${detail}` : cls.replace(/\//g, '.'));
    this.name = 'JavaThrown';
    this.javaObject = javaObject;
    this.javaStack = javaStack;
  }
}

export class UnsatisfiedApiError extends Error {
  constructor(kind, symbol, javaStack = []) {
    super(`Unimplemented ${kind} in Micronaut Browser Lab: ${symbol}`);
    this.name = 'UnsatisfiedApiError';
    this.kind = kind;
    this.symbol = symbol;
    this.javaStack = javaStack;
  }
}

export class ExecutionBudgetError extends Error {
  constructor(instructions, limit, javaStack = []) {
    super(`Instruction budget exceeded (${instructions.toLocaleString()} / ${limit.toLocaleString()} instructions)`);
    this.name = 'ExecutionBudgetError';
    this.instructions = instructions;
    this.limit = limit;
    this.javaStack = javaStack;
  }
}

export class ExecutionCancelledError extends Error {
  constructor() {
    super('Execution cancelled by user');
    this.name = 'ExecutionCancelledError';
  }
}

export function defaultFieldValue(descriptor) {
  switch (descriptor[0]) {
    case 'B': case 'C': case 'I': case 'S': case 'Z': return 0;
    case 'J': return 0n;
    case 'F': case 'D': return 0.0;
    default: return null;
  }
}

export function toInt32(n) {
  return n | 0;
}

export function toInt64(n) {
  return BigInt.asIntN(64, typeof n === 'bigint' ? n : BigInt(Math.trunc(n)));
}

export function toFloat32(n) {
  return Math.fround(n);
}

export function createTypedArrayForPrimitive(elemType, length) {
  switch (elemType) {
    case 'Z': return new Uint8Array(length);
    case 'B': return new Int8Array(length);
    case 'C': return new Uint16Array(length);
    case 'S': return new Int16Array(length);
    case 'I': return new Int32Array(length);
    case 'J': return new BigInt64Array(length);
    case 'F': return new Float32Array(length);
    case 'D': return new Float64Array(length);
    default: return new Array(length).fill(null);
  }
}

export const ATYPE_TO_DESC = {
  4: 'Z',
  5: 'C',
  6: 'F',
  7: 'D',
  8: 'B',
  9: 'S',
  10: 'I',
  11: 'J',
};

export function formatJavaStack(stack) {
  if (!stack || !stack.length) return '  (no Java frames)';
  return stack.map((f) => {
    const cls = (f.className || '?').replace(/\//g, '.');
    const loc = f.sourceFile
      ? (f.lineNumber > 0 ? `${f.sourceFile}:${f.lineNumber}` : f.sourceFile)
      : (f.native ? 'Native Method' : 'Unknown Source');
    return `  at ${cls}.${f.methodName}(${loc})`;
  }).join('\n');
}
