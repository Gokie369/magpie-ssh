'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCloudDirectSettingsStore } = require('./cloud-direct-settings.js');

function temporaryStore() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-cloud-settings-'));
  const file = path.join(directory, 'cloud-direct.json');
  const fail = (status, code) => Object.assign(new Error(code), { status, code });
  const transformKey = async (value, protect) => protect
    ? { scheme: process.platform === 'win32' ? 'dpapi-user' : 'private-file', value: 'protected:' + value }
    : String(value).replace(/^protected:/, '');
  const store = createCloudDirectSettingsStore({ file, directory, platform: process.platform, fs,
    atomicWrite(target, text, mode) {
      const temporary = target + '.tmp';
      fs.writeFileSync(temporary, text, { mode });
      fs.renameSync(temporary, target);
    },
    validBase(value) { try { return new URL(value).protocol === 'https:' ? value.replace(/\/+$/, '') : ''; } catch { return ''; } },
    transformKey, makeError: fail,
  });
  return { directory, file, store };
}

test('cloud settings save, expose metadata only, reuse a protected key and clear', async t => {
  const { directory, file, store } = temporaryStore();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.deepEqual(await store.metadata(), { baseUrl: '', keySaved: false });
  assert.deepEqual(await store.save({ baseUrl: 'https://magpie.example/v1', apiKey: 'secret-key' }),
    { baseUrl: 'https://magpie.example/v1', keySaved: true });
  const metadata = await store.metadata();
  assert.deepEqual(metadata, { baseUrl: 'https://magpie.example/v1', keySaved: true });
  assert.equal(JSON.stringify(metadata).includes('secret-key'), false);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(record.version, 2);
  assert.equal(Object.hasOwn(record, 'auth'), false);
  if (process.platform !== 'win32') assert.equal((fs.statSync(file).mode & 0o077), 0);
  assert.deepEqual(await store.load(), { baseUrl: 'https://magpie.example/v1', apiKey: 'secret-key' });
  await store.save({ baseUrl: 'https://next.example/v1' });
  assert.deepEqual(await store.load(), { baseUrl: 'https://next.example/v1', apiKey: 'secret-key' });
  assert.deepEqual(store.clear(), { baseUrl: '', keySaved: false });
  assert.equal(fs.existsSync(file), false);
});

test('legacy auth choice is accepted for reading and rewritten as version 2 without auth', async t => {
  const { directory, file, store } = temporaryStore();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(file, JSON.stringify({ version: 1, baseUrl: 'https://magpie.example/v1', auth: 'apiKey',
    key: { scheme: process.platform === 'win32' ? 'dpapi-user' : 'private-file', value: 'protected:old-key' } }), { mode: 0o600 });
  assert.deepEqual(await store.load(), { baseUrl: 'https://magpie.example/v1', apiKey: 'old-key' });
  await store.save({ baseUrl: 'https://magpie.example/v1' });
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(record.version, 2);
  assert.equal(Object.hasOwn(record, 'auth'), false);
});

test('invalid key, invalid base URL and unreadable record fail closed', async t => {
  const { directory, file, store } = temporaryStore();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  await assert.rejects(store.save({ baseUrl: 'http://magpie.example', apiKey: 'x' }), error => error.status === 400);
  await assert.rejects(store.save({ baseUrl: 'https://magpie.example', apiKey: 'line\nbreak' }), error => error.status === 400);
  await store.save({ baseUrl: 'https://magpie.example', apiKey: 'valid-key' });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.key.value = 'protected:bad\nkey';
  fs.writeFileSync(file, JSON.stringify(saved));
  await assert.rejects(store.metadata(), error => error.status === 500 && error.code === 'cloudDirectSettingsUnavailable',
    'metadata only reports a key as saved when it can be decrypted and reused');
  fs.writeFileSync(file, '{broken');
  await assert.rejects(store.metadata(), error => error.status === 500 && error.code === 'cloudDirectSettingsUnavailable');
});
