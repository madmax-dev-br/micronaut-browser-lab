#!/usr/bin/env node
// Standalone zero-dependency OpenJDK LTS (Adoptium Temurin) local multi-version installer.
// Downloads and verifies OpenJDK 17 / 21 / 25 JDK into <repo>/.local-jdk/jdk-<major>/
// (while remaining backward-compatible with an existing root <repo>/.local-jdk/ installation).
//
// Flags:
//   --version <major>  Java LTS major version to install/check (17, 21, 25; default: 21)
//   --list             List all locally installed OpenJDK versions
//   --check            Verify whether local JDK (or --version <major>) is installed (exit 0 if yes, 1 if no)
//   --json             Print status/result as JSON to stdout
//   --progress-json    Emit NDJSON progress lines { t, phase, progress, detail, version } to stdout
//   --force            Re-download even if already installed
//   --dir <path>       Override base destination directory (defaults to <repo>/.local-jdk)

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_JDK_DIR = process.env.MLAB_LOCAL_JDK_DIR
  ? resolve(process.env.MLAB_LOCAL_JDK_DIR)
  : resolve(REPO_ROOT, '.local-jdk');

export const SUPPORTED_MAJORS = [17, 21, 25];
export const DEFAULT_MAJOR = 21;

const ADOPTIUM_API_ORIGIN = 'https://api.adoptium.net/v3/assets/latest';
const META_FILENAME = 'jdk-meta.json';
const VERSION_CONTAINER_RE = /^jdk-(\d+)$/;

export function normalizeMajor(value, fallback = DEFAULT_MAJOR) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isInteger(num) || !SUPPORTED_MAJORS.includes(num)) {
    throw new Error(
      `Unsupported OpenJDK major version "${value}". Supported LTS versions: ${SUPPORTED_MAJORS.join(', ')}`
    );
  }
  return num;
}

export function versionDirFor(jdkDir = DEFAULT_JDK_DIR, major = DEFAULT_MAJOR) {
  return join(jdkDir, `jdk-${normalizeMajor(major)}`);
}

export function resolvePlatformTarget(platform = process.platform, arch = process.arch) {
  let os;
  if (platform === 'darwin') os = 'mac';
  else if (platform === 'linux') os = 'linux';
  else if (platform === 'win32') os = 'windows';
  else throw new Error(`Unsupported OS for local OpenJDK download: ${platform}`);

  let cpu;
  if (arch === 'arm64' || arch === 'aarch64') cpu = 'aarch64';
  else if (arch === 'x64' || arch === 'amd64') cpu = 'x64';
  else throw new Error(`Unsupported CPU architecture for local OpenJDK download: ${arch}`);

  if (os === 'windows' && cpu !== 'x64') {
    throw new Error(`Unsupported Windows architecture: ${arch} (supported: x64)`);
  }

  return { os, arch: cpu, isWindows: os === 'windows' };
}

function exeName(base, isWindows = process.platform === 'win32') {
  return isWindows ? `${base}.exe` : base;
}

// Locate a single JDK home directly inside `rootDir` (without descending into multi-version `jdk-<major>` containers).
export function locateSingleJdkHome(rootDir, isWindows = process.platform === 'win32') {
  if (!rootDir || !existsSync(rootDir)) return null;
  const javaExe = exeName('java', isWindows);
  const javacExe = exeName('javac', isWindows);

  const hasBins = (candidate) =>
    existsSync(join(candidate, 'bin', javaExe)) && existsSync(join(candidate, 'bin', javacExe));

  // 1. Check metadata pointer first if present
  const metaPath = join(rootDir, META_FILENAME);
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      if (meta && typeof meta.relativeHome === 'string') {
        const candidate = resolve(rootDir, meta.relativeHome);
        if (hasBins(candidate)) return candidate;
      }
    } catch { /* ignore stale metadata */ }
  }

  // 2. Direct layout: <root>/bin/java or <root>/Contents/Home/bin/java
  if (hasBins(rootDir)) return rootDir;
  if (hasBins(join(rootDir, 'Contents', 'Home'))) return join(rootDir, 'Contents', 'Home');

  // 3. One-level nested extracted archive root (e.g. jdk-21.0.13.1+2[/Contents/Home]),
  // skipping multi-version container dirs like `jdk-17`, `jdk-21`, `jdk-25`.
  let entries = [];
  try { entries = readdirSync(rootDir, { withFileTypes: true }); } catch { return null; }
  for (const ent of entries) {
    if ((!ent.isDirectory() && !ent.isSymbolicLink()) || ent.name.startsWith('.') || VERSION_CONTAINER_RE.test(ent.name)) continue;
    const sub = join(rootDir, ent.name);
    if (hasBins(sub)) return sub;
    const macHome = join(sub, 'Contents', 'Home');
    if (hasBins(macHome)) return macHome;
  }
  return null;
}

