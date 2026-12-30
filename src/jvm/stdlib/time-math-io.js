// JDK java.time.*, java.math.*, java.io.*, java.nio.*, java.security.* host classes.

import { ACC } from '../classfile.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

// Exact BigDecimal backed by { unscaled: BigInt, scale: number }
function parseDecimal(raw) {
  const s = String(raw).trim();
  const m = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m) throw new Error(`Invalid BigDecimal: "${s}"`);
  const sign = m[1] === '-' ? -1n : 1n;
  const intPart = m[2];
  const fracPart = m[3] || '';
  const exp = m[4] ? parseInt(m[4], 10) : 0;
  let unscaled = sign * BigInt(intPart + fracPart);
  let scale = fracPart.length - exp;
  if (scale < 0) {
    unscaled *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { unscaled, scale };
}

function alignDecimals(a, b) {
  const scale = Math.max(a.scale, b.scale);
  const ua = a.scale < scale ? a.unscaled * (10n ** BigInt(scale - a.scale)) : a.unscaled;
  const ub = b.scale < scale ? b.unscaled * (10n ** BigInt(scale - b.scale)) : b.unscaled;
  return { ua, ub, scale };
}

function formatPlainDecimal({ unscaled, scale }) {
  const neg = unscaled < 0n;
  const digits = (neg ? -unscaled : unscaled).toString();
  if (scale <= 0) {
    return (neg ? '-' : '') + digits + (scale < 0 ? '0'.repeat(-scale) : '');
  }
  if (digits.length <= scale) {
    return `${neg ? '-' : ''}0.${'0'.repeat(scale - digits.length)}${digits}`;
  }
  const split = digits.length - scale;
  return `${neg ? '-' : ''}${digits.slice(0, split)}.${digits.slice(split)}`;
}

function stripDecimalZeros({ unscaled, scale }) {
  if (unscaled === 0n) return { unscaled: 0n, scale: 0 };
  let u = unscaled;
  let s = scale;
  while (s > 0 && u % 10n === 0n) {
    u /= 10n;
    s--;
  }
  return { unscaled: u, scale: s };
}

function divideDecimal(a, b, targetScale, roundingModeName = 'HALF_UP') {
  if (b.unscaled === 0n) throw new Error('Division by zero');
  // Compute (a.unscaled / 10^a.scale) / (b.unscaled / 10^b.scale) scaled to 10^targetScale
  const shift = targetScale + b.scale - a.scale;
  let num = a.unscaled;
  let den = b.unscaled;
  if (shift >= 0) num *= 10n ** BigInt(shift);
  else den *= 10n ** BigInt(-shift);
  const neg = (num < 0n) !== (den < 0n);
  const absN = num < 0n ? -num : num;
  const absD = den < 0n ? -den : den;
  let q = absN / absD;
  const rem = absN % absD;
  if (rem !== 0n) {
    const twiceRem = rem * 2n;
    if (roundingModeName === 'UP' || (roundingModeName === 'CEILING' && !neg) || (roundingModeName === 'FLOOR' && neg)) {
      q += 1n;
    } else if (roundingModeName === 'HALF_UP') {
      if (twiceRem >= absD) q += 1n;
    } else if (roundingModeName === 'HALF_EVEN') {
      if (twiceRem > absD || (twiceRem === absD && (q & 1n) === 1n)) q += 1n;
    } else if (roundingModeName === 'HALF_DOWN') {
      if (twiceRem > absD) q += 1n;
    }
  }
  return { unscaled: neg ? -q : q, scale: targetScale };
}

