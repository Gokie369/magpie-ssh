#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PREFIX = 'magpie/';
const MODEL_ID = /^[\p{L}\p{N}._/:[\]-]{1,128}$/u;

export function normalizeModelIds(values) {
  if (!Array.isArray(values) || values.length === 0 || values.length > 10000) throw new Error('Magpie returned no models or an invalid model list.');
  const ids = [];
  for (const value of values) {
    if (typeof value !== 'string' || !MODEL_ID.test(value)) throw new Error('Magpie returned an invalid model ID.');
    ids.push(PREFIX + value);
  }
  return [...new Set(ids)].sort();
}

export function isManagedProvider(settings, home = os.homedir()) {
  const provider = (settings?.providerInstances ?? settings?.providers)?.antigravity;
  const configuredPath = provider?.config?.binaryPath;
  if (provider?.driver !== 'antigravity' || provider.enabled !== true || typeof configuredPath !== 'string') return false;
  return path.resolve(configuredPath) === path.resolve(home, '.t3', 'tools', 'antigravity-magpie', 'bin', 'agy');
}

function cachedMagpieIds(cache) {
  if (!Array.isArray(cache?.models)) return [];
  return cache.models.map(model => model?.slug).filter(id => typeof id === 'string' && id.startsWith(PREFIX)).sort();
}

export function cacheMatches(cache, expectedIds) {
  const actual = cachedMagpieIds(cache);
  return actual.length === expectedIds.length && actual.every((id, index) => id === expectedIds[index]);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw new Error('Could not read ' + path.basename(file) + '.'); }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}

export function saveCloudSettings(home, cloud) {
  const file = path.join(home, '.t3', 'userdata', 'antigravity-magpie-cloud.json');
  for (const candidate of [path.join(home, '.t3'), path.dirname(file), file]) {
    try { if (fs.lstatSync(candidate).isSymbolicLink()) throw new Error('Refusing linked T3 cloud settings.'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (cloud === null) {
    try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw new Error('Could not clear cloud Magpie settings.'); }
    return false;
  }
  if (!cloud || typeof cloud.baseUrl !== 'string' ||
      !/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?(?:\/[A-Za-z0-9._~/-]*)?$/.test(cloud.baseUrl) ||
      typeof cloud.apiKey !== 'string' || !/^[!-~]{1,4096}$/.test(cloud.apiKey) || !['bearer', 'apiKey'].includes(cloud.auth)) {
    throw new Error('Invalid cloud Magpie settings.');
  }
  const baseUrl = cloud.baseUrl.replace(/\/v1$/i, '').replace(/\/+$/, '');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify({ baseUrl, apiKey: cloud.apiKey, auth: cloud.auth }), { mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
  } finally { try { fs.unlinkSync(temporary); } catch {} }
  return true;
}

function rpcMessage(socket, tag, id, payload) {
  socket.send(JSON.stringify({ _tag: 'Request', id, tag, payload, headers: [] }));
}

export function waitForAuthentication(socket) {
  return new Promise((resolve, reject) => {
    let subscribed = false;
    let settled = false;
    const timer = setTimeout(() => finish(new Error('T3 Antigravity catalog refresh timed out.')), 45000);
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      error ? reject(error) : resolve();
    }
    socket.addEventListener('open', () => rpcMessage(socket, 'provider.auth.start', '1', {
      instanceId: 'antigravity', methodId: 'gemini-api-key',
    }));
    socket.addEventListener('error', () => finish(new Error('T3 Antigravity catalog refresh WebSocket failed.')));
    socket.addEventListener('close', () => { if (!settled) finish(new Error('T3 closed the catalog refresh connection.')); });
    socket.addEventListener('message', event => {
      let messages;
      try { messages = JSON.parse(String(event.data)); } catch { return finish(new Error('T3 returned an invalid catalog refresh message.')); }
      for (const message of Array.isArray(messages) ? messages : [messages]) {
        if (message._tag === 'Ping') { socket.send(JSON.stringify({ _tag: 'Pong' })); continue; }
        if (message._tag === 'Chunk') socket.send(JSON.stringify({ _tag: 'Ack', requestId: message.requestId }));
        if (message._tag === 'Exit' && message.requestId === '1') {
          if (message.exit?._tag === 'Failure') return finish(new Error('T3 could not start Antigravity catalog refresh.'));
          if (!subscribed) {
            subscribed = true;
            rpcMessage(socket, 'provider.auth.subscribe', '2', { instanceId: 'antigravity' });
          }
        }
        const values = message.values || (message.exit?._tag === 'Success' ? [message.exit.value] : []);
        for (const value of values) {
          if (value?.phase === 'succeeded') return finish();
          if (value?.phase === 'failed') return finish(new Error(value.message || 'T3 Antigravity catalog refresh failed.'));
        }
        if (message._tag === 'Defect' || message._tag === 'ClientProtocolError') return finish(new Error('T3 rejected the Antigravity catalog refresh request.'));
      }
    });
  });
}

async function refreshProvider(baseUrl, token) {
  const apiUrl = new URL('/api/auth/websocket-ticket/rpc', baseUrl);
  const ticketResponse = await fetch(apiUrl, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(15000),
  }).catch(() => {
    throw Object.assign(new Error('Could not reach the remote T3 service.'), { reason: 'service-unavailable' });
  });
  if (!ticketResponse.ok) throw new Error('T3 rejected the temporary refresh session (HTTP ' + ticketResponse.status + ').');
  const ticket = (await ticketResponse.json()).ticket;
  if (typeof ticket !== 'string' || !ticket) throw new Error('T3 did not issue a refresh ticket.');
  const wsUrl = new URL('/ws', baseUrl);
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  wsUrl.searchParams.set('orchestrationProtocol', '2');
  wsUrl.searchParams.set('wsTicket', ticket);
  const socket = new WebSocket(wsUrl);
  try { await waitForAuthentication(socket); }
  finally { try { socket.close(); } catch {} }
}

