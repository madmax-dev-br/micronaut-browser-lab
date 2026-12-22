'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { createRelay } = require('../src/relay.cjs');
const { wsFrame, wsDecoder } = require('../src/service-bridge.cjs');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function connectWs({ port, path, origin }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const key = Buffer.from('0123456789abcdef').toString('base64');
    socket.once('connect', () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${port}\r\n`
        + `Origin: ${origin}\r\n`
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Key: ${key}\r\n`
        + 'Sec-WebSocket-Version: 13\r\n\r\n'
      );
    });
    let headerBuf = Buffer.alloc(0);
    const onData = (chunk) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const end = headerBuf.indexOf('\r\n\r\n');
      if (end < 0) return;
      socket.off('data', onData);
      const statusLine = headerBuf.subarray(0, end).toString('utf8').split('\r\n')[0];
      if (!statusLine.includes('101')) {
        socket.destroy();
        reject(new Error(statusLine));
        return;
      }
      const rest = headerBuf.subarray(end + 4);
      const decode = wsDecoder();
      const listeners = [];
      const feed = (buf) => {
        for (const f of decode(buf)) {
          if (f.opcode === 0x1) {
            const msg = JSON.parse(f.payload.toString('utf8'));
            for (const fn of [...listeners]) fn(msg);
          }
        }
      };
      socket.on('data', feed);
      if (rest.length) feed(rest);
      resolve({
        socket,
        sendJson(obj) {
          const payload = Buffer.from(JSON.stringify(obj), 'utf8');
          const mask = Buffer.from([1, 2, 3, 4]);
          const masked = Buffer.allocUnsafe(payload.length);
          for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
          const head = payload.length < 126
            ? Buffer.from([0x81, 0x80 | payload.length, ...mask])
            : Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff, ...mask]);
          socket.write(Buffer.concat([head, masked]));
        },
        onMessage(fn) { listeners.push(fn); },
        nextMessage() {
          return new Promise((res) => {
            const h = (m) => { listeners.splice(listeners.indexOf(h), 1); res(m); };
            listeners.push(h);
          });
        },
        close() { socket.end(wsFrame(0x8, Buffer.alloc(0))); },
      });
    };
    socket.on('data', onData);
    socket.on('error', reject);
  });
}

test('Relay enforces Origin allowlist on /hello, outbound proxy, and /service WebSocket', async (t) => {
  const relay = createRelay({ origins: ['http://127.0.0.1:8772'] });
  const port = await listen(relay);
  t.after(() => relay.closeAll());

  // Allowed origin gets /hello
  const okRes = await fetch(`http://127.0.0.1:${port}/hello`, { headers: { Origin: 'http://127.0.0.1:8772' } });
  assert.equal(okRes.status, 200);
  const info = await okRes.json();
  assert.equal(info.relay, 'micronaut-lab-relay');
  assert.ok(info.features.includes('service-bridge'));

  // Disallowed origin gets 403
  const badRes = await fetch(`http://127.0.0.1:${port}/hello`, { headers: { Origin: 'https://evil.example.com' } });
  assert.equal(badRes.status, 403);

  // Disallowed origin on WS /service gets 403
  await assert.rejects(
    () => connectWs({ port, path: '/service', origin: 'https://evil.example.com' }),
    /403/
  );
});

test('Relay forwards outbound HTTP requests without CORS and unwraps x-mlab-* headers', async (t) => {
  const upstream = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Set-Cookie', 'sid=abc123; Path=/');
    res.end(JSON.stringify({ ua: req.headers['user-agent'], path: req.url }));
  });
  const upPort = await listen(upstream);
  t.after(() => new Promise((r) => upstream.close(r)));

  const relay = createRelay({ origins: ['http://127.0.0.1:8772'] });
  const rPort = await listen(relay);
  t.after(() => relay.closeAll());

  const res = await fetch(`http://127.0.0.1:${rPort}/?url=${encodeURIComponent(`http://127.0.0.1:${upPort}/ping`)}`, {
    headers: { Origin: 'http://127.0.0.1:8772', 'x-mlab-user-agent': 'MicronautLab/1.0' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'http://127.0.0.1:8772');
  assert.match(res.headers.get('x-mlab-set-cookie') || '', /sid=abc123/);
  const body = await res.json();
  assert.equal(body.ua, 'MicronautLab/1.0');
  assert.equal(body.path, '/ping');
});

test('Service bridge exposes a real HTTP server on 127.0.0.1 and handles tab replacement', async (t) => {
  const relay = createRelay({ origins: ['http://127.0.0.1:8772'], defaultServicePort: 0 });
  const rPort = await listen(relay);
  t.after(() => relay.closeAll());

  const ws1 = await connectWs({ port: rPort, path: '/service', origin: 'http://127.0.0.1:8772' });
  t.after(() => ws1.close());

  ws1.onMessage((msg) => {
    if (msg.t === 'http_req') {
      const reply = JSON.stringify({ echoedPath: msg.path, query: msg.query, body: Buffer.from(msg.bodyBase64 || '', 'base64').toString('utf8') });
      ws1.sendJson({
        t: 'http_res',
        id: msg.id,
        status: 201,
        statusText: 'Created',
        headers: { 'Content-Type': 'application/json', 'X-Bridge': 'ok' },
        bodyBase64: Buffer.from(reply).toString('base64'),
      });
    }
  });

  const readyP = ws1.nextMessage();
  ws1.sendJson({ t: 'hello', v: 1, appName: 'demo-svc', port: 0, routes: [{ httpMethod: 'POST', uri: '/echo' }] });
  const ready = await readyP;
  assert.equal(ready.t, 'ready');
  assert.ok(ready.port > 0);

  // Real HTTP call on machine!
  const httpRes = await fetch(`${ready.serviceUrl}/echo?hello=1`, { method: 'POST', body: 'payload-123' });
  assert.equal(httpRes.status, 201);
  assert.equal(httpRes.headers.get('x-bridge'), 'ok');
  const json = await httpRes.json();
  assert.deepEqual(json, { echoedPath: '/echo', query: 'hello=1', body: 'payload-123' });

  // Second tab replaces first tab cleanly
  const replacedP = ws1.nextMessage();
  const ws2 = await connectWs({ port: rPort, path: '/service', origin: 'http://127.0.0.1:8772' });
  t.after(() => ws2.close());
  const rep = await replacedP;
  assert.equal(rep.t, 'replaced');
});
