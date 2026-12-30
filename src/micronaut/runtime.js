// Micronaut 4 Host Runtime: DI container, configuration, controllers, filters, @Error handlers, EmbeddedServer.
// Executes the JAR's own compiled .class bytecode for Application.main, bean constructors, @PostConstruct,
// @Controller route methods, @ServerFilter/@Filter interceptors, and @Error exception handlers.

import { ACC, parseClassFile } from '../jvm/classfile.js';
import { isLibraryPackage } from '../zip/jar-reader.js';
import { parseMethodDescriptor, parseMethodGenericSignature, parseGenericType, descriptorToInternalName } from '../jvm/descriptors.js';
import { JavaThrown, defaultFieldValue } from '../jvm/runtime-types.js';
import { NOT_INTERCEPTED } from '../jvm/vm.js';
import { parseYamlFlat, parseProperties, PropertyResolver } from './yaml-parser.js';
import { jvmToJsJson, jsJsonToJvm } from './json-codec.js';
import { MicronautRouter, joinUriPaths, matchFilterPattern } from './router.js';

const HTTP_METHOD_ANNOTATIONS = new Map([
  ['io/micronaut/http/annotation/Get', 'GET'],
  ['io/micronaut/http/annotation/Post', 'POST'],
  ['io/micronaut/http/annotation/Put', 'PUT'],
  ['io/micronaut/http/annotation/Delete', 'DELETE'],
  ['io/micronaut/http/annotation/Patch', 'PATCH'],
  ['io/micronaut/http/annotation/Head', 'HEAD'],
  ['io/micronaut/http/annotation/Options', 'OPTIONS'],
]);

const BEAN_STEREOTYPES = new Set([
  'jakarta/inject/Singleton',
  'javax/inject/Singleton',
  'io/micronaut/context/annotation/Context',
  'io/micronaut/context/annotation/Prototype',
  'io/micronaut/context/annotation/Factory',
  'io/micronaut/context/annotation/ConfigurationProperties',
  'io/micronaut/http/annotation/Controller',
  'io/micronaut/http/annotation/ServerFilter',
  'io/micronaut/http/annotation/Filter',
]);

export const HTTP_STATUS_MAP = new Map([
  [200, 'OK'],
  [201, 'CREATED'],
  [202, 'ACCEPTED'],
  [204, 'NO_CONTENT'],
  [301, 'MOVED_PERMANENTLY'],
  [302, 'FOUND'],
  [304, 'NOT_MODIFIED'],
  [400, 'BAD_REQUEST'],
  [401, 'UNAUTHORIZED'],
  [403, 'FORBIDDEN'],
  [404, 'NOT_FOUND'],
  [405, 'METHOD_NOT_ALLOWED'],
  [409, 'CONFLICT'],
  [415, 'UNSUPPORTED_MEDIA_TYPE'],
  [422, 'UNPROCESSABLE_ENTITY'],
  [429, 'TOO_MANY_REQUESTS'],
  [500, 'INTERNAL_SERVER_ERROR'],
  [502, 'BAD_GATEWAY'],
  [503, 'SERVICE_UNAVAILABLE'],
  [504, 'GATEWAY_TIMEOUT'],
]);

const STATUS_REASON = new Map([
  [200, 'OK'], [201, 'Created'], [202, 'Accepted'], [204, 'No Content'],
  [301, 'Moved Permanently'], [302, 'Found'], [304, 'Not Modified'],
  [400, 'Bad Request'], [401, 'Unauthorized'], [403, 'Forbidden'],
  [404, 'Not Found'], [405, 'Method Not Allowed'], [409, 'Conflict'],
  [415, 'Unsupported Media Type'], [422, 'Unprocessable Entity'],
  [429, 'Too Many Requests'], [500, 'Internal Server Error'],
  [502, 'Bad Gateway'], [503, 'Service Unavailable'], [504, 'Gateway Timeout'],
]);

function findAnnotation(annotations, ...types) {
  if (!annotations) return null;
  for (const a of annotations) {
    if (types.includes(a.type)) return a;
  }
  return null;
}

function getAnnString(ann, ...keys) {
  if (!ann || !ann.values) return undefined;
  for (const k of keys) {
    const v = ann.values[k];
    if (typeof v === 'string') return v;
    if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  }
  return undefined;
}

export class MicronautRuntime {
  constructor(vm, options = {}) {
    this.vm = vm;
    this.options = options;
    this.started = false;
    this.startedAt = 0;
    this.appName = 'micronaut-app';
    this.port = 8080;
    this.profiles = options.profiles || [];
    this.properties = new PropertyResolver({}, vm.envVars, vm.systemProperties);
    this.beanDefs = new Map();        // internalName -> { cls, annotations, scope, factoryMethod? }
    this.beans = new Map();           // internalName -> JavaObject
    this.router = new MicronautRouter();
    this.filters = [];                // { pattern, beanClass, bean, reqMethod, resMethod, legacyFilter }
    this.errorHandlers = [];          // { controllerClass, bean, method, exceptionClass, global }
    this.mainClass = null;
    this.onReady = options.onReady || (() => {});
    this.onMockHit = options.onMockHit || (() => {});
    this.classMocks = [];
    this._mockedInstances = new WeakMap();
    if (Array.isArray(options.classMocks) && options.classMocks.length) {
      this.setClassMocks(options.classMocks);
    }
  }

  // ---- DI Class Mocking via Injection (stub / spy / source) ----

  setClassMocks(list = []) {
    const prevHitsById = new Map();
    const prevMethodHits = new Map();
    for (const old of this.classMocks) {
      prevHitsById.set(old.id, old.hits || 0);
      for (const m of old.methods || []) {
        prevMethodHits.set(`${old.id}|${m.name}|${m.descriptor || ''}`, m.hits || 0);
      }
    }

    const next = [];
    const items = Array.isArray(list) ? list : [];
    for (let i = 0; i < items.length; i++) {
      const raw = items[i];
      if (!raw || typeof raw !== 'object' || !raw.className) continue;
      const className = String(raw.className).trim();
      const internalName = className.replace(/\./g, '/');
      const id = raw.id !== undefined && String(raw.id).trim() ? String(raw.id).trim() : `cm-${i + 1}`;
      const mode = ['stub', 'spy', 'source'].includes(raw.mode) ? raw.mode : 'stub';
      const enabled = raw.enabled !== false;
      const methods = Array.isArray(raw.methods)
        ? raw.methods
          .filter((m) => m && typeof m === 'object' && m.name)
          .map((m) => {
            const name = String(m.name).trim();
            const descriptor = m.descriptor ? String(m.descriptor).trim() : undefined;
            return {
              name,
              ...(descriptor ? { descriptor } : {}),
              ...(m.returnJson !== undefined ? { returnJson: m.returnJson } : {}),
              ...(m.throwClass ? { throwClass: String(m.throwClass).trim() } : {}),
              ...(m.throwMessage !== undefined ? { throwMessage: String(m.throwMessage) } : {}),
              hits: prevMethodHits.get(`${id}|${name}|${descriptor || ''}`) || 0,
            };
          })
        : [];
      const isUnsupportedSource = mode === 'source';
      const unsupportedReason = isUnsupportedSource
        ? 'Custom Java source compilation (mode: "source") requires the Local Java (OpenJDK 21) engine.'
        : null;
      const entry = {
        id,
        enabled,
        className,
        internalName,
        mode,
        methods,
        ...(typeof raw.javaSource === 'string' ? { javaSource: raw.javaSource } : {}),
        hits: prevHitsById.has(id) ? prevHitsById.get(id) : (Number(raw.hits) || 0),
        unsupported: isUnsupportedSource,
        unsupportedReason,
      };
      next.push(entry);
      if (enabled && isUnsupportedSource) {
        this.vm.log('W', 'MicronautLab.Mock', `Class mock ${className} uses mode "source": ${unsupportedReason}`);
        this.vm.trace(`CLASS-MOCK [source-unsupported] ${className}: ${unsupportedReason}`);
      }
    }

    this.classMocks = next;
    this._syncLiveMockedBeans();
    return this.getClassMockStats();
  }

  getClassMockStats() {
    return this.classMocks.map((m) => ({
      id: m.id,
      enabled: m.enabled,
      className: m.className,
      mode: m.mode,
      methodCount: m.methods.length,
      methods: m.methods.map((rule) => ({
        name: rule.name,
        ...(rule.descriptor ? { descriptor: rule.descriptor } : {}),
        ...(rule.returnJson !== undefined ? { returnJson: rule.returnJson } : {}),
        ...(rule.throwClass ? { throwClass: rule.throwClass } : {}),
        ...(rule.throwMessage !== undefined ? { throwMessage: rule.throwMessage } : {}),
        hits: rule.hits || 0,
      })),
      hits: m.hits || 0,
      ...(m.unsupported ? { unsupported: true, unsupportedReason: m.unsupportedReason } : {}),
    }));
  }

  _findClassMockFor(internalName, allowedModes = null) {
    if (!this.classMocks.length) return null;
    // 1. Exact class/interface match first
    for (const m of this.classMocks) {
      if (!m.enabled) continue;
      if (allowedModes && !allowedModes.includes(m.mode)) continue;
      if (m.internalName === internalName) return m;
    }
    // 2. Superclass or implemented interface match
    for (const m of this.classMocks) {
      if (!m.enabled) continue;
      if (allowedModes && !allowedModes.includes(m.mode)) continue;
      if (this.vm.isAssignableFrom(internalName, m.internalName)) return m;
    }
    return null;
  }

  _syncLiveMockedBeans() {
    let anyActive = false;
    for (const m of this.classMocks) {
      if (m.enabled) { anyActive = true; break; }
    }
    for (const [beanClass, inst] of this.beans) {
      if (!inst || typeof inst !== 'object') continue;
      if (inst.nativeData?.kind === 'class-mock') {
        anyActive = true;
        const match = this._findClassMockFor(beanClass) || this._findClassMockFor(inst.nativeData.targetClass);
        this._mockedInstances.set(inst, {
          mode: 'stub',
          mockId: match ? match.id : inst.nativeData.mockId,
          targetClass: inst.nativeData.targetClass,
          beanClass,
        });
        continue;
      }
      const match = this._findClassMockFor(beanClass);
      if (match) {
        this._mockedInstances.set(inst, {
          mode: match.mode,
          mockId: match.id,
          targetClass: match.internalName,
          beanClass,
        });
        anyActive = true;
      } else {
        this._mockedInstances.delete(inst);
      }
    }
    this.vm._classMockInterceptor = anyActive ? this._interceptMethodCall.bind(this) : null;
  }

  _createStubProxy(targetClassName, mock) {
    const proxy = this.vm.newObject(targetClassName, {
      kind: 'class-mock',
      mode: 'stub',
      mockId: mock.id,
      targetClass: mock.internalName,
      beanClass: targetClassName,
    });
    this._mockedInstances.set(proxy, {
      mode: 'stub',
      mockId: mock.id,
      targetClass: mock.internalName,
      beanClass: targetClassName,
    });
    this.vm._classMockInterceptor = this._interceptMethodCall.bind(this);
    this.vm.trace(`CLASS-MOCK [stub] injected mock proxy for ${targetClassName.replace(/\//g, '.')} (rule=${mock.className}, id=${mock.id})`);
    this.vm.log('I', 'MicronautLab.Mock', `Injected DI stub mock for ${targetClassName.replace(/\//g, '.')}`);
    return proxy;
  }

  async _neutralStubDefault(retDesc) {
    if (retDesc === 'V') return undefined;
    if (retDesc.length === 1) return defaultFieldValue(retDesc);
    if (retDesc === 'Ljava/util/Optional;') {
      return await this.vm.invoke('java/util/Optional', 'empty', '()Ljava/util/Optional;', null, [], true);
    }
    if (retDesc === 'Ljava/util/List;' || retDesc === 'Ljava/util/Collection;' || retDesc === 'Ljava/util/ArrayList;') {
      return this.vm.newObject('java/util/ArrayList', { items: [] });
    }
    if (retDesc === 'Ljava/util/Set;' || retDesc === 'Ljava/util/LinkedHashSet;') {
      return this.vm.newObject('java/util/LinkedHashSet', { items: [] });
    }
    if (retDesc === 'Ljava/util/Map;' || retDesc === 'Ljava/util/HashMap;' || retDesc === 'Ljava/util/LinkedHashMap;') {
      return this.vm.newObject('java/util/LinkedHashMap', { entries: new Map() });
    }
    return null;
  }