export function probeJavaBinary(javaBin, javacBin) {
  if (!javaBin || !javacBin || !existsSync(javaBin) || !existsSync(javacBin)) {
    return null;
  }
  const jRes = spawnSync(javaBin, ['-version'], { encoding: 'utf8', timeout: 10000 });
  if (jRes.status !== 0) return null;
  const output = `${jRes.stderr || ''}\n${jRes.stdout || ''}`.trim();
  const verMatch = output.match(/version\s+"([^"]+)"/);
  const version = verMatch ? verMatch[1] : output.split('\n')[0] || 'unknown';

  const jcRes = spawnSync(javacBin, ['-version'], { encoding: 'utf8', timeout: 10000 });
  if (jcRes.status !== 0) return null;
  const javacOutput = `${jcRes.stdout || ''}\n${jcRes.stderr || ''}`.trim();

  const majorMatch = version.match(/^(\d+)/);
  const major = majorMatch ? parseInt(majorMatch[1], 10) : 0;

  return {
    version,
    major,
    javaOutput: output.split('\n')[0] || version,
    javacOutput: javacOutput.split('\n')[0] || '',
  };
}

// Discover all valid local JDKs under `jdkDir`: both versioned `.local-jdk/jdk-<major>/`
// and legacy root `.local-jdk/` installations, deduplicated by major (preferring versioned layout).
export function listLocalJdks(jdkDir = DEFAULT_JDK_DIR) {
  if (!jdkDir || !existsSync(jdkDir)) return [];
  const isWindows = process.platform === 'win32';
  const byMajor = new Map();

  const probeCandidate = (javaHome, layout) => {
    if (!javaHome) return;
    const javaBin = join(javaHome, 'bin', exeName('java', isWindows));
    const javacBin = join(javaHome, 'bin', exeName('javac', isWindows));
    const probe = probeJavaBinary(javaBin, javacBin);
    if (!probe || probe.major < 1) return;
    if (!byMajor.has(probe.major) || layout === 'versioned') {
      byMajor.set(probe.major, {
        major: probe.major,
        version: probe.version,
        source: 'local-jdk',
        localInstalled: true,
        javaHome,
        javaBin,
        javacBin,
        layout,
      });
    }
  };

  // 1. Scan multi-version subdirectories: <jdkDir>/jdk-<major>/
  let entries = [];
  try { entries = readdirSync(jdkDir, { withFileTypes: true }); } catch { entries = []; }
  for (const ent of entries) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    if (!VERSION_CONTAINER_RE.test(ent.name)) continue;
    const home = locateSingleJdkHome(join(jdkDir, ent.name), isWindows);
    probeCandidate(home, 'versioned');
  }

  // 2. Scan legacy root layout: <jdkDir>/jdk-meta.json or <jdkDir>/jdk-21.0.x[/Contents/Home]
  const legacyHome = locateSingleJdkHome(jdkDir, isWindows);
  if (legacyHome) {
    probeCandidate(legacyHome, 'legacy-root');
  }

  return [...byMajor.values()].sort((a, b) => a.major - b.major);
}

export function locateJdkHomeInDir(rootDir, isWindows = process.platform === 'win32', { version = null } = {}) {
  if (!rootDir || !existsSync(rootDir)) return null;
  if (version !== null && version !== undefined) {
    const targetMajor = Number(version);
    const versionedHome = locateSingleJdkHome(join(rootDir, `jdk-${targetMajor}`), isWindows);
    if (versionedHome) return versionedHome;
    const legacyHome = locateSingleJdkHome(rootDir, isWindows);
    if (legacyHome) {
      const probe = probeJavaBinary(
        join(legacyHome, 'bin', exeName('java', isWindows)),
        join(legacyHome, 'bin', exeName('javac', isWindows))
      );
      if (probe && probe.major === targetMajor) return legacyHome;
    }
    return null;
  }

  // Prefer default major versioned dir, then legacy root, then highest versioned dir
  const defaultVersioned = locateSingleJdkHome(join(rootDir, `jdk-${DEFAULT_MAJOR}`), isWindows);
  if (defaultVersioned) return defaultVersioned;

  const legacyHome = locateSingleJdkHome(rootDir, isWindows);
  if (legacyHome) return legacyHome;

  let entries = [];
  try { entries = readdirSync(rootDir, { withFileTypes: true }); } catch { return null; }
  const versionDirs = entries
    .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && VERSION_CONTAINER_RE.test(e.name))
    .map((e) => ({ name: e.name, major: parseInt(e.name.slice(4), 10) }))
    .sort((a, b) => b.major - a.major);

  for (const vd of versionDirs) {
    const home = locateSingleJdkHome(join(rootDir, vd.name), isWindows);
    if (home) return home;
  }
  return null;
}