async function main() {
  const home = os.homedir();
  const settingsFile = path.join(home, '.t3', 'userdata', 'settings.json');
  const settings = readJson(settingsFile);
  if (!isManagedProvider(settings, home)) {
    process.stdout.write(JSON.stringify({ status: 'skipped', reason: 'managed Antigravity bridge is not configured' }) + '\n');
    return;
  }
  if (typeof WebSocket !== 'function') throw new Error('Node.js 22 or newer is required to refresh T3 Antigravity models.');
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  const expectedIds = normalizeModelIds(request.modelIds);
  if (typeof request.catalogHash !== 'string' || !/^[a-f0-9]{64}$/.test(request.catalogHash)) throw new Error('Invalid Magpie catalog fingerprint.');

  const cacheFile = path.join(home, '.t3', 'caches', 'antigravity.json');
  if (Object.hasOwn(request, 'cloud')) saveCloudSettings(home, request.cloud);
  const stateFile = path.join(home, '.t3', 'userdata', 'antigravity-magpie-catalog-sync.json');
  const cache = readJson(cacheFile);
  const previous = readJson(stateFile);
  if (previous?.catalogHash === request.catalogHash &&
      JSON.stringify(previous.modelIds) === JSON.stringify(expectedIds) &&
      cache?.status === 'ready' && cacheMatches(cache, expectedIds)) {
    process.stdout.write(JSON.stringify({ status: 'unchanged', modelCount: expectedIds.length }) + '\n');
    return;
  }

  const t3Binary = process.argv[2];
  if (!t3Binary || !fs.existsSync(t3Binary)) throw new Error('T3 runtime executable was not found.');
  const issued = spawnSync(t3Binary, ['auth', 'session', 'issue', '--scope', 'providers:manage', '--scope', 'orchestration:read', '--ttl', '5m', '--label', 'Magpie catalog sync', '--json'], {
    encoding: 'utf8', timeout: 15000, env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  if (issued.error || issued.status !== 0) throw new Error('T3 could not issue a temporary catalog refresh session.');
  let session;
  try { session = JSON.parse(issued.stdout); } catch { throw new Error('T3 returned an invalid temporary session.'); }
  if (typeof session.token !== 'string' || !session.token || typeof session.sessionId !== 'string') throw new Error('T3 returned an incomplete temporary session.');

  let refreshError;
  try { await refreshProvider(process.env.T3_CODE_BASE_URL || 'http://127.0.0.1:3773', session.token); }
  catch (error) { refreshError = error; }
  const revoked = spawnSync(t3Binary, ['auth', 'session', 'revoke', session.sessionId], {
    encoding: 'utf8', timeout: 15000, env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  if (refreshError) throw refreshError;
  if (revoked.error || revoked.status !== 0) throw new Error('T3 refresh completed, but its temporary session could not be revoked.');

  const refreshed = readJson(cacheFile);
  if (refreshed?.status !== 'ready') {
    throw Object.assign(new Error('T3 Antigravity cache is not ready.'), { reason: 'cache-not-ready' });
  }
  if (!cacheMatches(refreshed, expectedIds)) {
    throw Object.assign(new Error('T3 cached Magpie model IDs differ from the local list.'), {
      reason: 'catalog-mismatch', modelCount: cachedMagpieIds(refreshed).length,
    });
  }
  writeState(stateFile, { catalogHash: request.catalogHash, modelIds: expectedIds, syncedAt: new Date().toISOString() });
  process.stdout.write(JSON.stringify({ status: 'refreshed', modelCount: expectedIds.length }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stdout.write(JSON.stringify({ status: 'failed', reason: error.reason, modelCount: error.modelCount,
      error: String(error.message || error).slice(0, 500) }) + '\n');
    process.exitCode = 1;
  });
}
