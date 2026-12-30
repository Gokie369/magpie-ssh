import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { cacheMatches, isManagedProvider, normalizeModelIds, saveCloudSettings, waitForAuthentication } from './sync-t3-antigravity.mjs';
import fs from 'node:fs';
import os from 'node:os';

class FakeSocket extends EventTarget {
  sent = [];
  send(value) { this.sent.push(JSON.parse(value)); }
  receive(value) { this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(value) })); }
}

test('T3 streamed authentication completion is consumed after acknowledging each chunk', async () => {
  const socket = new FakeSocket();
  const done = waitForAuthentication(socket);
  socket.dispatchEvent(new Event('open'));
  socket.receive({ _tag: 'Exit', requestId: '1', exit: { _tag: 'Success', value: { phase: 'starting' } } });
  socket.receive({ _tag: 'Ping' });
  for (const phase of ['starting', 'verifying', 'succeeded']) {
    socket.receive({ _tag: 'Chunk', requestId: '2', values: [{ phase }] });
  }
  await done;
  assert.deepEqual(socket.sent.filter(m => m._tag === 'Request').map(m => m.tag), ['provider.auth.start', 'provider.auth.subscribe']);
  assert.equal(socket.sent.filter(m => m._tag === 'Ack').length, 3);
  assert.ok(socket.sent.some(m => m._tag === 'Pong'));
});

test('T3 streamed authentication failure rejects immediately', async () => {
  const socket = new FakeSocket();
  const done = waitForAuthentication(socket);
  socket.receive({ _tag: 'Chunk', requestId: '2', values: [{ phase: 'failed', message: 'probe failed' }] });
  await assert.rejects(done, /probe failed/);
  assert.equal(socket.sent[0]._tag, 'Ack');
});

test('model IDs keep the original Magpie route and reject invalid or empty catalogs', () => {
  assert.deepEqual(normalizeModelIds(['auto/deepseek-v4.1-flash', 'provider/model-a']), [
    'magpie/auto/deepseek-v4.1-flash', 'magpie/provider/model-a',
  ]);
  assert.deepEqual(normalizeModelIds(['provider/model-a', 'provider/model-a']), ['magpie/provider/model-a']);
  assert.throws(() => normalizeModelIds([]), /no models/);
  assert.throws(() => normalizeModelIds(['bad model']), /invalid model ID/);
});

test('catalog verification requires an exact Magpie ID set and ignores native Antigravity models', () => {
  const unicode = 'cz/deepseek-v4.1-flash-官方';
  const ids = normalizeModelIds([unicode, 'cz/deepseek-v4.1-flash']);
  assert.equal(cacheMatches({ models: [{ slug: 'magpie/' + unicode }, { slug: 'magpie/cz/deepseek-v4.1-flash' }] }, ids), true);
  assert.equal(cacheMatches({ models: [{ slug: 'magpie/' + unicode }, { slug: 'magpie/other' }] }, ids), false);
  for (const id of ['模 型', '模型;cmd', '模型\n', '模'.repeat(129)]) assert.throws(() => normalizeModelIds([id]), /invalid model ID/);
  const expected = ['magpie/provider/model-a', 'magpie/provider/model-b'];
  assert.equal(cacheMatches({ models: [
    { slug: 'gemini-4-neon' }, { slug: expected[1] }, { slug: expected[0] },
  ] }, expected), true);
  assert.equal(cacheMatches({ models: [{ slug: expected[0] }] }, expected), false);
  assert.equal(cacheMatches({ models: [...expected.map(slug => ({ slug })), { slug: 'magpie/provider/stale' }] }, expected), false);
});

test('only the T3 provider configured with this Magpie ACP launcher is refreshed', () => {
  const home = '/home/tester';
  const settings = { providerInstances: { antigravity: {
    driver: 'antigravity', enabled: true,
    config: { binaryPath: path.join(home, '.t3/tools/antigravity-magpie/bin/agy') },
  } } };
  assert.equal(isManagedProvider(settings, home), true);
  assert.equal(isManagedProvider({ providers: settings.providerInstances }, home), true);
  assert.equal(isManagedProvider({ ...settings, providerInstances: { antigravity: { ...settings.providerInstances.antigravity, enabled: false } } }, home), false);
  assert.equal(isManagedProvider({ ...settings, providerInstances: { antigravity: { ...settings.providerInstances.antigravity,
    config: { binaryPath: path.join(home, '.local/bin/agy') } } } }, home), false);
});

test('T3 cloud endpoint and credentials use a private file and can be cleared for local Magpie', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-t3-cloud-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.equal(saveCloudSettings(home, { baseUrl: 'https://magpie.invalid/v1', apiKey: 'CLOUD_KEY_FOR_TEST', auth: 'apiKey' }), true);
  const file = path.join(home, '.t3/userdata/antigravity-magpie-cloud.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(config, { baseUrl: 'https://magpie.invalid', apiKey: 'CLOUD_KEY_FOR_TEST', auth: 'apiKey' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);
  assert.equal(saveCloudSettings(home, null), false);
  assert.equal(fs.existsSync(file), false);
  assert.throws(() => saveCloudSettings(home, { baseUrl: 'http://magpie.invalid', apiKey: 'key', auth: 'bearer' }), /Invalid cloud/);
});