export function inspectLocalJdk(jdkDir = DEFAULT_JDK_DIR, { version = null } = {}) {
  const installed = listLocalJdks(jdkDir);
  let selected = null;
  if (version !== null && version !== undefined) {
    const targetMajor = normalizeMajor(version);
    selected = installed.find((j) => j.major === targetMajor) || null;
  } else {
    selected = installed.find((j) => j.major === DEFAULT_MAJOR)
      || (installed.length ? installed[installed.length - 1] : null);
  }

  const base = {
    platform: process.platform,
    arch: process.arch,
    defaultMajor: DEFAULT_MAJOR,
    supportedMajors: [...SUPPORTED_MAJORS],
    installedVersions: installed,
  };

  if (!selected) {
    return {
      available: false,
      source: 'none',
      version: null,
      major: 0,
      javaHome: null,
      javaBin: null,
      javacBin: null,
      ...base,
    };
  }
  return {
    available: true,
    source: 'local-jdk',
    version: selected.version,
    major: selected.major,
    javaHome: selected.javaHome,
    javaBin: selected.javaBin,
    javacBin: selected.javacBin,
    layout: selected.layout,
    ...base,
  };
}

async function fetchReleaseMetadata({ os, arch, major = DEFAULT_MAJOR }) {
  const url = `${ADOPTIUM_API_ORIGIN}/${major}/hotspot?image_type=jdk&os=${encodeURIComponent(os)}&architecture=${encodeURIComponent(arch)}&vendor=eclipse`;
  const resp = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'micronaut-browser-lab/0.2' },
    signal: AbortSignal.timeout(30000),
  });
  if (!resp.ok) {
    throw new Error(`Adoptium API returned HTTP ${resp.status} for OpenJDK ${major} (${os}/${arch})`);
  }
  const list = await resp.json();
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`No Adoptium Temurin OpenJDK ${major} assets found for ${os}/${arch}`);
  }
  const asset = list.find((a) => a?.binary?.package?.link && a?.binary?.package?.checksum) || list[0];
  const pkg = asset?.binary?.package;
  if (!pkg?.link || !pkg?.checksum) {
    throw new Error(`Adoptium release metadata for OpenJDK ${major} is missing package link or SHA-256 checksum`);
  }
  return {
    major,
    releaseName: asset.release_name || asset.version?.openjdk_version || `jdk-${major}`,
    openjdkVersion: asset.version?.openjdk_version || asset.release_name || String(major),
    name: pkg.name,
    link: pkg.link,
    checksum: String(pkg.checksum).trim().toLowerCase(),
    size: Number(pkg.size) || 0,
  };
}

async function downloadAndHash(url, destPath, expectedSize, major, onProgress) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'micronaut-browser-lab/0.2' },
    redirect: 'follow',
  });
  if (!resp.ok || !resp.body) {
    throw new Error(`Failed to download OpenJDK ${major} archive: HTTP ${resp.status}`);
  }
  const totalBytes = Number(resp.headers.get('content-length')) || expectedSize || 0;
  const hash = createHash('sha256');
  const out = createWriteStream(destPath, { mode: 0o600 });
  let downloaded = 0;
  let lastEmit = 0;

  try {
    const reader = resp.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      hash.update(buf);
      if (!out.write(buf)) {
        await new Promise((res, rej) => {
          const onDrain = () => { out.off('error', onErr); res(); };
          const onErr = (e) => { out.off('drain', onDrain); rej(e); };
          out.once('drain', onDrain);
          out.once('error', onErr);
        });
      }
      downloaded += buf.length;
      const now = Date.now();
      if (now - lastEmit >= 200) {
        lastEmit = now;
        const frac = totalBytes > 0 ? Math.min(1, downloaded / totalBytes) : 0;
        const mb = (downloaded / (1024 * 1024)).toFixed(1);
        const totalMb = totalBytes > 0 ? ` / ${(totalBytes / (1024 * 1024)).toFixed(1)} MiB` : ' MiB';
        onProgress('downloading', 0.1 + frac * 0.65, `Downloading OpenJDK ${major} (${mb}${totalMb})…`);
      }
    }
    await new Promise((res, rej) => {
      const onFinish = () => { out.off('error', onErr); res(); };
      const onErr = (e) => { out.off('finish', onFinish); rej(e); };
      out.once('error', onErr);
      out.end(onFinish);
    });
  } catch (err) {
    try { out.destroy(); } catch { /* ignore */ }
    throw err;
  }
  return { sha256: hash.digest('hex'), bytes: downloaded };
}

