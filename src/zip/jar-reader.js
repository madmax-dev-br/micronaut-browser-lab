// Fast lazy ZIP/JAR archive reader with built-in synchronous RFC 1951 raw DEFLATE decompressor.
// Pure ES module, zero Node-only APIs: runs identically in browser Web Workers and Node tests.

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const ZIP64_EOCD_LOC_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;

const textDecoder = new TextDecoder('utf-8');

// ---- Pure-JS RFC 1951 raw DEFLATE inflate (synchronous) ----
const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);
const CL_ORDER = new Uint8Array([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);

function buildHuffman(lengths, count) {
  let maxBits = 0;
  const blCount = new Int32Array(16);
  for (let i = 0; i < count; i++) {
    const len = lengths[i];
    if (len > 0) {
      blCount[len]++;
      if (len > maxBits) maxBits = len;
    }
  }
  if (maxBits === 0) {
    return { maxBits: 1, table: new Int32Array(2).fill(-1) };
  }
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const tableSize = 1 << maxBits;
  const table = new Int32Array(tableSize).fill(-1);
  for (let sym = 0; sym < count; sym++) {
    const len = lengths[sym];
    if (len === 0) continue;
    let c = nextCode[len]++;
    // Reverse bits of c (len bits) for LSB-first lookup
    let rev = 0;
    for (let b = 0; b < len; b++) {
      rev = (rev << 1) | (c & 1);
      c >>>= 1;
    }
    const entry = (sym << 5) | len;
    const step = 1 << len;
    for (let idx = rev; idx < tableSize; idx += step) {
      table[idx] = entry;
    }
  }
  return { maxBits, mask: tableSize - 1, table };
}

const FIXED_LIT_LEN = (() => {
  const lens = new Uint8Array(288);
  for (let i = 0; i <= 143; i++) lens[i] = 8;
  for (let i = 144; i <= 255; i++) lens[i] = 9;
  for (let i = 256; i <= 279; i++) lens[i] = 7;
  for (let i = 280; i <= 287; i++) lens[i] = 8;
  return buildHuffman(lens, 288);
})();

const FIXED_DIST = (() => {
  const lens = new Uint8Array(32);
  lens.fill(5);
  return buildHuffman(lens, 32);
})();

export function inflateRawSync(src, expectedSize = 0, maxBytes = 0) {
  let pos = 0;
  let bitBuf = 0;
  let bitCnt = 0;
  const srcLen = src.length;

  const initSize = maxBytes > 0
    ? maxBytes
    : (expectedSize > 0 ? expectedSize : Math.max(256, srcLen * 2));
  let out = new Uint8Array(initSize);
  let outPos = 0;

  function ensureOut(extra) {
    if (outPos + extra <= out.length) return;
    let nextLen = out.length;
    while (nextLen < outPos + extra) nextLen = Math.max(nextLen * 2, outPos + extra);
    const grown = new Uint8Array(nextLen);
    grown.set(out.subarray(0, outPos));
    out = grown;
  }

  function needBits(n) {
    while (bitCnt < n) {
      if (pos >= srcLen) throw new Error('Unexpected end of DEFLATE stream');
      bitBuf |= src[pos++] << bitCnt;
      bitCnt += 8;
    }
  }

  function readBits(n) {
    if (n === 0) return 0;
    needBits(n);
    const v = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCnt -= n;
    return v;
  }

  function decodeSym(huff) {
    while (bitCnt < huff.maxBits && pos < srcLen) {
      bitBuf |= src[pos++] << bitCnt;
      bitCnt += 8;
    }
    const entry = huff.table[bitBuf & huff.mask];
    if (entry < 0) throw new Error('Invalid Huffman code in DEFLATE stream');
    const len = entry & 31;
    if (len > bitCnt) throw new Error('Truncated Huffman code in DEFLATE stream');
    bitBuf >>>= len;
    bitCnt -= len;
    return entry >>> 5;
  }

  let isFinal = 0;
  while (!isFinal) {
    isFinal = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      // Stored (uncompressed) block
      bitBuf = 0;
      bitCnt = 0;
      if (pos + 4 > srcLen) throw new Error('Truncated stored DEFLATE block');
      const len = src[pos] | (src[pos + 1] << 8);
      const nlen = src[pos + 2] | (src[pos + 3] << 8);
      pos += 4;
      if ((len ^ 0xffff) !== nlen) throw new Error('Corrupt stored DEFLATE block length');
      if (pos + len > srcLen) throw new Error('Truncated stored DEFLATE payload');
      if (maxBytes > 0) {
        const take = Math.min(len, maxBytes - outPos);
        if (take > 0) {
          ensureOut(take);
          out.set(src.subarray(pos, pos + take), outPos);
          outPos += take;
        }
        pos += len;
        if (outPos >= maxBytes) return out.subarray(0, maxBytes);
      } else {
        ensureOut(len);
        out.set(src.subarray(pos, pos + len), outPos);
        pos += len;
        outPos += len;
      }
    } else if (btype === 1 || btype === 2) {
      let litHuff = FIXED_LIT_LEN;
      let distHuff = FIXED_DIST;
      if (btype === 2) {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        const clLens = new Uint8Array(19);
        for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]] = readBits(3);
        const clHuff = buildHuffman(clLens, 19);
        const total = hlit + hdist;
        const lens = new Uint8Array(total);
        let idx = 0;
        while (idx < total) {
          const sym = decodeSym(clHuff);
          if (sym < 16) {
            lens[idx++] = sym;
          } else if (sym === 16) {
            if (idx === 0) throw new Error('Invalid repeat code in DEFLATE header');
            const rep = readBits(2) + 3;
            const prev = lens[idx - 1];
            for (let r = 0; r < rep && idx < total; r++) lens[idx++] = prev;
          } else if (sym === 17) {
            const rep = readBits(3) + 3;
            for (let r = 0; r < rep && idx < total; r++) lens[idx++] = 0;
          } else if (sym === 18) {
            const rep = readBits(7) + 11;
            for (let r = 0; r < rep && idx < total; r++) lens[idx++] = 0;
          } else {
            throw new Error(`Invalid code-length symbol ${sym}`);
          }
        }
        litHuff = buildHuffman(lens, hlit);
        distHuff = buildHuffman(lens.subarray(hlit), hdist);
      }
      for (;;) {
        const sym = decodeSym(litHuff);
        if (sym < 256) {
          ensureOut(1);
          out[outPos++] = sym;
          if (maxBytes > 0 && outPos >= maxBytes) return out.subarray(0, maxBytes);
        } else if (sym === 256) {
          break;
        } else {
          const lenIdx = sym - 257;
          if (lenIdx < 0 || lenIdx >= LEN_BASE.length) throw new Error(`Invalid length symbol ${sym}`);
          const length = LEN_BASE[lenIdx] + readBits(LEN_EXTRA[lenIdx]);
          const distSym = decodeSym(distHuff);
          if (distSym >= DIST_BASE.length) throw new Error(`Invalid distance symbol ${distSym}`);
          const dist = DIST_BASE[distSym] + readBits(DIST_EXTRA[distSym]);
          if (dist > outPos) throw new Error(`Invalid back-reference distance ${dist} > ${outPos}`);
          const copyLen = maxBytes > 0 ? Math.min(length, maxBytes - outPos) : length;
          ensureOut(copyLen);
          let copyFrom = outPos - dist;
          for (let i = 0; i < copyLen; i++) {
            out[outPos++] = out[copyFrom++];
          }
          if (maxBytes > 0 && outPos >= maxBytes) return out.subarray(0, maxBytes);
        }
      }
    } else {
      throw new Error(`Invalid DEFLATE block type ${btype}`);
    }
  }
  return outPos === out.length ? out : out.subarray(0, outPos);
}

