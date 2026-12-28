'use strict';
// Local OpenJDK 21 runtime & Java agent manager for Micronaut Browser Lab Relay.
// Inspects <repo>/.local-jdk/ (with optional system JDK 21 fallback), triggers scripts/download-jdk.mjs
// on demand with live progress tracking, and auto-builds relay/assets/micronaut-lab-agent.jar if missing.

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

function exeName(base) {
  return process.platform === 'win32' ? `${base}.exe` : base;
}

function locateJdkHomeInDir(rootDir) {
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
    } catch { /* ignore */ }
  }

  if (hasBins(rootDir)) return rootDir;
  if (hasBins(path.join(rootDir, 'Contents', 'Home'))) return path.join(rootDir, 'Contents', 'Home');

  let entries = [];
  try { entries = fs.readdirSync(rootDir, { withFileTypes: true }); } catch { return null; }
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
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

function findSystemJdk21() {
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

  for (const c of candidates) {
    const probe = probeJdkBins(c.javaBin, c.javacBin);
    if (probe && probe.major >= 21) {
      return {
        available: true,
        source: 'system',
        version: probe.version,
        major: probe.major,
        javaHome: c.javaHome,
        javaBin: c.javaBin,
        javacBin: c.javacBin,
      };
    }
  }
  return null;
}

