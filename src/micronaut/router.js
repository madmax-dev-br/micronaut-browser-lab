// Micronaut URI template router (supports /prefix/{id}, {+wildcard}, precedence scoring, 404/405).

export function joinUriPaths(base, sub) {
  const a = (base || '').trim();
  const b = (sub || '').trim();
  let combined;
  if (!a || a === '/') combined = b || '/';
  else if (!b || b === '/') combined = a;
  else combined = `${a.replace(/\/+$/, '')}/${b.replace(/^\/+/, '')}`;
  if (!combined.startsWith('/')) combined = `/${combined}`;
  if (combined.length > 1) combined = combined.replace(/\/+$/, '');
  return combined;
}

export function compileUriTemplate(template) {
  // Strip RFC 6570 query template suffix like {?a,b}
  const clean = template.replace(/\{\?[^}]*\}/g, '');
  const normalized = clean.length > 1 ? clean.replace(/\/+$/, '') : (clean || '/');
  const segments = normalized === '/' ? [] : normalized.slice(1).split('/');
  const paramNames = [];
  let staticScore = 0;
  let wildcard = false;
  let regexStr = '^';

  if (segments.length === 0) {
    regexStr = '^\\/?$';
    staticScore = 1000;
  } else {
    for (const seg of segments) {
      if (seg.startsWith('{+') && seg.endsWith('}')) {
        const name = seg.slice(2, -1);
        paramNames.push(name);
        regexStr += '\\/(.+)';
        wildcard = true;
      } else if (seg.startsWith('{') && seg.endsWith('}')) {
        const inner = seg.slice(1, -1);
        const colon = inner.indexOf(':');
        const name = colon >= 0 ? inner.slice(0, colon) : inner;
        const pattern = colon >= 0 ? inner.slice(colon + 1) : '[^/]+';
        paramNames.push(name);
        regexStr += `\\/(${pattern})`;
        staticScore += 10;
      } else {
        regexStr += '\\/' + seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        staticScore += 100;
      }
    }
    regexStr += '\\/?$';
  }

  return {
    template: normalized,
    regex: new RegExp(regexStr),
    paramNames,
    score: wildcard ? staticScore - 500 : staticScore + segments.length,
  };
}

export function matchFilterPattern(pattern, path) {
  if (!pattern || pattern === '/**' || pattern === '*') return true;
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE::')
    .replace(/\*/g, '[^/]*')
    .replace(/::DOUBLE::/g, '.*');
  return new RegExp(`^${escaped}$`).test(path);
}

export class MicronautRouter {
  constructor() {
    this.routes = [];
  }

  addRoute(route) {
    const compiled = compileUriTemplate(route.uri);
    this.routes.push({
      ...route,
      compiled,
    });
    // Higher score first (static routes beat path variables, path variables beat wildcards)
    this.routes.sort((a, b) => b.compiled.score - a.compiled.score);
  }

  match(method, rawPath) {
    const upper = String(method || 'GET').toUpperCase();
    const path = (rawPath || '/').split('?')[0] || '/';
    const allowedMethods = new Set();

    for (const route of this.routes) {
      const m = route.compiled.regex.exec(path);
      if (!m) continue;
      if (route.httpMethod === upper || (upper === 'HEAD' && route.httpMethod === 'GET')) {
        const pathParams = Object.create(null);
        route.compiled.paramNames.forEach((name, idx) => {
          pathParams[name] = decodeURIComponent(m[idx + 1] ?? '');
        });
        return { matched: true, route, pathParams };
      }
      allowedMethods.add(route.httpMethod);
    }

    if (allowedMethods.size > 0) {
      return { matched: false, methodNotAllowed: true, allowedMethods: [...allowedMethods] };
    }
    return { matched: false, methodNotAllowed: false, allowedMethods: [] };
  }

  describeRoutes() {
    return this.routes.map((r) => ({
      httpMethod: r.httpMethod,
      uri: r.uri,
      controller: r.controllerClass.replace(/\//g, '.'),
      methodName: r.method.name,
      produces: r.produces,
      consumes: r.consumes,
      params: r.paramSpecs.map((p) => ({
        name: p.name,
        source: p.source,
        type: p.typeDesc,
        defaultValue: p.defaultValue ?? null,
      })),
    }));
  }
}
