#!/usr/bin/env node
// Standalone zero-dependency OpenJDK 21 (Adoptium Temurin) local installer.
// Downloads and verifies OpenJDK 21 JDK into <repo>/.local-jdk/ for the current OS/arch.
//
// Flags:
//   --check           Verify whether .local-jdk is installed and valid (exit 0 if yes, 1 if no)
//   --json            Print status/result as JSON to stdout
//   --progress-json   Emit NDJSON progress lines { phase, progress, detail } to stdout
//   --force           Re-download even if already installed
//   --dir <path>      Override destination directory (defaults to <repo>/.local-jdk)

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_JDK_DIR = process.env.MLAB_LOCAL_JDK_DIR
  ? resolve(process.env.MLAB_LOCAL_JDK_DIR)
  : resolve(REPO_ROOT, '.local-jdk');

const ADOPTIUM_API_BASE = 'https://api.adoptium.net/v3/assets/latest/21/hotspot';
const META_FILENAME = 'jdk-meta.json';

export function resolvePlatformTarget(platform = process.platform, arch = process.arch) {
  let os;
  if (platform === 'darwin') os = 'mac';
  else if (platform === 'linux') os = 'linux';
  else if (platform === 'win32') os = 'windows';
  else throw new Error(`Unsupported OS for local OpenJDK 21 download: ${platform}`);

  let cpu;
  if (arch === 'arm64' || arch === 'aarch64') cpu = 'aarch64';
  else if (arch === 'x64' || arch === 'amd64') cpu = 'x64';
  else throw new Error(`Unsupported CPU architecture for local OpenJDK 21 download: ${arch}`);

  if (os === 'windows' && cpu !== 'x64') {
    throw new Error(`Unsupported Windows architecture: ${arch} (supported: x64)`);
  }

  return { os, arch: cpu, isWindows: os === 'windows' };
}

function exeName(base, isWindows = process.platform === 'win32') {
  return isWindows ? `${base}.exe` : base;
}

export function locateJdkHomeInDir(rootDir, isWindows = process.platform === 'win32') {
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

  // 3. One-level nested directory (extracted tarball/zip root)
  let entries = [];
  try { entries = readdirSync(rootDir, { withFileTypes: true }); } catch { return null; }
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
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

export function inspectLocalJdk(jdkDir = DEFAULT_JDK_DIR) {
  const isWindows = process.platform === 'win32';
  const javaHome = locateJdkHomeInDir(jdkDir, isWindows);
  if (!javaHome) {
    return {
      available: false,
      source: 'none',
      version: null,
      javaHome: null,
      javaBin: null,
      javacBin: null,
      platform: process.platform,
      arch: process.arch,
    };
  }
  const javaBin = join(javaHome, 'bin', exeName('java', isWindows));
  const javacBin = join(javaHome, 'bin', exeName('javac', isWindows));
  const probe = probeJavaBinary(javaBin, javacBin);
  if (!probe) {
    return {
      available: false,
      source: 'none',
      version: null,
      javaHome: null,
      javaBin: null,
      javacBin: null,
      platform: process.platform,
      arch: process.arch,
    };
  }
  return {
    available: true,
    source: 'local-jdk',
    version: probe.version,
    major: probe.major,
    javaHome,
    javaBin,
    javacBin,
    platform: process.platform,
    arch: process.arch,
  };
}

async function fetchReleaseMetadata({ os, arch }) {
  const url = `${ADOPTIUM_API_BASE}?image_type=jdk&os=${encodeURIComponent(os)}&architecture=${encodeURIComponent(arch)}&vendor=eclipse`;
  const resp = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'micronaut-browser-lab/0.1' },
    signal: AbortSignal.timeout(30000),
  });
  if (!resp.ok) {
    throw new Error(`Adoptium API returned HTTP ${resp.status} for ${os}/${arch}`);
  }
  const list = await resp.json();
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`No Adoptium Temurin OpenJDK 21 assets found for ${os}/${arch}`);
  }
  const asset = list.find((a) => a?.binary?.package?.link && a?.binary?.package?.checksum) || list[0];
  const pkg = asset?.binary?.package;
  if (!pkg?.link || !pkg?.checksum) {
    throw new Error('Adoptium release metadata is missing package link or SHA-256 checksum');
  }
  return {
    releaseName: asset.release_name || asset.version?.openjdk_version || 'jdk-21',
    openjdkVersion: asset.version?.openjdk_version || asset.release_name || '21',
    name: pkg.name,
    link: pkg.link,
    checksum: String(pkg.checksum).trim().toLowerCase(),
    size: Number(pkg.size) || 0,
  };
}

