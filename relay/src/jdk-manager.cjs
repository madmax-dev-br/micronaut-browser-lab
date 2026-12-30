'use strict';
// Local multi-version OpenJDK LTS (17 / 21 / 25) runtime & Java agent manager for Micronaut Browser Lab Relay.
// Inspects <repo>/.local-jdk/jdk-<major>/ (plus legacy root <repo>/.local-jdk/ and optional system JDKs),
// resolves the best matching JDK for a JAR's bytecode requirements, triggers scripts/download-jdk.mjs
// on demand with live progress tracking, and auto-builds relay/assets/micronaut-lab-agent.jar.

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');
const SUPPORTED_MAJORS = [17, 21, 25];
const DEFAULT_MAJOR = 21;
const MIN_SUPPORTED_MAJOR = 17;
const VERSION_CONTAINER_RE = /^jdk-(\d+)$/;

function exeName(base) {
  return process.platform === 'win32' ? `${base}.exe` : base;
}

function codedError(message, statusCode = 500, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

function normalizeMajor(value, fallback = DEFAULT_MAJOR) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isInteger(num) || !SUPPORTED_MAJORS.includes(num)) {
    throw codedError(
      `Unsupported Java major version "${value}". Supported LTS versions: ${SUPPORTED_MAJORS.join(', ')}`,
      400,
      { supportedMajors: [...SUPPORTED_MAJORS] }
    );
  }
  return num;
}

// Locate a single JDK home directly under `rootDir` (skipping multi-version `jdk-<major>` containers).
function locateSingleJdkHome(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) return null;
  const javaExe = exeName('java');
  const javacExe = exeName('javac');
  const hasBins = (dir) =>
    fs.existsSync(path.join(dir, 'bin', javaExe)) && fs.existsSync(path.join(dir, 'bin', javacExe));

  const metaPath = path.join(rootDir, 'jdk-meta.json');
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta && typeof meta.relativeHome === 'string') {
        const candidate = path.resolve(rootDir, meta.relativeHome);
        if (hasBins(candidate)) return candidate;
      }
    } catch { /* ignore stale metadata */ }
  }

  if (hasBins(rootDir)) return rootDir;
  if (hasBins(path.join(rootDir, 'Contents', 'Home'))) return path.join(rootDir, 'Contents', 'Home');

  let entries = [];
  try { entries = fs.readdirSync(rootDir, { withFileTypes: true }); } catch { return null; }
  for (const ent of entries) {
    if ((!ent.isDirectory() && !ent.isSymbolicLink()) || ent.name.startsWith('.') || VERSION_CONTAINER_RE.test(ent.name)) continue;
    const sub = path.join(rootDir, ent.name);
    if (hasBins(sub)) return sub;
    const macHome = path.join(sub, 'Contents', 'Home');
    if (hasBins(macHome)) return macHome;
  }
  return null;
}

function probeJdkBins(javaBin, javacBin) {
  if (!javaBin || !javacBin) return null;
  const jRes = spawnSync(javaBin, ['-version'], { encoding: 'utf8', timeout: 8000 });
  if (jRes.status !== 0) return null;
  const out = `${jRes.stderr || ''}\n${jRes.stdout || ''}`.trim();
  const verMatch = out.match(/version\s+"([^"]+)"/);
  const version = verMatch ? verMatch[1] : (out.split('\n')[0] || 'unknown');
  const majorMatch = version.match(/^(\d+)/);
  const major = majorMatch ? parseInt(majorMatch[1], 10) : 0;

  const jcRes = spawnSync(javacBin, ['-version'], { encoding: 'utf8', timeout: 8000 });
  if (jcRes.status !== 0) return null;

  return { version, major };
}

function locateJdkHomeInDir(rootDir, { version = null } = {}) {
  if (!rootDir || !fs.existsSync(rootDir)) return null;
  if (version !== null && version !== undefined) {
    const targetMajor = Number(version);
    const versioned = locateSingleJdkHome(path.join(rootDir, `jdk-${targetMajor}`));
    if (versioned) return versioned;
    const legacy = locateSingleJdkHome(rootDir);
    if (legacy) {
      const probe = probeJdkBins(
        path.join(legacy, 'bin', exeName('java')),
        path.join(legacy, 'bin', exeName('javac'))
      );
      if (probe && probe.major === targetMajor) return legacy;
    }
    return null;
  }

  const defHome = locateSingleJdkHome(path.join(rootDir, `jdk-${DEFAULT_MAJOR}`));
  if (defHome) return defHome;

  const legacy = locateSingleJdkHome(rootDir);
  if (legacy) return legacy;

  let entries = [];
  try { entries = fs.readdirSync(rootDir, { withFileTypes: true }); } catch { return null; }
  const versionDirs = entries
    .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && VERSION_CONTAINER_RE.test(e.name))
    .map((e) => ({ name: e.name, major: parseInt(e.name.slice(4), 10) }))
    .sort((a, b) => b.major - a.major);

  for (const vd of versionDirs) {
    const home = locateSingleJdkHome(path.join(rootDir, vd.name));
    if (home) return home;
  }
  return null;
}

