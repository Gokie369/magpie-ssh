'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCloudDirectService, cloudHelperResponse } = require('./cloud-direct-service.js');

function harness(overrides = {}) {
  const hosts = ['alpha', 'beta'].map(alias => ({ alias, native: {}, nativeAt: {}, magpieSync: { targets: { codex: true, claude: true } } }));
  const calls = [], saves = [], logs = [];
  const locks = new Set();
  const fail = (status, code) => Object.assign(new Error(code), { status, code });
  const service = createCloudDirectService({
    hostCount: () => hosts.length,
    getHost: alias => { const host = hosts.find(item => item.alias.toLowerCase() === alias.toLowerCase()); if (!host) throw fail(404, 'notFound'); return host; },
    locks,
    isAlias: value => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$/.test(value),
    validBase: value => value.startsWith('https://') ? value.replace(/\/+$/, '') : '',
    isModel: value => /^[\w./:-]{1,128}$/.test(value),
    loadSettings: async () => ({ baseUrl: 'https://saved.example/v1', apiKey: 'saved-secret' }),
    saveSettings: async settings => { saves.push(settings); return { baseUrl: settings.baseUrl, keySaved: true }; },
    makeError: fail, message: key => key, renderError: error => error.message,
    nativeCall: async (alias, request) => { calls.push({ alias, request }); return { operation: request.operation, success: true, modelCount: 1,
      catalogHash: 'c'.repeat(64),
      modelIds: ['model/one'], results: request.tools.map(tool => ({ tool, ok: true, data: { changed: false,
        native: { active: true, mode: 'direct', provider: 'magpie-cloud', baseUrl: request.baseUrl } } })) }; },
    refreshCodex: async () => ({ status: 'done' }),
    syncT3: async () => ({ skipped: true }),
    saveData: () => {}, log: (alias, fields) => logs.push({ alias, fields }),
    now: () => 1234,
    ...overrides,
  });
  return { service, hosts, calls, saves, logs, locks };
}

test('cloud direct service persists one Bearer key and returns per-host safe results', async () => {
  const state = harness();
  const result = await state.service.run('apply', { aliases: ['alpha'], tools: ['codex'], baseUrl: 'https://cloud.example/v1' });
  assert.equal(result.success, true);
  assert.deepEqual(state.saves, [{ baseUrl: 'https://cloud.example/v1', apiKey: 'saved-secret' }]);
  assert.equal(Object.hasOwn(state.calls[0].request, 'auth'), false);
  assert.equal(state.calls[0].request.apiKey, 'saved-secret');
  assert.equal(result.results[0].catalogHash, 'c'.repeat(64));
  assert.equal(result.results[0].results[0].data.changed, false);
  assert.deepEqual(state.hosts[0].native.codex, { active: true, provider: 'magpie-cloud', baseUrl: 'https://cloud.example/v1', mode: 'direct' });
  assert.equal(state.hosts[0].nativeAt.codex, 1234);
  assert.equal(JSON.stringify(result).includes('saved-secret'), false);
  assert.equal(state.locks.size, 0);
});

test('cloud direct service rejects invalid batches before saving settings or connecting', async () => {
  const state = harness();
  await assert.rejects(state.service.run('apply', { aliases: ['alpha', 'ALPHA'], tools: ['codex'],
    baseUrl: 'https://cloud.example/v1', apiKey: 'new-secret' }), error => error.status === 400);
  await assert.rejects(state.service.run('apply', { aliases: ['alpha'], tools: ['codex', 'codex'],
    baseUrl: 'https://cloud.example/v1', apiKey: 'new-secret' }), error => error.status === 400);
  assert.equal(state.saves.length, 0);
  assert.equal(state.calls.length, 0);
});

test('cloud direct service redacts credentials from helper failures and releases the host lock', async () => {
  const state = harness({ nativeCall: async () => { throw new Error('upstream rejected saved-secret'); } });
  const result = await state.service.run('apply', { aliases: ['alpha'], tools: ['claude'], baseUrl: 'https://cloud.example/v1' });
  assert.equal(result.success, false);
  assert.equal(result.results[0].error, 'upstream rejected [redacted]');
  assert.equal(JSON.stringify(result).includes('saved-secret'), false);
  assert.equal(state.locks.size, 0);
});

test('cloud direct service reports partial failure if Codex daemon refresh throws after remote apply', async () => {
  const state = harness({ refreshCodex: async () => { throw new Error('daemon failed for saved-secret'); } });
  state.hosts[0].codexCatalogPending = true;
  const result = await state.service.run('apply', { aliases: ['alpha'], tools: ['codex'], baseUrl: 'https://cloud.example/v1' });
  assert.equal(result.success, false);
  assert.equal(result.results[0].success, false);
  assert.equal(result.results[0].results[0].ok, true);
  assert.equal(result.results[0].error, 'daemon failed for [redacted]');
  assert.equal(JSON.stringify(result).includes('saved-secret'), false);
  assert.equal(state.locks.size, 0);
});

test('cloud direct probe uses saved credentials, checks selected hosts and does not save or alter Agent state', async () => {
  const state = harness({ nativeCall: async (alias, request) => {
    state.calls.push({ alias, request });
    return { operation: 'probe', success: true, modelCount: 73, catalogHash: 'a'.repeat(64), results: [] };
  } });
  const result = await state.service.run('probe', { aliases: ['alpha', 'beta'], tools: [], baseUrl: 'https://cloud.example/v1' });
  assert.equal(result.success, true);
  assert.deepEqual(result.results.map(item => [item.alias, item.success, item.modelCount, item.catalogHash]), [
    ['alpha', true, 73, 'a'.repeat(64)], ['beta', true, 73, 'a'.repeat(64)],
  ]);
  assert.equal(state.saves.length, 0, 'a read-only probe does not persist settings');
  assert.deepEqual(state.calls.map(item => item.request.operation), ['probe', 'probe']);
  assert.deepEqual(state.calls.map(item => item.request.tools), [[], []]);
  assert.equal(state.hosts.every(host => !host.nativeAt.codex), true, 'a probe does not mutate Agent status');
  assert.equal(state.locks.size, 0);
});

