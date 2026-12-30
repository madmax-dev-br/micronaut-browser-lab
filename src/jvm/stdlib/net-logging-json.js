// JDK java.net.*, java.net.http.*, SLF4J Logger, and Jackson ObjectMapper host classes.

import { ACC } from '../classfile.js';
import { jvmToJsJson, jsJsonToJvm } from '../../micronaut/json-codec.js';

function formatSlf4j(template, args) {
  if (!template) return '';
  let idx = 0;
  return template.replace(/\{\}/g, () => (idx < args.length ? args[idx++] : '{}'));
}

export function registerNetLoggingJsonClasses(vm) {
  // java.net.URI & URL & URLEncoder/Decoder
  vm.defineHostClass({
    name: 'java/net/URI',
    interfaces: ['java/lang/Comparable', 'java/io/Serializable'],
    methods: {
      '<init>(Ljava/lang/String;)V': (vm, self, [s]) => { self.nativeData = vm.readString(s); },
      'create(Ljava/lang/String;)Ljava/net/URI;': (vm, _s, [s]) => {
        const str = vm.readString(s);
        try { new URL(str); } catch {
          if (!str.startsWith('/')) throw vm.createJavaThrown('java/lang/IllegalArgumentException', `Invalid URI: ${str}`);
        }
        return vm.newObject('java/net/URI', str);
      },
      'getScheme()Ljava/lang/String;': (vm, self) => {
        try { return vm.newString(new URL(self.nativeData).protocol.replace(/:$/, '')); } catch { return null; }
      },
      'getHost()Ljava/lang/String;': (vm, self) => {
        try { return vm.newString(new URL(self.nativeData).hostname); } catch { return null; }
      },
      'getPort()I': (vm, self) => {
        try { const p = new URL(self.nativeData).port; return p ? parseInt(p, 10) : -1; } catch { return -1; }
      },
      'getPath()Ljava/lang/String;': (vm, self) => {
        try { return vm.newString(new URL(self.nativeData, 'http://localhost').pathname); } catch { return vm.newString(self.nativeData); }
      },
      'getQuery()Ljava/lang/String;': (vm, self) => {
        try { const q = new URL(self.nativeData, 'http://localhost').search.slice(1); return q ? vm.newString(q) : null; } catch { return null; }
      },
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData),
      'equals(Ljava/lang/Object;)Z': (vm, self, [o]) => (o && o.className === 'java/net/URI' && o.nativeData === self.nativeData ? 1 : 0),
    },
  });

  const makeUrlData = (spec) => {
    const href = String(spec || '');
    const jarMatch = /^jar:file:\/\/\/[^!]*!\/(.*)$/.exec(href);
    if (jarMatch) {
      return { href, protocol: 'jar', host: '', port: -1, path: href.slice(4), jarEntry: jarMatch[1] };
    }
    try {
      const parsed = new URL(href);
      return {
        href,
        protocol: parsed.protocol.replace(/:$/, ''),
        host: parsed.hostname || '',
        port: parsed.port ? parseInt(parsed.port, 10) : -1,
        path: parsed.pathname || '',
        jarEntry: null,
      };
    } catch {
      return { href, protocol: '', host: '', port: -1, path: href, jarEntry: null };
    }
  };

  vm.defineHostClass({
    name: 'java/net/URLConnection',
    methods: {
      'getInputStream()Ljava/io/InputStream;': async (vm, self) => {
        return await vm.invoke('java/net/URL', 'openStream', '()Ljava/io/InputStream;', self.nativeData.url, [], false);
      },
      'setUseCaches(Z)V': () => {},
      'connect()V': () => {},
    },
  });

  vm.defineHostClass({
    name: 'java/net/URL',
    interfaces: ['java/io/Serializable'],
    methods: {
      '<init>(Ljava/lang/String;)V': (vm, self, [s]) => {
        const href = vm.readString(s);
        if (!href) throw vm.createJavaThrown('java/io/IOException', 'Malformed URL: null');
        self.nativeData = makeUrlData(href);
      },
      'openStream()Ljava/io/InputStream;': (vm, self) => {
        const entry = self.nativeData?.jarEntry;
        if (entry != null) {
          const bytes = vm.jar?.readBytes(entry);
          if (!bytes) throw vm.createJavaThrown('java/io/IOException', `JAR entry not found: ${entry}`);
          return vm.newObject('java/io/ByteArrayInputStream', { buf: bytes, pos: 0 });
        }
        throw vm.createJavaThrown('java/io/IOException', `Cannot open stream for URL: ${self.nativeData?.href || ''}`);
      },
      'openConnection()Ljava/net/URLConnection;': (vm, self) => vm.newObject('java/net/URLConnection', { url: self }),
      'getProtocol()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData?.protocol || ''),
      'getHost()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData?.host || ''),
      'getPort()I': (vm, self) => (self.nativeData?.port ?? -1) | 0,
      'getPath()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData?.path || ''),
      'getFile()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData?.path || ''),
      'toExternalForm()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData?.href || ''),
      'toString()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData?.href || ''),
      'toURI()Ljava/net/URI;': (vm, self) => vm.newObject('java/net/URI', self.nativeData?.href || ''),
      'equals(Ljava/lang/Object;)Z': (vm, self, [o]) => (o && o.className === 'java/net/URL' && o.nativeData?.href === self.nativeData?.href ? 1 : 0),
      'hashCode()I': (vm, self) => {
        const s = self.nativeData?.href || '';
        let h = 0;
        for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
        return h;
      },
    },
  });

  vm.defineHostClass({
    name: 'java/net/URLEncoder',
    methods: {
      'encode(Ljava/lang/String;Ljava/nio/charset/Charset;)Ljava/lang/String;': (vm, _s, [s]) => vm.newString(encodeURIComponent(vm.readString(s))),
      'encode(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;': (vm, _s, [s]) => vm.newString(encodeURIComponent(vm.readString(s))),
    },
  });
  vm.defineHostClass({
    name: 'java/net/URLDecoder',
    methods: {
      'decode(Ljava/lang/String;Ljava/nio/charset/Charset;)Ljava/lang/String;': (vm, _s, [s]) => vm.newString(decodeURIComponent(vm.readString(s).replace(/\+/g, ' '))),
      'decode(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;': (vm, _s, [s]) => vm.newString(decodeURIComponent(vm.readString(s).replace(/\+/g, ' '))),
    },
  });

  // java.net.http.HttpClient / HttpRequest / HttpResponse (routed through Lab Network Policy + Relay!)
  vm.defineHostClass({
    name: 'java/net/http/HttpClient',
    methods: {
      'newHttpClient()Ljava/net/http/HttpClient;': (vm) => vm.newObject('java/net/http/HttpClient', { connectTimeoutMs: 15000 }),
      'newBuilder()Ljava/net/http/HttpClient$Builder;': (vm) => vm.newObject('java/net/http/HttpClient$Builder', { connectTimeoutMs: 15000 }),
      'send(Ljava/net/http/HttpRequest;Ljava/net/http/HttpResponse$BodyHandler;)Ljava/net/http/HttpResponse;': async (vm, self, [reqObj, handler]) => {
        const req = reqObj.nativeData;
        if (!vm.networkHandler) {
          throw vm.createJavaThrown('java/io/IOException', 'Outbound HTTP network handler is not configured');
        }
        try {
          const res = await vm.networkHandler({
            method: req.method,
            url: req.uri,
            headers: req.headers,
            body: req.body,
            timeoutMs: req.timeoutMs || self.nativeData.connectTimeoutMs,
          });
          return vm.newObject('java/net/http/HttpResponse', {
            status: res.status,
            headers: res.headers || {},
            bodyText: res.bodyText ?? '',
            bodyBytes: res.bodyBytes ?? new TextEncoder().encode(res.bodyText ?? ''),
            uri: req.uri,
            bodyKind: handler?.nativeData?.kind || 'string',
          });
        } catch (err) {
          if (err.name === 'JavaThrown') throw err;
          throw vm.createJavaThrown('java/io/IOException', err.message || String(err));
        }
      },
      'sendAsync(Ljava/net/http/HttpRequest;Ljava/net/http/HttpResponse$BodyHandler;)Ljava/util/concurrent/CompletableFuture;': async (vm, self, [reqObj, handler]) => {
        const resp = await vm.invoke('java/net/http/HttpClient', 'send', '(Ljava/net/http/HttpRequest;Ljava/net/http/HttpResponse$BodyHandler;)Ljava/net/http/HttpResponse;', self, [reqObj, handler], false);
        return vm.newObject('java/util/concurrent/CompletableFuture', { value: resp, done: true });
      },
    },
  });

  vm.defineHostClass({
    name: 'java/net/http/HttpClient$Builder',
    methods: {
      'connectTimeout(Ljava/time/Duration;)Ljava/net/http/HttpClient$Builder;': (vm, self, [dur]) => { self.nativeData.connectTimeoutMs = dur?.nativeData || 15000; return self; },
      'followRedirects(Ljava/net/http/HttpClient$Redirect;)Ljava/net/http/HttpClient$Builder;': (vm, self) => self,
      'build()Ljava/net/http/HttpClient;': (vm, self) => vm.newObject('java/net/http/HttpClient', { ...self.nativeData }),
    },
  });

  vm.defineHostClass({
    name: 'java/net/http/HttpRequest',
    methods: {
      'newBuilder()Ljava/net/http/HttpRequest$Builder;': (vm) => vm.newObject('java/net/http/HttpRequest$Builder', { method: 'GET', uri: '', headers: {}, body: null }),
      'newBuilder(Ljava/net/URI;)Ljava/net/http/HttpRequest$Builder;': (vm, _s, [uri]) => vm.newObject('java/net/http/HttpRequest$Builder', { method: 'GET', uri: uri.nativeData, headers: {}, body: null }),
      'uri()Ljava/net/URI;': (vm, self) => vm.newObject('java/net/URI', self.nativeData.uri),
      'method()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.method),
    },
  });

  vm.defineHostClass({
    name: 'java/net/http/HttpRequest$Builder',
    accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
    methods: {
      'uri(Ljava/net/URI;)Ljava/net/http/HttpRequest$Builder;': (vm, self, [u]) => { self.nativeData.uri = u.nativeData; return self; },
      'header(Ljava/lang/String;Ljava/lang/String;)Ljava/net/http/HttpRequest$Builder;': (vm, self, [k, v]) => { self.nativeData.headers[vm.readString(k)] = vm.readString(v); return self; },
      'setHeader(Ljava/lang/String;Ljava/lang/String;)Ljava/net/http/HttpRequest$Builder;': (vm, self, [k, v]) => { self.nativeData.headers[vm.readString(k)] = vm.readString(v); return self; },
      'timeout(Ljava/time/Duration;)Ljava/net/http/HttpRequest$Builder;': (vm, self, [d]) => { self.nativeData.timeoutMs = d?.nativeData; return self; },
      'GET()Ljava/net/http/HttpRequest$Builder;': (vm, self) => { self.nativeData.method = 'GET'; self.nativeData.body = null; return self; },
      'DELETE()Ljava/net/http/HttpRequest$Builder;': (vm, self) => { self.nativeData.method = 'DELETE'; self.nativeData.body = null; return self; },
      'POST(Ljava/net/http/HttpRequest$BodyPublisher;)Ljava/net/http/HttpRequest$Builder;': (vm, self, [pub]) => { self.nativeData.method = 'POST'; self.nativeData.body = pub?.nativeData ?? null; return self; },
      'PUT(Ljava/net/http/HttpRequest$BodyPublisher;)Ljava/net/http/HttpRequest$Builder;': (vm, self, [pub]) => { self.nativeData.method = 'PUT'; self.nativeData.body = pub?.nativeData ?? null; return self; },
      'method(Ljava/lang/String;Ljava/net/http/HttpRequest$BodyPublisher;)Ljava/net/http/HttpRequest$Builder;': (vm, self, [m, pub]) => { self.nativeData.method = vm.readString(m); self.nativeData.body = pub?.nativeData ?? null; return self; },
      'build()Ljava/net/http/HttpRequest;': (vm, self) => vm.newObject('java/net/http/HttpRequest', { ...self.nativeData, headers: { ...self.nativeData.headers } }),
    },
  });

  vm.defineHostClass({ name: 'java/net/http/HttpRequest$BodyPublisher', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT });
  vm.defineHostClass({
    name: 'java/net/http/HttpRequest$BodyPublishers',
    methods: {
      'noBody()Ljava/net/http/HttpRequest$BodyPublisher;': (vm) => vm.newObject('java/net/http/HttpRequest$BodyPublisher', null),
      'ofString(Ljava/lang/String;)Ljava/net/http/HttpRequest$BodyPublisher;': (vm, _s, [s]) => vm.newObject('java/net/http/HttpRequest$BodyPublisher', vm.readString(s)),
      'ofByteArray([B)Ljava/net/http/HttpRequest$BodyPublisher;': (vm, _s, [arr]) => vm.newObject('java/net/http/HttpRequest$BodyPublisher', new Uint8Array(arr.data.buffer, arr.data.byteOffset, arr.data.byteLength)),
    },
  });

  vm.defineHostClass({ name: 'java/net/http/HttpResponse$BodyHandler', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT });
  vm.defineHostClass({
    name: 'java/net/http/HttpResponse$BodyHandlers',
    methods: {
      'ofString()Ljava/net/http/HttpResponse$BodyHandler;': (vm) => vm.newObject('java/net/http/HttpResponse$BodyHandler', { kind: 'string' }),
      'ofByteArray()Ljava/net/http/HttpResponse$BodyHandler;': (vm) => vm.newObject('java/net/http/HttpResponse$BodyHandler', { kind: 'bytes' }),
      'discarding()Ljava/net/http/HttpResponse$BodyHandler;': (vm) => vm.newObject('java/net/http/HttpResponse$BodyHandler', { kind: 'discard' }),
    },
  });

  vm.defineHostClass({
    name: 'java/net/http/HttpResponse',
    accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
    methods: {
      'statusCode()I': (vm, self) => self.nativeData.status | 0,
      'body()Ljava/lang/Object;': (vm, self) => {
        if (self.nativeData.bodyKind === 'discard') return null;
        if (self.nativeData.bodyKind === 'bytes') {
          const b = self.nativeData.bodyBytes;
          const arr = vm.newArray('B', b.length);
          arr.data.set(new Int8Array(b.buffer, b.byteOffset, b.byteLength));
          return arr;
        }
        return vm.newString(self.nativeData.bodyText);
      },
      'uri()Ljava/net/URI;': (vm, self) => vm.newObject('java/net/URI', self.nativeData.uri),
    },
  });

  // org.slf4j.LoggerFactory & Logger & MDC
  vm.defineHostClass({
    name: 'org/slf4j/LoggerFactory',
    methods: {
      'getLogger(Ljava/lang/Class;)Lorg/slf4j/Logger;': (vm, _s, [clsObj]) => {
        const name = clsObj ? clsObj.nativeData.replace(/\//g, '.') : 'root';
        return vm.newObject('org/slf4j/Logger', { name });
      },
      'getLogger(Ljava/lang/String;)Lorg/slf4j/Logger;': (vm, _s, [nameObj]) => {
        return vm.newObject('org/slf4j/Logger', { name: vm.readString(nameObj) || 'root' });
      },
    },
  });

  const logWith = (level) => async (vm, self, args) => {
    if (!args.length) return;
    const template = vm.readString(args[0]) ?? '';
    const strArgs = [];
    if (args.length === 2 && args[1]?.kind === 'array') {
      for (const el of args[1].data) strArgs.push(await vm.toJavaString(el));
    } else {
      for (let i = 1; i < args.length; i++) strArgs.push(await vm.toJavaString(args[i]));
    }
    vm.log(level, self.nativeData.name, formatSlf4j(template, strArgs));
  };

  vm.defineHostClass({
    name: 'org/slf4j/Logger',
    accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
    methods: {
      'getName()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.name),
      'isTraceEnabled()Z': () => 1,
      'isDebugEnabled()Z': () => 1,
      'isInfoEnabled()Z': () => 1,
      'isWarnEnabled()Z': () => 1,
      'isErrorEnabled()Z': () => 1,
      'trace': logWith('V'),
      'debug': logWith('D'),
      'info': logWith('I'),
      'warn': logWith('W'),
      'error': logWith('E'),
    },
  });

  const mdcStore = new Map();
  vm.defineHostClass({
    name: 'org/slf4j/MDC',
    methods: {
      'put(Ljava/lang/String;Ljava/lang/String;)V': (vm, _s, [k, v]) => { mdcStore.set(vm.readString(k), vm.readString(v)); },
      'get(Ljava/lang/String;)Ljava/lang/String;': (vm, _s, [k]) => (mdcStore.has(vm.readString(k)) ? vm.newString(mdcStore.get(vm.readString(k))) : null),
      'remove(Ljava/lang/String;)V': (vm, _s, [k]) => { mdcStore.delete(vm.readString(k)); },
      'clear()V': () => { mdcStore.clear(); },
    },
  });

  // Jackson ObjectMapper & Micronaut JsonMapper
  vm.defineHostClass({
    name: 'com/fasterxml/jackson/databind/ObjectMapper',
    methods: {
      '<init>()V': () => {},
      'writeValueAsString(Ljava/lang/Object;)Ljava/lang/String;': async (vm, _s, [obj]) => {
        return vm.newString(JSON.stringify(await jvmToJsJson(vm, obj)));
      },
      'readValue(Ljava/lang/String;Ljava/lang/Class;)Ljava/lang/Object;': async (vm, _s, [jsonStr, clsObj]) => {
        const parsed = JSON.parse(vm.readString(jsonStr));
        return await jsJsonToJvm(vm, parsed, `L${clsObj.nativeData};`, null);
      },
    },
  });

  vm.defineHostClass({
    name: 'io/micronaut/json/JsonMapper',
    accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
    methods: {
      'writeValueAsString(Ljava/lang/Object;)Ljava/lang/String;': async (vm, _s, [obj]) => {
        return vm.newString(JSON.stringify(await jvmToJsJson(vm, obj)));
      },
      'readValue(Ljava/lang/String;Ljava/lang/Class;)Ljava/lang/Object;': async (vm, _s, [jsonStr, clsObj]) => {
        const parsed = JSON.parse(vm.readString(jsonStr));
        return await jsJsonToJvm(vm, parsed, `L${clsObj.nativeData};`, null);
      },
    },
  });
}
