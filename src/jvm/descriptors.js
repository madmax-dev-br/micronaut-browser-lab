// JVM descriptor & generic signature parsing utilities.

const PRIMITIVE_NAMES = {
  B: 'byte',
  C: 'char',
  D: 'double',
  F: 'float',
  I: 'int',
  J: 'long',
  S: 'short',
  Z: 'boolean',
  V: 'void',
};

export function parseFieldDescriptor(desc, start = 0) {
  const ch = desc[start];
  if (PRIMITIVE_NAMES[ch]) {
    return { type: ch, next: start + 1 };
  }
  if (ch === 'L') {
    const semi = desc.indexOf(';', start + 1);
    if (semi < 0) throw new Error(`Invalid field descriptor: ${desc}`);
    return { type: desc.slice(start, semi + 1), next: semi + 1 };
  }
  if (ch === '[') {
    let i = start;
    while (desc[i] === '[') i++;
    const elem = parseFieldDescriptor(desc, i);
    return { type: desc.slice(start, elem.next), next: elem.next };
  }
  throw new Error(`Invalid JVM descriptor '${desc}' at ${start}`);
}

const methodDescCache = new Map();

export function parseMethodDescriptor(desc) {
  const cached = methodDescCache.get(desc);
  if (cached) return cached;
  if (!desc || desc[0] !== '(') throw new Error(`Invalid method descriptor: ${desc}`);
  const params = [];
  let i = 1;
  while (i < desc.length && desc[i] !== ')') {
    const parsed = parseFieldDescriptor(desc, i);
    params.push(parsed.type);
    i = parsed.next;
  }
  if (desc[i] !== ')') throw new Error(`Unterminated method descriptor: ${desc}`);
  const ret = parseFieldDescriptor(desc, i + 1).type;
  const result = { params, ret };
  methodDescCache.set(desc, result);
  return result;
}

export function isCategory2(typeDesc) {
  return typeDesc === 'J' || typeDesc === 'D';
}

export function descriptorToInternalName(desc) {
  if (desc.startsWith('L') && desc.endsWith(';')) return desc.slice(1, -1);
  return desc;
}

export function internalToBinaryName(internalName) {
  return internalName.replace(/\//g, '.');
}

export function binaryToInternalName(binaryName) {
  return binaryName.replace(/\./g, '/');
}

export function formatType(desc) {
  if (!desc) return '?';
  if (PRIMITIVE_NAMES[desc]) return PRIMITIVE_NAMES[desc];
  if (desc.startsWith('[')) return `${formatType(desc.slice(1))}[]`;
  if (desc.startsWith('L') && desc.endsWith(';')) {
    return desc.slice(1, -1).replace(/\//g, '.');
  }
  return desc.replace(/\//g, '.');
}

export function formatMethodSignature(name, desc) {
  const { params, ret } = parseMethodDescriptor(desc);
  return `${formatType(ret)} ${name}(${params.map(formatType).join(', ')})`;
}

// Parse generic type arguments for method parameters and fields (e.g., "(Ljava/util/Optional<Ljava/lang/Boolean;>;)V")
export function parseGenericType(sig, pos = 0) {
  if (pos >= sig.length) return { raw: '', args: [], next: pos };
  const ch = sig[pos];
  if (PRIMITIVE_NAMES[ch]) return { raw: ch, args: [], next: pos + 1 };
  if (ch === '[') {
    const inner = parseGenericType(sig, pos + 1);
    return { raw: '[' + inner.raw, element: inner, args: [], next: inner.next };
  }
  if (ch === 'T') {
    const semi = sig.indexOf(';', pos + 1);
    return { raw: 'Ljava/lang/Object;', typeVar: sig.slice(pos + 1, semi), args: [], next: semi + 1 };
  }
  if (ch === '*') return { raw: 'Ljava/lang/Object;', wildcard: '*', args: [], next: pos + 1 };
  if (ch === '+' || ch === '-') {
    const inner = parseGenericType(sig, pos + 1);
    return { ...inner, wildcard: ch };
  }
  if (ch === 'L') {
    let i = pos + 1;
    let name = '';
    const args = [];
    while (i < sig.length && sig[i] !== ';') {
      if (sig[i] === '<') {
        i++;
        while (i < sig.length && sig[i] !== '>') {
          const arg = parseGenericType(sig, i);
          args.push(arg);
          i = arg.next;
        }
        if (sig[i] === '>') i++;
      } else if (sig[i] === '.') {
        name += '$';
        i++;
      } else {
        name += sig[i++];
      }
    }
    return { raw: `L${name};`, internalName: name, args, next: i + 1 };
  }
  return { raw: 'Ljava/lang/Object;', args: [], next: pos + 1 };
}

export function parseMethodGenericSignature(sig) {
  if (!sig) return null;
  let i = 0;
  // Skip class/method type parameters <T:...>
  if (sig[i] === '<') {
    let depth = 1;
    i++;
    while (i < sig.length && depth > 0) {
      if (sig[i] === '<') depth++;
      else if (sig[i] === '>') depth--;
      i++;
    }
  }
  if (sig[i] !== '(') return null;
  i++;
  const params = [];
  while (i < sig.length && sig[i] !== ')') {
    const p = parseGenericType(sig, i);
    params.push(p);
    i = p.next;
  }
  if (sig[i] !== ')') return null;
  const ret = parseGenericType(sig, i + 1);
  return { params, ret };
}