async function downloadAndHash(url, destPath, expectedSize, onProgress) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'micronaut-browser-lab/0.1' },
    redirect: 'follow',
  });
  if (!resp.ok || !resp.body) {
    throw new Error(`Failed to download OpenJDK archive: HTTP ${resp.status}`);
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
        onProgress('downloading', 0.1 + frac * 0.65, `Downloading OpenJDK 21 (${mb}${totalMb})…`);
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
  force = false,
  onProgress = () => {},
} = {}) {
  const existing = inspectLocalJdk(jdkDir);
  if (existing.available && !force) {
    onProgress('ready', 1, `Local OpenJDK ${existing.version} already installed`);
    return { ...existing, downloaded: false };
  }

  const target = resolvePlatformTarget();
  onProgress('metadata', 0.05, `Querying Adoptium Temurin OpenJDK 21 for ${target.os}/${target.arch}…`);
  const release = await fetchReleaseMetadata(target);

  mkdirSync(jdkDir, { recursive: true });
  const stageDir = join(jdkDir, `.stage-${process.pid}-${Date.now()}`);
  mkdirSync(stageDir, { recursive: true });
  const archiveName = release.name || (target.isWindows ? 'temurin-21.zip' : 'temurin-21.tar.gz');
  const archivePath = join(stageDir, archiveName);

  try {
    onProgress('downloading', 0.1, `Downloading ${archiveName} (${release.releaseName})…`);
    const { sha256 } = await downloadAndHash(release.link, archivePath, release.size, onProgress);

    onProgress('verifying', 0.78, 'Verifying SHA-256 checksum…');
    if (sha256 !== release.checksum) {
      throw new Error(`SHA-256 mismatch for ${archiveName}: expected ${release.checksum}, got ${sha256}`);
    }

    onProgress('extracting', 0.82, `Extracting ${archiveName}…`);
    const extractDir = join(stageDir, 'extracted');
    extractArchive(archivePath, extractDir, target.isWindows);

    // Clear previous JDK contents in jdkDir (except active staging dir)
    for (const ent of readdirSync(jdkDir)) {
      const full = join(jdkDir, ent);
      if (full === stageDir) continue;
      rmSync(full, { recursive: true, force: true });
    }

    // Move extracted entries into jdkDir
    const extractedEntries = readdirSync(extractDir);
    if (extractedEntries.length === 0) {
      throw new Error('Extracted OpenJDK archive was empty');
    }
    for (const ent of extractedEntries) {
      const src = join(extractDir, ent);
      const dst = join(jdkDir, ent);
      // Use fs.renameSync via dynamic import? No, import renameSync? Let's use exec-free renameSync.
      // Wait: stageDir is inside jdkDir (same filesystem), so renameSync is atomic!
      const { renameSync } = await import('node:fs');
      renameSync(src, dst);
    }

    onProgress('verifying-bins', 0.94, 'Verifying bin/java and bin/javac…');
    const javaHome = locateJdkHomeInDir(jdkDir, target.isWindows);
    if (!javaHome) {
      throw new Error('Extracted archive did not contain bin/java and bin/javac');
    }
    const relHome = relative(jdkDir, javaHome) || '.';
    const javaBin = join(javaHome, 'bin', exeName('java', target.isWindows));
    const javacBin = join(javaHome, 'bin', exeName('javac', target.isWindows));
    const probe = probeJavaBinary(javaBin, javacBin);
    if (!probe) {
      throw new Error(`Downloaded JDK binaries failed verification (${javaBin})`);
    }
    if (probe.major < 21) {
      throw new Error(`Expected OpenJDK 21+, got ${probe.version}`);
    }

    // Store ONLY relative path & metadata (no absolute home-dir paths)
    writeFileSync(
      join(jdkDir, META_FILENAME),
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
      platform: process.platform,
      arch: process.arch,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const opts = { check: false, json: false, progressJson: false, force: false, dir: DEFAULT_JDK_DIR };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') opts.check = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--progress-json') opts.progressJson = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--dir' && argv[i + 1]) opts.dir = resolve(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: node scripts/download-jdk.mjs [--check] [--json] [--progress-json] [--force] [--dir <path>]`);
      process.exit(0);
    }
  }
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.check) {
    const info = inspectLocalJdk(opts.dir);
    if (opts.json) {
      console.log(JSON.stringify(info, null, 2));
    } else if (info.available) {
      console.log(`Local OpenJDK ${info.version} ready (${info.javaBin})`);
    } else {
      console.error('Local OpenJDK 21 is not installed.');
    }
    process.exit(info.available ? 0 : 1);
  }

  try {
    const result = await downloadLocalJdk({
      jdkDir: opts.dir,
      force: opts.force,
      onProgress(phase, progress, detail) {
        if (opts.progressJson) {
          console.log(JSON.stringify({ t: 'progress', phase, progress: Number(progress.toFixed(3)), detail }));
        } else if (!opts.json) {
          process.stderr.write(`[download-jdk] ${Math.round(progress * 100)}% ${detail}\n`);
        }
      },
    });
    if (opts.progressJson) {
      console.log(JSON.stringify({ t: 'done', result }));
    } else if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`OpenJDK ${result.version} ready at ${result.javaHome}`);
    }
  } catch (err) {
    if (opts.progressJson) {
      console.log(JSON.stringify({ t: 'error', message: err.message }));
    } else if (opts.json) {
      console.log(JSON.stringify({ available: false, error: err.message }));
    } else {
      console.error(`Error: ${err.message}`);
    }
    process.exit(1);
  }
}