test('cloud direct probe rejects malformed upstream catalog fingerprints', async () => {
  const state = harness({ nativeCall: async () => ({ operation: 'probe', success: true, modelCount: 2, results: [] }) });
  const result = await state.service.run('probe', { aliases: ['alpha'], baseUrl: 'https://cloud.example/v1' });
  assert.equal(result.success, false);
  assert.equal(result.results[0].error, 'cloudDirectProbeInvalid');
  assert.equal(state.saves.length, 0);
});

test('a batch logs each host once with the same request ID, without releasing an existing lock', async () => {
  const state = harness({ refreshCodex: async () => ({ status: 'failed' }) });
  const requestId = require('node:crypto').randomUUID();
  state.locks.add('alpha');
  state.hosts[1].codexCatalogPending = true;
  const report = await state.service.run('apply', { aliases: ['alpha', 'beta'], tools: ['codex'],
    baseUrl: 'https://cloud.example/v1', requestId: 'client-supplied' }, { requestId });
  assert.equal(report.requestId, requestId);
  assert.deepEqual(report.results.map(item => item.outcome), ['FAILED', 'PARTIAL']);
  assert.deepEqual([...state.locks], ['alpha']);
  assert.deepEqual(state.logs, [
    { alias: 'alpha', fields: { requestId, operation: 'apply', status: 'FAILED', errorCode: 'operation-busy' } },
    { alias: 'beta', fields: { requestId, operation: 'apply', status: 'PARTIAL', errorCode: 'daemon-failed' } },
  ]);
  assert.equal(report.results[1].results[0].ok, true);
  assert.equal(report.results[1].daemon.status, 'failed');
});

test('cloud direct apply rejects missing catalog metadata instead of claiming a verified sync', async () => {
  const state = harness({ nativeCall: async (alias, request) => ({ operation: request.operation, success: true,
    modelCount: 1, results: request.tools.map(tool => ({ tool, ok: true })) }) });
  const result = await state.service.run('apply', { aliases: ['alpha'], tools: ['claude'], baseUrl: 'https://cloud.example/v1' });
  assert.equal(result.success, false);
  assert.equal(result.results[0].success, false);
  assert.equal(result.results[0].error, 'helperBad');
  assert.equal(state.locks.size, 0);
});

test('a repeated restore skips inactive Codex without restarting the daemon or invalidating local sync', async () => {
  let restarts = 0;
  const state = harness({ nativeCall: async () => ({ operation: 'restore', success: true,
    results: [{ tool: 'codex', ok: true, data: { skipped: true } }] }), refreshCodex: async () => { restarts++; } });
  const report = await state.service.run('restore', { aliases: ['alpha'], tools: ['codex'] });
  assert.equal(report.success, true);
  assert.equal(report.results[0].results[0].skipped, true);
  assert.equal(restarts, 0);
  assert.equal(state.hosts[0].magpieSync.targets.codex, true);
});

test('recovery and blocked Agent details reach the caller without stale modes or credentials', async () => {
  const state = harness({ nativeCall: async () => ({ operation: 'apply', success: false, modelCount: 3,
    catalogHash: 'a'.repeat(64), recoveredTool: 'agy', results: [
      { tool: 'codex', ok: false, errorCode: 'config-write', error: 'failed saved-secret',
        rollbackErrorCode: 'recovery-conflict', rollbackError: 'conflict saved-secret' },
      { tool: 'claude', ok: false, notRun: true, errorCode: 'recovery-blocked' },
    ] }) });
  state.hosts[0].native.agy = { active: true };
  state.hosts[0].nativeAt.agy = 100;
  const reply = await state.service.run('apply', { aliases: ['alpha'], tools: ['codex', 'claude'], baseUrl: 'https://cloud.example' });
  assert.equal(reply.success, false);
  assert.equal(reply.results[0].recoveredTool, 'agy');
  assert.equal(state.hosts[0].native.agy, undefined);
  assert.equal(state.hosts[0].nativeAt.agy, undefined);
  assert.equal(reply.results[0].results[0].rollbackErrorCode, 'recovery-conflict');
  assert.equal(reply.results[0].results[1].notRun, true);
  assert.doesNotMatch(JSON.stringify(reply), /saved-secret/);
});

test('the helper error boundary uses only structured, bounded, redacted messages', () => {
  const fail = (status, key, params) => Object.assign(new Error(params?.text || key), { status });
  const request = { apiKey: 'example-secret' };
  const response = { ok: false, errorCode: 'gateway-auth', error: 'rejected example-secret ' + 'x'.repeat(1000) };
  assert.throws(() => cloudHelperResponse({ code: 0, out: JSON.stringify(response) }, request, fail), error =>
    error.helperCode === 'gateway-auth' && error.message.length === 800 && !error.message.includes(request.apiKey));
  assert.throws(() => cloudHelperResponse({ code: 255, out: 'example-secret' }, request, fail), /cloudDirectTransport/);
  assert.throws(() => cloudHelperResponse({ code: 0, out: '{invalid' }, request, fail), /helperBad/);
});