function extractArchive(archivePath, destDir, isWindows) {
  mkdirSync(destDir, { recursive: true });
  if (archivePath.endsWith('.tar.gz') || archivePath.endsWith('.tgz')) {
    execFileSync('tar', ['-xzf', archivePath, '-C', destDir], { stdio: 'pipe' });
    return;
  }
  if (archivePath.endsWith('.zip')) {
    if (isWindows) {
      execFileSync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
      ], { stdio: 'pipe' });
    } else {
      execFileSync('unzip', ['-q', '-o', archivePath, '-d', destDir], { stdio: 'pipe' });
    }
    return;
  }
  throw new Error(`Unsupported OpenJDK archive format: ${archivePath}`);
}

export async function downloadLocalJdk({
  jdkDir = DEFAULT_JDK_DIR,
  version = DEFAULT_MAJOR,
  force = false,
  onProgress = () => {},
} = {}) {
  const major = normalizeMajor(version);
  const existing = inspectLocalJdk(jdkDir, { version: major });
  if (existing.available && !force) {
    onProgress('ready', 1, `Local OpenJDK ${existing.version} already installed`);
    return { ...existing, downloaded: false };
  }

  const target = resolvePlatformTarget();
  onProgress('metadata', 0.05, `Querying Adoptium Temurin OpenJDK ${major} for ${target.os}/${target.arch}…`);
  const release = await fetchReleaseMetadata({ ...target, major });

  // Install into per-version subdirectory <jdkDir>/jdk-<major>/ without disturbing other versions.
  const targetDir = versionDirFor(jdkDir, major);
  mkdirSync(targetDir, { recursive: true });
  const stageDir = join(targetDir, `.stage-${process.pid}-${Date.now()}`);
  mkdirSync(stageDir, { recursive: true });
  const archiveName = release.name || (target.isWindows ? `temurin-${major}.zip` : `temurin-${major}.tar.gz`);
  const archivePath = join(stageDir, archiveName);

  try {
    onProgress('downloading', 0.1, `Downloading ${archiveName} (${release.releaseName})…`);
    const { sha256 } = await downloadAndHash(release.link, archivePath, release.size, major, onProgress);

    onProgress('verifying', 0.78, `Verifying SHA-256 checksum for OpenJDK ${major}…`);
    if (sha256 !== release.checksum) {
      throw new Error(`SHA-256 mismatch for ${archiveName}: expected ${release.checksum}, got ${sha256}`);
    }

    onProgress('extracting', 0.82, `Extracting ${archiveName}…`);
    const extractDir = join(stageDir, 'extracted');
    extractArchive(archivePath, extractDir, target.isWindows);

    // Clear previous contents only inside targetDir (leaving sibling jdk-<other>/ and legacy root intact)
    for (const ent of readdirSync(targetDir)) {
      const full = join(targetDir, ent);
      if (full === stageDir) continue;
      rmSync(full, { recursive: true, force: true });
    }

    const extractedEntries = readdirSync(extractDir);
    if (extractedEntries.length === 0) {
      throw new Error('Extracted OpenJDK archive was empty');
    }
    for (const ent of extractedEntries) {
      renameSync(join(extractDir, ent), join(targetDir, ent));
    }

    onProgress('verifying-bins', 0.94, `Verifying OpenJDK ${major} bin/java and bin/javac…`);
    const javaHome = locateSingleJdkHome(targetDir, target.isWindows);
    if (!javaHome) {
      throw new Error('Extracted archive did not contain bin/java and bin/javac');
    }
    const relHome = relative(targetDir, javaHome) || '.';
    const javaBin = join(javaHome, 'bin', exeName('java', target.isWindows));
    const javacBin = join(javaHome, 'bin', exeName('javac', target.isWindows));
    const probe = probeJavaBinary(javaBin, javacBin);
    if (!probe) {
      throw new Error(`Downloaded JDK binaries failed verification (${javaBin})`);
    }
    if (probe.major !== major) {
      throw new Error(`Expected OpenJDK ${major}, got ${probe.version} (major ${probe.major})`);
    }

    // Store ONLY relative path & metadata (no absolute home-dir paths)
    writeFileSync(
      join(targetDir, META_FILENAME),
      JSON.stringify({
        vendor: 'Adoptium Temurin',
        releaseName: release.releaseName,
        version: probe.version,
        major: probe.major,
        os: target.os,
        arch: target.arch,
        sha256,
        relativeHome: relHome,
        installedAt: new Date().toISOString(),
      }, null, 2) + '\n',
      'utf8'
    );

    const installedVersions = listLocalJdks(jdkDir);
    onProgress('ready', 1, `Installed OpenJDK ${probe.version}`);
    return {
      available: true,
      downloaded: true,
      source: 'local-jdk',
      version: probe.version,
      major: probe.major,
      javaHome,
      javaBin,
      javacBin,
      layout: 'versioned',
      platform: process.platform,
      arch: process.arch,
      defaultMajor: DEFAULT_MAJOR,
      supportedMajors: [...SUPPORTED_MAJORS],
      installedVersions,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const opts = {
    check: false,
    list: false,
    json: false,
    progressJson: false,
    force: false,
    version: null,
    dir: DEFAULT_JDK_DIR,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') opts.check = true;
    else if (a === '--list') opts.list = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--progress-json') opts.progressJson = true;
    else if (a === '--force') opts.force = true;
    else if ((a === '--version' || a === '-v') && argv[i + 1]) opts.version = argv[++i];
    else if (a.startsWith('--version=')) opts.version = a.slice('--version='.length);
    else if (a === '--dir' && argv[i + 1]) opts.dir = resolve(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: node scripts/download-jdk.mjs [--version <${SUPPORTED_MAJORS.join('|')}>] [--list] [--check] [--json] [--progress-json] [--force] [--dir <path>]`);
      process.exit(0);
    }
  }
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.list) {
    const installedVersions = listLocalJdks(opts.dir);
    const payload = {
      defaultMajor: DEFAULT_MAJOR,
      supportedMajors: [...SUPPORTED_MAJORS],
      installedVersions,
    };
    if (opts.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else if (installedVersions.length === 0) {
      console.log(`No local OpenJDK installations found. Supported LTS versions: ${SUPPORTED_MAJORS.join(', ')}.`);
    } else {
      for (const j of installedVersions) {
        console.log(`OpenJDK ${j.major} (${j.version}) [${j.layout}] ${j.javaBin}`);
      }
    }
    process.exit(0);
  }

  if (opts.check) {
    try {
      const requestedVersion = opts.version !== null ? normalizeMajor(opts.version) : null;
      const info = inspectLocalJdk(opts.dir, { version: requestedVersion });
      if (opts.json) {
        console.log(JSON.stringify(info, null, 2));
      } else if (info.available) {
        console.log(`Local OpenJDK ${info.version} ready (${info.javaBin})`);
      } else {
        const label = requestedVersion ? `OpenJDK ${requestedVersion}` : 'OpenJDK';
        console.error(`Local ${label} is not installed.`);
      }
      process.exit(info.available ? 0 : 1);
    } catch (err) {
      if (opts.json) {
        console.log(JSON.stringify({ available: false, error: err.message, supportedMajors: [...SUPPORTED_MAJORS] }, null, 2));
      } else {
        console.error(`Error: ${err.message}`);
      }
      process.exit(1);
    }
  }

  try {
    const targetVersion = normalizeMajor(opts.version, DEFAULT_MAJOR);
    const result = await downloadLocalJdk({
      jdkDir: opts.dir,
      version: targetVersion,
      force: opts.force,
      onProgress(phase, progress, detail) {
        if (opts.progressJson) {
          console.log(JSON.stringify({
            t: 'progress',
            version: targetVersion,
            phase,
            progress: Number(progress.toFixed(3)),
            detail,
          }));
        } else if (!opts.json) {
          process.stderr.write(`[download-jdk] ${Math.round(progress * 100)}% ${detail}\n`);
        }
      },
    });
    if (opts.progressJson) {
      console.log(JSON.stringify({ t: 'done', version: targetVersion, result }));
    } else if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`OpenJDK ${result.version} ready at ${result.javaHome}`);
    }
  } catch (err) {
    if (opts.progressJson) {
      console.log(JSON.stringify({ t: 'error', message: err.message }));
    } else if (opts.json) {
      console.log(JSON.stringify({ available: false, error: err.message, supportedMajors: [...SUPPORTED_MAJORS] }));
    } else {
      console.error(`Error: ${err.message}`);
    }
    process.exit(1);
  }
}