function createJdkManager({
  repoRoot = DEFAULT_REPO_ROOT,
  localJdkDir = process.env.MLAB_LOCAL_JDK_DIR ? path.resolve(process.env.MLAB_LOCAL_JDK_DIR) : path.join(repoRoot, '.local-jdk'),
  agentJarPath = path.join(repoRoot, 'relay', 'assets', 'micronaut-lab-agent.jar'),
  allowSystemFallback = true,
} = {}) {
  let cachedRuntime = null;
  let cachedCheckedAt = 0;

  let downloading = false;
  let progress = 0;
  let detail = '';
  let lastError = null;
  let downloadPromise = null;

  const downloadScript = path.join(repoRoot, 'scripts', 'download-jdk.mjs');
  const buildAgentScript = path.join(repoRoot, 'scripts', 'build-agent.mjs');

  function invalidateCache() {
    cachedRuntime = null;
    cachedCheckedAt = 0;
  }

  function detectRuntime({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && cachedRuntime && (now - cachedCheckedAt) < 10000) {
      if (cachedRuntime.source !== 'local-jdk' || (cachedRuntime.javaBin && fs.existsSync(cachedRuntime.javaBin))) {
        return cachedRuntime;
      }
    }

    // 1. Prefer project-local .local-jdk/
    const localHome = locateJdkHomeInDir(localJdkDir);
    if (localHome) {
      const javaBin = path.join(localHome, 'bin', exeName('java'));
      const javacBin = path.join(localHome, 'bin', exeName('javac'));
      const probe = probeJdkBins(javaBin, javacBin);
      if (probe && probe.major >= 21) {
        cachedRuntime = {
          available: true,
          source: 'local-jdk',
          version: probe.version,
          major: probe.major,
          javaHome: localHome,
          javaBin,
          javacBin,
        };
        cachedCheckedAt = now;
        return cachedRuntime;
      }
    }

    // 2. Optional system JDK 21+ fallback
    if (allowSystemFallback) {
      const sys = findSystemJdk21();
      if (sys) {
        cachedRuntime = sys;
        cachedCheckedAt = now;
        return cachedRuntime;
      }
    }

    cachedRuntime = {
      available: false,
      source: 'none',
      version: null,
      major: 0,
      javaHome: null,
      javaBin: null,
      javacBin: null,
    };
    cachedCheckedAt = now;
    return cachedRuntime;
  }

  function isAgentReady() {
    try {
      const st = fs.statSync(agentJarPath);
      return st.isFile() && st.size > 1024;
    } catch {
      return false;
    }
  }

  function getStatus({ forceRefresh = false } = {}) {
    const rt = detectRuntime({ forceRefresh });
    const agentReady = isAgentReady();
    let statusDetail = detail;
    if (!downloading) {
      if (rt.available) {
        statusDetail = rt.source === 'local-jdk'
          ? `Local OpenJDK ${rt.version} ready`
          : `System OpenJDK ${rt.version} available (click Download to install project-local .local-jdk)`;
      } else {
        statusDetail = lastError || 'OpenJDK 21 not installed locally';
      }
    }
    return {
      available: rt.available,
      localInstalled: rt.source === 'local-jdk',
      downloading,
      progress: downloading ? progress : (rt.available ? 1 : 0),
      detail: statusDetail,
      version: rt.version,
      source: rt.source,
      javaBin: rt.javaBin,
      javacBin: rt.javacBin,
      agentReady,
      error: lastError,
    };
  }

  function ensureAgentBuilt() {
    if (isAgentReady()) return { ok: true, agentJarPath, built: false };
    if (!fs.existsSync(buildAgentScript)) {
      throw new Error(`Agent build script not found: ${buildAgentScript}`);
    }
    const env = { ...process.env, MLAB_LOCAL_JDK_DIR: localJdkDir };
    const res = spawnSync(process.execPath, [buildAgentScript, '--json'], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      timeout: 60000,
    });
    if (res.status !== 0) {
      const msg = (res.stderr || res.stdout || '').trim() || `exit code ${res.status}`;
      throw new Error(`Failed to build Micronaut Lab Java agent: ${msg}`);
    }
    if (!isAgentReady()) {
      throw new Error('Agent build completed but micronaut-lab-agent.jar was not produced');
    }
    return { ok: true, agentJarPath, built: true };
  }

  function startDownload({ force = false } = {}) {
    if (downloading && downloadPromise) {
      return { started: false, status: getStatus(), promise: downloadPromise };
    }
    const existingLocal = locateJdkHomeInDir(localJdkDir);
    if (existingLocal && !force) {
      invalidateCache();
      try { ensureAgentBuilt(); } catch { /* report via agentReady */ }
      return { started: false, status: getStatus({ forceRefresh: true }), promise: Promise.resolve(getStatus()) };
    }

    downloading = true;
    progress = 0.02;
    detail = 'Starting OpenJDK 21 download…';
    lastError = null;

    downloadPromise = new Promise((resolve, reject) => {
      const args = [downloadScript, '--progress-json', '--dir', localJdkDir];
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
            } else if (ev.t === 'error') {
              lastError = String(ev.message || 'Download failed');
            }
          } catch { /* ignore non-JSON line */ }
        }
      });

      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        downloading = false;
        lastError = err.message;
        detail = `Download error: ${err.message}`;
        downloadPromise = null;
        reject(err);
      });

      child.on('close', (code) => {
        invalidateCache();
        if (code === 0) {
          try {
            detail = 'Building Micronaut Lab Java agent…';
            progress = 0.96;
            ensureAgentBuilt();
          } catch (err) {
            lastError = err.message;
          }
          downloading = false;
          progress = 1;
          const st = getStatus({ forceRefresh: true });
          detail = st.detail;
          downloadPromise = null;
          resolve(st);
        } else {
          downloading = false;
          lastError = lastError || stderrBuf.trim() || `download-jdk exited with code ${code}`;
          detail = lastError;
          downloadPromise = null;
          reject(new Error(lastError));
        }
      });
    });

    // Prevent unhandled rejection when caller polls GET /local-java/status instead of awaiting promise
    downloadPromise.catch(() => {});
    return { started: true, status: getStatus(), promise: downloadPromise };
  }

  function resolveRuntime() {
    const rt = detectRuntime({ forceRefresh: true });
    if (!rt.available || !rt.javaBin) {
      throw new Error('Local OpenJDK 21 is not available. Click "Download local Java" or run `node scripts/download-jdk.mjs`.');
    }
    ensureAgentBuilt();
    return {
      ...rt,
      agentJarPath,
    };
  }

  return {
    getStatus,
    startDownload,
    ensureAgentBuilt,
    resolveRuntime,
    invalidateCache,
    localJdkDir,
    agentJarPath,
  };
}

module.exports = { createJdkManager, locateJdkHomeInDir };
