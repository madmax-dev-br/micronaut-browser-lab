#!/usr/bin/env node
// Compiles agent/src/**/*.java (with compile-only Micronaut interface stubs in agent/stubs/)
// targeting Java 17 bytecode (--release 17) so relay/assets/micronaut-lab-agent.jar runs cleanly
// on OpenJDK 17, 21, and 25+. Zero third-party dependencies.

import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MAJOR, listLocalJdks } from './download-jdk.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const AGENT_DIR = resolve(REPO_ROOT, 'agent');
const STUBS_DIR = resolve(AGENT_DIR, 'stubs');
const SRC_DIR = resolve(AGENT_DIR, 'src');
const RESOURCES_DIR = resolve(AGENT_DIR, 'resources');
const BUILD_DIR = resolve(AGENT_DIR, 'build');
const OUTPUT_JAR = resolve(REPO_ROOT, 'relay', 'assets', 'micronaut-lab-agent.jar');

export const AGENT_TARGET_RELEASE = 17;

function walkFiles(dir, ext = null) {
  const out = [];
  if (!existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (!ext || ent.name.endsWith(ext)) out.push(full);
    }
  }
  out.sort();
  return out;
}

function exeName(base) {
  return process.platform === 'win32' ? `${base}.exe` : base;
}

export function resolveJavaToolchain(jdkDir) {
  const localJdks = listLocalJdks(jdkDir).filter((j) => j.major >= AGENT_TARGET_RELEASE);
  const preferredLocal = localJdks.find((j) => j.major === DEFAULT_MAJOR)
    || (localJdks.length ? localJdks[localJdks.length - 1] : null);

  if (preferredLocal) {
    const binDir = dirname(preferredLocal.javacBin);
    const jarBin = join(binDir, exeName('jar'));
    return {
      source: 'local-jdk',
      version: preferredLocal.version,
      major: preferredLocal.major,
      javaBin: preferredLocal.javaBin,
      javacBin: preferredLocal.javacBin,
      jarBin: existsSync(jarBin) ? jarBin : exeName('jar'),
    };
  }

  // Fallback to JAVA_HOME then PATH (any JDK 17+ can compile --release 17)
  const candidates = [];
  if (process.env.JAVA_HOME) {
    candidates.push({
      javacBin: join(process.env.JAVA_HOME, 'bin', exeName('javac')),
      jarBin: join(process.env.JAVA_HOME, 'bin', exeName('jar')),
      javaBin: join(process.env.JAVA_HOME, 'bin', exeName('java')),
    });
  }
  candidates.push({
    javacBin: exeName('javac'),
    jarBin: exeName('jar'),
    javaBin: exeName('java'),
  });

  for (const c of candidates) {
    const res = spawnSync(c.javacBin, ['-version'], { encoding: 'utf8', timeout: 10000 });
    if (res.status === 0) {
      const text = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
      const m = text.match(/(\d+)(?:\.(\d+))?/);
      const major = m ? parseInt(m[1], 10) : 0;
      if (major >= AGENT_TARGET_RELEASE) {
        return {
          source: 'system',
          version: text.replace(/^javac\s+/i, '').split('\n')[0],
          major,
          javaBin: c.javaBin,
          javacBin: c.javacBin,
          jarBin: c.jarBin,
        };
      }
    }
  }

  throw new Error(
    `No JDK ${AGENT_TARGET_RELEASE}+ javac found in .local-jdk/, JAVA_HOME, or PATH. Run \`node scripts/download-jdk.mjs\` first.`
  );
}

export function buildAgent({
  jdkDir,
  outputJar = OUTPUT_JAR,
  quiet = false,
} = {}) {
  const toolchain = resolveJavaToolchain(jdkDir);
  const stubFiles = walkFiles(STUBS_DIR, '.java');
  const srcFiles = walkFiles(SRC_DIR, '.java');
  if (srcFiles.length === 0) {
    throw new Error(`No Java source files found under ${SRC_DIR}`);
  }

  const stubsOut = join(BUILD_DIR, 'stubs');
  const classesOut = join(BUILD_DIR, 'classes');
  rmSync(BUILD_DIR, { recursive: true, force: true });
  mkdirSync(stubsOut, { recursive: true });
  mkdirSync(classesOut, { recursive: true });
  mkdirSync(dirname(outputJar), { recursive: true });

  // Use relative paths from AGENT_DIR so no local machine home-directory paths are embedded in class debug info.
  const relStubs = stubFiles.map((f) => relative(AGENT_DIR, f));
  const relSrc = srcFiles.map((f) => relative(AGENT_DIR, f));
  const releaseStr = String(AGENT_TARGET_RELEASE);

  if (relStubs.length > 0) {
    execFileSync(
      toolchain.javacBin,
      ['--release', releaseStr, '-g:none', '-d', relative(AGENT_DIR, stubsOut), ...relStubs],
      { cwd: AGENT_DIR, stdio: quiet ? 'pipe' : 'inherit' }
    );
  }

  const cpArgs = relStubs.length > 0 ? ['-cp', relative(AGENT_DIR, stubsOut)] : [];
  execFileSync(
    toolchain.javacBin,
    [
      '--release', releaseStr,
      '-g:lines,source,vars',
      '-parameters',
      ...cpArgs,
      '-d', relative(AGENT_DIR, classesOut),
      ...relSrc,
    ],
    { cwd: AGENT_DIR, stdio: quiet ? 'pipe' : 'inherit' }
  );

  // Copy resources (e.g. META-INF/services/io.micronaut.context.ApplicationContextConfigurer)
  const resourceFiles = walkFiles(RESOURCES_DIR);
  for (const resFile of resourceFiles) {
    const rel = relative(RESOURCES_DIR, resFile);
    const dst = join(classesOut, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(resFile, dst);
  }

  const manifestPath = join(BUILD_DIR, 'MANIFEST.MF');
  const manifestText = [
    'Manifest-Version: 1.0',
    'Premain-Class: dev.micronautlab.agent.MicronautLabAgent',
    'Agent-Class: dev.micronautlab.agent.MicronautLabAgent',
    'Can-Redefine-Classes: true',
    'Can-Retransform-Classes: true',
    '',
  ].join('\n');
  writeFileSync(manifestPath, manifestText, 'utf8');

  execFileSync(
    toolchain.jarBin,
    ['cfm', outputJar, manifestPath, '-C', classesOut, '.'],
    { cwd: AGENT_DIR, stdio: quiet ? 'pipe' : 'inherit' }
  );

  const sizeBytes = statSync(outputJar).size;
  return {
    ok: true,
    outputJar,
    sizeBytes,
    sourceCount: srcFiles.length,
    targetRelease: AGENT_TARGET_RELEASE,
    toolchain: {
      source: toolchain.source,
      version: toolchain.version,
      major: toolchain.major,
    },
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const quiet = json || args.includes('--quiet');
  const outIdx = args.indexOf('--out');
  const outputJar = (outIdx >= 0 && args[outIdx + 1]) ? resolve(args[outIdx + 1]) : OUTPUT_JAR;
  try {
    const res = buildAgent({ outputJar, quiet });
    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Built ${relative(REPO_ROOT, res.outputJar)} (${res.sizeBytes} bytes, ${res.sourceCount} sources, --release ${res.targetRelease}, javac ${res.toolchain.version} via ${res.toolchain.source})`);
    }
  } catch (err) {
    if (json) console.log(JSON.stringify({ ok: false, error: err.message }));
    else console.error(`Agent build failed: ${err.message}`);
    process.exit(1);
  }
}