function listLocalJdks(localJdkDir) {
  if (!localJdkDir || !fs.existsSync(localJdkDir)) return [];
  const byMajor = new Map();

  const tryAdd = (home, layout) => {
    if (!home) return;
    const javaBin = path.join(home, 'bin', exeName('java'));
    const javacBin = path.join(home, 'bin', exeName('javac'));
    const probe = probeJdkBins(javaBin, javacBin);
    if (!probe || probe.major < MIN_SUPPORTED_MAJOR) return;
    if (!byMajor.has(probe.major) || layout === 'versioned') {
      byMajor.set(probe.major, {
        available: true,
        source: 'local-jdk',
        localInstalled: true,
        version: probe.version,
        major: probe.major,
        javaHome: home,
        javaBin,
        javacBin,
        layout,
      });
    }
  };

  // 1. Multi-version subdirectories: .local-jdk/jdk-<major>/
  let entries = [];
  try { entries = fs.readdirSync(localJdkDir, { withFileTypes: true }); } catch { entries = []; }
  for (const ent of entries) {
    if ((!ent.isDirectory() && !ent.isSymbolicLink()) || !VERSION_CONTAINER_RE.test(ent.name)) continue;
    const home = locateSingleJdkHome(path.join(localJdkDir, ent.name));
    tryAdd(home, 'versioned');
  }

  // 2. Legacy root layout: .local-jdk/jdk-meta.json or .local-jdk/jdk-21.0.x[/Contents/Home]
  const legacyHome = locateSingleJdkHome(localJdkDir);
  if (legacyHome) {
    tryAdd(legacyHome, 'legacy-root');
  }

  return [...byMajor.values()].sort((a, b) => a.major - b.major);
}

function listSystemJdks() {
  const candidates = [];
  if (process.env.JAVA_HOME) {
    const jh = process.env.JAVA_HOME;
    candidates.push({
      javaHome: jh,
      javaBin: path.join(jh, 'bin', exeName('java')),
      javacBin: path.join(jh, 'bin', exeName('javac')),
    });
  }
  candidates.push({
    javaHome: null,
    javaBin: exeName('java'),
    javacBin: exeName('javac'),
  });

  // On macOS, also check standard system-wide JVM directory for additional installed LTS JDKs
  if (process.platform === 'darwin') {
    const jvmRoot = '/Library/Java/JavaVirtualMachines';
    try {
      for (const ent of fs.readdirSync(jvmRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const home = path.join(jvmRoot, ent.name, 'Contents', 'Home');
        const javaBin = path.join(home, 'bin', 'java');
        const javacBin = path.join(home, 'bin', 'javac');
        if (fs.existsSync(javaBin) && fs.existsSync(javacBin)) {
          candidates.push({ javaHome: home, javaBin, javacBin });
        }
      }
    } catch { /* ignore if absent or unreadable */ }
  }

  const byMajor = new Map();
  const seenBins = new Set();

  for (const c of candidates) {
    let dedupeKey = c.javaBin;
    try {
      if (path.isAbsolute(c.javaBin) && fs.existsSync(c.javaBin)) {
        dedupeKey = fs.realpathSync(c.javaBin);
      }
    } catch { /* ignore */ }
    if (seenBins.has(dedupeKey)) continue;
    seenBins.add(dedupeKey);

    const probe = probeJdkBins(c.javaBin, c.javacBin);
    if (probe && probe.major >= MIN_SUPPORTED_MAJOR && !byMajor.has(probe.major)) {
      byMajor.set(probe.major, {
        available: true,
        source: 'system',
        localInstalled: false,
        version: probe.version,
        major: probe.major,
        javaHome: c.javaHome,
        javaBin: c.javaBin,
        javacBin: c.javacBin,
        layout: 'system',
      });
    }
  }
  return [...byMajor.values()].sort((a, b) => a.major - b.major);
}

// Read the classfile major version of a class entry inside a JAR (used to verify agent compatibility).
function readClassMajorFromJar(jarPath, entryName) {
  try {
    const buf = fs.readFileSync(jarPath);
    let eocdOff = -1;
    const minOff = Math.max(0, buf.length - 65557);
    for (let i = buf.length - 22; i >= minOff; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) {
        eocdOff = i;
        break;
      }
    }
    if (eocdOff < 0) return null;
    const cdCount = buf.readUInt16LE(eocdOff + 10);
    let cdOff = buf.readUInt32LE(eocdOff + 16);
    for (let i = 0; i < cdCount && cdOff + 46 <= buf.length; i++) {
      if (buf.readUInt32LE(cdOff) !== 0x02014b50) break;
      const method = buf.readUInt16LE(cdOff + 10);
      const compSize = buf.readUInt32LE(cdOff + 20);
      const nameLen = buf.readUInt16LE(cdOff + 28);
      const extraLen = buf.readUInt16LE(cdOff + 30);
      const commentLen = buf.readUInt16LE(cdOff + 32);
      const localOff = buf.readUInt32LE(cdOff + 42);
      const name = buf.subarray(cdOff + 46, cdOff + 46 + nameLen).toString('utf8');
      cdOff += 46 + nameLen + extraLen + commentLen;
      if (name !== entryName) continue;
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const raw = buf.subarray(dataStart, dataStart + compSize);
      const data = method === 8 ? zlib.inflateRawSync(raw) : raw;
      if (data.length >= 8 && data.readUInt32BE(0) === 0xcafebabe) {
        return data.readUInt16BE(6);
      }
      return null;
    }
  } catch { /* ignore */ }
  return null;
}

