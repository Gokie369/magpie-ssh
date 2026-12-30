#!/usr/bin/env node
/** Keep Antigravity's ACP agent and tools; expose and route Magpie models. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PREFIX = 'magpie/';
// Keep the native choices from agy 1.6.0 alongside the live Magpie catalog.
// Gateway discovery would otherwise list each Magpie route twice.
const nativeModels = [
  'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-argon',
  'gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.1-pro',
];
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const error = (message, code = -32602) => Object.assign(new Error(message), { code });
const modelId = m => PREFIX + m.id;
function levels(m) {
  if (!m || m.reasoning === false) return [];
  const list = Array.isArray(m.reasoning_levels) && m.reasoning_levels.length ? m.reasoning_levels : m.supported_reasoning_levels;
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(x => typeof x === 'string' ? x : x?.effort).filter(x => typeof x === 'string' && /^[a-z0-9_-]{1,32}$/i.test(x)))];
}

function nativeChoice(id, catalog) {
  return typeof id === 'string' && !id.startsWith(PREFIX) && (nativeModels.includes(id) || !catalog.has(PREFIX + id));
}
const title = s => s.charAt(0).toUpperCase() + s.slice(1);
const transport = url => url.protocol === 'https:' ? https : http;
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
const MAX_CATALOG_BYTES = 16 * 1024 * 1024;
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const UPSTREAM_IDLE_TIMEOUT = 5 * 60 * 1000;

export function stripHopByHopHeaders(headers) {
  const output = { ...headers };
  const named = String(headers.connection || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
  for (const key of ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
    'transfer-encoding', 'upgrade', 'proxy-connection', ...named]) delete output[key];
  return output;
}

export function normalizeCatalog(data, { allowEmpty = false } = {}) {
  if (!Array.isArray(data?.data)) throw error('Magpie /v1/models did not return a data array.', -32000);
  const models = data.data.filter(m => typeof m.id === 'string' && m.id && !/[?#\x00-\x20]/.test(m.id));
  if (!models.length && !allowEmpty) throw error('Magpie returned no models.', -32000);
  return new Map(models.map(m => [modelId(m), m]));
}

export function routeRequest(requestPath, data, selection, catalog) {
  const m = selection && catalog.get(selection.id);
  if (!m) return { requestPath, data };
  const match = requestPath.match(/^(.*\/models\/)(.+?)(:(?:streamGenerateContent|generateContent|countTokens))(\?.*)?$/);
  if (!match) return { requestPath, data };
  requestPath = match[1] + m.id.split('/').map(encodeURIComponent).join('/') + match[3] + (match[4] || '');
  data = structuredClone(data);
  if (own(data, 'model')) data.model = 'models/' + m.id;
  if (match[3] !== ':countTokens') {
    const g = data.generationConfig ||= {};
    if (selection.effort && levels(m).includes(selection.effort)) {
      g.thinkingConfig = { includeThoughts: g.thinkingConfig?.includeThoughts ?? true, thinkingLevel: selection.effort.toUpperCase() };
    } else if (!m.reasoning && !levels(m).length) delete g.thinkingConfig;
    const limit = m.max_output_tokens;
    if (Number.isFinite(limit) && limit > 0 && g.maxOutputTokens > limit) g.maxOutputTokens = limit;
  }
  return { requestPath, data, model: m.id, effort: selection.effort };
}

function jsonRequest(url, apiKey, auth = 'bearer') {
  return new Promise((resolve, reject) => {
    const headers = { 'x-goog-api-key': apiKey };
    if (auth === 'apiKey') headers['x-api-key'] = apiKey; else headers.Authorization = 'Bearer ' + apiKey;
    const req = transport(url).get(url, { headers, timeout: 12000 }, res => {
      let body = '';
      let size = 0, tooLarge = false;
      res.setEncoding('utf8');
      res.on('data', b => {
        if (tooLarge) return;
        size += Buffer.byteLength(b);
        body += b;
        if (size > MAX_CATALOG_BYTES) {
          tooLarge = true;
          res.destroy(error('Magpie model catalog exceeds the 16 MiB safety limit.', -32000));
        }
      });
      res.on('end', () => {
        if (tooLarge) return;
        if (res.statusCode !== 200) return reject(error('Magpie model catalog returned HTTP ' + res.statusCode, -32000));
        try { resolve(JSON.parse(body)); } catch { reject(error('Magpie returned an invalid model catalog.', -32000)); }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(error('Magpie model catalog timed out.', -32000)));
    req.on('error', reject);
  });
}

function profileArg(args) {
  const i = args.indexOf('--gemini-dir');
  return i >= 0 ? args[i + 1] : process.env.GEMINI_HOME || path.join(os.homedir(), '.gemini');
}

export class Bridge {
  constructor({ upstream, binary, args, emit = send, stateDir, apiKey = process.env.GEMINI_API_KEY || 'magpie', auth = 'bearer' }) {
    this.upstream = new URL(upstream);
    this.binary = binary;
    this.args = args;
    this.emit = emit;
    this.apiKey = apiKey;
    this.auth = auth;
    this.stateDir = stateDir;
    this.workers = new Set();
    this.sessions = new Map();
    this.clientRequests = new Map();
    this.counter = 0;
    this.closed = false;
    this.catalogFetchedAt = 0;
    this.catalogRefreshPromise = null;
    this.catalogRefreshTimer = null;
  }

  audit(event) {
    if (!this.stateDir) return;
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const file = path.join(this.stateDir, 'requests.ndjson');
    if (fs.existsSync(file) && fs.statSync(file).size > 4 * 1024 * 1024) fs.renameSync(file, file + '.1');
    fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), ...event }) + '\n', { mode: 0o600 });
  }

  selectionFile(sid) { return path.join(this.stateDir, 'selections', encodeURIComponent(sid) + '.json'); }
  save(worker) {
    if (!this.stateDir || !worker.sessionId) return;
    const file = this.selectionFile(worker.sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = file + '.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(worker.selection), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  load(sid) {
    if (!this.stateDir) return null;
    try { return JSON.parse(fs.readFileSync(this.selectionFile(sid), 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
  }

  defaultSelection() {
    if (!this.catalog.size) return null;
    let preferred;
    try { preferred = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.gemini/antigravity-cli/magpie-ssh-settings.json'), 'utf8')).model; } catch {}
    const id = this.catalog.has(preferred) ? preferred : this.catalog.keys().next().value;
    return this.select(id);
  }

  select(id, previous) {
    const m = this.catalog.get(id);
    if (!m) throw error('Unknown Magpie model: ' + id + '. Reconnect to refresh the model catalog.');
    const available = levels(m);
    const effort = available.includes(previous?.effort) ? previous.effort : available[0];
    return { id, ...(effort ? { effort } : {}) };
  }

  async initialize(params) {
    this.initParams = params;
    const catalogUrl = new URL(this.upstream);
    catalogUrl.pathname = catalogUrl.pathname.replace(/\/$/, '') + '/v1/models';
    this.catalog = normalizeCatalog(await jsonRequest(catalogUrl, this.apiKey, this.auth));
    this.catalogFetchedAt = Date.now();
    if (this.closed) throw error('Magpie ACP bridge closed.', -32000);
    this.control = await this.createWorker();
    this.audit({ event: 'catalog', count: this.catalog.size, upstream: this.upstream.origin });
    this.catalogRefreshTimer = setInterval(() => { void this.refreshCatalog(true); }, 30000);
    this.catalogRefreshTimer.unref?.();
    return this.control.handshake;
  }

  async refreshCatalog(force = false) {
    if (this.closed) return false;
    if (this.catalogRefreshPromise) return this.catalogRefreshPromise;
    if (!force && Date.now() - this.catalogFetchedAt < 30000) return false;
    this.catalogFetchedAt = Date.now();
    this.catalogRefreshPromise = (async () => {
      const catalogUrl = new URL(this.upstream);
      catalogUrl.pathname = catalogUrl.pathname.replace(/\/$/, '') + '/v1/models';
      try {
        const next = normalizeCatalog(await jsonRequest(catalogUrl, this.apiKey, this.auth), { allowEmpty: true });
        if (this.closed) return false;
        const signature = value => JSON.stringify([...value.entries()].sort(([a], [b]) => a.localeCompare(b)));
        if (signature(next) === signature(this.catalog)) return false;
        this.catalog = next;
        for (const worker of this.workers) {
          if (worker.selection && next.has(worker.selection.id)) worker.selection = this.select(worker.selection.id, worker.selection);
          if (worker.sessionId) worker.publishConfig();
        }
        this.audit({ event: 'catalog-refresh', count: next.size, upstream: this.upstream.origin });
        return true;
      } catch (e) {
        this.audit({ event: 'catalog-refresh-error', message: e.message, upstream: this.upstream.origin });
        return false;
      } finally { this.catalogRefreshPromise = null; }
    })();
    return this.catalogRefreshPromise;
  }

  async createWorker() {
    const worker = new NativeWorker(this, ++this.counter);
    this.workers.add(worker);
    try {
      await worker.start();
      if (this.closed) throw error('Magpie ACP bridge closed.', -32000);
      worker.handshake = await worker.call('initialize', this.initParams);
      return worker;
    } catch (e) { worker.close(); this.workers.delete(worker); throw e; }
  }

  async handle(message) {
    if (!message.method) {
      const request = this.clientRequests.get(message.id);
      if (request) {
        this.clientRequests.delete(message.id);
        request.worker.write({ ...message, id: request.id });
      }
      return;
    }
    try {
      if (!own(message, 'id')) {
        const worker = message.params?.sessionId ? this.sessions.get(message.params.sessionId) : this.control;
        if (!worker) throw error('Unknown Antigravity session for notification.');
        worker.write(message);
        return;
      }
      const result = await this.dispatch(message.method, message.params || {});
      if (own(message, 'id')) this.emit({ jsonrpc: '2.0', id: message.id, result: result ?? {} });
    } catch (e) {
      if (own(message, 'id')) this.emit({ jsonrpc: '2.0', id: message.id, error: { code: e.code || -32603, message: e.message } });
      else process.stderr.write('[agy-magpie] ' + e.message + '\n');
    }
  }

  async dispatch(method, params) {
    if (method === 'initialize') return this.initialize(params);
    if (!this.control) throw error('Initialize ACP before sending requests.');
    if (['session/new', 'session/load', 'session/resume'].includes(method)) await this.refreshCatalog();
    if (method === 'authenticate') {
      if (params.methodId !== 'gemini-api-key') throw error('The Magpie bridge uses Gemini API key authentication.');
      // T3 uses this method to select the bridge credential. The catalog
      // request already used it. Forwarding authenticate switches agy out
      // of gateway mode and back to its direct Gemini SDK client.
      if (this.control.failed) throw this.control.failed;
      return {};
    }
    if (['session/new', 'session/load', 'session/resume'].includes(method)) {
      const existing = params.sessionId && this.sessions.get(params.sessionId);
      const worker = existing || (!this.control.reserved ? this.control : await this.createWorker());
      worker.reserved = true;
      worker.selection = method === 'session/new' ? this.defaultSelection() : this.load(params.sessionId);
      const result = await worker.call(method, params);
      worker.sessionId = result.sessionId || params.sessionId;
      this.sessions.set(worker.sessionId, worker);
      this.save(worker);
      return worker.decorate(result);
    }
    const worker = params.sessionId ? this.sessions.get(params.sessionId) : this.control;
    if (!worker) throw error('Unknown Antigravity session: ' + params.sessionId);
    const selecting = method === 'session/set_model' || method === 'session/set_config_option' && params.configId === 'model';
    if (selecting) {
      const id = params.modelId ?? params.value;
      if (typeof id === 'string' && id.startsWith(PREFIX)) {
        worker.selection = this.select(id, worker.selection);
        this.save(worker);
        worker.publishConfig();
        return method === 'session/set_model' ? {} : { configOptions: worker.config() };
      }
      const previous = worker.selection;
      worker.selection = null;
      try {
        const result = await worker.call(method, params);
        this.save(worker);
        return worker.decorate(result);
      } catch (e) { worker.selection = previous; throw e; }
    }
    if (method === 'session/set_config_option' && params.configId === 'thought_level' && worker.selection) {
      const available = levels(this.catalog.get(worker.selection.id));
      if (!(available.length ? available : ['none']).includes(params.value)) throw error('Unsupported reasoning level for ' + worker.selection.id);
      worker.selection.effort = params.value;
      this.save(worker);
      worker.publishConfig();
      return { configOptions: worker.config() };
    }
    if (method === 'session/prompt') {
      if (worker.selection && !this.catalog.has(worker.selection.id)) {
        throw error('Selected Magpie model is no longer available. Select another model before sending.');
      }
      worker.turnSelection = worker.selection && { ...worker.selection };
      worker.turnCatalog = new Map(this.catalog);
      worker.inTurn = true;
      try { return worker.decorate(await worker.call(method, params)); }
      finally { worker.inTurn = false; worker.turnSelection = undefined; worker.turnCatalog = undefined; }
    }
    const result = await worker.call(method, params);
    if (method === 'session/fork' && result?.sessionId && result.sessionId !== params.sessionId) {
      const fork = await this.createWorker();
      fork.selection = worker.selection && { ...worker.selection };
      await fork.call('session/load', { ...params, sessionId: result.sessionId });
      fork.sessionId = result.sessionId;
      this.sessions.set(fork.sessionId, fork);
      this.save(fork);
      return fork.decorate(result);
    }
    return worker.decorate(result);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.catalogRefreshTimer);
    for (const w of this.workers) w.close();
    this.clientRequests.clear();
  }
}

class NativeWorker {
  constructor(bridge, id) {
    this.bridge = bridge;
    this.id = id;
    this.pending = new Map();
    this.seq = 0;
    this.rawConfig = [];
    this.selection = bridge.defaultSelection();
    this.upstreamRequests = new Set();
  }
  async start() {
    this.proxy = http.createServer((req, res) => this.forwardHttp(req, res).catch(e => {
      this.bridge.audit({ event: 'proxy-error', sessionId: this.sessionId, message: e.message });
      if (res.headersSent) return res.destroy(e);
      res.writeHead(e.status || 502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: e.message } }));
    }));
    this.proxy.headersTimeout = 15000;
    this.proxy.requestTimeout = 60000;
    await new Promise((resolve, reject) => { this.proxy.once('error', reject); this.proxy.listen(0, '127.0.0.1', resolve); });
    const gateway = 'http://127.0.0.1:' + this.proxy.address().port;
    // T3 regenerates a direct API-key settings.json in its ACP profile.
    // Isolate CLI settings only, keeping the same conversation store.
    this.child = spawn(this.bridge.binary, [...this.bridge.args, '--cli_dir_name', 'magpie-gateway'], {
      stdio: ['pipe', 'pipe', 'inherit'], detached: process.platform !== 'win32',
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'GEMINI_API_KEY')),
        NODE_NO_WARNINGS: '1', GOOGLE_GEMINI_BASE_URL: gateway,
        AGY_LLM_GATEWAY_URL: gateway, AGY_LLM_GATEWAY_API_KEY: this.bridge.apiKey,
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai', AGY_LLM_GATEWAY_MODELS: nativeModels.join(','),
      },
    });
    this.child.stdin.on('error', () => {});
    this.child.once('error', e => this.fail(e));
    this.child.once('exit', (code, signal) => this.fail(error('Antigravity ACP stopped (' + (signal || code) + ').', -32000)));
    const lines = readline.createInterface({ input: this.child.stdout });
    lines.on('line', line => {
      let m;
      try { m = JSON.parse(line); } catch { process.stderr.write('[agy-magpie] Invalid JSON from native ACP.\n'); return; }
      if (!m.method && this.pending.has(m.id)) {
        const p = this.pending.get(m.id); this.pending.delete(m.id);
        if (m.error) p.reject(error(m.error.message, m.error.code));
        else { this.capture(m.result); p.resolve(m.result); }
      } else if (m.method && own(m, 'id')) {
        const id = 'agy-magpie:' + this.id + ':' + JSON.stringify(m.id);
        this.bridge.clientRequests.set(id, { worker: this, id: m.id });
        this.bridge.emit({ ...m, id });
      } else {
        if (m.params?.update?.configOptions) {
          this.rawConfig = m.params.update.configOptions;
          m.params.update.configOptions = this.config();
        }
        this.bridge.emit(m);
      }
    });
  }
  write(message) { this.child.stdin.write(JSON.stringify(message) + '\n'); }
  call(method, params) {
    if (this.failed) return Promise.reject(this.failed);
    const id = 'bridge:' + ++this.seq;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.write({ jsonrpc: '2.0', id, method, params }); });
  }
  fail(e) {
    if (this.failed) return;
    this.failed = e;
    clearTimeout(this.killTimer);
    this.bridge.workers.delete(this);
    for (const [sessionId, worker] of this.bridge.sessions) if (worker === this) this.bridge.sessions.delete(sessionId);
    for (const [id, request] of this.bridge.clientRequests) if (request.worker === this) this.bridge.clientRequests.delete(id);
    for (const p of this.pending.values()) p.reject(e);
    this.pending.clear();
    this.proxy?.closeAllConnections(); this.proxy?.close();
    for (const req of this.upstreamRequests) req.destroy();
  }
  close() {
    this.fail(error('Magpie ACP bridge closed.', -32000));
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const kill = signal => {
      try {
        if (process.platform === 'win32') child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch {
        try { child.kill(signal); } catch {}
      }
    };
    kill('SIGTERM');
    this.killTimer = setTimeout(() => kill('SIGKILL'), 1500);
    this.killTimer.unref?.();
    child.once('exit', () => clearTimeout(this.killTimer));
  }
  capture(result) { if (Array.isArray(result?.configOptions)) this.rawConfig = result.configOptions; }
  config() {
    const b = this.bridge, selected = this.selection, meta = selected && b.catalog.get(selected.id);
    const raw = [...this.rawConfig];
    // Gateway mode may omit the native reasoning selector. Magpie still
    // supplies per-model levels and T3 consumes them as an ACP option.
    if (selected && raw.some(o => o.id === 'model') && !raw.some(o => o.id === 'thought_level')) {
      raw.push({ id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select' });
    }
    return raw.map(o => {
      if (o.id === 'model') return { ...o, currentValue: selected?.id || o.currentValue, options: [
        ...[...b.catalog.values()].map(m => ({ value: modelId(m), name: 'Magpie · ' + (m.magpie_label || m.display_name || m.id) })),
        ...(o.options || []).filter(x => nativeChoice(x.value, b.catalog)).map(x => ({ ...x, name: 'Antigravity · ' + x.name })),
      ] };
      if (o.id === 'thought_level' && selected) return { ...o, currentValue: selected.effort || 'none', options: (levels(meta).length ? levels(meta) : ['none']).map(value => ({ value, name: title(value) })) };
      return o;
    });
  }
  decorate(result) {
    if (!result || typeof result !== 'object') return result;
    this.capture(result);
    const out = { ...result };
    if (out.configOptions) out.configOptions = this.config();
    if (out.models) out.models = { ...out.models, currentModelId: this.selection?.id || out.models.currentModelId, availableModels: [
      ...[...this.bridge.catalog.values()].map(m => ({ modelId: modelId(m), name: 'Magpie · ' + (m.magpie_label || m.display_name || m.id) })),
      ...(out.models.availableModels || []).filter(m => nativeChoice(m.modelId, this.bridge.catalog)),
    ] };
    return out;
  }
  publishConfig() {
    this.bridge.emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: this.sessionId, update: { sessionUpdate: 'config_option_update', configOptions: this.config() } } });
  }

  async forwardHttp(req, res) {
    const chunks = [];
    let size = 0, tooLarge = false;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) { tooLarge = true; chunks.length = 0; continue; }
      if (!tooLarge) chunks.push(chunk);
    }
    if (tooLarge) throw Object.assign(error('ACP request body exceeds the 32 MiB safety limit.', -32000), { status: 413 });
    const raw = Buffer.concat(chunks);
    const selection = this.inTurn ? this.turnSelection : this.selection;
    const isGeneration = /\/models\/.+:(streamGenerateContent|generateContent|countTokens)(\?|$)/.test(req.url);
    if (isGeneration && req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') {
      throw Object.assign(error('Compressed ACP generation requests are not supported.', -32000), { status: 415 });
    }
    let routed = { requestPath: req.url };
    if (raw.length && isGeneration) {
      let parsed;
      try { parsed = JSON.parse(raw.toString()); }
      catch { throw Object.assign(error('ACP generation request body must be valid JSON.', -32600), { status: 400 }); }
      routed = routeRequest(req.url, parsed, selection, this.inTurn ? this.turnCatalog : this.bridge.catalog);
    }
    const body = routed.data ? Buffer.from(JSON.stringify(routed.data)) : raw;
    const target = new URL(this.bridge.upstream);
    target.pathname = target.pathname.replace(/\/$/, '') + routed.requestPath.split('?')[0];
    target.search = routed.requestPath.includes('?') ? routed.requestPath.slice(routed.requestPath.indexOf('?')) : '';
    const headers = stripHopByHopHeaders(req.headers);
    headers.host = target.host;
    if (this.bridge.auth === 'apiKey') headers['x-api-key'] = this.bridge.apiKey;
    else headers.authorization = 'Bearer ' + this.bridge.apiKey;
    if (routed.data) {
      delete headers['content-encoding'];
      delete headers['content-md5'];
      delete headers.digest;
    }
    delete headers['content-length'];
    if (body.length) headers['content-length'] = body.length;
    const upstream = transport(target).request(target, { method: req.method, headers }, response => {
      this.bridge.audit({ event: 'request', sessionId: this.sessionId, model: routed.model || null, effort: routed.effort, path: target.pathname, status: response.statusCode });
      res.writeHead(response.statusCode, stripHopByHopHeaders(response.headers));
      response.pipe(res);
      response.on('error', e => res.destroy(e));
    });
    this.upstreamRequests.add(upstream);
    upstream.setTimeout(UPSTREAM_IDLE_TIMEOUT, () => upstream.destroy(error('Magpie upstream request timed out.', -32000)));
    upstream.on('close', () => this.upstreamRequests.delete(upstream));
    upstream.on('error', e => {
      if (res.headersSent) return res.destroy(e);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: e.message } }));
    });
    res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
    upstream.end(body);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const binary = process.env.AGY_MAGPIE_REAL_BINARY || path.join(os.homedir(), '.local/bin/agy');
  if (args[0] !== 'acp' || args.includes('--help') || args.includes('-h')) {
    const child = spawn(binary, args, { stdio: 'inherit' });
    child.once('error', e => { process.stderr.write(e.message + '\n'); process.exitCode = 1; });
    child.once('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
    return;
  }
  let cloud = null;
  try {
    const configured = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.t3/userdata/antigravity-magpie-cloud.json'), 'utf8'));
    if (typeof configured.baseUrl === 'string' && typeof configured.apiKey === 'string' && ['bearer', 'apiKey'].includes(configured.auth)) cloud = configured;
  } catch {}
  const bridge = new Bridge({ upstream: cloud?.baseUrl || process.env.GOOGLE_GEMINI_BASE_URL || 'http://127.0.0.1:3425',
    apiKey: cloud?.apiKey || process.env.GEMINI_API_KEY || 'magpie', auth: cloud?.auth || 'bearer', binary, args,
    stateDir: path.join(profileArg(args), 'magpie-bridge') });
  const input = readline.createInterface({ input: process.stdin });
  input.on('line', line => {
    let m;
    try { m = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON.' } }); return; }
    void bridge.handle(m);
  });
  input.once('close', () => bridge.close());
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { bridge.close(); process.exit(0); });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { process.stderr.write('[agy-magpie] ' + e.message + '\n'); process.exitCode = 1; });
}