// ---- JAR / ZIP Reader ----

function readU16(bytes, off) {
  return bytes[off] | (bytes[off + 1] << 8);
}
function readU32(bytes, off) {
  return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
}
function readU64AsNumber(bytes, off) {
  const lo = readU32(bytes, off);
  const hi = readU32(bytes, off + 4);
  return hi * 0x100000000 + lo;
}

export function parseServiceConfig(text) {
  if (!text) return [];
  const providers = [];
  const seen = new Set();
  const cleanText = String(text).replace(/^\uFEFF/, '');
  for (const rawLine of cleanText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    const hashIdx = rawLine.indexOf('#');
    const clean = (hashIdx >= 0 ? rawLine.slice(0, hashIdx) : rawLine).trim();
    if (!clean) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      providers.push(clean);
    }
  }
  return providers;
}

export function parseManifest(text) {
  const attrs = Object.create(null);
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let currentKey = null;
  for (const line of lines) {
    if (line === '') break; // Main attributes end at first blank line
    if (line.startsWith(' ') && currentKey) {
      attrs[currentKey] += line.slice(1);
    } else {
      const idx = line.indexOf(':');
      if (idx > 0) {
        currentKey = line.slice(0, idx).trim();
        attrs[currentKey] = line.slice(idx + 1).trim();
      }
    }
  }
  return attrs;
}

