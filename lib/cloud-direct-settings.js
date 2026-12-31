'use strict';

const KEY_RE = /^[!-~]{1,4096}$/;

/** Persist cloud-direct credentials without exposing them through the panel API. */
function createCloudDirectSettingsStore({ file, directory, platform, fs, atomicWrite, validBase, transformKey, makeError }) {
  for (const [name, value] of Object.entries({ file, directory, platform, fs, atomicWrite, validBase, transformKey, makeError })) {
    if (value === undefined || value === null) throw new TypeError('Missing cloud settings dependency: ' + name);
  }
  const unavailable = () => { throw makeError(500, 'cloudDirectSettingsUnavailable'); };

  function readRecord() {
    let record;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      return unavailable();
    }
    if (!record || ![1, 2].includes(record.version) || !validBase(record.baseUrl) ||
        (record.version === 1 && !['bearer', 'apiKey'].includes(record.auth)) ||
        !record.key || typeof record.key.value !== 'string' || !record.key.value ||
        !['dpapi-user', 'private-file'].includes(record.key.scheme)) return unavailable();
    return record;
  }

  async function load() {
    const record = readRecord();
    if (!record) return { baseUrl: '', apiKey: '' };
    const expectedScheme = platform === 'win32' ? 'dpapi-user' : 'private-file';
    if (record.key.scheme !== expectedScheme) return unavailable();
    let apiKey;
    try { apiKey = await transformKey(record.key.value, false); }
    catch { return unavailable(); }
    if (typeof apiKey !== 'string' || !KEY_RE.test(apiKey)) return unavailable();
    return { baseUrl: record.baseUrl, apiKey };
  }

  async function metadata() {
    // A readable record is not enough to claim the credential is usable.
    // Decrypt it here so the panel only reports a saved key when this process
    // can recover it under the current user and platform.
    const settings = await load();
    return { baseUrl: settings.baseUrl, keySaved: !!settings.apiKey };
  }

  async function save(body) {
    const baseUrl = validBase(typeof body?.baseUrl === 'string' ? body.baseUrl.trim() : '');
    if (!baseUrl) throw makeError(400, 'cloudDirectInvalid');
    const suppliedKey = typeof body.apiKey === 'string' ? body.apiKey : '';
    if (suppliedKey && !KEY_RE.test(suppliedKey)) throw makeError(400, 'cloudDirectInvalid');
    const previous = suppliedKey ? null : await load();
    const apiKey = suppliedKey || previous?.apiKey || '';
    if (!KEY_RE.test(apiKey)) throw makeError(400, 'cloudDirectKeyRequired');

    let key;
    try { key = await transformKey(apiKey, true); }
    catch { return unavailable(); }
    if (!key || !['dpapi-user', 'private-file'].includes(key.scheme) || typeof key.value !== 'string' || !key.value) {
      return unavailable();
    }
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    atomicWrite(file, JSON.stringify({ version: 2, baseUrl, key }), 0o600, false);
    if (platform !== 'win32') fs.chmodSync(file, 0o600);
    return { baseUrl, keySaved: true };
  }

  function clear() {
    try { fs.unlinkSync(file); }
    catch (error) { if (error.code !== 'ENOENT') return unavailable(); }
    return { baseUrl: '', keySaved: false };
  }

  return Object.freeze({ readRecord, load, metadata, save, clear });
}

module.exports = { createCloudDirectSettingsStore, KEY_RE };