export function registerTimeMathIoClasses(vm) {
  // java.time.Instant
  vm.defineHostClass({
    name: 'java/time/Instant',
    interfaces: ['java/lang/Comparable', 'java/io/Serializable'],
    staticFields: {
      EPOCH: vm.newObject('java/time/Instant', { epochMs: 0 }),
    },
    methods: {
      'now()Ljava/time/Instant;': (vm) => vm.newObject('java/time/Instant', { epochMs: Date.now() }),
      'ofEpochMilli(J)Ljava/time/Instant;': (vm, _s, [ms]) => vm.newObject('java/time/Instant', { epochMs: Number(ms) }),
      'ofEpochSecond(J)Ljava/time/Instant;': (vm, _s, [sec]) => vm.newObject('java/time/Instant', { epochMs: Number(sec) * 1000 }),
      'parse(Ljava/lang/CharSequence;)Ljava/time/Instant;': async (vm, _s, [cs]) => {
        const s = await vm.toJavaString(cs);
        const ms = Date.parse(s);
        if (Number.isNaN(ms)) throw vm.createJavaThrown('java/time/format/DateTimeParseException', `Cannot parse Instant: ${s}`);
        return vm.newObject('java/time/Instant', { epochMs: ms });
      },
      'toEpochMilli()J': (vm, self) => BigInt(self.nativeData.epochMs),
      'getEpochSecond()J': (vm, self) => BigInt(Math.floor(self.nativeData.epochMs / 1000)),
      'plusMillis(J)Ljava/time/Instant;': (vm, self, [d]) => vm.newObject('java/time/Instant', { epochMs: self.nativeData.epochMs + Number(d) }),
      'plusSeconds(J)Ljava/time/Instant;': (vm, self, [d]) => vm.newObject('java/time/Instant', { epochMs: self.nativeData.epochMs + Number(d) * 1000 }),
      'isBefore(Ljava/time/Instant;)Z': (vm, self, [o]) => (self.nativeData.epochMs < o.nativeData.epochMs ? 1 : 0),
      'isAfter(Ljava/time/Instant;)Z': (vm, self, [o]) => (self.nativeData.epochMs > o.nativeData.epochMs ? 1 : 0),
      'compareTo(Ljava/time/Instant;)I': (vm, self, [o]) => (self.nativeData.epochMs - o.nativeData.epochMs) | 0,
      'equals(Ljava/lang/Object;)Z': (vm, self, [o]) => (o && o.className === 'java/time/Instant' && o.nativeData.epochMs === self.nativeData.epochMs ? 1 : 0),
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(new Date(self.nativeData.epochMs).toISOString()),
    },
  });

  // LocalDate, LocalDateTime, Duration, ZoneId
  vm.defineHostClass({
    name: 'java/time/LocalDate',
    methods: {
      'now()Ljava/time/LocalDate;': (vm) => vm.newObject('java/time/LocalDate', new Date().toISOString().slice(0, 10)),
      'of(III)Ljava/time/LocalDate;': (vm, _s, [y, m, d]) => vm.newObject('java/time/LocalDate', `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`),
      'parse(Ljava/lang/CharSequence;)Ljava/time/LocalDate;': async (vm, _s, [cs]) => vm.newObject('java/time/LocalDate', await vm.toJavaString(cs)),
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData),
    },
  });
  vm.defineHostClass({
    name: 'java/time/LocalDateTime',
    methods: {
      'now()Ljava/time/LocalDateTime;': (vm) => vm.newObject('java/time/LocalDateTime', new Date().toISOString().replace('Z', '')),
      'parse(Ljava/lang/CharSequence;)Ljava/time/LocalDateTime;': async (vm, _s, [cs]) => vm.newObject('java/time/LocalDateTime', await vm.toJavaString(cs)),
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData),
    },
  });
  vm.defineHostClass({
    name: 'java/time/Duration',
    methods: {
      'ofMillis(J)Ljava/time/Duration;': (vm, _s, [ms]) => vm.newObject('java/time/Duration', Number(ms)),
      'ofSeconds(J)Ljava/time/Duration;': (vm, _s, [s]) => vm.newObject('java/time/Duration', Number(s) * 1000),
      'ofMinutes(J)Ljava/time/Duration;': (vm, _s, [m]) => vm.newObject('java/time/Duration', Number(m) * 60000),
      'toMillis()J': (vm, self) => BigInt(self.nativeData),
      'toSeconds()J': (vm, self) => BigInt(Math.floor(self.nativeData / 1000)),
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(`PT${self.nativeData / 1000}S`),
    },
  });
  vm.defineHostClass({
    name: 'java/time/ZoneId',
    methods: {
      'systemDefault()Ljava/time/ZoneId;': (vm) => vm.newObject('java/time/ZoneId', 'UTC'),
      'of(Ljava/lang/String;)Ljava/time/ZoneId;': (vm, _s, [z]) => vm.newObject('java/time/ZoneId', vm.readString(z)),
      'getId()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData),
    },
  });

  // java.math.RoundingMode & BigDecimal & BigInteger
  const roundingModes = ['UP', 'DOWN', 'CEILING', 'FLOOR', 'HALF_UP', 'HALF_DOWN', 'HALF_EVEN', 'UNNECESSARY'];
  const rmFields = Object.create(null);
  roundingModes.forEach((name, idx) => {
    const obj = vm.newObject('java/math/RoundingMode', name);
    obj.fields.name = vm.newString(name);
    obj.fields.ordinal = idx;
    rmFields[name] = obj;
  });
  vm.defineHostClass({ name: 'java/math/RoundingMode', superClass: 'java/lang/Enum', staticFields: rmFields });

  const bdZero = vm.newObject('java/math/BigDecimal', { unscaled: 0n, scale: 0 });
  const bdOne = vm.newObject('java/math/BigDecimal', { unscaled: 1n, scale: 0 });
  const bdTen = vm.newObject('java/math/BigDecimal', { unscaled: 10n, scale: 0 });

  vm.defineHostClass({
    name: 'java/math/BigDecimal',
    superClass: 'java/lang/Number',
    interfaces: ['java/lang/Comparable'],
    staticFields: { ZERO: bdZero, ONE: bdOne, TEN: bdTen },
    methods: {
      '<init>(Ljava/lang/String;)V': (vm, self, [s]) => {
        try { self.nativeData = parseDecimal(vm.readString(s)); }
        catch { throw vm.createJavaThrown('java/lang/NumberFormatException', `Invalid BigDecimal: ${vm.readString(s)}`); }
      },
      '<init>(I)V': (vm, self, [v]) => { self.nativeData = { unscaled: BigInt(v), scale: 0 }; },
      '<init>(J)V': (vm, self, [v]) => { self.nativeData = { unscaled: BigInt(v), scale: 0 }; },
      '<init>(D)V': (vm, self, [v]) => { self.nativeData = parseDecimal(String(v)); },
      'valueOf(J)Ljava/math/BigDecimal;': (vm, _s, [v]) => vm.newObject('java/math/BigDecimal', { unscaled: BigInt(v), scale: 0 }),
      'valueOf(D)Ljava/math/BigDecimal;': (vm, _s, [v]) => vm.newObject('java/math/BigDecimal', parseDecimal(String(v))),
      'add(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;': (vm, self, [o]) => {
        const { ua, ub, scale } = alignDecimals(self.nativeData, o.nativeData);
        return vm.newObject('java/math/BigDecimal', { unscaled: ua + ub, scale });
      },
      'subtract(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;': (vm, self, [o]) => {
        const { ua, ub, scale } = alignDecimals(self.nativeData, o.nativeData);
        return vm.newObject('java/math/BigDecimal', { unscaled: ua - ub, scale });
      },
      'multiply(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;': (vm, self, [o]) => {
        return vm.newObject('java/math/BigDecimal', {
          unscaled: self.nativeData.unscaled * o.nativeData.unscaled,
          scale: self.nativeData.scale + o.nativeData.scale,
        });
      },
      'divide(Ljava/math/BigDecimal;ILjava/math/RoundingMode;)Ljava/math/BigDecimal;': (vm, self, [o, scale, rm]) => {
        if (o.nativeData.unscaled === 0n) throw vm.createJavaThrown('java/lang/ArithmeticException', 'Division by zero');
        return vm.newObject('java/math/BigDecimal', divideDecimal(self.nativeData, o.nativeData, scale, rm?.nativeData || 'HALF_UP'));
      },
      'divide(Ljava/math/BigDecimal;Ljava/math/RoundingMode;)Ljava/math/BigDecimal;': (vm, self, [o, rm]) => {
        if (o.nativeData.unscaled === 0n) throw vm.createJavaThrown('java/lang/ArithmeticException', 'Division by zero');
        return vm.newObject('java/math/BigDecimal', divideDecimal(self.nativeData, o.nativeData, self.nativeData.scale, rm?.nativeData || 'HALF_UP'));
      },
      'setScale(ILjava/math/RoundingMode;)Ljava/math/BigDecimal;': (vm, self, [scale, rm]) => {
        return vm.newObject('java/math/BigDecimal', divideDecimal(self.nativeData, { unscaled: 1n, scale: 0 }, scale, rm?.nativeData || 'HALF_UP'));
      },
      'compareTo(Ljava/math/BigDecimal;)I': (vm, self, [o]) => {
        const { ua, ub } = alignDecimals(self.nativeData, o.nativeData);
        return ua < ub ? -1 : ua > ub ? 1 : 0;
      },
      'compareTo(Ljava/lang/Object;)I': (vm, self, [o]) => {
        const { ua, ub } = alignDecimals(self.nativeData, o.nativeData);
        return ua < ub ? -1 : ua > ub ? 1 : 0;
      },
      'stripTrailingZeros()Ljava/math/BigDecimal;': (vm, self) => vm.newObject('java/math/BigDecimal', stripDecimalZeros(self.nativeData)),
      'toPlainString()Ljava/lang/String;': (vm, self) => vm.newString(formatPlainDecimal(self.nativeData)),
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(formatPlainDecimal(self.nativeData)),
      'doubleValue()D': (vm, self) => Number(formatPlainDecimal(self.nativeData)),
      'intValue()I': (vm, self) => Math.trunc(Number(formatPlainDecimal(self.nativeData))) | 0,
      'longValue()J': (vm, self) => BigInt(Math.trunc(Number(formatPlainDecimal(self.nativeData)))),
      'equals(Ljava/lang/Object;)Z': (vm, self, [o]) => (o && o.className === 'java/math/BigDecimal' && o.nativeData.unscaled === self.nativeData.unscaled && o.nativeData.scale === self.nativeData.scale ? 1 : 0),
    },
  });

  vm.defineHostClass({
    name: 'java/math/BigInteger',
    superClass: 'java/lang/Number',
    staticFields: {
      ZERO: vm.newObject('java/math/BigInteger', 0n),
      ONE: vm.newObject('java/math/BigInteger', 1n),
      TEN: vm.newObject('java/math/BigInteger', 10n),
    },
    methods: {
      '<init>(Ljava/lang/String;)V': (vm, self, [s]) => { self.nativeData = BigInt(vm.readString(s).trim()); },
      'valueOf(J)Ljava/math/BigInteger;': (vm, _s, [v]) => vm.newObject('java/math/BigInteger', BigInt(v)),
      'add(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (vm, self, [o]) => vm.newObject('java/math/BigInteger', self.nativeData + o.nativeData),
      'subtract(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (vm, self, [o]) => vm.newObject('java/math/BigInteger', self.nativeData - o.nativeData),
      'multiply(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (vm, self, [o]) => vm.newObject('java/math/BigInteger', self.nativeData * o.nativeData),
      'divide(Ljava/math/BigInteger;)Ljava/math/BigInteger;': (vm, self, [o]) => vm.newObject('java/math/BigInteger', self.nativeData / o.nativeData),
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.toString()),
    },
  });

  // java.io.*
  vm.defineHostClass({ name: 'java/io/Serializable', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT });
  vm.defineHostClass({ name: 'java/io/Closeable', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT, interfaces: ['java/lang/AutoCloseable'] });
  vm.defineHostClass({ name: 'java/io/IOException', superClass: 'java/lang/Exception' });
  vm.defineHostClass({ name: 'java/io/UncheckedIOException', superClass: 'java/lang/RuntimeException' });

  vm.defineHostClass({
    name: 'java/io/PrintStream',
    methods: {
      'println()V': (vm, self) => { vm.log(self.nativeData.level, self.nativeData.logger, self.nativeData.buf); self.nativeData.buf = ''; },
      'println(Ljava/lang/String;)V': (vm, self, [s]) => { vm.log(self.nativeData.level, self.nativeData.logger, self.nativeData.buf + (s ? vm.readString(s) : 'null')); self.nativeData.buf = ''; },
      'println(Ljava/lang/Object;)V': async (vm, self, [o]) => { vm.log(self.nativeData.level, self.nativeData.logger, self.nativeData.buf + await vm.toJavaString(o)); self.nativeData.buf = ''; },
      'println(I)V': (vm, self, [v]) => { vm.log(self.nativeData.level, self.nativeData.logger, self.nativeData.buf + String(v)); self.nativeData.buf = ''; },
      'println(J)V': (vm, self, [v]) => { vm.log(self.nativeData.level, self.nativeData.logger, self.nativeData.buf + String(v)); self.nativeData.buf = ''; },
      'println(D)V': (vm, self, [v]) => { vm.log(self.nativeData.level, self.nativeData.logger, self.nativeData.buf + String(v)); self.nativeData.buf = ''; },
      'println(Z)V': (vm, self, [v]) => { vm.log(self.nativeData.level, self.nativeData.logger, self.nativeData.buf + (v ? 'true' : 'false')); self.nativeData.buf = ''; },
      'print(Ljava/lang/String;)V': (vm, self, [s]) => { self.nativeData.buf += (s ? vm.readString(s) : 'null'); },
      'print(Ljava/lang/Object;)V': async (vm, self, [o]) => { self.nativeData.buf += await vm.toJavaString(o); },
      'flush()V': (vm, self) => { if (self.nativeData.buf) { vm.log(self.nativeData.level, self.nativeData.logger, self.nativeData.buf); self.nativeData.buf = ''; } },
    },
  });

  vm.defineHostClass({
    name: 'java/io/InputStream',
    interfaces: ['java/io/Closeable'],
    methods: {
      'read()I': (vm, self) => {
        const buf = self.nativeData?.buf;
        if (!buf || self.nativeData.pos >= buf.length) return -1;
        return buf[self.nativeData.pos++] & 0xff;
      },
      'read([B)I': (vm, self, [arr]) => {
        const buf = self.nativeData?.buf;
        if (!buf || self.nativeData.pos >= buf.length) return -1;
        const n = Math.min(arr.data.length, buf.length - self.nativeData.pos);
        for (let i = 0; i < n; i++) arr.data[i] = (buf[self.nativeData.pos++] << 24) >> 24;
        return n | 0;
      },
      'read([BII)I': (vm, self, [arr, off, len]) => {
        if (len === 0) return 0;
        const buf = self.nativeData?.buf;
        if (!buf || self.nativeData.pos >= buf.length) return -1;
        const n = Math.min(len, buf.length - self.nativeData.pos);
        for (let i = 0; i < n; i++) arr.data[off + i] = (buf[self.nativeData.pos++] << 24) >> 24;
        return n | 0;
      },
      'readAllBytes()[B': (vm, self) => {
        const buf = self.nativeData?.buf || new Uint8Array(0);
        const pos = self.nativeData?.pos || 0;
        const slice = buf.subarray(pos);
        self.nativeData.pos = buf.length;
        const arr = vm.newArray('B', slice.length);
        arr.data.set(new Int8Array(slice.buffer, slice.byteOffset, slice.byteLength));
        return arr;
      },
      'close()V': () => {},
    },
  });
  vm.defineHostClass({
    name: 'java/io/ByteArrayInputStream',
    superClass: 'java/io/InputStream',
    methods: {
      '<init>([B)V': (vm, self, [arr]) => {
        self.nativeData = { buf: new Uint8Array(arr.data.buffer, arr.data.byteOffset, arr.data.byteLength), pos: 0 };
      },
      'read()I': (vm, self) => (self.nativeData.pos < self.nativeData.buf.length ? (self.nativeData.buf[self.nativeData.pos++] & 0xff) : -1),
      'available()I': (vm, self) => self.nativeData.buf.length - self.nativeData.pos,
    },
  });

  // java.io.Reader, InputStreamReader, BufferedReader (supports reading META-INF/services/* via ClassLoader.getResources)
  vm.defineHostClass({
    name: 'java/io/Reader',
    interfaces: ['java/io/Closeable'],
    methods: {
      '<init>()V': (vm, self) => { self.nativeData = { text: '', pos: 0 }; },
      'read()I': (vm, self) => {
        const text = self.nativeData?.text ?? '';
        const pos = self.nativeData?.pos ?? 0;
        if (pos >= text.length) return -1;
        self.nativeData.pos = pos + 1;
        return text.charCodeAt(pos);
      },
      'close()V': () => {},
    },
  });

  const initInputStreamReader = (vm, self, inStream) => {
    if (!inStream) throw vm.createJavaThrown('java/lang/NullPointerException', 'InputStream is null');
    const buf = inStream.nativeData?.buf || new Uint8Array(0);
    const pos = inStream.nativeData?.pos || 0;
    const text = textDecoder.decode(buf.subarray(pos));
    inStream.nativeData.pos = buf.length;
    self.nativeData = { text, pos: 0 };
  };
  vm.defineHostClass({
    name: 'java/io/InputStreamReader',
    superClass: 'java/io/Reader',
    methods: {
      '<init>(Ljava/io/InputStream;)V': (vm, self, [inStream]) => initInputStreamReader(vm, self, inStream),
      '<init>(Ljava/io/InputStream;Ljava/nio/charset/Charset;)V': (vm, self, [inStream]) => initInputStreamReader(vm, self, inStream),
      '<init>(Ljava/io/InputStream;Ljava/lang/String;)V': (vm, self, [inStream]) => initInputStreamReader(vm, self, inStream),
    },
  });

  const splitBufferedLines = (text) => {
    if (!text) return [];
    const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const parts = normalized.split('\n');
    // Match BufferedReader.readLine(): a trailing newline does not produce an extra empty line
    if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
    return parts;
  };
  vm.defineHostClass({
    name: 'java/io/BufferedReader',
    superClass: 'java/io/Reader',
    methods: {
      '<init>(Ljava/io/Reader;)V': (vm, self, [reader]) => {
        const text = reader?.nativeData?.text ?? '';
        self.nativeData = { text, pos: 0, lines: splitBufferedLines(text), lineIdx: 0 };
      },
      '<init>(Ljava/io/Reader;I)V': (vm, self, [reader]) => {
        const text = reader?.nativeData?.text ?? '';
        self.nativeData = { text, pos: 0, lines: splitBufferedLines(text), lineIdx: 0 };
      },
      'readLine()Ljava/lang/String;': (vm, self) => {
        const lines = self.nativeData?.lines || [];
        if (self.nativeData.lineIdx >= lines.length) return null;
        return vm.newString(lines[self.nativeData.lineIdx++]);
      },
      'lines()Ljava/util/stream/Stream;': (vm, self) => {
        const lines = self.nativeData?.lines || [];
        const rest = lines.slice(self.nativeData.lineIdx).map((s) => vm.newString(s));
        self.nativeData.lineIdx = lines.length;
        return vm.newObject('java/util/stream/Stream', { items: rest });
      },
    },
  });

  // java.nio.charset.StandardCharsets & Charset
  const utf8Charset = vm.newObject('java/nio/charset/Charset', 'UTF-8');
  vm.defineHostClass({
    name: 'java/nio/charset/Charset',
    methods: {
      'defaultCharset()Ljava/nio/charset/Charset;': () => utf8Charset,
      'forName(Ljava/lang/String;)Ljava/nio/charset/Charset;': (vm, _s, [n]) => vm.newObject('java/nio/charset/Charset', vm.readString(n)),
      'name()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData),
    },
  });
  vm.defineHostClass({
    name: 'java/nio/charset/StandardCharsets',
    staticFields: {
      UTF_8: utf8Charset,
      US_ASCII: vm.newObject('java/nio/charset/Charset', 'US-ASCII'),
      ISO_8859_1: vm.newObject('java/nio/charset/Charset', 'ISO-8859-1'),
    },
  });

  // java.nio.file.Path / Paths / Files (backed by vm.virtualFiles)
  vm.defineHostClass({
    name: 'java/nio/file/Path',
    accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
    methods: {
      'of(Ljava/lang/String;[Ljava/lang/String;)Ljava/nio/file/Path;': (vm, _s, [first, more]) => {
        const parts = [vm.readString(first), ...(more ? more.data.map((x) => vm.readString(x)) : [])];
        return vm.newObject('java/nio/file/Path', parts.join('/').replace(/\/+/g, '/'));
      },
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData),
    },
  });
  vm.defineHostClass({
    name: 'java/nio/file/Paths',
    methods: {
      'get(Ljava/lang/String;[Ljava/lang/String;)Ljava/nio/file/Path;': (vm, _s, [first, more]) => {
        const parts = [vm.readString(first), ...(more ? more.data.map((x) => vm.readString(x)) : [])];
        return vm.newObject('java/nio/file/Path', parts.join('/').replace(/\/+/g, '/'));
      },
    },
  });
  vm.defineHostClass({
    name: 'java/nio/file/Files',
    methods: {
      'exists(Ljava/nio/file/Path;[Ljava/nio/file/LinkOption;)Z': (vm, _s, [p]) => (vm.virtualFiles.has(p.nativeData) ? 1 : 0),
      'readString(Ljava/nio/file/Path;)Ljava/lang/String;': (vm, _s, [p]) => {
        const b = vm.virtualFiles.get(p.nativeData);
        if (!b) throw vm.createJavaThrown('java/io/IOException', `NoSuchFile: ${p.nativeData}`);
        return vm.newString(textDecoder.decode(b));
      },
      'writeString(Ljava/nio/file/Path;Ljava/lang/CharSequence;[Ljava/nio/file/OpenOption;)Ljava/nio/file/Path;': async (vm, _s, [p, cs]) => {
        vm.virtualFiles.set(p.nativeData, textEncoder.encode(await vm.toJavaString(cs)));
        return p;
      },
    },
  });

  // java.security.MessageDigest (SHA-256 / SHA-1 / SHA-512 via Web Crypto SubtleCrypto)
  vm.defineHostClass({
    name: 'java/security/MessageDigest',
    methods: {
      'getInstance(Ljava/lang/String;)Ljava/security/MessageDigest;': (vm, _s, [alg]) => vm.newObject('java/security/MessageDigest', { alg: vm.readString(alg), chunks: [] }),
      'update([B)V': (vm, self, [arr]) => { self.nativeData.chunks.push(new Uint8Array(arr.data.buffer, arr.data.byteOffset, arr.data.byteLength).slice()); },
      'digest([B)[B': async (vm, self, [arr]) => {
        const u8 = new Uint8Array(arr.data.buffer, arr.data.byteOffset, arr.data.byteLength);
        const subtleAlg = self.nativeData.alg.toUpperCase().replace(/^SHA(\d)/, 'SHA-$1');
        const hash = new Uint8Array(await crypto.subtle.digest(subtleAlg, u8));
        const out = vm.newArray('B', hash.length);
        out.data.set(new Int8Array(hash.buffer));
        return out;
      },
    },
  });
}
