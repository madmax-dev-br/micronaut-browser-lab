// Lightweight YAML & .properties configuration parser with Micronaut property normalization and placeholder resolution.

export function parseProperties(text) {
  const out = Object.create(null);
  if (!text) return out;
  for (const rawLine of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const eq = line.search(/[=:]/);
    if (eq > 0) {
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1).trim();
      out[k] = unquoteScalar(v);
    }
  }
  return out;
}

function unquoteScalar(raw) {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+$/.test(s)) return parseInt(s, 10);
  if (/^-?\d+\.\d+$/.test(s)) return parseFloat(s);
  return s;
}

function stripInlineComment(str) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(str[i - 1]))) {
      return str.slice(0, i).trimEnd();
    }
  }
  return str;
}

export function parseYamlFlat(text) {
  const flat = Object.create(null);
  if (!text) return flat;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const stack = []; // [{ indent, key }]
  const listCounts = new Map();

  for (const rawLine of lines) {
    const cleaned = stripInlineComment(rawLine);
    if (!cleaned.trim() || cleaned.trim() === '---' || cleaned.trim() === '...') continue;

    const indent = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();

    while (stack.length && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }

    if (trimmed.startsWith('- ')) {
      const prefix = stack.map((s) => s.key).join('.');
      const idx = listCounts.get(prefix) || 0;
      listCounts.set(prefix, idx + 1);
      const val = trimmed.slice(2).trim();
      const colon = val.indexOf(':');
      if (colon > 0 && !val.startsWith('"') && !val.startsWith("'")) {
        const k = val.slice(0, colon).trim();
        const v = val.slice(colon + 1).trim();
        const itemKey = `${prefix}[${idx}]`;
        stack.push({ indent, key: itemKey });
        if (v !== '') flat[`${itemKey}.${k}`] = unquoteScalar(v);
        else stack.push({ indent: indent + 2, key: k });
      } else {
        flat[`${prefix}[${idx}]`] = unquoteScalar(val);
      }
      continue;
    }

    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim().replace(/^["']|["']$/g, '');
    const rest = trimmed.slice(colon + 1).trim();
    const fullKey = stack.length ? `${stack.map((s) => s.key).join('.')}.${key}` : key;

    if (rest === '' || rest === '|' || rest === '>') {
      stack.push({ indent, key });
    } else if (rest.startsWith('[') && rest.endsWith(']')) {
      const items = rest.slice(1, -1).split(',').map((x) => unquoteScalar(x.trim())).filter((x) => x !== '');
      flat[fullKey] = items.join(',');
      items.forEach((item, idx) => { flat[`${fullKey}[${idx}]`] = item; });
    } else {
      flat[fullKey] = unquoteScalar(rest);
    }
  }
  return flat;
}

export function kebabKey(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/_/g, '-')
    .toLowerCase();
}

export class PropertyResolver {
  constructor(initial = {}, envVars = new Map(), sysProps = new Map()) {
    this.map = new Map();
    this.envVars = envVars;
    this.sysProps = sysProps;
    this.putAll(initial);
  }

  putAll(obj) {
    if (!obj) return;
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      this.map.set(k, v);
      this.map.set(kebabKey(k), v);
    }
  }

  get(key, defaultValue = undefined) {
    const k = String(key);
    const kb = kebabKey(k);
    // System properties & env vars take precedence (Micronaut Environment order)
    if (this.sysProps?.has(k)) return this.sysProps.get(k);
    if (this.sysProps?.has(kb)) return this.sysProps.get(kb);
    const envName = kb.replace(/[.-]/g, '_').toUpperCase();
    if (this.envVars?.has(envName)) return this.envVars.get(envName);
    if (this.envVars?.has(k)) return this.envVars.get(k);
    if (this.map.has(k)) return this.map.get(k);
    if (this.map.has(kb)) return this.map.get(kb);
    return defaultValue;
  }

  resolvePlaceholders(expr) {
    if (typeof expr !== 'string') return expr;
    return expr.replace(/\$\{([^}]+)\}/g, (_m, inner) => {
      const colonIdx = inner.indexOf(':');
      const key = (colonIdx >= 0 ? inner.slice(0, colonIdx) : inner).trim();
      const def = colonIdx >= 0 ? inner.slice(colonIdx + 1) : '';
      const val = this.get(key);
      if (val !== undefined && val !== null) return String(val);
      return def;
    });
  }

  toObject() {
    const out = Object.create(null);
    for (const [k, v] of this.map) {
      if (k === kebabKey(k)) out[k] = v;
    }
    return out;
  }
}
