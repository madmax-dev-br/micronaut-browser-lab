#!/usr/bin/env node
// Builds dist/ — a clean, self-contained static site for Micronaut Browser Lab.

import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(root, 'dist');

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// Copy engine modules into dist/src/ (keeping ../worker.js relative imports from dist/ui/ OR placing index.html at dist/ root)
// Layout in dist/:
//   dist/index.html, dist/app.js, dist/css/*
//   dist/zip/*, dist/jvm/*, dist/micronaut/*, dist/worker.js, dist/worker-client.js, ...
// Wait: src/ui/app.js imports '../worker-client.js', so preserving dist/ui/ AND adding a clean redirect or serving dist/ui/
// OR better yet: copy src/* into dist/src/ and place dist/index.html -> rewrite relative imports cleanly!
// Even cleaner: copy src/ to dist/ so dist/ui/index.html works AND rewrite dist/index.html? No — best static layout:
// Put src/ui/* at dist/ui/*? Wait: if someone runs `python3 -m http.server --directory dist`, they want http://127.0.0.1:8772/ to open the app directly!
// So let's keep dist/src/* for engine modules AND copy src/ui/* to dist/, adjusting the 4 import paths in dist/app.js from '../' to './src/'!

cpSync(resolve(root, 'src'), resolve(dist, 'src'), { recursive: true });
rmSync(resolve(dist, 'src/ui'), { recursive: true, force: true });
cpSync(resolve(root, 'src/ui'), dist, { recursive: true });

// Rewrite '../' imports in dist/app.js to './src/' so dist/index.html sits cleanly at root!
import { readFileSync, writeFileSync } from 'node:fs';
const appJsPath = resolve(dist, 'app.js');
const appJs = readFileSync(appJsPath, 'utf8')
  .replace(/from '\.\.\//g, "from './src/")
  .replace(/new URL\('\.\.\/worker\.js'/g, "new URL('./src/worker.js'");
writeFileSync(appJsPath, appJs, 'utf8');

// Copy examples catalog and built Micronaut JARs into dist/fixtures/
mkdirSync(resolve(dist, 'fixtures'), { recursive: true });
cpSync(resolve(root, 'fixtures/catalog.json'), resolve(dist, 'fixtures/catalog.json'));
const jarsDir = resolve(root, 'fixtures/jars');
if (existsSync(jarsDir)) {
  cpSync(jarsDir, resolve(dist, 'fixtures/jars'), { recursive: true });
} else {
  console.warn('Warning: fixtures/jars/ not found. Run `npm run build:fixtures` to compile the real Micronaut 4 JARs.');
}

console.log(`Built Micronaut Browser Lab static site into ${dist}`);
