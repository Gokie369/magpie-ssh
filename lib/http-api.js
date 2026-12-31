'use strict';

const crypto = require('node:crypto');

/** Route registration and invocation for the panel's authenticated JSON API. */
class ApiRouter {
  constructor() {
    this.routes = [];
  }

  add(method, pattern, handler, options = {}) {
    const verb = String(method || '').toUpperCase();
    if (!/^(GET|POST|PUT|PATCH|DELETE)$/.test(verb)) throw new TypeError('Unsupported API method');
    if (typeof pattern !== 'string' || !pattern.startsWith('/') || typeof handler !== 'function') {
      throw new TypeError('Invalid API route');
    }
    const expression = new RegExp('^' + pattern + '$');
    if (this.routes.some(route => route.method === verb && route.pattern === pattern)) {
      throw new Error('Duplicate API route ' + verb + ' ' + pattern);
    }
    if (options.lockKey !== undefined && typeof options.lockKey !== 'string' && typeof options.lockKey !== 'function') {
      throw new TypeError('API lockKey must be a string or function');
    }
    const route = { method: verb, pattern, expression, handler, lockKey: options.lockKey || null };
    this.routes.push(route);
    return route;
  }

  resolve(method, pathname, makeError) {
    // /api/v1 is the canonical contract. Keep /api/... as a compatibility
    // alias for existing scripts and panelCommand during migration.
    const routePath = pathname === '/api/v1' ? '/api'
      : pathname.startsWith('/api/v1/') ? '/api' + pathname.slice('/api/v1'.length) : pathname;
    const verb = String(method || '').toUpperCase();
    const pathMatches = this.routes.filter(item => item.expression.test(routePath));
    const route = pathMatches.find(item => item.method === verb);
    if (!route) {
      if (pathMatches.length) {
        const error = makeError(405, 'methodNotAllowed');
        error.allow = [...new Set(pathMatches.map(item => item.method))].sort();
        throw error;
      }
      throw makeError(404, 'notFound');
    }
    let match;
    try {
      match = routePath.match(route.expression).map((value, index) => index ? decodeURIComponent(value) : value);
    } catch {
      throw makeError(400, 'aliasInvalid');
    }
    return { route, match };
  }

  async invoke(resolved, body, url, locks, makeError, context) {
    const { route, match } = resolved;
    const lockKey = typeof route.lockKey === 'function' ? route.lockKey(match, body, url) : route.lockKey;
    if (lockKey && locks?.has(lockKey)) throw makeError(409, 'opBusy');
    if (lockKey) locks?.add(lockKey);
    try {
      return await route.handler(match, body, url, context);
    } finally {
      if (lockKey) locks?.delete(lockKey);
    }
  }
}

function apiSuccess(data) {
  return { ok: true, data: data === undefined ? {} : data };
}

function apiFailure(code, message, requestId) {
  const error = { code: code || 'internalError', message: String(message || 'Request failed') };
  if (requestId) error.requestId = requestId;
  return { ok: false, error };
}

function readJsonBody(req, maxBytes, makeError) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let byteLength = 0;
    let tooLarge = false;
    let settled = false;
    req.on('data', chunk => {
      if (tooLarge || settled) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      byteLength += bytes.length;
      if (byteLength > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        settled = true;
        reject(makeError(413, 'bodyTooLarge'));
        return;
      }
      chunks.push(bytes);
    });
    req.on('error', error => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks, byteLength).toString('utf8');
        const body = text ? JSON.parse(text) : {};
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw makeError(400, 'bodyNotJson');
        resolve(body);
      } catch (error) {
        reject(error?.status ? error : makeError(400, 'bodyNotJson'));
      }
    });
  });
}

function sendHttpResponse(res, status, value, type = 'application/json; charset=utf-8') {
  const body = typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  res.end(body);
}

function createPanelRequestHandler({ token, defaultLanguage, router, locks, makeError, formatMessage, renderError, renderPage, assets, onFailure,
  maxBodyBytes = 1_000_000 }) {
  return async function handlePanelRequest(req, res) {
    const requestId = crypto.randomUUID();
    res.setHeader('X-Request-Id', requestId);
    const headerLanguage = req.headers['x-panel-lang'];
    const language = headerLanguage === 'en' || headerLanguage === 'zh' ? headerLanguage : defaultLanguage;
    const send = (status, value, type) => sendHttpResponse(res, status, value, type);
    const fail = (status, code) => send(status, apiFailure(code, formatMessage(language, code), requestId));
    let authenticated = false;
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const isApiRequest = url.pathname.startsWith('/api/');
      if (isApiRequest) res.setHeader('X-Magpie-Api-Version', '1');
      const requestHost = (req.headers.host || '').split(':')[0];
      if (requestHost !== '127.0.0.1' && requestHost !== 'localhost') return fail(403, 'forbidden');
      const origin = req.headers.origin;
      if (origin && origin !== 'http://' + req.headers.host) return fail(403, 'crossSite');

      if (url.pathname === '/' || url.pathname === '/index.html') {
        return send(200, renderPage(), 'text/html; charset=utf-8');
      }
      const asset = assets.get(url.pathname);
      if (asset) return send(200, asset.body(), asset.type);
      if (!isApiRequest) return fail(404, 'notFound');
      if (req.headers['x-panel-token'] !== token) return fail(401, 'sessionExpired');
      authenticated = true;

      const resolved = router.resolve(req.method, url.pathname, makeError);
      const body = req.method === 'POST' || req.method === 'PUT' ? await readJsonBody(req, maxBodyBytes, makeError) : {};
      const result = await router.invoke(resolved, body, url, locks, makeError, { requestId });
      return send(200, apiSuccess(result ?? {}));
    } catch (error) {
      const code = error.msg?.key || 'internalError';
      // Diagnostics never receive the request, path, body or exception text.
      if (authenticated && onFailure) {
        try { onFailure({ status: error.status || 500, code, requestId }); } catch { /* preserve the original HTTP error */ }
      }
      if (Array.isArray(error.allow) && error.allow.length) res.setHeader('Allow', error.allow.join(', '));
      return send(error.status || 500, apiFailure(code, renderError(language, error), requestId));
    }
  };
}

module.exports = { ApiRouter, apiSuccess, apiFailure, readJsonBody, sendHttpResponse, createPanelRequestHandler };
