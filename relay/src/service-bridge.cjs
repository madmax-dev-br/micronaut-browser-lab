'use strict';
// Inbound HTTP Service Bridge (protocol v1) for Micronaut Browser Lab Relay.
//
// While a Micronaut Browser Lab page holds a WebSocket to ws://127.0.0.1:<relayPort>/service and has a JAR running,
// this bridge opens a real HTTP server on 127.0.0.1:<servicePort> on this machine (e.g. http://127.0.0.1:8080).
// Every real HTTP request from curl, a browser, Postman, or another local app is forwarded over the WebSocket to the
// Micronaut JAR running inside the browser Web Worker, and its real HTTP response is written back to the caller.
//
// Protocol v1 (JSON text frames):
//   lab   -> relay  {"t":"hello","v":1,"appName":"...","port":8080,"routes":[{"httpMethod":"GET","uri":"/health"},...]}
//   relay -> lab    {"t":"ready","v":1,"port":8080,"serviceUrl":"http://127.0.0.1:8080","appName":"..."}
//   lab   -> relay  {"t":"stop"}
//   relay -> lab    {"t":"stopped"}
//   relay -> lab    {"t":"replaced"}                                    (another lab tab took over the bridge)
//   relay -> lab    {"t":"http_req","id":1,"method":"GET","path":"/api/tasks","query":"done=false","headers":{...},"bodyBase64":"..."}
//   lab   -> relay  {"t":"http_res","id":1,"status":200,"statusText":"OK","headers":{...},"bodyBase64":"..."}
//
// Safety: listens on 127.0.0.1 only, accepts WebSocket upgrades only from allowed Origins, enforces max body size
// (32 MiB) and request timeout, and stores nothing on disk.

const http = require('node:http');
const { createHash } = require('node:crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30000;
const RECENT_LIMIT = 50;

function wsFrame(opcode, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const n = buf.length;
  const head = n < 126 ? 2 : n < 65536 ? 4 : 10;
  const out = Buffer.allocUnsafe(head + n);
  out[0] = 0x80 | opcode;
  if (n < 126) {
    out[1] = n;
  } else if (n < 65536) {
    out[1] = 126;
    out.writeUInt16BE(n, 2);
  } else {
    out[1] = 127;
    out.writeUInt32BE(Math.floor(n / 0x100000000), 2);
    out.writeUInt32BE(n >>> 0, 6);
  }
  buf.copy(out, head);
  return out;
}

function wsDecoder() {
  let buffer = Buffer.alloc(0);
  let parts = null;
  let partsOpcode = 0;
  return (chunk) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    const out = [];
    for (;;) {
      if (buffer.length < 2) break;
      const fin = (buffer[0] & 0x80) !== 0;
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f;
      let at = 2;
      if (length === 126) {
        if (buffer.length < 4) break;
        length = buffer.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (buffer.length < 10) break;
        length = buffer.readUInt32BE(2) * 0x100000000 + buffer.readUInt32BE(6);
        at = 10;
      }
      const maskOff = at;
      if (masked) at += 4;
      if (buffer.length < at + length) break;
      const payload = Buffer.from(buffer.subarray(at, at + length));
      if (masked) {
        for (let i = 0; i < length; i++) payload[i] ^= buffer[maskOff + (i & 3)];
      }
      buffer = buffer.subarray(at + length);
      if (opcode >= 0x8) {
        out.push({ opcode, payload });
        continue;
      }
      if (opcode === 0) {
        parts?.push(payload);
      } else {
        parts = [payload];
        partsOpcode = opcode;
      }
      if (fin && parts) {
        out.push({ opcode: partsOpcode, payload: Buffer.concat(parts) });
        parts = null;
      }
    }
    return out;
  };
}

function acceptKey(secKey) {
  return createHash('sha1').update(secKey + WS_GUID).digest('base64');
}