function createJdkManager({
  repoRoot = DEFAULT_REPO_ROOT,
  localJdkDir = process.env.MLAB_LOCAL_JDK_DIR ? path.resolve(process.env.MLAB_LOCAL_JDK_DIR) : path.join(repoRoot, '.local-jdk'),
  agentJarPath = path.join(repoRoot, 'relay', 'assets', 'micronaut-lab-agent.jar'),
  allowSystemFallback = true,
  downloadScriptPath = null,
  buildAgentScriptPath = null,
} = {}) {
  let cachedInstalled = null;
  let cachedCheckedAt = 0;

  let downloading = false;
  let downloadingVersion = null;
  let progress = 0;
  let detail = '';
  let lastError = null;
  let downloadPromise = null;
  const progressListeners = new Set();

  const downloadScript = downloadScriptPath || path.join(repoRoot, 'scripts', 'download-jdk.mjs');
  const buildAgentScript = buildAgentScriptPath || path.join(repoRoot, 'scripts', 'build-agent.mjs');

  function invalidateCache() {
    cachedInstalled = null;
    cachedCheckedAt = 0;
  }

  function listInstalled({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && cachedInstalled && (now - cachedCheckedAt) < 10000) {
      const stillValid = cachedInstalled.every(
        (rt) => rt.source !== 'local-jdk' || (rt.javaBin && fs.existsSync(rt.javaBin))
      );
      if (stillValid) return cachedInstalled;
    }

    const byMajor = new Map();
    for (const loc of listLocalJdks(localJdkDir)) {
      byMajor.set(loc.major, loc);
    }
    if (allowSystemFallback) {
      for (const sys of listSystemJdks()) {
        if (!byMajor.has(sys.major)) {
          byMajor.set(sys.major, sys);
        }
      }
    }

    cachedInstalled = [...byMajor.values()].sort((a, b) => a.major - b.major);
    cachedCheckedAt = now;
    return cachedInstalled;
  }

  function selectDefaultRuntime(installed) {
    if (!installed || installed.length === 0) {
      return {
        available: false,
        source: 'none',
        localInstalled: false,
        version: null,
        major: 0,
        javaHome: null,
        javaBin: null,
        javacBin: null,
      };
    }
    const localDefault = installed.find((j) => j.major === DEFAULT_MAJOR && j.source === 'local-jdk');
    if (localDefault) return localDefault;
    const anyDefault = installed.find((j) => j.major === DEFAULT_MAJOR);
    if (anyDefault) return anyDefault;
    const localHighest = [...installed].reverse().find((j) => j.source === 'local-jdk');
    if (localHighest) return localHighest;
    return installed[installed.length - 1];
  }

  function resolveMatchingRuntime({
    minMajor = MIN_SUPPORTED_MAJOR,
    preferredMajor = null,
    exactMajor = null,
    forceRefresh = false,
  } = {}) {
    const installed = listInstalled({ forceRefresh });
    if (exactMajor !== null && exactMajor !== undefined) {
      const target = Number(exactMajor);
      return installed.find((j) => j.major === target) || null;
    }
    const floor = Math.max(MIN_SUPPORTED_MAJOR, Number(minMajor) || MIN_SUPPORTED_MAJOR);
    const compatible = installed.filter((j) => j.major >= floor);
    if (compatible.length === 0) return null;

    if (preferredMajor !== null && preferredMajor !== undefined) {
      const pref = Number(preferredMajor);
      const exactPref = compatible.find((j) => j.major === pref);
      if (exactPref) return exactPref;
      const newerPref = compatible.find((j) => j.major >= pref);
      if (newerPref) return newerPref;
      // Preferred is newer than installed, but an installed JDK still satisfies floor (e.g. minMajor=17, pref=21, installed=17)
      return compatible[compatible.length - 1];
    }

    const defMatch = compatible.find((j) => j.major === DEFAULT_MAJOR);
    if (defMatch) return defMatch;
    return compatible[0];
  }

  function recommendDownloadMajor({
    minMajor = MIN_SUPPORTED_MAJOR,
    preferredMajor = null,
    exactMajor = null,
  } = {}) {
    if (exactMajor !== null && exactMajor !== undefined) {
      return normalizeMajor(exactMajor);
    }
    const floor = Math.max(1, Number(minMajor) || MIN_SUPPORTED_MAJOR);
    if (preferredMajor !== null && preferredMajor !== undefined) {
      const pref = Number(preferredMajor);
      if (SUPPORTED_MAJORS.includes(pref) && pref >= floor) return pref;
    }
    if (floor <= DEFAULT_MAJOR) return DEFAULT_MAJOR;
    for (const m of SUPPORTED_MAJORS) {
      if (m >= floor) return m;
    }
    return SUPPORTED_MAJORS[SUPPORTED_MAJORS.length - 1];
  }

  function isAgentReady({ targetMajor = null } = {}) {
    try {
      const st = fs.statSync(agentJarPath);
      if (!st.isFile() || st.size <= 1024) return false;
      if (targetMajor !== null && targetMajor !== undefined) {
        const classMajor = readClassMajorFromJar(agentJarPath, 'dev/micronautlab/agent/MicronautLabAgent.class');
        if (classMajor && classMajor > Number(targetMajor) + 44) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function serializeInstalled(installed) {
    return installed.map((j) => ({
      major: j.major,
      version: j.version,
      source: j.source,
      localInstalled: j.source === 'local-jdk',
      javaBin: j.javaBin,
      javacBin: j.javacBin,
    }));
  }

  function getStatus({ forceRefresh = false } = {}) {
    const installed = listInstalled({ forceRefresh });
    const rt = selectDefaultRuntime(installed);
    const agentReady = isAgentReady();
    let statusDetail = detail;
    if (!downloading) {
      if (rt.available) {
        const majorsLabel = installed.map((j) => `Java ${j.major}`).join(', ');
        statusDetail = rt.source === 'local-jdk'
          ? `Local OpenJDK ${rt.version} ready (${majorsLabel})`
          : `System OpenJDK ${rt.version} available (${majorsLabel}; click Download to install project-local .local-jdk)`;
      } else {
        statusDetail = lastError || `OpenJDK ${DEFAULT_MAJOR} not installed locally`;
      }
    }
    return {
      available: rt.available,
      localInstalled: rt.source === 'local-jdk',
      downloading,
      downloadingVersion: downloading ? downloadingVersion : null,
      progress: downloading ? progress : (rt.available ? 1 : 0),
      detail: statusDetail,
      version: rt.version,
      major: rt.major || 0,
      source: rt.source,
      javaBin: rt.javaBin,
      javacBin: rt.javacBin,
      agentReady,
      error: lastError,
      defaultMajor: DEFAULT_MAJOR,
      supportedMajors: [...SUPPORTED_MAJORS],
      installedVersions: serializeInstalled(installed),
    };
  }

  function ensureAgentBuilt({ targetMajor = null, forceRebuild = false } = {}) {
    if (!forceRebuild && isAgentReady({ targetMajor })) {
      return { ok: true, agentJarPath, built: false };
    }
    if (!fs.existsSync(buildAgentScript)) {
      throw new Error(`Agent build script not found: ${buildAgentScript}`);
    }
    const env = { ...process.env, MLAB_LOCAL_JDK_DIR: localJdkDir };
    const res = spawnSync(process.execPath, [buildAgentScript, '--json', '--out', agentJarPath], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      timeout: 60000,
    });
    if (res.status !== 0) {
      const msg = (res.stderr || res.stdout || '').trim() || `exit code ${res.status}`;
      throw new Error(`Failed to build Micronaut Lab Java agent: ${msg}`);
    }
    if (!isAgentReady({ targetMajor })) {
      throw new Error('Agent build completed but micronaut-lab-agent.jar was not produced or is incompatible');
    }
    return { ok: true, agentJarPath, built: true };
  }

  function emitProgress(ev) {
    for (const fn of [...progressListeners]) {
      try { fn(ev); } catch { /* ignore listener error */ }
    }
  }

  function startDownload({ version = DEFAULT_MAJOR, force = false, onProgress = null } = {}) {
    const targetMajor = normalizeMajor(version, DEFAULT_MAJOR);

    if (downloading && downloadPromise) {
      if (downloadingVersion === targetMajor) {
        if (typeof onProgress === 'function') progressListeners.add(onProgress);
        return { started: false, version: targetMajor, status: getStatus(), promise: downloadPromise };
      }
      throw codedError(
        `OpenJDK ${downloadingVersion} download is already in progress. Wait for it to finish before downloading OpenJDK ${targetMajor}.`,
        409,
        { downloadingVersion, status: getStatus() }
      );
    }

    const existingLocal = listLocalJdks(localJdkDir).find((j) => j.major === targetMajor);
    if (existingLocal && !force) {
      invalidateCache();
      try { ensureAgentBuilt({ targetMajor }); } catch { /* report via agentReady */ }
      const st = getStatus({ forceRefresh: true });
      if (typeof onProgress === 'function') {
        onProgress({ phase: 'ready', progress: 1, detail: `Local OpenJDK ${existingLocal.version} already installed`, downloadingVersion: targetMajor });
      }
      return { started: false, version: targetMajor, status: st, promise: Promise.resolve(st) };
    }

    downloading = true;
    downloadingVersion = targetMajor;
    progress = 0.02;
    detail = `Starting OpenJDK ${targetMajor} download…`;
    lastError = null;
    progressListeners.clear();
    if (typeof onProgress === 'function') progressListeners.add(onProgress);

    emitProgress({ phase: 'starting', progress, detail, downloadingVersion: targetMajor });

    downloadPromise = new Promise((resolve, reject) => {
      const args = [downloadScript, '--version', String(targetMajor), '--progress-json', '--dir', localJdkDir];
      if (force) args.push('--force');
      const child = spawn(process.execPath, args, {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdoutBuf = '';
      let stderrBuf = '';

      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.t === 'progress') {
              progress = Number(ev.progress) || progress;
              detail = String(ev.detail || detail);
              emitProgress({
                phase: ev.phase || 'downloading',
                progress,
                detail,
                downloadingVersion: targetMajor,
              });
            } else if (ev.t === 'error') {
              lastError = String(ev.message || `OpenJDK ${targetMajor} download failed`);
            }
          } catch { /* ignore non-JSON line */ }
        }
      });

      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        downloading = false;
        downloadingVersion = null;
        lastError = err.message;
        detail = `Download error: ${err.message}`;
        downloadPromise = null;
        progressListeners.clear();
        reject(err);
      });

      child.on('close', (code) => {
        invalidateCache();
        if (code === 0) {
          try {
            detail = 'Building Micronaut Lab Java agent…';
            progress = 0.96;
            emitProgress({ phase: 'agent', progress, detail, downloadingVersion: targetMajor });
            ensureAgentBuilt({ targetMajor });
          } catch (err) {
            lastError = err.message;
          }
          downloading = false;
          downloadingVersion = null;
          progress = 1;
          const st = getStatus({ forceRefresh: true });
          detail = st.detail;
          emitProgress({ phase: 'ready', progress: 1, detail: `OpenJDK ${targetMajor} ready`, downloadingVersion: targetMajor });
          downloadPromise = null;
          progressListeners.clear();
          resolve(st);
        } else {
          downloading = false;
          downloadingVersion = null;
          lastError = lastError || stderrBuf.trim() || `download-jdk exited with code ${code}`;
          detail = lastError;
          downloadPromise = null;
          progressListeners.clear();
          reject(new Error(lastError));
        }
      });
    });

    // Prevent unhandled rejection when caller polls GET /local-java/status instead of awaiting promise
    downloadPromise.catch(() => {});
    return { started: true, version: targetMajor, status: getStatus(), promise: downloadPromise };
  }

  async function ensureRuntime({
    minMajor = MIN_SUPPORTED_MAJOR,
    preferredMajor = null,
    exactMajor = null,
    autoDownload = false,
    onProgress = () => {},
  } = {}) {
    const floor = Math.max(MIN_SUPPORTED_MAJOR, Number(minMajor) || MIN_SUPPORTED_MAJOR);
    const maxSupported = SUPPORTED_MAJORS[SUPPORTED_MAJORS.length - 1];

    const existing = resolveMatchingRuntime({ minMajor: floor, preferredMajor, exactMajor, forceRefresh: true });
    if (existing) {
      ensureAgentBuilt({ targetMajor: existing.major });
      return { ...existing, agentJarPath, downloaded: false };
    }

    if (exactMajor === null && floor > maxSupported) {
      throw codedError(
        `JAR requires Java ${floor}, which is newer than the highest supported Adoptium LTS release (Java ${maxSupported}).`,
        400
      );
    }

    const targetMajor = recommendDownloadMajor({ minMajor: floor, preferredMajor, exactMajor });

    if (!autoDownload) {
      const installed = listInstalled({ forceRefresh: false });
      const haveLabel = installed.length
        ? installed.map((j) => `OpenJDK ${j.major} (${j.version})`).join(', ')
        : 'none installed';
      const reqLabel = exactMajor !== null && exactMajor !== undefined
        ? `OpenJDK ${exactMajor}`
        : `OpenJDK ${floor}+ (recommended Java ${targetMajor})`;
      throw codedError(
        `Required Java runner ${reqLabel} is not available (installed: ${haveLabel}). `
        + `Download OpenJDK ${targetMajor} via POST /local-java/download {"version": ${targetMajor}} `
        + `or \`node scripts/download-jdk.mjs --version ${targetMajor}\`, or start with autoDownload: true.`,
        412,
        { requiredMajor: floor, recommendedMajor: targetMajor }
      );
    }

    onProgress({
      phase: 'jdk-download',
      progress: 0.02,
      detail: `Downloading OpenJDK ${targetMajor} runner…`,
      downloadingVersion: targetMajor,
    });
    const dl = startDownload({
      version: targetMajor,
      onProgress: (ev) => onProgress({ ...ev, phase: 'jdk-download' }),
    });
    await dl.promise;

    const resolved = resolveMatchingRuntime({ minMajor: floor, preferredMajor, exactMajor, forceRefresh: true });
    if (!resolved) {
      throw new Error(`OpenJDK ${targetMajor} finished downloading but could not be verified as a compatible runtime.`);
    }
    ensureAgentBuilt({ targetMajor: resolved.major });
    return { ...resolved, agentJarPath, downloaded: true };
  }

  function resolveRuntime(opts = {}) {
    const rt = resolveMatchingRuntime({
      minMajor: opts.minMajor ?? MIN_SUPPORTED_MAJOR,
      preferredMajor: opts.preferredMajor ?? (opts.exactMajor ? null : DEFAULT_MAJOR),
      exactMajor: opts.exactMajor ?? null,
      forceRefresh: true,
    });
    if (!rt || !rt.javaBin) {
      const target = recommendDownloadMajor({
        minMajor: opts.minMajor ?? MIN_SUPPORTED_MAJOR,
        preferredMajor: opts.preferredMajor ?? null,
        exactMajor: opts.exactMajor ?? null,
      });
      throw new Error(
        `Local OpenJDK ${target} is not available. Click "Download local Java" or run \`node scripts/download-jdk.mjs --version ${target}\`.`
      );
    }
    ensureAgentBuilt({ targetMajor: rt.major });
    return {
      ...rt,
      agentJarPath,
    };
  }

  return {
    getStatus,
    listInstalled,
    resolveMatchingRuntime,
    recommendDownloadMajor,
    startDownload,
    ensureRuntime,
    ensureAgentBuilt,
    resolveRuntime,
    invalidateCache,
    localJdkDir,
    agentJarPath,
    supportedMajors: [...SUPPORTED_MAJORS],
    defaultMajor: DEFAULT_MAJOR,
  };
}

module.exports = {
  createJdkManager,
  locateJdkHomeInDir,
  locateSingleJdkHome,
  listLocalJdks,
  normalizeMajor,
  SUPPORTED_MAJORS,
  DEFAULT_MAJOR,
};
