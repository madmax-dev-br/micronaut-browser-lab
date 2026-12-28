#!/usr/bin/env node
// Lightweight static HTTP server for Micronaut Browser Lab (127.0.0.1:8772 by default).
// Sends COOP/COEP headers so SharedArrayBuffer works cleanly for in-place Browser JS VM debugging.

import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(root, 'dist');
const port = parseInt(process.argv[2] || process.env.MICRONAUT_LAB_PORT || '8772', 10);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jar': 'application/java-archive',
  '.txt': 'text/plain; charset=utf-8',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const filePath = resolve(dist, '.' + rel);
  if (!filePath.startsWith(dist + sep) && filePath !== dist) {
    res.statusCode = 403;
    return res.end('Forbidden');
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    res.statusCode = 404;
    return res.end('Not Found');
  }
  const stat = statSync(filePath);
  res.setHeader('Content-Type', MIME[extname(filePath).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  createReadStream(filePath).pipe(res);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[micronaut-browser-lab] Serving dist/ at http://127.0.0.1:${port}/ (COOP/COEP enabled)`);
});