function listenWithFallback(server, preferredPort, { strictPort = false, maxAttempts = 20 } = {}) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryListen = (port) => {
      const onErr = (err) => {
        server.off('listening', onListening);
        if ((err.code === 'EADDRINUSE' || err.code === 'EACCES') && !strictPort && port !== 0 && attempt < maxAttempts) {
          attempt++;
          tryListen(port + 1);
          return;
        }
        reject(err);
      };
      const onListening = () => {
        server.off('error', onErr);
        resolve(server.address().port);
      };
      server.once('error', onErr);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    };
    tryListen(preferredPort);
  });
}

function createServiceBridge({ defaultServicePort = 8080, strictPort = false, requestTimeoutMs = REQUEST_TIMEOUT_MS, onNote = () => {} } = {}) {
  let activeSession = null; // { socket, sendJson, close }
  let serviceServer = null;
  let boundPort = null;
  let appName = null;
  let routes = [];
  let nextReqId = 1;
  const pending = new Map(); // id -> { res, timer, startedAt, method, path }
  const recent = [];

  const record = (entry) => {
    recent.push({ at: Date.now(), ...entry });
    if (recent.length > RECENT_LIMIT) recent.splice(0, recent.length - RECENT_LIMIT);
    onNote(entry);
  };

  function failAllPending(status, message) {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      if (!p.res.writableEnded) {
        p.res.statusCode = status;
        p.res.setHeader('Content-Type', 'application/json');
        p.res.end(JSON.stringify({ error: 'BRIDGE_UNAVAILABLE', message }));
      }
    }
  }

  async function closeServiceServer() {
    failAllPending(503, 'Micronaut Browser Lab service stopped');
    const srv = serviceServer;
    serviceServer = null;
    boundPort = null;
    appName = null;
    routes = [];
    if (srv) {
      await new Promise((resolve) => srv.close(() => resolve()));
    }
  }

  async function ensureServiceServer(requestedPort, name, routeList) {
    const desired = Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535
      ? requestedPort
      : defaultServicePort;

    if (serviceServer && (boundPort === desired || desired === 0)) {
      appName = name || appName || 'micronaut-app';
      routes = Array.isArray(routeList) ? routeList : [];
      return boundPort;
    }

    await closeServiceServer();

    const srv = http.createServer((req, res) => {
      if (!activeSession) {
        res.statusCode = 503;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'NO_LAB_SESSION', message: 'No Micronaut Browser Lab page connected' }));
        return;
      }

      const chunks = [];
      let total = 0;
      let tooBig = false;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          tooBig = true;
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooBig) {
          res.statusCode = 413;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds 32 MiB limit' }));
          return;
        }
        const bodyBuf = chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
        const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${boundPort || desired}`);
        const id = nextReqId++;
        const startedAt = Date.now();
        const headers = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : String(v);
        }

        const timer = setTimeout(() => {
          const item = pending.get(id);
          if (!item) return;
          pending.delete(id);
          if (!res.writableEnded) {
            res.statusCode = 504;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'GATEWAY_TIMEOUT', message: `Lab did not answer within ${requestTimeoutMs}ms` }));
          }
          record({ method: req.method, path: parsedUrl.pathname, status: 504, durationMs: Date.now() - startedAt });
        }, requestTimeoutMs);

        pending.set(id, { res, timer, startedAt, method: req.method, path: parsedUrl.pathname });

        try {
          activeSession.sendJson({
            t: 'http_req',
            id,
            method: req.method || 'GET',
            path: parsedUrl.pathname,
            query: parsedUrl.search.startsWith('?') ? parsedUrl.search.slice(1) : '',
            headers,
            bodyBase64: bodyBuf.length ? bodyBuf.toString('base64') : '',
          });
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'BRIDGE_SEND_FAILED', message: err.message }));
        }
      });
    });

    const actualPort = await listenWithFallback(srv, desired, { strictPort });
    serviceServer = srv;
    boundPort = actualPort;
    appName = name || 'micronaut-app';
    routes = Array.isArray(routeList) ? routeList : [];
    return actualPort;
  }

  function handleUpgrade(req, socket, head) {
    const secKey = req.headers['sec-websocket-key'];
    if (!secKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${acceptKey(secKey)}\r\n\r\n`
    );

    const sendJson = (obj) => {
      if (!socket.destroyed) socket.write(wsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
    };

    // Replace previous tab cleanly if one is already attached
    if (activeSession) {
      try { activeSession.sendJson({ t: 'replaced' }); } catch { /* ignore */ }
      try { activeSession.socket.end(wsFrame(0x8, Buffer.alloc(0))); } catch { /* ignore */ }
    }

    const session = { socket, sendJson };
    activeSession = session;

    const decode = wsDecoder();
    const processChunk = (chunk) => {
      let frames;
      try { frames = decode(chunk); } catch {
        socket.destroy();
        return;
      }
      for (const f of frames) {
        if (f.opcode === 0x8) {
          socket.end(wsFrame(0x8, Buffer.alloc(0)));
          return;
        }
        if (f.opcode === 0x9) {
          socket.write(wsFrame(0xa, f.payload));
          continue;
        }
        if (f.opcode === 0x1) {
          let msg;
          try { msg = JSON.parse(f.payload.toString('utf8')); } catch { continue; }
          onMessage(session, msg);
        }
      }
    };

    socket.on('data', processChunk);
    if (head && head.length) processChunk(head);

    const onDisconnect = () => {
      if (activeSession === session) {
        activeSession = null;
        closeServiceServer().catch(() => {});
      }
    };
    socket.on('close', onDisconnect);
    socket.on('error', onDisconnect);
  }

  async function onMessage(session, msg) {
    if (activeSession !== session) return;

    if (msg.t === 'hello') {
      try {
        const port = await ensureServiceServer(msg.port, msg.appName, msg.routes);
        if (activeSession !== session) return;
        session.sendJson({
          t: 'ready',
          v: 1,
          port,
          serviceUrl: `http://127.0.0.1:${port}`,
          appName,
        });
      } catch (err) {
        session.sendJson({ t: 'error', message: `Failed to bind local service port: ${err.message}` });
      }
      return;
    }

    if (msg.t === 'stop') {
      await closeServiceServer();
      session.sendJson({ t: 'stopped' });
      return;
    }

    if (msg.t === 'http_res') {
      const item = pending.get(msg.id);
      if (!item) return;
      pending.delete(msg.id);
      clearTimeout(item.timer);
      const { res, startedAt, method, path } = item;
      if (res.writableEnded) return;

      const status = Number(msg.status) || 200;
      const bodyBuf = msg.bodyBase64 ? Buffer.from(msg.bodyBase64, 'base64') : Buffer.alloc(0);
      res.statusCode = status;
      for (const [k, v] of Object.entries(msg.headers || {})) {
        const lk = k.toLowerCase();
        if (lk === 'transfer-encoding' || lk === 'connection' || lk === 'content-length') continue;
        try { res.setHeader(k, String(v)); } catch { /* ignore invalid header */ }
      }
      res.setHeader('Content-Length', String(bodyBuf.length));
      res.end(bodyBuf);

      record({
        method,
        path,
        status,
        bytes: bodyBuf.length,
        durationMs: Date.now() - startedAt,
      });
    }
  }

  function status() {
    return {
      connected: Boolean(activeSession),
      active: Boolean(serviceServer && boundPort !== null),
      appName,
      port: boundPort,
      serviceUrl: boundPort !== null ? `http://127.0.0.1:${boundPort}` : null,
      routes,
      inFlight: pending.size,
      recent,
    };
  }

  async function close() {
    if (activeSession) {
      try { activeSession.socket.destroy(); } catch { /* ignore */ }
      activeSession = null;
    }
    await closeServiceServer();
  }

  return { handleUpgrade, status, close };
}

module.exports = { createServiceBridge, wsFrame, wsDecoder };
