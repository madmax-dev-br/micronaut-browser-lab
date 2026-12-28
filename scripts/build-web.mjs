#!/usr/bin/env node
// Builds dist/ — a clean, self-contained static site for Micronaut Browser Lab.
// Copies all src/ modules (including src/jvm/ and src/ui/), rewrites relative imports for root serving,
// and enforces a privacy scan guaranteeing zero local home-directory paths leak into dist/.

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(root, 'dist');

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// 1. Copy all engine modules under src/ (zip/, jvm/, micronaut/, worker.js, worker-client.js, relay-client.js, etc.) into dist/src/
cpSync(resolve(root, 'src'), resolve(dist, 'src'), { recursive: true });
rmSync(resolve(dist, 'src/ui'), { recursive: true, force: true });

// 2. Copy all UI assets under src/ui/ (index.html, app.js, code-browser.js, debugger-controller.js, debugger-ui.js, css/*) into dist/
cpSync(resolve(root, 'src/ui'), dist, { recursive: true });

// 3. Rewrite '../' engine imports in all top-level dist/*.js UI modules to './src/' so dist/index.html works at root
for (const entry of readdirSync(dist, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
  const filePath = resolve(dist, entry.name);
  const src = readFileSync(filePath, 'utf8');
  const rewritten = src
    .replace(/from '\.\.\//g, "from './src/")
    .replace(/from "\.\.\//g, 'from "./src/')
    .replace(/new URL\('\.\.\/worker\.js'/g, "new URL('./src/worker.js'")
    .replace(/new URL\("\.\.\/worker\.js"/g, 'new URL("./src/worker.js"');
  if (rewritten !== src) {
    writeFileSync(filePath, rewritten, 'utf8');
  }
}

// 4. Copy examples catalog and built Micronaut JARs into dist/fixtures/
mkdirSync(resolve(dist, 'fixtures'), { recursive: true });
cpSync(resolve(root, 'fixtures/catalog.json'), resolve(dist, 'fixtures/catalog.json'));
const jarsDir = resolve(root, 'fixtures/jars');
if (existsSync(jarsDir)) {
  cpSync(jarsDir, resolve(dist, 'fixtures/jars'), { recursive: true });
} else {
  console.warn('Warning: fixtures/jars/ not found. Run `npm run build:fixtures` to compile the real Micronaut 4 JARs.');
}

// 5. Privacy check: ensure no local /Users/ or /home/ paths exist in any text file inside dist/
const TEXT_EXTS = new Set(['.html', '.js', '.mjs', '.cjs', '.css', '.json', '.txt', '.md', '.svg']);
const HOME_PATH_RE = /\/(?:Users|home)\/[A-Za-z0-9._-]+\//;

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const leaks = [];
for (const file of walk(dist)) {
  if (!TEXT_EXTS.has(extname(file).toLowerCase())) continue;
  const content = readFileSync(file, 'utf8');
  const match = HOME_PATH_RE.exec(content);
  if (match) {
    leaks.push({ file: relative(root, file), sample: match[0] });
  }
}

if (leaks.length) {
  console.error('Privacy check failed! Local home-directory path found in dist/:');
  for (const leak of leaks) console.error(`  - ${leak.file} (${leak.sample})`);
  process.exit(1);
}

console.log('Built Micronaut Browser Lab static site into dist/ (privacy check passed).');