export class JarArchive {
  constructor(bytes, fileName = 'app.jar') {
    this.bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.fileName = fileName;
    this.entries = new Map();
    this.classNames = [];
    this.resourceNames = [];
    this.serviceEntries = new Map(); // META-INF/services/<iface> -> entry names
    this.micronautMetadata = [];     // META-INF/micronaut/...
    this._cache = new Map();
    this._indexCentralDirectory();
  }

  _indexCentralDirectory() {
    const b = this.bytes;
    const len = b.length;
    if (len < 22) throw new Error('Invalid JAR/ZIP: file too small');

    // Locate End of Central Directory (search backwards up to 65557 bytes)
    const minOff = Math.max(0, len - 65557);
    let eocdOff = -1;
    for (let i = len - 22; i >= minOff; i--) {
      if (readU32(b, i) === EOCD_SIG) {
        const commentLen = readU16(b, i + 20);
        if (i + 22 + commentLen === len) {
          eocdOff = i;
          break;
        }
      }
    }
    if (eocdOff < 0) throw new Error('Invalid JAR/ZIP: End of Central Directory signature not found');

    let cdCount = readU16(b, eocdOff + 10);
    let cdSize = readU32(b, eocdOff + 12);
    let cdOff = readU32(b, eocdOff + 16);

    // Check ZIP64 EOCD Locator immediately before EOCD
    if (eocdOff >= 20 && readU32(b, eocdOff - 20) === ZIP64_EOCD_LOC_SIG) {
      const z64Off = readU64AsNumber(b, eocdOff - 12);
      if (z64Off + 56 <= len && readU32(b, z64Off) === ZIP64_EOCD_SIG) {
        cdCount = readU64AsNumber(b, z64Off + 32);
        cdSize = readU64AsNumber(b, z64Off + 40);
        cdOff = readU64AsNumber(b, z64Off + 48);
      }
    }

    let p = cdOff;
    const end = Math.min(len, cdOff + cdSize);
    for (let i = 0; i < cdCount && p + 46 <= end; i++) {
      if (readU32(b, p) !== CD_SIG) throw new Error(`Invalid ZIP central directory entry at offset ${p}`);
      const method = readU16(b, p + 10);
      const crc32 = readU32(b, p + 16);
      let compSize = readU32(b, p + 20);
      let uncompSize = readU32(b, p + 24);
      const nameLen = readU16(b, p + 28);
      const extraLen = readU16(b, p + 30);
      const commentLen = readU16(b, p + 32);
      let lfhOffset = readU32(b, p + 42);

      const name = textDecoder.decode(b.subarray(p + 46, p + 46 + nameLen));

      // Handle ZIP64 extra fields if sentinel 0xFFFFFFFF appears
      if (compSize === 0xffffffff || uncompSize === 0xffffffff || lfhOffset === 0xffffffff) {
        let ep = p + 46 + nameLen;
        const eEnd = ep + extraLen;
        while (ep + 4 <= eEnd) {
          const tag = readU16(b, ep);
          const sz = readU16(b, ep + 2);
          ep += 4;
          if (tag === 0x0001) {
            let f = ep;
            if (uncompSize === 0xffffffff) { uncompSize = readU64AsNumber(b, f); f += 8; }
            if (compSize === 0xffffffff) { compSize = readU64AsNumber(b, f); f += 8; }
            if (lfhOffset === 0xffffffff) { lfhOffset = readU64AsNumber(b, f); f += 8; }
            break;
          }
          ep += sz;
        }
      }

      p += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith('/')) continue;

      const entry = { name, method, crc32, compSize, uncompSize, lfhOffset };
      this.entries.set(name, entry);

      if (name.endsWith('.class') && !name.startsWith('META-INF/versions/')) {
        this.classNames.push(name.slice(0, -6));
      } else {
        this.resourceNames.push(name);
        if (name.startsWith('META-INF/micronaut/')) {
          this.micronautMetadata.push(name);
        } else if (name.startsWith('META-INF/services/')) {
          const svc = name.slice('META-INF/services/'.length);
          if (svc && !svc.includes('/')) {
            this.serviceEntries.set(svc, name);
          }
        }
      }
    }
  }

  has(name) {
    return this.entries.has(name);
  }

  readBytes(name) {
    const cached = this._cache.get(name);
    if (cached) return cached;
    const entry = this.entries.get(name);
    if (!entry) return null;
    const b = this.bytes;
    const off = entry.lfhOffset;
    if (off + 30 > b.length || readU32(b, off) !== LFH_SIG) {
      throw new Error(`Invalid local file header for ${name} at offset ${off}`);
    }
    const nameLen = readU16(b, off + 26);
    const extraLen = readU16(b, off + 28);
    const dataStart = off + 30 + nameLen + extraLen;
    const dataEnd = dataStart + entry.compSize;
    if (dataEnd > b.length) throw new Error(`Truncated JAR entry data for ${name}`);

    const raw = b.subarray(dataStart, dataEnd);
    let out;
    if (entry.method === 0) {
      out = raw.slice();
    } else if (entry.method === 8) {
      out = inflateRawSync(raw, entry.uncompSize);
    } else {
      throw new Error(`Unsupported ZIP compression method ${entry.method} for ${name}`);
    }
    // Cache small resources & classes (limit total cache entries to prevent unbounded memory)
    if (this._cache.size < 4096) this._cache.set(name, out);
    return out;
  }

  readBytesPrefix(name, maxBytes = 8) {
    const cached = this._cache.get(name);
    if (cached) return cached.subarray(0, Math.min(cached.length, maxBytes));
    const entry = this.entries.get(name);
    if (!entry) return null;
    const b = this.bytes;
    const off = entry.lfhOffset;
    if (off + 30 > b.length || readU32(b, off) !== LFH_SIG) {
      throw new Error(`Invalid local file header for ${name} at offset ${off}`);
    }
    const nameLen = readU16(b, off + 26);
    const extraLen = readU16(b, off + 28);
    const dataStart = off + 30 + nameLen + extraLen;
    const dataEnd = dataStart + entry.compSize;
    if (dataEnd > b.length) throw new Error(`Truncated JAR entry data for ${name}`);

    const raw = b.subarray(dataStart, dataEnd);
    if (entry.method === 0) {
      return raw.subarray(0, Math.min(raw.length, maxBytes));
    }
    if (entry.method === 8) {
      return inflateRawSync(raw, Math.min(entry.uncompSize || maxBytes, maxBytes), maxBytes);
    }
    throw new Error(`Unsupported ZIP compression method ${entry.method} for ${name}`);
  }

  readServiceProviders(serviceName) {
    if (!serviceName) return [];
    const binaryName = String(serviceName).replace(/\//g, '.');
    const text = this.readText(`META-INF/services/${binaryName}`);
    return parseServiceConfig(text);
  }

  readText(name) {
    const bytes = this.readBytes(name);
    return bytes ? textDecoder.decode(bytes) : null;
  }

  readManifest() {
    const text = this.readText('META-INF/MANIFEST.MF');
    return text ? parseManifest(text) : Object.create(null);
  }

  readClassBytes(internalName) {
    return this.readBytes(`${internalName}.class`);
  }

  listPrefix(prefix) {
    const out = [];
    for (const name of this.entries.keys()) {
      if (name.startsWith(prefix)) out.push(name);
    }
    return out;
  }

  summary() {
    const manifest = this.readManifest();
    const appClasses = this.classNames.filter(c => !isLibraryPackage(c));
    return {
      fileName: this.fileName,
      sizeBytes: this.bytes.length,
      entryCount: this.entries.size,
      totalClasses: this.classNames.length,
      appClassesCount: appClasses.length,
      mainClass: manifest['Main-Class'] || null,
      manifest,
      hasApplicationYml: this.has('application.yml') || this.has('application.yaml'),
      hasApplicationProperties: this.has('application.properties'),
      micronautMetadataCount: this.micronautMetadata.length,
      isFatJar: this.classNames.some(c => c.startsWith('io/micronaut/')) || this.classNames.length > 200,
    };
  }
}

const LIBRARY_PREFIXES = [
  'io/micronaut/',
  'io/netty/',
  'com/fasterxml/',
  'org/slf4j/',
  'ch/qos/logback/',
  'org/yaml/',
  'reactor/',
  'org/reactivestreams/',
  'jakarta/',
  'javax/',
  'kotlin/',
  'kotlinx/',
  'org/intellij/',
  'org/jetbrains/',
  'com/google/',
  'org/apache/',
  'META-INF/',
  'module-info',
];

export function isLibraryPackage(internalName) {
  for (const p of LIBRARY_PREFIXES) {
    if (internalName.startsWith(p)) return true;
  }
  return false;
}
