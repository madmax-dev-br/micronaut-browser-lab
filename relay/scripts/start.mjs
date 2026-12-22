#!/usr/bin/env node
// Launcher for Micronaut Browser Lab + Local Relay (`make start` or `make relay`).

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const withLab = args.includes('--with-lab');
const relayPort = process.env.RELAY_PORT || '8788';
const servicePort = process.env.RELAY_SERVICE_PORT || '8080';
const labPort = process.env.MICRONAUT_LAB_PORT || '8772';

const children = [];

function launch(cmd, cmdArgs, label) {
  const child = spawn(cmd, cmdArgs, { cwd: root, stdio: 'inherit', env: process.env });
  child.on('exit', (code) => {
    if (code && code !== 0) console.error(`[${label}] exited with code ${code}`);
  });
  children.push(child);
  return child;
}

if (withLab && !existsSync(resolve(root, 'dist/index.html'))) {
  console.log('Building dist/ before starting...');
  await new Promise((resolveDone, rejectDone) => {
    const b = spawn(process.execPath, ['scripts/build-web.mjs'], { cwd: root, stdio: 'inherit' });
    b.on('exit', (code) => (code === 0 ? resolveDone() : rejectDone(new Error(`build failed: ${code}`))));
  });
}

launch(process.execPath, ['relay/src/relay.cjs', '--port', relayPort, '--service-port', servicePort], 'relay');

if (withLab) {
  launch(process.execPath, ['scripts/serve.mjs', labPort], 'lab');
  console.log(`\n==> Open Micronaut Browser Lab at http://127.0.0.1:${labPort}/`);
  console.log(`==> Relay status page at          http://127.0.0.1:${relayPort}/\n`);
}

function shutdown() {
  for (const c of children) {
    try { c.kill('SIGTERM'); } catch { /* ignore */ }
  }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