  _parseReturnJson(raw, retDesc) {
    if (raw === undefined) return null;
    if (typeof raw !== 'string') return raw;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      if (retDesc === 'Ljava/lang/String;' || retDesc === 'Ljava/lang/CharSequence;' || retDesc === 'Ljava/lang/Object;') {
        return raw;
      }
      throw new Error(`Invalid returnJson for ${retDesc}: ${raw}`);
    }
  }

  async _interceptMethodCall(className, name, descriptor, receiver, args) {
    let meta = this._mockedInstances.get(receiver);
    if (!meta && receiver?.nativeData?.kind === 'class-mock') {
      meta = {
        mode: 'stub',
        mockId: receiver.nativeData.mockId,
        targetClass: receiver.nativeData.targetClass,
        beanClass: receiver.nativeData.beanClass || receiver.className,
      };
    }
    if (!meta) return NOT_INTERCEPTED;

    const isStubProxy = receiver?.nativeData?.kind === 'class-mock';
    // Look up live rule dynamically so hot setClassMocks updates apply immediately
    const mock = this.classMocks.find((m) => m.enabled && m.id === meta.mockId)
      || this._findClassMockFor(meta.beanClass)
      || this._findClassMockFor(meta.targetClass);

    const parsed = parseMethodDescriptor(descriptor);
    const retDesc = parsed.ret;

    if (!mock) {
      if (isStubProxy) return await this._neutralStubDefault(retDesc);
      return NOT_INTERCEPTED;
    }

    if (mock.mode === 'source') {
      throw new Error(
        `Custom Java source compilation for ${mock.className} (mode: "source") requires the Local Java (OpenJDK 21) engine; Browser JS VM cannot compile Java source.`
      );
    }

    // Match method rule: exact name+descriptor > name-only > wildcard '*'
    const isObjectPlumbing = name === 'getClass' || name === 'equals' || name === 'hashCode' || name === 'toString';
    const rule = mock.methods.find((r) => r.name === name && r.descriptor && r.descriptor === descriptor)
      || mock.methods.find((r) => r.name === name && !r.descriptor)
      || (!isObjectPlumbing ? mock.methods.find((r) => r.name === '*') : null);

    if (!rule) {
      if (isObjectPlumbing && isStubProxy) {
        if (name === 'getClass') return this.vm.getClassObject(receiver.className);
        if (name === 'equals') return receiver === args[0] ? 1 : 0;
        if (name === 'hashCode') return receiver.id | 0;
        if (name === 'toString') return this.vm.newString(`StubMock<${receiver.className.replace(/\//g, '.')}>@${(receiver.id >>> 0).toString(16)}`);
      }
      if (mock.mode === 'spy' && !isStubProxy) {
        return NOT_INTERCEPTED; // delegate unmocked method to real bytecode!
      }
      // Stub mode unconfigured method -> neutral default
      mock.hits++;
      this.vm.trace(`CLASS-MOCK [stub-default] ${mock.className}.${name}${descriptor} (hit #${mock.hits})`);
      this.onMockHit({
        kind: 'class-mock',
        id: mock.id,
        target: mock.className,
        mode: 'stub',
        method: name,
        descriptor,
        hits: mock.hits,
        defaultReturn: true,
      });
      return await this._neutralStubDefault(retDesc);
    }

    // Matched configured rule!
    mock.hits++;
    rule.hits = (rule.hits || 0) + 1;
    this.vm.trace(`CLASS-MOCK [${mock.mode}] ${mock.className}.${name}${descriptor} (hit #${mock.hits})`);
    this.vm.log('I', 'MicronautLab.Mock', `Class mock [${mock.mode}] hit: ${mock.className}.${name}${descriptor} (#${mock.hits})`);
    this.onMockHit({
      kind: 'class-mock',
      id: mock.id,
      target: mock.className,
      mode: mock.mode,
      method: name,
      descriptor,
      hits: mock.hits,
    });

    if (rule.throwClass) {
      throw this.vm.createJavaThrown(
        rule.throwClass.replace(/\./g, '/'),
        rule.throwMessage || `Mocked exception from ${mock.className}.${name}`
      );
    }

    if (retDesc === 'V') return undefined;

    // Resolve generic return signature if available on the class/interface so List<T>/Optional<T> deserialize cleanly
    let genericRet = null;
    const resolved = this.vm.resolveMethod(meta.beanClass, name, descriptor)
      || (meta.targetClass !== meta.beanClass ? this.vm.resolveMethod(meta.targetClass, name, descriptor) : null)
      || this.vm.resolveMethod(className, name, descriptor);
    if (resolved?.method?.signature) {
      genericRet = parseMethodGenericSignature(resolved.method.signature)?.ret || null;
    }

    const parsedJson = this._parseReturnJson(rule.returnJson, retDesc);
    return await jsJsonToJvm(this.vm, parsedJson, retDesc, genericRet);
  }

  registerHostClasses() {
    const vm = this.vm;
    const rt = this;

    // HttpStatus enum
    const statusFields = Object.create(null);
    for (const [code, name] of HTTP_STATUS_MAP) {
      const obj = vm.newObject('io/micronaut/http/HttpStatus', { code, name, reason: STATUS_REASON.get(code) || name });
      obj.fields.name = vm.newString(name);
      obj.fields.ordinal = code;
      statusFields[name] = obj;
    }
    vm.defineHostClass({
      name: 'io/micronaut/http/HttpStatus',
      superClass: 'java/lang/Enum',
      staticFields: statusFields,
      methods: {
        'getCode()I': (vm, self) => self.nativeData.code | 0,
        'getReason()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.reason),
        'valueOf(I)Lio/micronaut/http/HttpStatus;': (vm, _s, [code]) => {
          const name = HTTP_STATUS_MAP.get(code) || `STATUS_${code}`;
          return statusFields[name] || vm.newObject('io/micronaut/http/HttpStatus', { code, name, reason: STATUS_REASON.get(code) || name });
        },
        'toString()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.name),
      },
    });

    // MediaType
    vm.defineHostClass({
      name: 'io/micronaut/http/MediaType',
      staticFields: {
        APPLICATION_JSON: vm.newString('application/json'),
        TEXT_PLAIN: vm.newString('text/plain'),
        TEXT_HTML: vm.newString('text/html'),
        APPLICATION_OCTET_STREAM: vm.newString('application/octet-stream'),
        APPLICATION_JSON_TYPE: vm.newObject('io/micronaut/http/MediaType', 'application/json'),
        TEXT_PLAIN_TYPE: vm.newObject('io/micronaut/http/MediaType', 'text/plain'),
        TEXT_HTML_TYPE: vm.newObject('io/micronaut/http/MediaType', 'text/html'),
      },
      methods: {
        '<init>(Ljava/lang/String;)V': (vm, self, [s]) => { self.nativeData = vm.readString(s); },
        'of(Ljava/lang/CharSequence;)Lio/micronaut/http/MediaType;': async (vm, _s, [cs]) => vm.newObject('io/micronaut/http/MediaType', await vm.toJavaString(cs)),
        'getName()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData),
        'toString()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData),
      },
    });

    // HttpMethod
    const methodNames = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];
    const methodFields = Object.create(null);
    methodNames.forEach((m, idx) => {
      const obj = vm.newObject('io/micronaut/http/HttpMethod', m);
      obj.fields.name = vm.newString(m);
      obj.fields.ordinal = idx;
      methodFields[m] = obj;
    });
    vm.defineHostClass({ name: 'io/micronaut/http/HttpMethod', superClass: 'java/lang/Enum', staticFields: methodFields });

    // HttpHeaders & MutableHttpHeaders
    const headersMethods = {
      'get(Ljava/lang/CharSequence;)Ljava/lang/String;': async (vm, self, [name]) => {
        const k = (await vm.toJavaString(name)).toLowerCase();
        const found = self.nativeData.map.get(k);
        return found !== undefined ? vm.newString(found) : null;
      },
      'findFirst(Ljava/lang/CharSequence;)Ljava/util/Optional;': async (vm, self, [name]) => {
        const k = (await vm.toJavaString(name)).toLowerCase();
        const found = self.nativeData.map.get(k);
        return await vm.invoke('java/util/Optional', 'ofNullable', '(Ljava/lang/Object;)Ljava/util/Optional;', null, [found !== undefined ? vm.newString(found) : null], true);
      },
      'contains(Ljava/lang/String;)Z': (vm, self, [name]) => (self.nativeData.map.has(vm.readString(name).toLowerCase()) ? 1 : 0),
      'add(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Lio/micronaut/http/MutableHttpHeaders;': async (vm, self, [k, v]) => {
        const name = await vm.toJavaString(k);
        const val = await vm.toJavaString(v);
        self.nativeData.map.set(name.toLowerCase(), val);
        self.nativeData.raw.set(name.toLowerCase(), [name, val]);
        return self;
      },
      'set(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Lio/micronaut/http/MutableHttpHeaders;': async (vm, self, [k, v]) => {
        const name = await vm.toJavaString(k);
        const val = await vm.toJavaString(v);
        self.nativeData.map.set(name.toLowerCase(), val);
        self.nativeData.raw.set(name.toLowerCase(), [name, val]);
        return self;
      },
      'remove(Ljava/lang/CharSequence;)Lio/micronaut/http/MutableHttpHeaders;': async (vm, self, [k]) => {
        const lk = (await vm.toJavaString(k)).toLowerCase();
        self.nativeData.map.delete(lk);
        self.nativeData.raw.delete(lk);
        return self;
      },
    };
    vm.defineHostClass({ name: 'io/micronaut/http/HttpHeaders', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT, methods: headersMethods });
    vm.defineHostClass({ name: 'io/micronaut/http/MutableHttpHeaders', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT, interfaces: ['io/micronaut/http/HttpHeaders'], methods: headersMethods });

    // HttpParameters
    vm.defineHostClass({
      name: 'io/micronaut/http/HttpParameters',
      accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
      methods: {
        'get(Ljava/lang/CharSequence;)Ljava/lang/String;': async (vm, self, [k]) => {
          const v = self.nativeData.get(await vm.toJavaString(k));
          return v !== undefined ? vm.newString(v) : null;
        },
        'contains(Ljava/lang/String;)Z': (vm, self, [k]) => (self.nativeData.has(vm.readString(k)) ? 1 : 0),
      },
    });

    // HttpRequest
    vm.defineHostClass({
      name: 'io/micronaut/http/HttpRequest',
      accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
      methods: {
        'getMethodName()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.method),
        'getMethod()Lio/micronaut/http/HttpMethod;': (vm, self) => methodFields[self.nativeData.method] || methodFields.GET,
        'getPath()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.path),
        'getUri()Ljava/net/URI;': (vm, self) => vm.newObject('java/net/URI', self.nativeData.uri),
        'getHeaders()Lio/micronaut/http/HttpHeaders;': (vm, self) => self.nativeData.headersObj,
        'getParameters()Lio/micronaut/http/HttpParameters;': (vm, self) => self.nativeData.paramsObj,
        'getBody()Ljava/util/Optional;': async (vm, self) => {
          const val = self.nativeData.bodyText != null ? vm.newString(self.nativeData.bodyText) : null;
          return await vm.invoke('java/util/Optional', 'ofNullable', '(Ljava/lang/Object;)Ljava/util/Optional;', null, [val], true);
        },
        'getBody(Ljava/lang/Class;)Ljava/util/Optional;': async (vm, self, [clsObj]) => {
          if (!self.nativeData.bodyText) return await vm.invoke('java/util/Optional', 'empty', '()Ljava/util/Optional;', null, [], true);
          const parsed = clsObj.nativeData === 'java/lang/String'
            ? self.nativeData.bodyText
            : JSON.parse(self.nativeData.bodyText);
          const obj = await jsJsonToJvm(vm, parsed, `L${clsObj.nativeData};`, null);
          return await vm.invoke('java/util/Optional', 'ofNullable', '(Ljava/lang/Object;)Ljava/util/Optional;', null, [obj], true);
        },
        'getAttribute(Ljava/lang/CharSequence;)Ljava/util/Optional;': async (vm, self, [k]) => {
          const val = self.nativeData.attributes.get(await vm.toJavaString(k)) ?? null;
          return await vm.invoke('java/util/Optional', 'ofNullable', '(Ljava/lang/Object;)Ljava/util/Optional;', null, [val], true);
        },
        'setAttribute(Ljava/lang/CharSequence;Ljava/lang/Object;)Lio/micronaut/http/HttpRequest;': async (vm, self, [k, v]) => {
          self.nativeData.attributes.set(await vm.toJavaString(k), v);
          return self;
        },
      },
    });

    // HttpResponse & MutableHttpResponse
    const makeResp = (statusCode, body = null) => {
      const headersMap = new Map();
      const rawMap = new Map();
      const headersObj = vm.newObject('io/micronaut/http/MutableHttpHeaders', { map: headersMap, raw: rawMap });
      return vm.newObject('io/micronaut/http/MutableHttpResponse', {
        status: statusCode,
        body,
        headersObj,
        contentType: null,
      });
    };

    const respMethods = {
      'ok()Lio/micronaut/http/MutableHttpResponse;': () => makeResp(200, null),
      'ok(Ljava/lang/Object;)Lio/micronaut/http/MutableHttpResponse;': (vm, _s, [b]) => makeResp(200, b),
      'created(Ljava/lang/Object;)Lio/micronaut/http/MutableHttpResponse;': (vm, _s, [b]) => makeResp(201, b),
      'created(Ljava/lang/Object;Ljava/net/URI;)Lio/micronaut/http/MutableHttpResponse;': (vm, _s, [b, uri]) => {
        const r = makeResp(201, b);
        if (uri) {
          r.nativeData.headersObj.nativeData.map.set('location', uri.nativeData);
          r.nativeData.headersObj.nativeData.raw.set('location', ['Location', uri.nativeData]);
        }
        return r;
      },
      'accepted()Lio/micronaut/http/MutableHttpResponse;': () => makeResp(202, null),
      'noContent()Lio/micronaut/http/MutableHttpResponse;': () => makeResp(204, null),
      'notFound()Lio/micronaut/http/MutableHttpResponse;': () => makeResp(404, null),
      'notFound(Ljava/lang/Object;)Lio/micronaut/http/MutableHttpResponse;': (vm, _s, [b]) => makeResp(404, b),
      'badRequest()Lio/micronaut/http/MutableHttpResponse;': () => makeResp(400, null),
      'badRequest(Ljava/lang/Object;)Lio/micronaut/http/MutableHttpResponse;': (vm, _s, [b]) => makeResp(400, b),
      'unauthorized()Lio/micronaut/http/MutableHttpResponse;': () => makeResp(401, null),
      'serverError()Lio/micronaut/http/MutableHttpResponse;': () => makeResp(500, null),
      'serverError(Ljava/lang/Object;)Lio/micronaut/http/MutableHttpResponse;': (vm, _s, [b]) => makeResp(500, b),
      'status(Lio/micronaut/http/HttpStatus;)Lio/micronaut/http/MutableHttpResponse;': (vm, _s, [st]) => makeResp(st?.nativeData?.code || 200, null),
      'status(Lio/micronaut/http/HttpStatus;Ljava/lang/String;)Lio/micronaut/http/MutableHttpResponse;': (vm, _s, [st]) => makeResp(st?.nativeData?.code || 200, null),
      'body(Ljava/lang/Object;)Lio/micronaut/http/MutableHttpResponse;': (vm, self, [b]) => { self.nativeData.body = b; return self; },
      'body()Ljava/lang/Object;': (vm, self) => self.nativeData.body,
      'getBody()Ljava/util/Optional;': async (vm, self) => await vm.invoke('java/util/Optional', 'ofNullable', '(Ljava/lang/Object;)Ljava/util/Optional;', null, [self.nativeData.body], true),
      'header(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Lio/micronaut/http/MutableHttpResponse;': async (vm, self, [k, v]) => {
        const name = await vm.toJavaString(k);
        const val = await vm.toJavaString(v);
        self.nativeData.headersObj.nativeData.map.set(name.toLowerCase(), val);
        self.nativeData.headersObj.nativeData.raw.set(name.toLowerCase(), [name, val]);
        return self;
      },
      'contentType(Ljava/lang/CharSequence;)Lio/micronaut/http/MutableHttpResponse;': async (vm, self, [ct]) => {
        const v = await vm.toJavaString(ct);
        self.nativeData.contentType = v;
        self.nativeData.headersObj.nativeData.map.set('content-type', v);
        self.nativeData.headersObj.nativeData.raw.set('content-type', ['Content-Type', v]);
        return self;
      },
      'contentType(Lio/micronaut/http/MediaType;)Lio/micronaut/http/MutableHttpResponse;': (vm, self, [mt]) => {
        const v = mt?.nativeData || 'application/json';
        self.nativeData.contentType = v;
        self.nativeData.headersObj.nativeData.map.set('content-type', v);
        self.nativeData.headersObj.nativeData.raw.set('content-type', ['Content-Type', v]);
        return self;
      },
      'getHeaders()Lio/micronaut/http/MutableHttpHeaders;': (vm, self) => self.nativeData.headersObj,
      'getStatus()Lio/micronaut/http/HttpStatus;': (vm, self) => {
        const name = HTTP_STATUS_MAP.get(self.nativeData.status) || `STATUS_${self.nativeData.status}`;
        return statusFields[name] || vm.newObject('io/micronaut/http/HttpStatus', { code: self.nativeData.status, name, reason: STATUS_REASON.get(self.nativeData.status) || name });
      },
      'code()I': (vm, self) => self.nativeData.status | 0,
    };
    vm.defineHostClass({ name: 'io/micronaut/http/HttpResponse', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT, methods: respMethods });
    vm.defineHostClass({ name: 'io/micronaut/http/MutableHttpResponse', accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT, interfaces: ['io/micronaut/http/HttpResponse'], methods: respMethods });

    // HttpStatusException
    vm.defineHostClass({
      name: 'io/micronaut/http/exceptions/HttpStatusException',
      superClass: 'java/lang/RuntimeException',
      methods: {
        '<init>(Lio/micronaut/http/HttpStatus;Ljava/lang/Object;)V': async (vm, self, [st, body]) => {
          self.nativeData = { status: st?.nativeData?.code || 500, body, message: await vm.toJavaString(body), stack: vm.captureStack() };
          self.fields.detailMessage = vm.newString(self.nativeData.message);
        },
        'getStatus()Lio/micronaut/http/HttpStatus;': (vm, self) => statusFields[HTTP_STATUS_MAP.get(self.nativeData.status)] || statusFields.INTERNAL_SERVER_ERROR,
        'getBody()Ljava/util/Optional;': async (vm, self) => await vm.invoke('java/util/Optional', 'ofNullable', '(Ljava/lang/Object;)Ljava/util/Optional;', null, [self.nativeData.body], true),
      },
    });

    // Environment, ApplicationContext, EmbeddedServer
    vm.defineHostClass({
      name: 'io/micronaut/context/env/Environment',
      accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
      methods: {
        'getActiveNames()Ljava/util/Set;': (vm) => vm.newObject('java/util/LinkedHashSet', { items: rt.profiles.map((p) => vm.newString(p)) }),
        'getProperty(Ljava/lang/String;Ljava/lang/Class;)Ljava/util/Optional;': async (vm, _s, [k, clsObj]) => {
          const rawVal = rt.properties.get(vm.readString(k));
          if (rawVal === undefined) return await vm.invoke('java/util/Optional', 'empty', '()Ljava/util/Optional;', null, [], true);
          const val = rt._resolvePlaceholdersDeep(rawVal);
          const converted = await jsJsonToJvm(vm, val, `L${clsObj.nativeData};`, null);
          return await vm.invoke('java/util/Optional', 'ofNullable', '(Ljava/lang/Object;)Ljava/util/Optional;', null, [converted], true);
        },
      },
    });

    // io.micronaut.core.type.Argument
    const PRIM_SIMPLE_NAMES = {
      Z: 'boolean', B: 'byte', C: 'char', S: 'short',
      I: 'int', J: 'long', F: 'float', D: 'double', V: 'void',
    };
    const simpleNameOfInternal = (internalName) => {
      if (!internalName) return 'Object';
      if (PRIM_SIMPLE_NAMES[internalName]) return PRIM_SIMPLE_NAMES[internalName];
      if (internalName.startsWith('[')) {
        const elem = internalName.slice(1);
        const elemName = elem.startsWith('L') && elem.endsWith(';')
          ? simpleNameOfInternal(elem.slice(1, -1))
          : simpleNameOfInternal(elem);
        return `${elemName}[]`;
      }
      const last = internalName.split('/').pop();
      return last.includes('$') ? last.split('$').pop() : last;
    };
    const defaultArgumentName = (clsObj) => {
      const simple = simpleNameOfInternal(clsObj?.nativeData || 'java/lang/Object').replace(/\[\]/g, '');
      return simple.length > 0 ? simple[0].toLowerCase() + simple.slice(1) : 'object';
    };
    const formatArgumentType = (argObj) => {
      const d = argObj.nativeData;
      const base = simpleNameOfInternal(d.type?.nativeData || 'java/lang/Object');
      if (!d.typeParameters.length) return base;
      return `${base}<${d.typeParameters.map((tp) => formatArgumentType(tp)).join(', ')}>`;
    };
    const argumentEqualsType = (a, b) => {
      if (!a || !b || a.className !== 'io/micronaut/core/type/Argument' || b.className !== 'io/micronaut/core/type/Argument') return false;
      const da = a.nativeData;
      const db = b.nativeData;
      if ((da.type?.nativeData || null) !== (db.type?.nativeData || null)) return false;
      if (da.typeParameters.length !== db.typeParameters.length) return false;
      for (let i = 0; i < da.typeParameters.length; i++) {
        if (!argumentEqualsType(da.typeParameters[i], db.typeParameters[i])) return false;
      }
      return true;
    };
    const makeArgument = (typeCls, name = null, typeParams = [], { isTypeVariable = false, annotationMetadata = null } = {}) => {
      if (!typeCls) throw vm.createJavaThrown('java/lang/NullPointerException', 'Type cannot be null');
      const resolvedName = (name !== null && name !== undefined)
        ? (typeof name === 'string' ? name : vm.readString(name))
        : defaultArgumentName(typeCls);
      const params = Array.isArray(typeParams) ? typeParams.filter(Boolean) : [];
      return vm.newObject('io/micronaut/core/type/Argument', {
        type: typeCls,
        name: resolvedName,
        typeParameters: params,
        isTypeVariable,
        annotationMetadata,
      });
    };
    const wrapArgArray = (arrObj) => (arrObj?.data ? arrObj.data.filter(Boolean) : []);
    const wrapClassArrayAsArgs = (arrObj) => (arrObj?.data ? arrObj.data.filter(Boolean).map((c) => makeArgument(c)) : []);
    const ZERO_ARGUMENTS = vm.newArray('Lio/micronaut/core/type/Argument;', 0);
    const toArgumentArrayObj = (params) => {
      if (!params.length) return ZERO_ARGUMENTS;
      const arr = vm.newArray('Lio/micronaut/core/type/Argument;', params.length);
      for (let i = 0; i < params.length; i++) arr.data[i] = params[i];
      return arr;
    };

    const argClassMeta = vm.defineHostClass({
      name: 'io/micronaut/core/type/Argument',
      accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
      methods: {
        'of(Ljava/lang/Class;)Lio/micronaut/core/type/Argument;': (vm, _s, [cls]) => makeArgument(cls),
        'of(Ljava/lang/Class;Ljava/lang/String;)Lio/micronaut/core/type/Argument;': (vm, _s, [cls, name]) => makeArgument(cls, name),
        'of(Ljava/lang/Class;[Lio/micronaut/core/type/Argument;)Lio/micronaut/core/type/Argument;': (vm, _s, [cls, tps]) => makeArgument(cls, null, wrapArgArray(tps)),
        'of(Ljava/lang/Class;Ljava/lang/String;[Lio/micronaut/core/type/Argument;)Lio/micronaut/core/type/Argument;': (vm, _s, [cls, name, tps]) => makeArgument(cls, name, wrapArgArray(tps)),
        'of(Ljava/lang/Class;[Ljava/lang/Class;)Lio/micronaut/core/type/Argument;': (vm, _s, [cls, tpClasses]) => makeArgument(cls, null, wrapClassArrayAsArgs(tpClasses)),
        'of(Ljava/lang/Class;Lio/micronaut/core/annotation/AnnotationMetadata;[Lio/micronaut/core/type/Argument;)Lio/micronaut/core/type/Argument;': (vm, _s, [cls, meta, tps]) => makeArgument(cls, null, wrapArgArray(tps), { annotationMetadata: meta }),
        'of(Ljava/lang/Class;Ljava/lang/String;Lio/micronaut/core/annotation/AnnotationMetadata;[Lio/micronaut/core/type/Argument;)Lio/micronaut/core/type/Argument;': (vm, _s, [cls, name, meta, tps]) => makeArgument(cls, name, wrapArgArray(tps), { annotationMetadata: meta }),
        'of(Ljava/lang/Class;Lio/micronaut/core/annotation/AnnotationMetadata;[Ljava/lang/Class;)Lio/micronaut/core/type/Argument;': (vm, _s, [cls, meta, tpClasses]) => makeArgument(cls, null, wrapClassArrayAsArgs(tpClasses), { annotationMetadata: meta }),
        'ofInstance(Ljava/lang/Object;)Lio/micronaut/core/type/Argument;': (vm, _s, [inst]) => {
          if (inst === null || inst === undefined) throw vm.createJavaThrown('java/lang/NullPointerException', 'Instance cannot be null');
          return makeArgument(vm.getClassObject(inst.className));
        },
        'ofTypeVariable(Ljava/lang/Class;Ljava/lang/String;)Lio/micronaut/core/type/Argument;': (vm, _s, [cls, name]) => makeArgument(cls, name, [], { isTypeVariable: true }),
        'ofTypeVariable(Ljava/lang/Class;Ljava/lang/String;Ljava/lang/String;)Lio/micronaut/core/type/Argument;': (vm, _s, [cls, name]) => makeArgument(cls, name, [], { isTypeVariable: true }),
        'ofTypeVariable(Ljava/lang/Class;Ljava/lang/String;Lio/micronaut/core/annotation/AnnotationMetadata;[Lio/micronaut/core/type/Argument;)Lio/micronaut/core/type/Argument;': (vm, _s, [cls, name, meta, tps]) => makeArgument(cls, name, wrapArgArray(tps), { isTypeVariable: true, annotationMetadata: meta }),
        'ofTypeVariable(Ljava/lang/Class;Ljava/lang/String;Ljava/lang/String;Lio/micronaut/core/annotation/AnnotationMetadata;[Lio/micronaut/core/type/Argument;)Lio/micronaut/core/type/Argument;': (vm, _s, [cls, name, _varName, meta, tps]) => makeArgument(cls, name, wrapArgArray(tps), { isTypeVariable: true, annotationMetadata: meta }),
        'listOf(Ljava/lang/Class;)Lio/micronaut/core/type/Argument;': (vm, _s, [elemCls]) => makeArgument(vm.getClassObject('java/util/List'), null, [makeArgument(elemCls)]),
        'listOf(Lio/micronaut/core/type/Argument;)Lio/micronaut/core/type/Argument;': (vm, _s, [elemArg]) => makeArgument(vm.getClassObject('java/util/List'), null, [elemArg]),
        'setOf(Ljava/lang/Class;)Lio/micronaut/core/type/Argument;': (vm, _s, [elemCls]) => makeArgument(vm.getClassObject('java/util/Set'), null, [makeArgument(elemCls)]),
        'setOf(Lio/micronaut/core/type/Argument;)Lio/micronaut/core/type/Argument;': (vm, _s, [elemArg]) => makeArgument(vm.getClassObject('java/util/Set'), null, [elemArg]),
        'mapOf(Ljava/lang/Class;Ljava/lang/Class;)Lio/micronaut/core/type/Argument;': (vm, _s, [kCls, vCls]) => makeArgument(vm.getClassObject('java/util/Map'), null, [makeArgument(kCls), makeArgument(vCls)]),
        'mapOf(Lio/micronaut/core/type/Argument;Lio/micronaut/core/type/Argument;)Lio/micronaut/core/type/Argument;': (vm, _s, [kArg, vArg]) => makeArgument(vm.getClassObject('java/util/Map'), null, [kArg, vArg]),
        'optionalOf(Ljava/lang/Class;)Lio/micronaut/core/type/Argument;': (vm, _s, [elemCls]) => makeArgument(vm.getClassObject('java/util/Optional'), null, [makeArgument(elemCls)]),
        'optionalOf(Lio/micronaut/core/type/Argument;)Lio/micronaut/core/type/Argument;': (vm, _s, [elemArg]) => makeArgument(vm.getClassObject('java/util/Optional'), null, [elemArg]),
        'toClassArray([Lio/micronaut/core/type/Argument;)[Ljava/lang/Class;': (vm, _s, [argsArr]) => {
          const items = wrapArgArray(argsArr);
          const out = vm.newArray('Ljava/lang/Class;', items.length);
          for (let i = 0; i < items.length; i++) out.data[i] = items[i].nativeData.type;
          return out;
        },
        'toString([Lio/micronaut/core/type/Argument;)Ljava/lang/String;': (vm, _s, [argsArr]) => {
          const items = wrapArgArray(argsArr);
          return vm.newString(items.map((a) => `${formatArgumentType(a)} ${a.nativeData.name}`).join(', '));
        },
        'getType()Ljava/lang/Class;': (vm, self) => self.nativeData.type,
        'getName()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.name),
        'getTypeName()Ljava/lang/String;': (vm, self) => vm.newString((self.nativeData.type?.nativeData || 'java/lang/Object').replace(/\//g, '.')),
        'getSimpleName()Ljava/lang/String;': (vm, self) => vm.newString(simpleNameOfInternal(self.nativeData.type?.nativeData || 'java/lang/Object')),
        'getTypeParameters()[Lio/micronaut/core/type/Argument;': (vm, self) => toArgumentArrayObj(self.nativeData.typeParameters),
        'getFirstTypeVariable()Ljava/util/Optional;': async (vm, self) => {
          const first = self.nativeData.typeParameters[0] ?? null;
          return await vm.invoke('java/util/Optional', 'ofNullable', '(Ljava/lang/Object;)Ljava/util/Optional;', null, [first], true);
        },
        'hasTypeVariables()Z': (vm, self) => (self.nativeData.typeParameters.length > 0 ? 1 : 0),
        'isTypeVariable()Z': (vm, self) => (self.nativeData.isTypeVariable ? 1 : 0),
        'isPrimitive()Z': (vm, self) => (self.nativeData.type?.nativeData?.length === 1 ? 1 : 0),
        'isArray()Z': (vm, self) => (self.nativeData.type?.nativeData?.startsWith('[') ? 1 : 0),
        'isVoid()Z': (vm, self) => (self.nativeData.type?.nativeData === 'V' || self.nativeData.type?.nativeData === 'java/lang/Void' ? 1 : 0),
        'isOptional()Z': (vm, self) => (self.nativeData.type?.nativeData === 'java/util/Optional' ? 1 : 0),
        'isInstance(Ljava/lang/Object;)Z': (vm, self, [o]) => (vm.isInstanceOf(o, self.nativeData.type.nativeData) ? 1 : 0),
        'isAssignableFrom(Ljava/lang/Class;)Z': (vm, self, [cls]) => (cls && vm.isAssignableFrom(cls.nativeData, self.nativeData.type.nativeData) ? 1 : 0),
        'isAssignableFrom(Lio/micronaut/core/type/Argument;)Z': (vm, self, [other]) => (other?.nativeData?.type && vm.isAssignableFrom(other.nativeData.type.nativeData, self.nativeData.type.nativeData) ? 1 : 0),
        'withName(Ljava/lang/String;)Lio/micronaut/core/type/Argument;': (vm, self, [newName]) => makeArgument(
          self.nativeData.type,
          newName,
          self.nativeData.typeParameters,
          { isTypeVariable: self.nativeData.isTypeVariable, annotationMetadata: self.nativeData.annotationMetadata }
        ),
        'withAnnotationMetadata(Lio/micronaut/core/annotation/AnnotationMetadata;)Lio/micronaut/core/type/Argument;': (vm, self, [meta]) => makeArgument(
          self.nativeData.type,
          self.nativeData.name,
          self.nativeData.typeParameters,
          { isTypeVariable: self.nativeData.isTypeVariable, annotationMetadata: meta }
        ),
        'asArgument()Lio/micronaut/core/type/Argument;': (vm, self) => self,
        'equalsType(Lio/micronaut/core/type/Argument;)Z': (vm, self, [other]) => (argumentEqualsType(self, other) ? 1 : 0),
        'equals(Ljava/lang/Object;)Z': (vm, self, [other]) => (
          argumentEqualsType(self, other) && self.nativeData.name === other.nativeData.name ? 1 : 0
        ),
        'typeHashCode()I': (vm, self) => {
          const s = formatArgumentType(self);
          let h = 0;
          for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
          return h;
        },
        'hashCode()I': (vm, self) => {
          const s = `${formatArgumentType(self)}:${self.nativeData.name}`;
          let h = 0;
          for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
          return h;
        },
        'toString()Ljava/lang/String;': (vm, self) => vm.newString(`${formatArgumentType(self)} ${self.nativeData.name}`),
      },
    });
    const ARG_STRING = makeArgument(vm.getClassObject('java/lang/String'));
    Object.assign(argClassMeta.staticFields, {
      ZERO_ARGUMENTS,
      STRING: ARG_STRING,
      INT: makeArgument(vm.getClassObject('I')),
      LONG: makeArgument(vm.getClassObject('J')),
      FLOAT: makeArgument(vm.getClassObject('F')),
      DOUBLE: makeArgument(vm.getClassObject('D')),
      VOID: makeArgument(vm.getClassObject('V')),
      BYTE: makeArgument(vm.getClassObject('B')),
      BOOLEAN: makeArgument(vm.getClassObject('Z')),
      CHAR: makeArgument(vm.getClassObject('C')),
      SHORT: makeArgument(vm.getClassObject('S')),
      OBJECT_ARGUMENT: makeArgument(vm.getClassObject('java/lang/Object')),
      VOID_OBJECT: makeArgument(vm.getClassObject('java/lang/Void')),
      LIST_OF_STRING: makeArgument(vm.getClassObject('java/util/List'), null, [ARG_STRING]),
    });

    // jakarta.validation.* (Path, ConstraintViolation, ValidationException, ConstraintViolationException, Validator)
    const CONSTRAINT_ANNOTATIONS = new Set([
      'jakarta/validation/constraints/NotNull',
      'javax/validation/constraints/NotNull',
      'jakarta/validation/constraints/NotBlank',
      'javax/validation/constraints/NotBlank',
      'jakarta/validation/constraints/NotEmpty',
      'javax/validation/constraints/NotEmpty',
    ]);

    const collectPropertyConstraints = (internalName) => {
      const props = new Map();
      const ensureProp = (name) => {
        let entry = props.get(name);
        if (!entry) {
          entry = { annotations: new Map(), getter: null };
          props.set(name, entry);
        }
        return entry;
      };
      const addAnns = (propName, anns, getter = null) => {
        if (!anns || !anns.length) return;
        for (const ann of anns) {
          if (!CONSTRAINT_ANNOTATIONS.has(ann.type)) continue;
          const entry = ensureProp(propName);
          if (!entry.annotations.has(ann.type)) entry.annotations.set(ann.type, ann);
          if (getter && !entry.getter) entry.getter = getter;
        }
      };

      const seen = new Set();
      let curName = internalName;
      while (curName && curName !== 'java/lang/Object' && !seen.has(curName)) {
        seen.add(curName);
        const cls = vm.loadClassSync(curName);
        if (!cls) break;
        const cf = cls.classFile;
        if (cf) {
          const recordCompNames = new Set();
          if (Array.isArray(cf.recordComponents)) {
            for (const rc of cf.recordComponents) {
              recordCompNames.add(rc.name);
              addAnns(rc.name, rc.annotations);
            }
          }
          for (const f of cf.fields || []) {
            if (f.accessFlags & ACC.STATIC) continue;
            addAnns(f.name, f.annotations);
          }
          for (const m of cf.methods || []) {
            if (m.accessFlags & ACC.STATIC) continue;
            if (!m.descriptor.startsWith('()') || m.descriptor.endsWith(')V')) continue;
            let propName = null;
            if (recordCompNames.has(m.name)) {
              propName = m.name;
            } else if (m.name.startsWith('get') && m.name.length > 3) {
              propName = m.name[3].toLowerCase() + m.name.slice(4);
            } else if (m.name.startsWith('is') && m.name.length > 2 && m.descriptor === '()Z') {
              propName = m.name[2].toLowerCase() + m.name.slice(3);
            }
            if (propName) {
              addAnns(propName, m.annotations, m);
              const existing = props.get(propName);
              if (existing && !existing.getter) existing.getter = m;
            }
          }
        }
        curName = cls.superClass;
      }
      return props;
    };

    const checkConstraint = async (ann, val, ctx) => {
      let violated = false;
      let defaultMsg = '';
      let defaultTemplate = '';

      if (ann.type.endsWith('/NotNull')) {
        violated = val === null || val === undefined;
        defaultMsg = 'must not be null';
        defaultTemplate = '{jakarta.validation.constraints.NotNull.message}';
      } else if (ann.type.endsWith('/NotBlank')) {
        if (val === null || val === undefined) {
          violated = true;
        } else if (val.kind === 'object' && val.className === 'java/lang/String') {
          violated = val.nativeData.trim().length === 0;
        } else {
          violated = (await vm.toJavaString(val)).trim().length === 0;
        }
        defaultMsg = 'must not be blank';
        defaultTemplate = '{jakarta.validation.constraints.NotBlank.message}';
      } else if (ann.type.endsWith('/NotEmpty')) {
        if (val === null || val === undefined) {
          violated = true;
        } else if (val.kind === 'object' && val.className === 'java/lang/String') {
          violated = val.nativeData.length === 0;
        } else if (val.kind === 'array') {
          violated = val.data.length === 0;
        } else if (Array.isArray(val.nativeData?.items)) {
          violated = val.nativeData.items.length === 0;
        } else if (val.nativeData?.entries instanceof Map) {
          violated = val.nativeData.entries.size === 0;
        }
        defaultMsg = 'must not be empty';
        defaultTemplate = '{jakarta.validation.constraints.NotEmpty.message}';
      }

      if (!violated) return null;
      const customMsg = typeof ann.values?.message === 'string' && ann.values.message ? ann.values.message : null;
      return vm.newObject('jakarta/validation/ConstraintViolation', {
        message: customMsg || defaultMsg,
        messageTemplate: customMsg || defaultTemplate,
        rootBean: ctx.rootBean,
        rootBeanClassName: ctx.rootBeanClassName,
        leafBean: ctx.leafBean,
        propertyName: ctx.propertyName,
        invalidValue: val ?? null,
      });
    };

    const readBeanProperty = async (obj, propName, getter) => {
      if (obj.fields && Object.prototype.hasOwnProperty.call(obj.fields, propName)) {
        return obj.fields[propName];
      }
      if (getter) {
        return await vm.invoke(obj.className, getter.name, getter.descriptor, obj, [], false);
      }
      return undefined;
    };

    vm.defineHostClass({
      name: 'jakarta/validation/Path$Node',
      accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
      methods: {
        'getName()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.name),
        'toString()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.name),
      },
    });

    vm.defineHostClass({
      name: 'jakarta/validation/Path',
      accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
      interfaces: ['java/lang/Iterable'],
      methods: {
        'iterator()Ljava/util/Iterator;': (vm, self) => {
          const p = self.nativeData.path || '';
          const nodes = p ? p.split('.').map((seg) => vm.newObject('jakarta/validation/Path$Node', { name: seg })) : [];
          return vm.newObject('java/util/Iterator', { items: nodes, index: 0 });
        },
        'toString()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.path || ''),
        'equals(Ljava/lang/Object;)Z': (vm, self, [o]) => (
          o && o.className === 'jakarta/validation/Path' && o.nativeData?.path === self.nativeData?.path ? 1 : 0
        ),
        'hashCode()I': (vm, self) => {
          const s = self.nativeData.path || '';
          let h = 0;
          for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
          return h;
        },
      },
    });

    vm.defineHostClass({
      name: 'jakarta/validation/ConstraintViolation',
      accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
      methods: {
        'getMessage()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.message),
        'getMessageTemplate()Ljava/lang/String;': (vm, self) => vm.newString(self.nativeData.messageTemplate),
        'getRootBean()Ljava/lang/Object;': (vm, self) => self.nativeData.rootBean,
        'getRootBeanClass()Ljava/lang/Class;': (vm, self) => vm.getClassObject(self.nativeData.rootBeanClassName),
        'getLeafBean()Ljava/lang/Object;': (vm, self) => self.nativeData.leafBean,
        'getPropertyPath()Ljakarta/validation/Path;': (vm, self) => vm.newObject('jakarta/validation/Path', { path: self.nativeData.propertyName }),
        'getInvalidValue()Ljava/lang/Object;': (vm, self) => self.nativeData.invalidValue,
        'toString()Ljava/lang/String;': (vm, self) => vm.newString(
          `ConstraintViolation{propertyPath='${self.nativeData.propertyName}', message='${self.nativeData.message}', rootBeanClass=${self.nativeData.rootBeanClassName.replace(/\//g, '.')}}`
        ),
      },
    });

    vm.defineHostClass({
      name: 'jakarta/validation/ValidationException',
      superClass: 'java/lang/RuntimeException',
    });

    vm.defineHostClass({
      name: 'jakarta/validation/ConstraintViolationException',
      superClass: 'jakarta/validation/ValidationException',
      methods: {
        '<init>(Ljava/util/Set;)V': (vm, self, [violations]) => {
          const items = violations?.nativeData?.items || [];
          const msg = items.length
            ? items.map((v) => `${v.nativeData.propertyName}: ${v.nativeData.message}`).join(', ')
            : 'Constraint violation';
          self.nativeData = { message: msg, violations, stack: vm.captureStack() };
          self.fields.detailMessage = vm.newString(msg);
        },
        '<init>(Ljava/lang/String;Ljava/util/Set;)V': (vm, self, [msgObj, violations]) => {
          const msg = vm.readString(msgObj) || '';
          self.nativeData = { message: msg, violations, stack: vm.captureStack() };
          self.fields.detailMessage = msg ? vm.newString(msg) : null;
        },
        'getConstraintViolations()Ljava/util/Set;': (vm, self) => (
          self.nativeData?.violations || vm.newObject('java/util/LinkedHashSet', { items: [] })
        ),
      },
    });

    vm.defineHostClass({
      name: 'jakarta/validation/Validator',
      accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
      methods: {
        'validate(Ljava/lang/Object;[Ljava/lang/Class;)Ljava/util/Set;': async (vm, _s, [obj]) => {
          if (obj === null || obj === undefined) {
            throw vm.createJavaThrown('java/lang/IllegalArgumentException', 'Validated object must not be null');
          }
          const violations = [];
          const props = collectPropertyConstraints(obj.className);
          for (const [propName, info] of props) {
            const val = await readBeanProperty(obj, propName, info.getter);
            for (const ann of info.annotations.values()) {
              const v = await checkConstraint(ann, val, {
                rootBean: obj,
                rootBeanClassName: obj.className,
                leafBean: obj,
                propertyName: propName,
              });
              if (v) violations.push(v);
            }
          }
          return vm.newObject('java/util/LinkedHashSet', { items: violations });
        },
        'validateProperty(Ljava/lang/Object;Ljava/lang/String;[Ljava/lang/Class;)Ljava/util/Set;': async (vm, _s, [obj, propNameObj]) => {
          if (obj === null || obj === undefined) {
            throw vm.createJavaThrown('java/lang/IllegalArgumentException', 'Validated object must not be null');
          }
          const propName = vm.readString(propNameObj);
          if (!propName) {
            throw vm.createJavaThrown('java/lang/IllegalArgumentException', 'Property name must not be null or empty');
          }
          const violations = [];
          const info = collectPropertyConstraints(obj.className).get(propName);
          if (info) {
            const val = await readBeanProperty(obj, propName, info.getter);
            for (const ann of info.annotations.values()) {
              const v = await checkConstraint(ann, val, {
                rootBean: obj,
                rootBeanClassName: obj.className,
                leafBean: obj,
                propertyName: propName,
              });
              if (v) violations.push(v);
            }
          }
          return vm.newObject('java/util/LinkedHashSet', { items: violations });
        },
        'validateValue(Ljava/lang/Class;Ljava/lang/String;Ljava/lang/Object;[Ljava/lang/Class;)Ljava/util/Set;': async (vm, _s, [beanType, propNameObj, value]) => {
          if (beanType === null || beanType === undefined) {
            throw vm.createJavaThrown('java/lang/IllegalArgumentException', 'Bean type must not be null');
          }
          const propName = vm.readString(propNameObj);
          if (!propName) {
            throw vm.createJavaThrown('java/lang/IllegalArgumentException', 'Property name must not be null or empty');
          }
          const violations = [];
          const info = collectPropertyConstraints(beanType.nativeData).get(propName);
          if (info) {
            for (const ann of info.annotations.values()) {
              const v = await checkConstraint(ann, value, {
                rootBean: null,
                rootBeanClassName: beanType.nativeData,
                leafBean: null,
                propertyName: propName,
              });
              if (v) violations.push(v);
            }
          }
          return vm.newObject('java/util/LinkedHashSet', { items: violations });
        },
        'unwrap(Ljava/lang/Class;)Ljava/lang/Object;': (vm, self, [cls]) => {
          if (cls && vm.isAssignableFrom(self.className, cls.nativeData)) return self;
          throw vm.createJavaThrown('jakarta/validation/ValidationException', `Cannot unwrap Validator to ${cls?.nativeData?.replace(/\//g, '.') || 'null'}`);
        },
      },
    });

    const ctxObj = vm.newObject('io/micronaut/context/ApplicationContext', { rt });
    const envObj = vm.newObject('io/micronaut/context/env/Environment', { rt });
    const serverObj = vm.newObject('io/micronaut/runtime/server/EmbeddedServer', { rt });
    const validatorObj = vm.newObject('jakarta/validation/Validator', { rt });
    this.ctxObj = ctxObj;
    this.envObj = envObj;
    this.serverObj = serverObj;
    this.validatorObj = validatorObj;

    const isBuiltInBean = (name) => (
      name === 'io/micronaut/context/ApplicationContext'
      || name === 'io/micronaut/context/env/Environment'
      || name === 'io/micronaut/runtime/server/EmbeddedServer'
      || name === 'jakarta/validation/Validator'
      || name === 'com/fasterxml/jackson/databind/ObjectMapper'
      || name === 'io/micronaut/json/JsonMapper'
    );

    vm.defineHostClass({
      name: 'io/micronaut/context/ApplicationContext',
      accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
      methods: {
        'getBean(Ljava/lang/Class;)Ljava/lang/Object;': async (vm, _s, [clsObj]) => rt.getBean(clsObj.nativeData),
        'containsBean(Ljava/lang/Class;)Z': (vm, _s, [clsObj]) => (rt.beans.has(clsObj.nativeData) || isBuiltInBean(clsObj.nativeData) ? 1 : 0),
        'getEnvironment()Lio/micronaut/context/env/Environment;': () => envObj,
        'isRunning()Z': () => (rt.started ? 1 : 0),
        'close()V': () => { rt.started = false; },
        'stop()Lio/micronaut/context/ApplicationContext;': () => { rt.started = false; return ctxObj; },
        'run(Ljava/lang/Class;[Ljava/lang/String;)Ljava/lang/Object;': async (vm, _s, [clsObj]) => {
          await rt.boot(clsObj?.nativeData || null);
          return clsObj?.nativeData === 'io/micronaut/runtime/server/EmbeddedServer' ? serverObj : ctxObj;
        },
      },
    });

    vm.defineHostClass({
      name: 'io/micronaut/runtime/server/EmbeddedServer',
      accessFlags: ACC.PUBLIC | ACC.INTERFACE | ACC.ABSTRACT,
      methods: {
        'getPort()I': () => rt.port | 0,
        'getHost()Ljava/lang/String;': (vm) => vm.newString('127.0.0.1'),
        'getScheme()Ljava/lang/String;': (vm) => vm.newString('http'),
        'getURL()Ljava/net/URL;': (vm) => {
          const href = `http://127.0.0.1:${rt.port}`;
          return vm.newObject('java/net/URL', { href, protocol: 'http', host: '127.0.0.1', port: rt.port, path: '/', jarEntry: null });
        },
        'getURI()Ljava/net/URI;': (vm) => vm.newObject('java/net/URI', `http://127.0.0.1:${rt.port}`),
        'getApplicationContext()Lio/micronaut/context/ApplicationContext;': () => ctxObj,
        'isRunning()Z': () => (rt.started ? 1 : 0),
        'stop()Lio/micronaut/runtime/server/EmbeddedServer;': () => { rt.started = false; return serverObj; },
      },
    });

    // Micronaut.run(...) and Micronaut.build(...)
    vm.defineHostClass({
      name: 'io/micronaut/runtime/Micronaut',
      methods: {
        'run([Ljava/lang/String;)Lio/micronaut/context/ApplicationContext;': async (vm, _s, [argsArr]) => {
          await rt.boot(null, argsArr);
          return ctxObj;
        },
        'run(Ljava/lang/Class;[Ljava/lang/String;)Lio/micronaut/context/ApplicationContext;': async (vm, _s, [clsObj, argsArr]) => {
          await rt.boot(clsObj?.nativeData || null, argsArr);
          return ctxObj;
        },
        'build([Ljava/lang/String;)Lio/micronaut/runtime/Micronaut;': (vm, _s, [argsArr]) => {
          return vm.newObject('io/micronaut/runtime/Micronaut', { argsArr, mainClass: null, properties: {}, environments: [] });
        },
        'mainClass(Ljava/lang/Class;)Lio/micronaut/runtime/Micronaut;': (vm, self, [clsObj]) => {
          self.nativeData.mainClass = clsObj?.nativeData || null;
          return self;
        },
        'classes([Ljava/lang/Class;)Lio/micronaut/runtime/Micronaut;': (vm, self) => self,
        'packages([Ljava/lang/String;)Lio/micronaut/runtime/Micronaut;': (vm, self) => self,
        'banner(Z)Lio/micronaut/runtime/Micronaut;': (vm, self) => self,
        'environments([Ljava/lang/String;)Lio/micronaut/runtime/Micronaut;': (vm, self, [arr]) => {
          if (arr) self.nativeData.environments.push(...arr.data.map((x) => vm.readString(x)));
          return self;
        },
        'defaultEnvironments([Ljava/lang/String;)Lio/micronaut/runtime/Micronaut;': (vm, self, [arr]) => {
          if (arr && !rt.profiles.length) self.nativeData.environments.push(...arr.data.map((x) => vm.readString(x)));
          return self;
        },
        'properties(Ljava/util/Map;)Lio/micronaut/runtime/Micronaut;': async (vm, self, [mapObj]) => {
          if (mapObj?.nativeData?.entries) {
            for (const e of mapObj.nativeData.entries.values()) {
              self.nativeData.properties[await vm.toJavaString(e.key)] = await vm.toJavaString(e.value);
            }
          }
          return self;
        },
        'start()Lio/micronaut/context/ApplicationContext;': async (vm, self) => {
          if (self.nativeData.environments?.length) rt.profiles.push(...self.nativeData.environments);
          if (self.nativeData.properties) rt.properties.putAll(self.nativeData.properties);
          await rt.boot(self.nativeData.mainClass, self.nativeData.argsArr);
          return ctxObj;
        },
      },
    });
  }

  _resolvePlaceholdersDeep(value) {
    if (typeof value !== 'string') return value;
    let cur = value;
    for (let i = 0; i < 5 && cur.includes('${'); i++) {
      const next = this.properties.resolvePlaceholders(cur);
      if (next === cur) break;
      cur = next;
    }
    return cur;
  }

  _resolvePortValue(rawValue, fallback = 8080) {
    if (rawValue === undefined || rawValue === null) return fallback;
    const resolved = this._resolvePlaceholdersDeep(rawValue);
    const text = String(resolved).trim();
    if (!/^\d+$/.test(text)) return fallback;
    const parsed = parseInt(text, 10);
    return Number.isFinite(parsed) && parsed > 0 && parsed < 65536 ? parsed : fallback;
  }

  _loadConfigurations(argsArr = null) {
    const jar = this.vm.jar;
    if (jar) {
      const loadFile = (name) => {
        const txt = jar.readText(name);
        if (!txt) return;
        if (name.endsWith('.properties')) this.properties.putAll(parseProperties(txt));
        else this.properties.putAll(parseYamlFlat(txt));
        this.vm.trace(`Loaded configuration resource: ${name}`);
      };
      loadFile('application.properties');
      loadFile('application.yaml');
      loadFile('application.yml');
      for (const prof of this.profiles) {
        loadFile(`application-${prof}.properties`);
        loadFile(`application-${prof}.yaml`);
        loadFile(`application-${prof}.yml`);
      }
    }
    if (this.options.properties) {
      this.properties.putAll(this.options.properties);
    }
    // Parse -Dkey=value and --key=value CLI args before resolving appName / port placeholders
    if (argsArr?.data) {
      for (const a of argsArr.data) {
        const s = this.vm.readString(a) || '';
        const m = /^-D([^=]+)=(.*)$/.exec(s) || /^--([^=]+)=(.*)$/.exec(s);
        if (m) this.properties.putAll({ [m[1]]: m[2] });
      }
    }
    const defaultAppName = jar ? jar.fileName.replace(/\.jar$/i, '') : 'micronaut-app';
    const rawAppName = this.properties.get('micronaut.application.name', defaultAppName);
    const resolvedAppName = this._resolvePlaceholdersDeep(rawAppName);
    this.appName = String(resolvedAppName || defaultAppName);
    const configuredPort = this.options.portOverride ?? this.properties.get('micronaut.server.port', 8080);
    this.port = this._resolvePortValue(configuredPort, 8080);
  }

  _discoverAppBeanClasses() {
    const jar = this.vm.jar;
    if (!jar) return [];
    const candidates = new Set();

    // 1. Inspect Micronaut 4 compile-time BeanDefinitionReference entries for application beans
    for (const entry of jar.micronautMetadata) {
      const prefix = 'META-INF/micronaut/io.micronaut.inject.BeanDefinitionReference/';
      if (!entry.startsWith(prefix)) continue;
      const defName = entry.slice(prefix.length); // e.g. lab.demo.tasks.service.$TaskService$Definition
      const internalDef = defName.replace(/\./g, '/');
      if (isLibraryPackage(internalDef)) continue;
      // Extract target class name from $Foo$Definition
      const m = /^(.*)\/\$([^/$]+)\$Definition$/.exec(internalDef);
      if (m) {
        const target = `${m[1]}/${m[2]}`;
        if (jar.has(`${target}.class`)) candidates.add(target);
      }
    }

    // 2. Also scan all non-library classes in the JAR for Micronaut / Jakarta DI annotations
    for (const clsName of jar.classNames) {
      if (isLibraryPackage(clsName)) continue;
      if (clsName.includes('$Definition') || clsName.includes('$Introspection') || clsName.includes('$ReflectConfig')) continue;
      candidates.add(clsName);
    }

    const discovered = [];
    for (const clsName of candidates) {
      const bytes = jar.readClassBytes(clsName);
      if (!bytes) continue;
      const cf = parseClassFile(bytes);
      const isBean = cf.annotations.some((a) => BEAN_STEREOTYPES.has(a.type));
      if (!isBean) continue;
      discovered.push({ clsName, cf });
    }
    return discovered;
  }

  async boot(mainClassName = null, argsArr = null) {
    if (this.started) return;
    this.startedAt = Date.now();
    this.mainClass = mainClassName;
    this._loadConfigurations(argsArr);

    this.vm.trace(`Micronaut boot: app="${this.appName}", port=${this.port}, profiles=[${this.profiles.join(', ')}]`);

    const discovered = this._discoverAppBeanClasses();
    for (const { clsName, cf } of discovered) {
      this.beanDefs.set(clsName, { clsName, cf });
    }
    this.vm.trace(`Discovered ${discovered.length} Micronaut application beans`);

    // Instantiate all discovered beans via their real JVM constructors
    for (const { clsName } of discovered) {
      await this.getBean(clsName);
    }

    // Register routes, filters, and @Error handlers from instantiated beans
    for (const [clsName, bean] of this.beans) {
      const def = this.beanDefs.get(clsName);
      if (!def) continue;
      this._registerController(clsName, def.cf, bean);
      this._registerFilter(clsName, def.cf, bean);
    }

    this.started = true;
    const elapsedMs = Date.now() - this.startedAt;
    this.vm.log('I', 'io.micronaut.runtime.Micronaut', `Startup completed in ${elapsedMs}ms. Server Running: http://127.0.0.1:${this.port}`);
    this.vm.trace(`Micronaut EmbeddedServer ready on port ${this.port} (${this.router.routes.length} routes, ${this.beans.size} beans, ${this.filters.length} filters)`);
    this.onReady({
      appName: this.appName,
      port: this.port,
      elapsedMs,
      routes: this.router.describeRoutes(),
      beans: this.describeBeans(),
    });
  }

  async getBean(internalName, stack = new Set()) {
    if (this.beans.has(internalName)) return this.beans.get(internalName);
    if (internalName === 'io/micronaut/context/ApplicationContext') return this.ctxObj;
    if (internalName === 'io/micronaut/context/env/Environment') return this.envObj;
    if (internalName === 'io/micronaut/runtime/server/EmbeddedServer') return this.serverObj;
    if (internalName === 'jakarta/validation/Validator') return this.validatorObj;
    if (internalName === 'com/fasterxml/jackson/databind/ObjectMapper') return this.vm.newObject('com/fasterxml/jackson/databind/ObjectMapper');
    if (internalName === 'io/micronaut/json/JsonMapper') return this.vm.newObject('io/micronaut/json/JsonMapper');

    // Look up direct class or subtype implementing interface
    let targetName = internalName;
    if (!this.beanDefs.has(targetName)) {
      for (const candidate of this.beanDefs.keys()) {
        if (this.vm.isAssignableFrom(candidate, internalName)) {
          targetName = candidate;
          break;
        }
      }
    }

    // Check DI Class Mock before real bean instantiation
    const classMock = this._findClassMockFor(targetName)
      || (targetName !== internalName ? this._findClassMockFor(internalName) : null);
    if (classMock) {
      if (classMock.mode === 'source') {
        throw new Error(
          `Custom Java source compilation for ${classMock.className} (mode: "source") requires the Local Java (OpenJDK 21) engine; Browser JS VM cannot compile Java source (switch to Local Java or use "stub"/"spy" mode).`
        );
      }
      if (classMock.mode === 'stub') {
        const proxyClass = this.beanDefs.has(targetName) ? targetName : internalName;
        const proxy = this._createStubProxy(proxyClass, classMock);
        this.beans.set(proxyClass, proxy);
        if (proxyClass !== internalName) this.beans.set(internalName, proxy);
        return proxy;
      }
    }

    const def = this.beanDefs.get(targetName);
    if (!def) {
      throw new Error(`No Micronaut bean found for type ${internalName.replace(/\//g, '.')}`);
    }
    if (stack.has(targetName)) {
      throw new Error(`Circular dependency detected involving bean ${targetName.replace(/\//g, '.')}`);
    }
    stack.add(targetName);

    const cls = await this.vm.ensureInitialized(targetName);
    const cf = def.cf;

    // Choose constructor: @Inject annotated, or single constructor, or no-arg constructor
    const ctors = cf.methods.filter((m) => m.name === '<init>');
    let chosenCtor = ctors.find((m) => findAnnotation(m.annotations, 'jakarta/inject/Inject', 'javax/inject/Inject'))
      || (ctors.length === 1 ? ctors[0] : ctors.find((m) => m.descriptor === '()V'))
      || ctors[0];

    const parsed = parseMethodDescriptor(chosenCtor.descriptor);
    const gSig = chosenCtor.signature ? parseMethodGenericSignature(chosenCtor.signature) : null;
    const ctorArgs = [];
    for (let i = 0; i < parsed.params.length; i++) {
      const pType = parsed.params[i];
      const pAnns = chosenCtor.parameterAnnotations[i] || [];
      const valAnn = findAnnotation(pAnns, 'io/micronaut/context/annotation/Value');
      const propAnn = findAnnotation(pAnns, 'io/micronaut/context/annotation/Property');
      if (valAnn) {
        const expr = getAnnString(valAnn, 'value') || '';
        const resolved = this.properties.resolvePlaceholders(expr);
        ctorArgs.push(await jsJsonToJvm(this.vm, resolved, pType, gSig?.params?.[i] || null));
      } else if (propAnn) {
        const key = getAnnString(propAnn, 'name', 'value') || '';
        const resolved = this.properties.get(key, getAnnString(propAnn, 'defaultValue'));
        ctorArgs.push(await jsJsonToJvm(this.vm, resolved, pType, gSig?.params?.[i] || null));
      } else {
        const depName = descriptorToInternalName(pType);
        ctorArgs.push(await this.getBean(depName, stack));
      }
    }

    const inst = await this.vm.newInstance(targetName, chosenCtor.descriptor, ctorArgs);

    // Inject @Value, @Property, @Inject fields
    const cfgPropsAnn = findAnnotation(cf.annotations, 'io/micronaut/context/annotation/ConfigurationProperties');
    const cfgPrefix = cfgPropsAnn ? (getAnnString(cfgPropsAnn, 'value') || '') : null;

    for (const f of cf.fields) {
      if (f.accessFlags & ACC.STATIC) continue;
      const valAnn = findAnnotation(f.annotations, 'io/micronaut/context/annotation/Value');
      const propAnn = findAnnotation(f.annotations, 'io/micronaut/context/annotation/Property');
      const injectAnn = findAnnotation(f.annotations, 'jakarta/inject/Inject', 'javax/inject/Inject');
      const gType = f.signature ? parseGenericType(f.signature, 0) : null;

      if (valAnn) {
        const expr = getAnnString(valAnn, 'value') || '';
        const resolved = this.properties.resolvePlaceholders(expr);
        inst.fields[f.name] = await jsJsonToJvm(this.vm, resolved, f.descriptor, gType);
      } else if (propAnn) {
        const key = getAnnString(propAnn, 'name', 'value') || '';
        const resolved = this.properties.get(key, getAnnString(propAnn, 'defaultValue'));
        inst.fields[f.name] = await jsJsonToJvm(this.vm, resolved, f.descriptor, gType);
      } else if (injectAnn) {
        inst.fields[f.name] = await this.getBean(descriptorToInternalName(f.descriptor), stack);
      } else if (cfgPrefix) {
        const val = this.properties.get(`${cfgPrefix}.${f.name}`);
        if (val !== undefined) {
          inst.fields[f.name] = await jsJsonToJvm(this.vm, val, f.descriptor, gType);
        }
      }
    }

    this.beans.set(targetName, inst);
    if (targetName !== internalName) this.beans.set(internalName, inst);

    // If a spy class mock matches this bean, wrap/register it BEFORE @PostConstruct or after?
    // Run @PostConstruct on the real bean first, then activate spy interception for runtime calls!
    for (const m of cf.methods) {
      if (findAnnotation(m.annotations, 'jakarta/annotation/PostConstruct', 'javax/annotation/PostConstruct')) {
        this.vm.trace(`Executing @PostConstruct ${targetName.replace(/\//g, '.')}.${m.name}()`);
        await this.vm.invoke(targetName, m.name, m.descriptor, inst, [], false);
      }
    }

    if (classMock && classMock.mode === 'spy') {
      this._mockedInstances.set(inst, {
        mode: 'spy',
        mockId: classMock.id,
        targetClass: classMock.internalName,
        beanClass: targetName,
      });
      this.vm._classMockInterceptor = this._interceptMethodCall.bind(this);
      this.vm.trace(`CLASS-MOCK [spy] attached spy to real bean ${targetName.replace(/\//g, '.')} (rule=${classMock.className}, id=${classMock.id})`);
    }

    stack.delete(targetName);
    return inst;
  }

  _registerController(clsName, cf, bean) {
    const ctrlAnn = findAnnotation(cf.annotations, 'io/micronaut/http/annotation/Controller');
    const basePath = ctrlAnn ? (getAnnString(ctrlAnn, 'value') || '/') : '';
    const classProduces = getAnnString(findAnnotation(cf.annotations, 'io/micronaut/http/annotation/Produces'), 'value');

    for (const m of cf.methods) {
      if (m.accessFlags & ACC.STATIC || m.accessFlags & ACC.SYNTHETIC || m.accessFlags & ACC.BRIDGE) continue;

      // @Error handlers
      const errAnn = findAnnotation(m.annotations, 'io/micronaut/http/annotation/Error');
      if (errAnn) {
        const exRef = errAnn.values.exception || errAnn.values.value;
        const exClass = exRef?.classDescriptor ? descriptorToInternalName(exRef.classDescriptor) : 'java/lang/Throwable';
        const global = Boolean(errAnn.values.global);
        this.errorHandlers.push({
          controllerClass: clsName,
          bean,
          method: m,
          exceptionClass: exClass,
          global,
        });
        continue;
      }

      if (!ctrlAnn) continue;

      // HTTP method route annotations (@Get, @Post, @Put, @Delete, @Patch, @Head, @Options)
      for (const ann of m.annotations) {
        const httpMethod = HTTP_METHOD_ANNOTATIONS.get(ann.type);
        if (!httpMethod) continue;
        const subUri = getAnnString(ann, 'uri', 'value') || '';
        const fullUri = joinUriPaths(basePath, subUri);
        const produces = getAnnString(findAnnotation(m.annotations, 'io/micronaut/http/annotation/Produces'), 'value')
          || getAnnString(ann, 'produces')
          || classProduces
          || null;
        const consumes = getAnnString(findAnnotation(m.annotations, 'io/micronaut/http/annotation/Consumes'), 'value')
          || getAnnString(ann, 'consumes')
          || null;
        const statusAnn = findAnnotation(m.annotations, 'io/micronaut/http/annotation/Status');
        const defaultStatus = statusAnn?.values?.value?.name
          ? ([...HTTP_STATUS_MAP.entries()].find(([, n]) => n === statusAnn.values.value.name)?.[0] || 200)
          : 200;

        const paramSpecs = this._buildParamSpecs(m, fullUri);
        this.router.addRoute({
          httpMethod,
          uri: fullUri,
          controllerClass: clsName,
          bean,
          method: m,
          produces,
          consumes,
          defaultStatus,
          paramSpecs,
        });
      }
    }
  }

  _buildParamSpecs(method, fullUri) {
    const parsed = parseMethodDescriptor(method.descriptor);
    const gSig = method.signature ? parseMethodGenericSignature(method.signature) : null;
    const uriVars = new Set([...fullUri.matchAll(/\{\+?([^:}]+)(?::[^}]+)?\}/g)].map((m) => m[1]));

    return parsed.params.map((typeDesc, idx) => {
      const pAnns = method.parameterAnnotations[idx] || [];
      const fallbackName = method.parameters[idx]?.name || `arg${idx}`;
      const genericType = gSig?.params?.[idx] || null;

      if (typeDesc === 'Lio/micronaut/http/HttpRequest;' || typeDesc === 'Lio/micronaut/http/ServerHttpRequest;') {
        return { name: fallbackName, source: 'request', typeDesc, genericType };
      }
      const bodyAnn = findAnnotation(pAnns, 'io/micronaut/http/annotation/Body');
      if (bodyAnn) {
        return { name: getAnnString(bodyAnn, 'value') || fallbackName, source: 'body', typeDesc, genericType };
      }
      const pathAnn = findAnnotation(pAnns, 'io/micronaut/http/annotation/PathVariable');
      if (pathAnn) {
        return { name: getAnnString(pathAnn, 'name', 'value') || fallbackName, source: 'path', typeDesc, genericType, defaultValue: getAnnString(pathAnn, 'defaultValue') };
      }
      const queryAnn = findAnnotation(pAnns, 'io/micronaut/http/annotation/QueryValue');
      if (queryAnn) {
        return { name: getAnnString(queryAnn, 'value') || fallbackName, source: 'query', typeDesc, genericType, defaultValue: getAnnString(queryAnn, 'defaultValue') };
      }
      const headerAnn = findAnnotation(pAnns, 'io/micronaut/http/annotation/Header');
      if (headerAnn) {
        return { name: getAnnString(headerAnn, 'name', 'value') || fallbackName, source: 'header', typeDesc, genericType, defaultValue: getAnnString(headerAnn, 'defaultValue') };
      }
      const cookieAnn = findAnnotation(pAnns, 'io/micronaut/http/annotation/CookieValue');
      if (cookieAnn) {
        return { name: getAnnString(cookieAnn, 'value') || fallbackName, source: 'cookie', typeDesc, genericType, defaultValue: getAnnString(cookieAnn, 'defaultValue') };
      }

      if (uriVars.has(fallbackName)) {
        return { name: fallbackName, source: 'path', typeDesc, genericType };
      }
      return { name: fallbackName, source: 'query', typeDesc, genericType };
    });
  }

  _registerFilter(clsName, cf, bean) {
    const sfAnn = findAnnotation(cf.annotations, 'io/micronaut/http/annotation/ServerFilter');
    if (sfAnn) {
      const pattern = getAnnString(sfAnn, 'value', 'patterns') || '/**';
      const reqMethod = cf.methods.find((m) => findAnnotation(m.annotations, 'io/micronaut/http/annotation/RequestFilter')) || null;
      const resMethod = cf.methods.find((m) => findAnnotation(m.annotations, 'io/micronaut/http/annotation/ResponseFilter')) || null;
      if (reqMethod || resMethod) {
        this.filters.push({ pattern, beanClass: clsName, bean, reqMethod, resMethod });
      }
    }
  }

  async handleHttpRequest({ method = 'GET', path = '/', query = '', headers = {}, bodyText = null, bodyBytes = null }) {
    const startMs = performance.now();
    this.vm.resetInstructionCounter();

    const cleanPath = (path || '/').split('?')[0] || '/';
    const queryStr = query || (path.includes('?') ? path.slice(path.indexOf('?') + 1) : '');
    const searchParams = new URLSearchParams(queryStr);

    // Build JVM HttpRequest
    const headerMap = new Map();
    const rawHeaderMap = new Map();
    for (const [k, v] of Object.entries(headers || {})) {
      if (v === undefined || v === null) continue;
      const sv = Array.isArray(v) ? v.join(', ') : String(v);
      headerMap.set(k.toLowerCase(), sv);
      rawHeaderMap.set(k.toLowerCase(), [k, sv]);
    }
    const headersObj = this.vm.newObject('io/micronaut/http/MutableHttpHeaders', { map: headerMap, raw: rawHeaderMap });
    const paramsMap = new Map();
    for (const [k, v] of searchParams.entries()) paramsMap.set(k, v);
    const paramsObj = this.vm.newObject('io/micronaut/http/HttpParameters', paramsMap);
    const fullUri = queryStr ? `${cleanPath}?${queryStr}` : cleanPath;
    const reqBodyText = bodyText !== null && bodyText !== undefined
      ? bodyText
      : (bodyBytes && bodyBytes.length ? new TextDecoder('utf-8').decode(bodyBytes) : null);

    const reqObj = this.vm.newObject('io/micronaut/http/HttpRequest', {
      method: method.toUpperCase(),
      path: cleanPath,
      uri: fullUri,
      headersObj,
      paramsObj,
      bodyText: reqBodyText,
      attributes: new Map(),
    });

    const match = this.router.match(method, cleanPath);
    if (!match.matched) {
      const status = match.methodNotAllowed ? 405 : 404;
      const msg = match.methodNotAllowed
        ? `Method [${method.toUpperCase()}] not allowed for URI [${cleanPath}]. Allowed methods: [${match.allowedMethods.join(', ')}]`
        : `Page Not Found: ${cleanPath}`;
      const respHeaders = { 'Content-Type': 'application/json' };
      if (match.methodNotAllowed) respHeaders.Allow = match.allowedMethods.join(', ');
      const payload = JSON.stringify({
        message: STATUS_REASON.get(status),
        _embedded: { errors: [{ message: msg }] },
        path: cleanPath,
      });
      return {
        status,
        statusText: STATUS_REASON.get(status),
        headers: respHeaders,
        bodyText: payload,
        bodyBytes: new TextEncoder().encode(payload),
        contentType: 'application/json',
        route: null,
        durationMs: Math.round((performance.now() - startMs) * 100) / 100,
      };
    }

    const { route, pathParams } = match;
    const matchingFilters = this.filters.filter((f) => matchFilterPattern(f.pattern, cleanPath));

    let respObj;
    try {
      // 1. Run @RequestFilter bytecode methods
      for (const f of matchingFilters) {
        if (!f.reqMethod) continue;
        const p = parseMethodDescriptor(f.reqMethod.descriptor);
        const fArgs = p.params.map((t) => (t === 'Lio/micronaut/http/HttpRequest;' ? reqObj : null));
        await this.vm.invoke(f.beanClass, f.reqMethod.name, f.reqMethod.descriptor, f.bean, fArgs, false);
      }

      // 2. Bind controller method parameters
      const args = await this._bindArguments(route, reqObj, pathParams, searchParams, headerMap, reqBodyText);

      // 3. Execute real controller JVM bytecode!
      const rawReturn = await this.vm.invoke(
        route.controllerClass,
        route.method.name,
        route.method.descriptor,
        route.bean,
        args,
        false
      );

      respObj = await this._wrapResponse(rawReturn, route);
    } catch (err) {
      if (err instanceof JavaThrown) {
        respObj = await this._dispatchException(err, route, reqObj);
      } else {
        throw err; // UnsatisfiedApiError / ExecutionBudgetError / ExecutionCancelledError propagate honestly!
      }
    }

    // 4. Run @ResponseFilter bytecode methods
    for (const f of matchingFilters) {
      if (!f.resMethod) continue;
      const p = parseMethodDescriptor(f.resMethod.descriptor);
      const fArgs = p.params.map((t) => {
        if (t === 'Lio/micronaut/http/HttpRequest;') return reqObj;
        if (t === 'Lio/micronaut/http/MutableHttpResponse;' || t === 'Lio/micronaut/http/HttpResponse;') return respObj;
        return null;
      });
      await this.vm.invoke(f.beanClass, f.resMethod.name, f.resMethod.descriptor, f.bean, fArgs, false);
    }

    // 5. Serialize response
    const serialized = await this._serializeResponse(respObj, route);
    serialized.route = `${route.httpMethod} ${route.uri} (${route.controllerClass.replace(/\//g, '.')}.${route.method.name})`;
    serialized.durationMs = Math.round((performance.now() - startMs) * 100) / 100;
    return serialized;
  }

  async _bindArguments(route, reqObj, pathParams, searchParams, headerMap, bodyText) {
    const args = [];
    for (const spec of route.paramSpecs) {
      if (spec.source === 'request') {
        args.push(reqObj);
        continue;
      }
      if (spec.source === 'body') {
        if (spec.typeDesc === 'Ljava/lang/String;') {
          args.push(bodyText != null ? this.vm.newString(bodyText) : null);
        } else if (!bodyText || !bodyText.trim()) {
          args.push(null);
        } else {
          let parsed;
          try {
            parsed = JSON.parse(bodyText);
          } catch (e) {
            throw this.vm.createJavaThrown('java/lang/IllegalArgumentException', `Invalid JSON request body: ${e.message}`);
          }
          args.push(await jsJsonToJvm(this.vm, parsed, spec.typeDesc, spec.genericType));
        }
        continue;
      }
      if (spec.source === 'path') {
        const raw = pathParams[spec.name] ?? spec.defaultValue;
        args.push(await this._convertScalarParam(raw, spec));
        continue;
      }
      if (spec.source === 'query') {
        const raw = searchParams.has(spec.name) ? searchParams.get(spec.name) : spec.defaultValue;
        args.push(await this._convertScalarParam(raw, spec));
        continue;
      }
      if (spec.source === 'header') {
        const raw = headerMap.get(spec.name.toLowerCase()) ?? spec.defaultValue;
        args.push(await this._convertScalarParam(raw, spec));
        continue;
      }
      if (spec.source === 'cookie') {
        const cookieHdr = headerMap.get('cookie') || '';
        const match = cookieHdr.split(';').map((s) => s.trim()).find((p) => p.startsWith(`${spec.name}=`));
        const raw = match ? decodeURIComponent(match.slice(spec.name.length + 1)) : spec.defaultValue;
        args.push(await this._convertScalarParam(raw, spec));
        continue;
      }
      args.push(null);
    }
    return args;
  }

  async _convertScalarParam(raw, spec) {
    if (spec.typeDesc === 'Ljava/util/Optional;') {
      if (raw === undefined || raw === null || raw === '') {
        return await this.vm.invoke('java/util/Optional', 'empty', '()Ljava/util/Optional;', null, [], true);
      }
      const inner = spec.genericType?.args?.[0];
      const innerDesc = inner?.raw || 'Ljava/lang/String;';
      const converted = await jsJsonToJvm(this.vm, raw, innerDesc, inner);
      return await this.vm.invoke('java/util/Optional', 'ofNullable', '(Ljava/lang/Object;)Ljava/util/Optional;', null, [converted], true);
    }
    if (raw === undefined || raw === null) {
      if (spec.typeDesc.length === 1) {
        throw this.vm.createJavaThrown('java/lang/IllegalArgumentException', `Missing required parameter '${spec.name}'`);
      }
      return null;
    }
    return await jsJsonToJvm(this.vm, raw, spec.typeDesc, spec.genericType);
  }

  async _wrapResponse(rawReturn, route) {
    let val = rawReturn;
    // Unwrap CompletableFuture
    if (val && val.className === 'java/util/concurrent/CompletableFuture') {
      val = val.nativeData.value;
    }
    // Already HttpResponse / MutableHttpResponse
    if (val && this.vm.isInstanceOf(val, 'io/micronaut/http/HttpResponse')) {
      return val;
    }
    // Unwrap Optional
    if (val && val.className === 'java/util/Optional') {
      if (val.nativeData.value === null) {
        return await this.vm.invoke('io/micronaut/http/HttpResponse', 'notFound', '()Lio/micronaut/http/MutableHttpResponse;', null, [], true);
      }
      val = val.nativeData.value;
    }
    const statusObj = this.vm.classes.get('io/micronaut/http/HttpStatus').staticFields[HTTP_STATUS_MAP.get(route.defaultStatus) || 'OK'];
    const resp = await this.vm.invoke('io/micronaut/http/HttpResponse', 'status', '(Lio/micronaut/http/HttpStatus;)Lio/micronaut/http/MutableHttpResponse;', null, [statusObj], true);
    resp.nativeData.body = val ?? null;
    if (route.produces) resp.nativeData.contentType = route.produces;
    return resp;
  }

  async _dispatchException(thrown, route, reqObj) {
    const exObj = thrown.javaObject;

    // Special case: HttpStatusException
    if (this.vm.isInstanceOf(exObj, 'io/micronaut/http/exceptions/HttpStatusException')) {
      const code = exObj.nativeData?.status || 500;
      const resp = this.vm.newObject('io/micronaut/http/MutableHttpResponse', {
        status: code,
        body: exObj.nativeData?.body ?? this.vm.newString(exObj.nativeData?.message || ''),
        headersObj: this.vm.newObject('io/micronaut/http/MutableHttpHeaders', { map: new Map(), raw: new Map() }),
        contentType: 'application/json',
      });
      return resp;
    }

    // 1. Controller-local @Error handlers, then global @Error handlers
    const candidates = [
      ...this.errorHandlers.filter((h) => h.controllerClass === route.controllerClass),
      ...this.errorHandlers.filter((h) => h.global && h.controllerClass !== route.controllerClass),
    ];

    for (const h of candidates) {
      if (!this.vm.isInstanceOf(exObj, h.exceptionClass)) continue;
      const parsed = parseMethodDescriptor(h.method.descriptor);
      const hArgs = parsed.params.map((t) => {
        if (t === 'Lio/micronaut/http/HttpRequest;' || t === 'Lio/micronaut/http/ServerHttpRequest;') return reqObj;
        const internal = descriptorToInternalName(t);
        if (this.vm.isInstanceOf(exObj, internal)) return exObj;
        return null;
      });
      const out = await this.vm.invoke(h.controllerClass, h.method.name, h.method.descriptor, h.bean, hArgs, false);
      return await this._wrapResponse(out, { defaultStatus: 500, produces: 'application/json' });
    }

    // Default Micronaut exception response (500 or 400 for IllegalArgumentException / NumberFormatException)
    const isBadReq = this.vm.isInstanceOf(exObj, 'java/lang/IllegalArgumentException');
    const code = isBadReq ? 400 : 500;
    const msg = this.vm.readString(exObj.fields.detailMessage) || exObj.nativeData?.message || exObj.className.replace(/\//g, '.');
    this.vm.log('E', 'io.micronaut.http.server.RouteExecutor', `Unhandled ${exObj.className.replace(/\//g, '.')}: ${msg}`);

    const errMap = new Map();
    errMap.set('S:message', { key: this.vm.newString('message'), value: this.vm.newString(STATUS_REASON.get(code) || 'Error') });
    errMap.set('S:error', { key: this.vm.newString('error'), value: this.vm.newString(msg) });
    errMap.set('S:exception', { key: this.vm.newString('exception'), value: this.vm.newString(exObj.className.replace(/\//g, '.')) });
    return this.vm.newObject('io/micronaut/http/MutableHttpResponse', {
      status: code,
      body: this.vm.newObject('java/util/LinkedHashMap', { entries: errMap }),
      headersObj: this.vm.newObject('io/micronaut/http/MutableHttpHeaders', { map: new Map(), raw: new Map() }),
      contentType: 'application/json',
    });
  }

  async _serializeResponse(respObj, route) {
    const status = respObj.nativeData.status || 200;
    const body = respObj.nativeData.body;
    const headers = {};
    for (const [name, val] of respObj.nativeData.headersObj.nativeData.raw.values()) {
      headers[name] = val;
    }

    let contentType = respObj.nativeData.contentType || headers['Content-Type'] || headers['content-type'] || route.produces || null;
    let bodyText = '';
    let bodyBytes;

    if (status === 204 || body === null || body === undefined) {
      bodyText = '';
      bodyBytes = new Uint8Array(0);
    } else if (body.kind === 'array' && body.elementType === 'B') {
      bodyBytes = new Uint8Array(body.data.buffer, body.data.byteOffset, body.data.byteLength).slice();
      bodyText = new TextDecoder('utf-8').decode(bodyBytes);
      if (!contentType) contentType = 'application/octet-stream';
    } else if (body.kind === 'object' && body.className === 'java/lang/String') {
      bodyText = body.nativeData;
      bodyBytes = new TextEncoder().encode(bodyText);
      if (!contentType) contentType = 'text/plain; charset=utf-8';
    } else {
      const jsonVal = await jvmToJsJson(this.vm, body);
      bodyText = JSON.stringify(jsonVal);
      bodyBytes = new TextEncoder().encode(bodyText);
      if (!contentType) contentType = 'application/json';
    }

    if (contentType && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = contentType;
    }

    return {
      status,
      statusText: STATUS_REASON.get(status) || 'OK',
      headers,
      bodyText,
      bodyBytes,
      contentType: contentType || 'application/octet-stream',
    };
  }

  describeBeans() {
    const out = [];
    const seen = new Set();
    for (const [clsName, def] of this.beanDefs) {
      seen.add(clsName);
      const anns = def.cf.annotations.map((a) => `@${a.type.split('/').pop()}`);
      const inst = this.beans.get(clsName);
      const mockMeta = inst ? this._mockedInstances.get(inst) : null;
      const activeMock = mockMeta ? this.classMocks.find((m) => m.enabled && m.id === mockMeta.mockId) : null;
      out.push({
        className: clsName.replace(/\//g, '.'),
        annotations: anns,
        instantiated: this.beans.has(clsName),
        mockMode: activeMock ? activeMock.mode : (inst?.nativeData?.kind === 'class-mock' ? 'stub' : null),
      });
    }
    // Include injected stub-only mock beans that had no @Bean class definition in the JAR
    for (const [clsName, inst] of this.beans) {
      if (seen.has(clsName) || inst?.nativeData?.kind !== 'class-mock') continue;
      seen.add(clsName);
      out.push({
        className: clsName.replace(/\//g, '.'),
        annotations: ['@MockStub'],
        instantiated: true,
        mockMode: 'stub',
      });
    }
    return out;
  }
}
