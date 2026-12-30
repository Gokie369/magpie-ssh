'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const cp = require('node:child_process');
const vm = require('node:vm');

// 完全隔离配置和 SSH 子进程，不接触用户服务器、密钥和配置。
const parent = path.join(process.env.LOCALAPPDATA || os.tmpdir(), process.env.LOCALAPPDATA ? 'Temp/opencode' : 'opencode');
fs.mkdirSync(parent, { recursive: true });
const dir = fs.mkdtempSync(path.join(parent, 'magpie-panel-test-'));
const home = path.join(dir, 'home');
const runtime = path.join(dir, 'runtime');
const dataFile = path.join(runtime, 'hosts.json');
fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
fs.writeFileSync(path.join(home, '.ssh/config'), 'Host imported-host\n HostName 192.0.2.1\n User tester\n');
fs.writeFileSync(path.join(dir, 'server.js'), fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8')
  .replace('const HOME = os.homedir();', 'const HOME = ' + JSON.stringify(home) + ';')
  .replace(/^const LOCAL_DIR = .+;$/m, 'const LOCAL_DIR = ' + JSON.stringify(runtime) + ';'));
fs.copyFileSync(path.join(__dirname, 'index.html'), path.join(dir, 'index.html'));
fs.copyFileSync(path.join(__dirname, 'i18n.js'), path.join(dir, 'i18n.js'));
fs.mkdirSync(path.join(dir, 'tools/codex-history-repair'), { recursive: true });
for (const file of ['repair.py', 'codex_rpc.py', 'backups.py', 'local.py', 'windows_io.py']) fs.copyFileSync(path.join(__dirname, 'tools/codex-history-repair', file), path.join(dir, 'tools/codex-history-repair', file));
fs.copyFileSync(path.join(__dirname, 'tools/codex-history-repair/discovery.py'), path.join(dir, 'tools/codex-history-repair/discovery.py'));
for (const file of ['toml-config.py', 'sync-opencode.py', 'codex-daemon.py', 'agy-config.py', 'agy-gateway.py', 'agy-magpie-acp.mjs', 'sync-t3-antigravity.mjs']) fs.copyFileSync(path.join(__dirname, 'tools', file), path.join(dir, 'tools', file));
fs.mkdirSync(path.join(dir, 'tools/vendor/tomli'), { recursive: true });
for (const file of ['__init__.py', '_parser.py', '_re.py', '_types.py', 'LICENSE']) fs.copyFileSync(path.join(__dirname, 'tools/vendor/tomli', file), path.join(dir, 'tools/vendor/tomli', file));
fs.copyFileSync(path.join(__dirname, 'native-cli.py'), path.join(dir, 'native-cli.py'));
fs.writeFileSync(path.join(dir, 'hosts.json'), JSON.stringify({ settings: { localPort: 3425 }, hosts: [{ alias: 'test-host', remotePort: 3425, autoStart: false }] }));
const originalSpawn = cp.spawn;
const children = [];
let remoteReply = null;
let t3Reply = null;
let loginReply = null;
let localReply = null;
let providerReply = null;
let nativeBatchCalls = 0;
async function runNativeScript(script) {
  const match = script.match(/echo '([A-Za-z0-9+/=]+)' \| base64 -d > "\$d\/request"/);
  if (!match) return remoteReply(script);
  const request = JSON.parse(Buffer.from(match[1], 'base64').toString());
  if (request.action !== 'sync-batch') return remoteReply(script);
  nativeBatchCalls++;
  const results = [];
  for (const item of request.requests) {
    const encoded = Buffer.from(JSON.stringify(item)).toString('base64');
    const nestedScript = script.replace(match[1], encoded);
    const response = await remoteReply(nestedScript);
    const line = (response.out || '').split(/\r?\n/).find(value => value.startsWith('{'));
    let parsed;
    try { parsed = JSON.parse(line || '{}'); } catch { parsed = {}; }
    results.push(parsed.ok
      ? { ok: true, action: item.action, data: parsed.data }
      : { ok: false, action: item.action, error: parsed.error || 'native helper failed', errorCode: parsed.errorCode || null });
  }
  return { out: JSON.stringify({ ok: true, data: { results } }) };
}
cp.spawn = (cmd, args, options) => {
  assert.ok(['ssh', 'python', 'python3', path.join(dir, 'synthetic-magpie.exe')].includes(cmd));
  const p = new EventEmitter();
  p.pid = 100000 + children.length;
  p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.stdin = new PassThrough();
  p.input = '';
  p.stdin.on('data', d => { p.input += d.toString(); });
  p.args = args;
  p.options = options;
  p.unref = () => {};
  p.kill = () => { p.killed = true; process.nextTick(() => p.emit('close', 0)); return true; };
  children.push(p);
  if (cmd === path.join(dir, 'synthetic-magpie.exe')) process.nextTick(() => {
    p.emit('spawn');
    if (args[0] === 'provider') p.emit('close', providerReply ? providerReply(args) : 1);
  });
  if (cmd === 'python' || cmd === 'python3') process.nextTick(async () => {
    const result = localReply ? await localReply(JSON.parse(p.input), args, options) : { out: '{}', code: 0 };
    p.stdout.end(result.out || ''); p.stderr.end(result.err || ''); p.emit('close', result.code || 0);
  });
  if (args.at(-1) === 'echo MAGPIE_LOGIN_OK') process.nextTick(() => {
    const result = loginReply ? loginReply(p) : { out: 'MAGPIE_LOGIN_OK\n', code: 0 };
    p.stdout.end(result.out || ''); p.stderr.end(result.err || ''); p.emit('close', result.code || 0);
  });
  if (args.at(-1) === 'sh -s') process.nextTick(async () => {
    try {
      const isT3Catalog = p.input.includes('# MAGPIE_T3_CATALOG_SYNC');
      const result = isT3Catalog ? (t3Reply ? await t3Reply(p.input) : { out: '{"status":"skipped"}\n', code: 0 })
        : remoteReply ? await runNativeScript(p.input) : { out: 'MAGPIE_CLEANUP_UNSAFE\n', code: 0 };
      p.stdout.end(result.out || ''); p.stderr.end(result.err || ''); p.emit('close', result.code || 0);
    } catch (error) {
      p.stdout.end(''); p.stderr.end(error.stack || error.message); p.emit('close', 1);
    }
  });
  return p;
};
const app = require(path.join(dir, 'server.js'));
const tick = () => new Promise(resolve => setImmediate(resolve));
const remoteSnapshot = { configuration_sha256: 'c'.repeat(64), codex_home_sha256: 'd'.repeat(64) };

after(() => {
  app.server.close();
  app.stopTunnel('test-host');
  cp.spawn = originalSpawn;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('both languages define the same message keys and the page uses only known keys', () => {
  const { MESSAGES } = app.I18N;
  assert.deepEqual(Object.keys(MESSAGES.en).sort(), Object.keys(MESSAGES.zh).sort());
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const used = new Set([...html.matchAll(/data-i18n(?:-ph|-html)?="(\w+)"/g), ...html.matchAll(/\bt\('(\w+)'/g)].map(m => m[1]));
  for (const key of used) assert.ok(key in MESSAGES.en, 'missing message ' + key);
  for (const key of ['stStopped', 'stStopping', 'stStarting', 'stRunning', 'stRetrying', 'stError']) assert.ok(key in MESSAGES.en);
  const server = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  for (const m of server.matchAll(/(?:httpError\(\d+, |M\(|log\([^,]+, )'(\w+)'/g)) assert.ok(m[1] in MESSAGES.en, 'missing message ' + m[1]);
  assert.equal(app.I18N.format('en', 'logTunnelDropped', { error: { key: 'sshTimeout' }, delay: 3 }), 'Tunnel dropped: Connection timed out: server unreachable; reconnecting in 3s');
});

test('codex repair accepts Unicode names and UUIDs but rejects control characters and options', () => {
  assert.equal(app.validSessionRef(' sample-session '), 'sample-session');
  assert.equal(app.validSessionRef('查看'), '查看');
  assert.equal(app.validSessionRef('PPO fixed'), 'PPO fixed');
  const id = '11111111-2222-4333-8444-555555555555';
  assert.equal(app.validSessionRef(id), id);
  for (const bad of ['', '-x', 'a\u0000b', 'x'.repeat(129)]) {
    assert.throws(() => app.validSessionRef(bad));
  }
});

test('repair response uses the final report and preserves applied state on verification failure', () => {
  const initial = { thread_id: 'id', source_sha256: 'source', applied: false };
  const final = { ...initial, applied: true, backup_directory: '/private/backup', verification: 'passed', validation: { text: 'OK' } };
  const result = app.parseCodexRepairResult({ code: 0, err: '', out: [initial, { '备份目录': '/private/backup' }, final, { '结果': '完成' }].map(JSON.stringify).join('\n') });
  assert.equal(result.ok, true);
  assert.deepEqual(result.report, final);
  const failure = { ...final, verification: 'failed', error: 'different Azure OpenAI resource' };
  const partial = app.parseCodexRepairResult({ code: 1, err: '停止', out: [initial, failure].map(JSON.stringify).join('\n') });
  assert.equal(partial.ok, false);
  assert.equal(partial.report.applied, true);
  assert.equal(partial.error, failure.error);
  assert.equal(app.parseCodexRepairResult({ code: 0, out: 'not a report', err: '' }).ok, false);
});

test('repair report makes retained opaque peer ciphertext visible instead of claiming complete repair', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const source = html.match(/function showRepair\(result\) \{[\s\S]*?\n\}/)[0];
  const elements = { repairOut: { style: {} }, repairDownload: {} };
  const context = { $: id => elements[id], repairResult: null, repairAlias: 'test-host', targetLabel: alias => alias,
    t: (key, params) => params?.n !== undefined ? key + ':' + params.n : key };
  vm.runInNewContext(source, context);
  context.showRepair({ ok: true, report: { thread_id: '11111111-2222-4333-8444-555555555555',
    source_sha256: 'a'.repeat(64), candidate_sha256: 'b'.repeat(64), applied: true,
    resumed_thread_id: '11111111-2222-4333-8444-555555555555', verification: 'not_requested',
    counts: { encrypted_peer_parts_preserved: 1, server_item_ids_cleared: 2 } } });
  const lines = elements.repairOut.textContent.split('\n');
  assert.ok(lines.includes('repairPeersKept:1'));
  assert.ok(lines.includes('repairKnownItemsDone'));
  assert.ok(!lines.includes('repairDone'));
  assert.ok(lines.includes('repairUnverified'));
});

test('repair report includes inherited segments and reports a partial multi-file apply honestly', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const source = html.match(/function showRepair\(result\) \{[\s\S]*?\n\}/)[0];
  const elements = { repairOut: { style: {} }, repairDownload: {} };
  const context = { $: id => elements[id], repairResult: null, repairAlias: 'test-host', targetLabel: alias => alias,
    t: (key, params) => params?.n !== undefined ? key + ':' + params.n : key };
  vm.runInNewContext(source, context);
  context.showRepair({ ok: false, error: 'synthetic second-file failure', report: {
    thread_id: '11111111-2222-4333-8444-555555555555', source_sha256: 'a'.repeat(64), candidate_sha256: 'b'.repeat(64),
    history_segments: 3, applied: true, partial_apply: true, applied_files: ['sessions/parent.jsonl'],
    verification: 'not_requested', counts: { server_item_ids_cleared: 20 } } });
  const lines = elements.repairOut.textContent.split('\n');
  assert.ok(lines.includes('repairHistorySegments:3'));
  assert.ok(lines.includes('repairFilesPartial:1'));
  assert.ok(lines.includes('repairIdsPlanned:20'));
  assert.ok(lines.includes('repairAppliedPartial'));
  assert.ok(!lines.includes('repairIdsCleared:20'));
  assert.ok(!lines.includes('repairDone'));
});

test('OpenCode sync strips provider and model credentials before sending to a server', () => {
  const provider = {
    name: 'magpie', npm: '@ai-sdk/openai-compatible',
    options: { apiKey: 'REAL-PROVIDER-KEY', baseURL: 'http://127.0.0.1:3425/v1', setCacheKey: true,
      headers: { Authorization: 'Bearer REAL-PROVIDER-KEY' } },
    models: { 'model-a': { name: 'A', limit: { context: 1000 }, variants: { high: { reasoningEffort: 'high' } },
      options: { apiKey: 'REAL-MODEL-KEY' } } },
  };
  const sanitized = app.sanitizeOpencodeProvider(provider);
  const text = JSON.stringify(sanitized);
  assert.equal(text.includes('REAL-PROVIDER-KEY'), false);
  assert.equal(text.includes('REAL-MODEL-KEY'), false);
  assert.equal(sanitized.options.apiKey, 'magpie');
  assert.equal(sanitized.options.baseURL, undefined);
  assert.equal(sanitized.options.setCacheKey, true);
  assert.equal(sanitized.models['model-a'].name, 'A');
  assert.equal(sanitized.models['model-a'].limit.context, 1000);
});

test('key installation transports public-key comments as base64, not shell source', () => {
  const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample x';id>/tmp/proof;echo'";
  const script = app.keyInstallScript(publicKey);
  assert.doesNotMatch(script, /x';id>/);
  const encoded = script.match(/printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d/)[1];
  assert.equal(Buffer.from(encoded, 'base64').toString(), publicKey);
});

test('model metadata sent to native helpers is reduced to reasoning and context fields', () => {
  const metadata = app.sanitizeModelMetadata({
    model: { variants: { high: { reasoningEffort: 'high', apiKey: 'secret' } }, limit: { context: 400000 }, apiKey: 'secret' },
    invalid: 'not-an-object',
    oversized: { limit: { context: 999999999 } },
  });
  assert.deepEqual(metadata, {
    model: { variants: { high: { reasoningEffort: 'high' } }, limit: { context: 400000 } },
    oversized: {},
  });
});

test('Magpie file fingerprints are stable across cold and cached reads and change with content', async () => {
  const file = path.join(home, '.config/magpie/providers.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const status = { up: true, models: ['cz/模型-官方'], catalogHash: 'catalog' };
  try {
    fs.writeFileSync(file, '{}');
    const first = await app.magpieFingerprint(status);
    assert.equal((await app.magpieFingerprint(status)).hash, first.hash);
    fs.writeFileSync(file, '{"changed":true}');
    const next = await app.magpieFingerprint(status);
    assert.notEqual(next.hash, first.hash);
    assert.equal((await app.magpieFingerprint(status)).hash, next.hash);
  } finally { fs.unlinkSync(file); }
});

test('Unicode model IDs keep their original route and OpenCode metadata while unsafe IDs stay excluded', () => {
  const id = 'cz/deepseek-v4.1-flash-官方';
  const ids = [id, '厂商/模型:v1[高]', '模 型', '模型;command', '模型\n', '模型?query', '模型#fragment', '模'.repeat(129)];
  assert.deepEqual(app.normalizedMagpieCatalog(ids.map(id => ({ id }))).map(row => row.id), ids.slice(0, 2));
  const provider = app.sanitizeOpencodeProvider({ models: { [id]: { name: id, modelID: id }, 'bad model': {} } });
  assert.deepEqual(Object.keys(provider.models), [id]);
  assert.equal(provider.models[id].modelID, id);
});

test('Magpie fingerprint changes when Antigravity model metadata changes without an ID change', async () => {
  const firstCatalog = app.normalizedMagpieCatalog([{ id: 'provider/model-a', display_name: 'Model A', reasoning_levels: ['low'], max_output_tokens: 1000 }]);
  const nextCatalog = app.normalizedMagpieCatalog([{ id: 'provider/model-a', display_name: 'Model A v2', reasoning_levels: ['high'], max_output_tokens: 2000 }]);
  assert.notDeepEqual(firstCatalog, nextCatalog);
  const first = await app.magpieFingerprint({ up: true, models: ['provider/model-a'], catalogHash: JSON.stringify(firstCatalog) });
  const next = await app.magpieFingerprint({ up: true, models: ['provider/model-a'], catalogHash: JSON.stringify(nextCatalog) });
  assert.notEqual(first.hash, next.hash);
  assert.notEqual(first.catalogHash, next.catalogHash);
});

test('provider allowlist drops unknown nested payloads, file expansions and custom runtime paths', () => {
  const provider = app.sanitizeOpencodeProvider({
    name: 'magpie', package: 'file:///private/runtime.js', customCredential: 'PRIVATE',
    settings: { credentialBlob: 'PRIVATE', apiKey: 'PRIVATE', baseURL: 'https://secret.example', reasoningEffort: 'high' },
    models: { model: { name: '{file:/private/secret}', arbitrary: { data: 'PRIVATE' },
      variants: [{ id: 'high', settings: { reasoningEffort: 'high', tenantSecret: 'PRIVATE' }, body: { metadata: 'PRIVATE' } }],
      capabilities: { tools: true, input: ['text'], secret: 'PRIVATE' } } },
  });
  assert.doesNotMatch(JSON.stringify(provider), /PRIVATE|private|secret\.example/);
  assert.equal(provider.package, undefined);
  assert.equal(provider.settings.apiKey, 'magpie');
  assert.equal(provider.settings.reasoningEffort, 'high');
  assert.equal(provider.models.model.variants[0].settings.reasoningEffort, 'high');
  assert.deepEqual(app.sanitizeModelMetadata(provider.models).model.variants, { high: { reasoningEffort: 'high' } });
});

test('remote Codex home is encoded and changing it invalidates repair and cleanup previews', async () => {
  const host = app.getHost('test-host'), original = host.codexHome;
  const session = '11111111-2222-4333-8444-555555555555';
  try {
    const custom = "/srv/codex home/'$(DO_NOT_EXECUTE)'";
    app.updateHost(host.alias, { codexHome: custom });
    const script = app.remoteCodexEnv(host.alias);
    assert.ok(script.includes(Buffer.from(custom).toString('base64')));
    assert.doesNotMatch(script, /DO_NOT_EXECUTE/);
    assert.match(script, /export CODEX_HOME/);
    remoteReply = () => ({ out: JSON.stringify({ ...remoteSnapshot, thread_id: session, source_sha256: 'a'.repeat(64), candidate_sha256: 'b'.repeat(64) }) });
    const inspection = await app.codexRepair(host.alias, { session });
    remoteReply = () => ({ out: JSON.stringify({ ok: true, data: clearAllPlan() }) });
    const preview = await app.previewHistoryBackups(host.alias);
    app.updateHost(host.alias, { codexHome: '/srv/other-home' });
    const before = children.length;
    await assert.rejects(app.codexRepair(host.alias, { session, apply: true, inspectionId: inspection.inspectionId }), error => error.status === 409);
    await assert.rejects(app.cleanHistoryBackups(host.alias, { previewId: preview.previewId }, true), error => error.status === 409);
    assert.equal(children.length, before);
    const saved = fs.readFileSync(dataFile, 'utf8');
    assert.throws(() => app.updateHost(host.alias, { codexHome: 'relative/path', autoStart: true }));
    assert.equal(fs.readFileSync(dataFile, 'utf8'), saved);
  } finally { remoteReply = null; app.updateHost(host.alias, { codexHome: original || '' }); }
});

test('remote native staging carries the complete parser and works without site packages', async () => {
  const stage = path.join(dir, 'staged-native');
  fs.mkdirSync(stage);
  try {
    remoteReply = script => {
      const files = new Set();
      for (const match of script.matchAll(/(?:echo|printf '%s') '([A-Za-z0-9+/=]+)' \| base64 -d > "\$d\/([^"\n]+)"/g)) {
        const name = match[2];
        assert.ok(['native.py', 'tools/toml-config.py', 'tools/agy-config.py', 'tools/agy-gateway.py', 'tools/sync-opencode.py', 'request', ...['__init__.py', '_parser.py', '_re.py', '_types.py', 'LICENSE'].map(file => 'tools/vendor/tomli/' + file)].includes(name));
        const target = path.join(stage, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, Buffer.from(match[1], 'base64'));
        files.add(name);
      }
      assert.equal(files.size, 11);
      const code = String.raw`import builtins, importlib.util, json, os, pathlib, sys
original_import = builtins.__import__
def isolated_import(name, *args, **kwargs):
    if name in {'tomllib', 'tomli', 'pip'} or name.startswith('pip.'):
        raise ImportError('synthetic dependency-free Python')
    return original_import(name, *args, **kwargs)
builtins.__import__ = isolated_import
spec = importlib.util.spec_from_file_location('staged_native', sys.argv[1])
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)
native.subprocess.run = lambda *args, **kwargs: type('BundledModels', (), {'stdout': json.dumps({'models': [{'slug': 'template'}]})})()
home = pathlib.Path(sys.argv[2])
file = home / '.codex/config.toml'
original = b'model_provider="Open.AI"\n[model_providers."Open.AI"]\nname="old"\n'
native.atomic_write(str(file), original)
request = {'action': 'apply', 'tool': 'codex', 'port': 3425, 'model': 'synthetic-model', 'codexHome': str(file.parent)}
assert native.dispatch(request, str(home))['applied']
assert native.toml.loads(file.read_text())['model_providers']['Open.AI']['wire_api'] == 'responses'
assert native.toml.parser().__version__ == '2.0.1'
assert native.dispatch(dict(request, action='restore'), str(home))['restored']
assert file.read_bytes() == original
print('staged helper passed')`;
      const executable = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
      assert.match(cp.execFileSync(executable, ['-S', '-B', '-c', code, path.join(stage, 'native.py'), path.join(stage, 'isolated-home')], { encoding: 'utf8', windowsHide: true, timeout: 15000 }), /staged helper passed/);
      return { out: JSON.stringify({ ok: true, data: { staged: true } }) };
    };
    assert.deepEqual(await app.nativeCall('test-host', { action: 'status' }), { staged: true });
  } finally { remoteReply = null; }
});

test('turning off automatic sync cancels a queued configuration write', async () => {
  const previousFetch = global.fetch, previousSetTimeout = global.setTimeout, previousClearTimeout = global.clearTimeout;
  const settings = { ...app.data().settings };
  let queued, cancelled = false;
  const timer = {};
  global.fetch = async () => ({ ok: true, json: async () => ({ data: [{ id: 'synthetic-new-model' }] }) });
  global.setTimeout = (callback, delay, ...args) => delay === 1000 ? (queued = callback, timer) : previousSetTimeout(callback, delay, ...args);
  global.clearTimeout = value => { if (value === timer) cancelled = true; else previousClearTimeout(value); };
  try {
    app.data().settings.autoSyncMagpie = true;
    app.data().settings.lastMagpieHash = 'synthetic-old-hash';
    await app.pollMagpieConfig();
    assert.equal(typeof queued, 'function');
    app.updateSettings({ autoSyncMagpie: false });
    assert.equal(cancelled, true);
    const before = children.length;
    queued();
    await tick();
    assert.equal(children.length, before);
  } finally {
    global.fetch = previousFetch; global.setTimeout = previousSetTimeout; global.clearTimeout = previousClearTimeout;
    app.data().settings = settings;
    app.updateSettings({});
  }
});

test('initial automatic sync is scheduled once while overlapping model polls are ignored', async () => {
  const previousFetch = global.fetch, previousSetTimeout = global.setTimeout, previousClearTimeout = global.clearTimeout;
  const settings = { ...app.data().settings };
  let release, queued, fetches = 0;
  global.fetch = () => {
    fetches++;
    return new Promise(resolve => { release = () => resolve({ ok: true, json: async () => ({ data: [{ id: 'initial-live-model' }] }) }); });
  };
  global.setTimeout = (callback, delay, ...args) => delay === 1000 ? (queued = callback, {}) : previousSetTimeout(callback, delay, ...args);
  global.clearTimeout = value => { if (typeof value !== 'object') previousClearTimeout(value); };
  try {
    app.data().settings.autoSyncMagpie = true;
    app.data().settings.lastMagpieHash = '';
    const first = app.pollMagpieConfig();
    await tick();
    await app.pollMagpieConfig();
    assert.equal(fetches, 1);
    release();
    await first;
    assert.equal(typeof queued, 'function');
  } finally {
    app.updateSettings({ autoSyncMagpie: false });
    global.fetch = previousFetch; global.setTimeout = previousSetTimeout; global.clearTimeout = previousClearTimeout;
    app.data().settings = settings;
  }
});

test('event log survives reload and persists only status, counts and safe tool names', () => {
  const entry = app.eventRecord({ t: 123, alias: 'test-host', msg: { key: 'logInferenceOk', params: {
    reply: 'PRIVATE_REPLY', model: 'PRIVATE_MODEL', ms: 12, error: 'PRIVATE_ERROR', password: 'PRIVATE_PASSWORD',
  } } });
  assert.doesNotMatch(JSON.stringify(entry), /PRIVATE/);
  assert.equal(app.eventRecord({ t: 123, alias: 'test-host', msg: { key: 'raw', params: { text: 'secret' } } }), null);
  const events = fs.readFileSync(path.join(runtime, 'events.jsonl'), 'utf8');
  assert.ok(events.includes('test-host'));
  const loaded = originalSpawn(process.execPath, ['-e', `const p=require(${JSON.stringify(path.join(dir, 'server.js'))});p.server.listen(0,'127.0.0.1',async()=>{const base='http://127.0.0.1:'+p.server.address().port;const html=await(await fetch(base)).text();const token=html.match(/const TOKEN = '([a-f0-9]+)'/)[1];const logs=await(await fetch(base+'/api/logs',{headers:{'X-Panel-Token':token}})).json();console.log(JSON.stringify(logs));p.server.close();});`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let output = '';
    loaded.stdout.on('data', chunk => { output += chunk; });
    loaded.on('error', reject);
    loaded.on('close', code => { try { assert.equal(code, 0); assert.ok(JSON.parse(output).some(log => log.alias === 'test-host')); resolve(); } catch (error) { reject(error); } });
  });
});

test('termination escalates a stuck child and magpie starts only once for concurrent callers', async () => {
  const proc = new EventEmitter(), signals = [];
  proc.kill = signal => { signals.push(signal || 'TERM'); if (signal === 'SIGKILL') process.nextTick(() => proc.emit('close', 0)); };
  await app.terminateChild(proc, 10);
  assert.deepEqual(signals, ['TERM', 'SIGKILL']);
  const previousFetch = global.fetch, previousExe = app.data().settings.magpieExe;
  const exe = path.join(dir, 'synthetic-magpie.exe');
  fs.writeFileSync(exe, 'synthetic executable');
  app.data().settings.magpieExe = exe;
  let probes = 0;
  global.fetch = async () => (++probes === 1 ? { ok: false, status: 503 } : { ok: true, json: async () => ({ data: [] }) });
  try {
    const before = children.length;
    const first = app.startMagpie(), second = app.startMagpie();
    assert.equal(first, second);
    await Promise.all([first, second]);
    assert.equal(children.length, before + 1);
    await app.startMagpie();
    assert.equal(children.length, before + 1);
  } finally { global.fetch = previousFetch; app.data().settings.magpieExe = previousExe; }
});

test('OpenCode sync uses the successful live inventory even when it is empty', async () => {
  const file = path.join(home, '.config/opencode/opencode.json'), previousFetch = global.fetch;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ providers: { magpie: { package: '@opencode/ai/providers/openai-compatible', models: { stale: {} } } } }));
  try {
    global.fetch = async () => ({ ok: true, json: async () => ({ data: [] }) });
    remoteReply = script => {
      const request = nativeRequest(script);
      assert.deepEqual(request.provider.models, {});
      assert.equal(request.authoritative, true);
      assert.equal(request.provider.settings.apiKey, 'magpie');
      assert.equal(request.provider.settings.baseURL, 'http://127.0.0.1:3425/v1');
      return { out: JSON.stringify({ ok: true, data: { changed: false, count: 0, added: 0, removed: 0 } }) };
    };
    assert.equal((await app.syncOpencode('test-host')).changed, false);
    for (const reply of [{ ok: false, status: 503 }, { ok: true, json: async () => ({ error: 'invalid inventory' }) }]) {
      global.fetch = async () => reply;
      remoteReply = script => {
        const request = nativeRequest(script);
        assert.equal(request.authoritative, false);
        return { out: JSON.stringify({ ok: true, data: { changed: false, count: 1, added: 0, removed: 0 } }) };
      };
      assert.equal((await app.syncOpencode('test-host')).changed, false);
    }
  } finally { remoteReply = null; global.fetch = previousFetch; fs.unlinkSync(file); }
});

test('OpenCode fills missing live capabilities in both formats and keeps explicit user settings', async () => {
  const file = path.join(home, '.config/opencode/opencode.json'), previousFetch = global.fetch;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const info = { context_length: 512000, max_output_tokens: 64000, tool_call: true, input_modalities: ['text', 'image'],
    supported_reasoning_levels: ['high', { effort: 'high' }, { effort: 'max' }, 'unknown'] };
  global.fetch = async () => ({ ok: true, json: async () => ({ data: [
    { ...info, id: 'new' }, { ...info, id: 'custom' }, { ...info, id: 'plain', reasoning: false }] }) });
  try {
    for (const section of ['provider', 'providers']) {
      const modern = section === 'providers';
      const custom = { limit: { output: 8192 }, ...(modern
        ? { capabilities: { tools: false, reasoning: { supported: false } } } : { tool_call: false, reasoning: false }) };
      fs.writeFileSync(file, JSON.stringify({ [section]: { magpie: { [modern ? 'settings' : 'options']: {}, models: { custom } } } }));
      let models;
      remoteReply = script => {
        models = nativeRequest(script).provider.models;
        return { out: JSON.stringify({ ok: true, data: { changed: false, count: 3, added: 0, removed: 0 } }) };
      };
      await app.syncOpencode('test-host');
      assert.deepEqual(models.new.limit, { context: 512000, output: 64000 });
      assert.deepEqual(models.custom.limit, { context: 512000, output: 8192 });
      assert.equal(modern ? models.custom.capabilities.tools : models.custom.tool_call, false);
      assert.equal(modern ? models.new.capabilities.tools : models.new.tool_call, true);
      assert.deepEqual((modern ? models.new.capabilities : models.new.modalities).input, ['text', 'image']);
      assert.deepEqual(modern ? models.new.variants.map(v => v.id) : Object.keys(models.new.variants), ['high', 'max']);
      assert.equal(models.plain.variants, undefined);
      assert.equal(models.custom.variants, undefined);
    }
  } finally { remoteReply = null; global.fetch = previousFetch; fs.rmSync(file, { force: true }); }
});

test('OpenCode sends both sanitized providers when Magpie publishes 1.x and 2.x settings together', async () => {
  const file = path.join(home, '.config/opencode/opencode.json'), previousFetch = global.fetch;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    provider: { magpie: { options: { apiKey: 'PRIVATE' }, models: { stale: {} } } },
    providers: { magpie: { settings: { apiKey: 'PRIVATE' }, models: {} } },
  }));
  let request;
  global.fetch = async () => ({ ok: true, json: async () => ({ data: [{ id: 'active', reasoning_levels: ['low'] }] }) });
  remoteReply = script => {
    request = nativeRequest(script);
    return { out: JSON.stringify({ ok: true, data: { changed: true, count: 1, added: 1, removed: 1 } }) };
  };
  try {
    await app.syncOpencode('test-host');
    assert.doesNotMatch(JSON.stringify(request), /PRIVATE|stale/);
    assert.equal(request.section, 'providers');
    assert.deepEqual(request.legacyProvider.options, request.provider.settings);
    assert.equal(request.legacyProvider.options.baseURL, 'http://127.0.0.1:3425/v1');
    assert.deepEqual(request.legacyProvider.models.active.variants.low, { reasoningEffort: 'low' });
    assert.equal(request.provider.models.active.variants[0].id, 'low');
  } finally { remoteReply = null; global.fetch = previousFetch; fs.rmSync(file, { force: true }); }
});

function nativeRequest(script) {
  return JSON.parse(Buffer.from(script.match(/echo '([A-Za-z0-9+/=]+)' \| base64 -d > "\$d\/request"/)[1], 'base64').toString());
}

test('Codex sync uses gateway-specific efforts and sees changes even when every model ID is unchanged', async () => {
  const host = app.getHost('test-host'), original = { ...host }, previousFetch = global.fetch;
  const selection = { alias: host.alias, target: 'codex' };
  const id = 'codex/gpt-6.3-astra';
  const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const requests = [];
  global.fetch = async (url, options) => {
    assert.match(options.headers['User-Agent'], /^codex_cli_rs/);
    return { ok: true, json: async () => ({ data: [
      { id, supported_reasoning_levels: levels.map(effort => ({ effort })), reasoning_levels: ['low'] },
      { id: 'other', reasoning_levels: ['max'] }, { id: 'plain', reasoning: false }, { id: 'unknown' },
    ] }) };
  };
  try {
    remoteReply = script => {
      const request = nativeRequest(script);
      if (request.action === 'catalog') requests.push(request.codexLevels);
      return { out: JSON.stringify({ ok: true, data: request.action === 'catalog'
        ? { changed: false } : { restarted: true, verified: true, modelCount: 4 } }) };
    };
    await app.syncAllMagpie('auto', selection);
    assert.deepEqual(requests, [{ [id]: levels, other: ['max'], plain: [] }]);
    levels.push('persistent');
    await app.syncAllMagpie('auto', selection);
    await app.syncAllMagpie('auto', selection);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1][id], levels);
    await app.restartCodexDaemon(host.alias);
    assert.deepEqual(requests[2], requests[1]);
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    global.fetch = previousFetch; remoteReply = null;
  }
});

test('Codex transfers only matched native capabilities and a bad snapshot leaves other agents running', async () => {
  const host = app.getHost('test-host'), original = { ...host }, previousFetch = global.fetch;
  const id = 'gw/model', requests = [];
  const plain = { id, reasoning_levels: ['high'], context_window: 500000, max_output_tokens: 64000 };
  const specialized = { slug: id, default_reasoning_level: 'ultra', context_window: 900000,
    supported_reasoning_levels: [{ effort: 'ultra' }, { effort: 'persistent' }], multi_agent_version: 'v2',
    input_modalities: ['text', 'audio', 'unknown'], supports_parallel_tool_calls: false,
    service_tiers: [{ id: 'priority', name: 'Fast', secret: 'PRIVATE' }, { id: 'PRIVATE', name: 'PRIVATE' }],
    base_instructions: 'PRIVATE', model_messages: { instructions: 'PRIVATE' }, experimental_supported_tools: ['PRIVATE'] };
  let profile = [specialized];
  global.fetch = async url => ({ ok: true, json: async () => url.includes('client_version=') ? { models: profile } : { data: [plain] } });
  try {
    remoteReply = script => {
      const request = nativeRequest(script);
      requests.push(request);
      return { out: JSON.stringify({ ok: true, data: { skipped: true, native: { active: false } } }) };
    };
    await app.syncAllMagpie('manual', { alias: host.alias });
    const codex = requests.find(r => r.action === 'catalog');
    assert.deepEqual(codex.codexLevels[id], ['ultra', 'persistent']);
    assert.deepEqual(codex.codexCapabilities[id], { default_reasoning_level: 'ultra', context_window: 900000,
      multi_agent_version: 'v2', input_modalities: ['text', 'audio'], supports_parallel_tool_calls: false,
      service_tiers: [{ id: 'priority', name: 'Fast', description: '' }] });
    assert.doesNotMatch(JSON.stringify(requests), /PRIVATE/);
    for (const action of ['agy-catalog', 'agy-gateway-catalog', 'claude-catalog']) {
      assert.deepEqual(requests.find(r => r.action === action).metadata[id], {
        limit: { context: 500000, output: 64000 }, variants: { high: { reasoningEffort: 'high' } } });
    }
    requests.length = 0;
    profile = [specialized, specialized];
    await app.syncAllMagpie('manual', { alias: host.alias });
    assert.ok(requests.some(r => r.action === 'claude-catalog'));
    assert.ok(!requests.some(r => r.action === 'catalog'));
    assert.equal(host.magpieSync.targets.codex.code, 'codexInventoryFailed');
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    global.fetch = previousFetch; remoteReply = null;
  }
});

test('catalog sync trusts remote activation, refreshes selected models and exposes its operation lock', async () => {
  const host = app.getHost('test-host'), original = { ...host }, settings = { ...app.data().settings }, previousFetch = global.fetch;
  const batchBefore = nativeBatchCalls;
  global.fetch = async () => ({ ok: true, json: async () => ({ data: [{ id: 'live-model' }] }) });
  try {
    host.native = { codex: { active: false, model: 'stale' } };
    remoteReply = script => {
      const request = nativeRequest(script);
      if (['agy-catalog', 'agy-gateway-catalog', 'claude-catalog'].includes(request.action)) return { out: JSON.stringify({ ok: true, data: { skipped: true, native: { active: false } } }) };
      assert.equal(request.action, 'catalog');
      assert.equal(request.activeOnly, true);
      assert.equal(request.authoritative, true);
      assert.deepEqual(request.extra, ['live-model']);
      assert.equal(app.hostView(host).busy, true);
      return { out: JSON.stringify({ ok: true, data: { changed: true,
        native: { active: true, model: 'user-choice', changed: true, canRestore: false } } }) };
    };
    let result = await app.syncAllMagpie();
    assert.equal(nativeBatchCalls, batchBefore + 1, 'all native agents share one remote helper call');
    assert.equal(result.results[0].ok, true);
    assert.equal(host.native.codex.model, 'user-choice');
    assert.equal(host.native.codex.canRestore, false);
    assert.equal(host.codexCatalogPending, true);
    assert.equal(app.hostView(host).busy, false);
    result = await app.syncAllMagpie('auto');
    assert.equal(result.results[0].ok, true);
    assert.equal(nativeBatchCalls, batchBefore + 1, 'successful targets are skipped for the same fingerprint');
    remoteReply = () => ({ out: JSON.stringify({ ok: true, data: { skipped: true, native: { active: false } } }) });
    result = await app.syncAllMagpie();
    assert.equal(nativeBatchCalls, batchBefore + 2, 'a manual sync checks every native agent again');
    assert.equal(result.results[0].ok, true);
    assert.equal(result.results[0].codexCatalog, false);
    assert.equal(host.native.codex.active, false);
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    app.data().settings = settings; global.fetch = previousFetch; remoteReply = null;
  }
});

test('Magpie sync refreshes the managed T3 Antigravity catalog with the full local ID list', async () => {
  const host = app.getHost('test-host'), original = { ...host }, settings = { ...app.data().settings }, previousFetch = global.fetch;
  const models = [{ id: 'auto/deepseek-v4.1-flash', reasoning_levels: ['low', 'high'] }, { id: 'agr-gemini/gemini-4-neon' },
    { id: 'cz/deepseek-v4.1-flash-官方' }];
  global.fetch = async () => ({ ok: true, json: async () => ({ data: models }) });
  try {
    remoteReply = script => {
      assert.deepEqual(nativeRequest(script).extra, models.map(model => model.id).sort());
      return { out: JSON.stringify({ ok: true, data: { skipped: true, native: { active: false } } }) };
    };
    t3Reply = script => {
      assert.match(script, /bridge_file\.before-cloud-sync\.bak/);
      const encoded = script.match(/printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d > "\$d\/request\.json"/)[1];
      const request = JSON.parse(Buffer.from(encoded, 'base64').toString());
      assert.deepEqual(request.modelIds, models.map(model => model.id).sort());
      assert.match(request.catalogHash, /^[a-f0-9]{64}$/);
      assert.equal(app.hostView(host).busy, true);
      return { out: JSON.stringify({ status: 'refreshed', modelCount: request.modelIds.length }) + '\n' };
    };
    const result = await app.syncAllMagpie();
    assert.equal(result.results[0].ok, true);
    assert.equal(result.results[0].t3AntigravityCatalog, true);
    assert.equal(result.results[0].t3AntigravityCatalogChanged, true);
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    app.data().settings = settings; global.fetch = previousFetch; remoteReply = null; t3Reply = null;
  }
});

test('automatic local Magpie sync leaves a cloud-managed T3 endpoint and catalog untouched', async () => {
  const host = app.getHost('test-host'), original = structuredClone(host), settings = { ...app.data().settings };
  const previousFetch = global.fetch, actions = [];
  host.cloudMagpieSync = { targets: { t3: { status: 'done', fingerprint: 'cloud-source' } } };
  global.fetch = async () => ({ ok: true, json: async () => ({ data: [{ id: 'local/model' }] }) });
  remoteReply = script => {
    if (script.includes('# MAGPIE_T3_CATALOG_SYNC')) throw new Error('local sync attempted to replace the cloud T3 endpoint');
    const request = nativeRequest(script);
    actions.push(request.action);
    return { out: JSON.stringify({ ok: true, data: { skipped: true, native: { active: false } } }) };
  };
  try {
    await app.syncAllMagpie('auto', null, false);
    assert.ok(actions.includes('agy-catalog'));
    assert.ok(actions.includes('agy-gateway-catalog'));
    assert.equal(host.magpieSync.targets.t3.status, 'skipped');
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    Object.assign(app.data().settings, settings);
    global.fetch = previousFetch; remoteReply = null;
  }
});

test('T3 mismatch shows counts and the host retry button only requests the failed target', async () => {
  const host = app.getHost('test-host'), previous = host.magpieSync, previousFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ data: [{ id: 'cz/模型-官方' }] }) });
  const selection = { alias: host.alias, target: 't3' };
  try {
    t3Reply = () => ({ code: 1, out: JSON.stringify({ status: 'failed', reason: 'catalog-mismatch',
      modelCount: 2, error: 'PRIVATE_ERROR' }) });
    await app.syncAllMagpie('manual', selection);
    const record = host.magpieSync.targets.t3;
    assert.equal(record.status, 'failed');
    assert.equal(record.code, 't3CatalogMismatch');
    assert.deepEqual(record.params, { local: 1, remote: 2 });
    assert.ok(!JSON.stringify(record).includes('PRIVATE_ERROR'));
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    const context = {
      t: (key, params) => app.I18N.format('zh', key, params), enc: encodeURIComponent, busy: new Set(),
      el: (tag, attrs, ...kids) => ({ tag, attrs, kids }), act: (_key, fn) => fn(),
      api: (method, url, body) => {
        assert.equal(method, 'POST');
        assert.equal(url, '/api/hosts/test-host/sync-target');
        assert.equal(body.target, 't3');
        return app.syncAllMagpie('manual', selection);
      },
    };
    vm.runInNewContext(html.slice(html.indexOf('const SYNC_TARGETS_UI'), html.indexOf('function renderSidebarHosts')), context);
    const notice = context.hostSyncNotice(host, false);
    assert.match(notice.kids[0].kids[0], /T3 Antigravity.*本地 1 个.*远端 2 个/);
    assert.equal(context.syncFailureText({ code: 't3CatalogSyncFailed' }), '同步失败');
    assert.equal(context.syncFailureText({ code: 'raw' }), '同步失败');
    t3Reply = () => ({ out: JSON.stringify({ status: 'refreshed', modelCount: 1 }) });
    await notice.kids[1].attrs.onclick();
    assert.equal(host.magpieSync.targets.t3.status, 'done');
    assert.equal(context.hostSyncNotice(host, false), null);
    for (const [reason, key] of [['service-unavailable', 't3ServiceUnavailable'], ['cache-not-ready', 't3CacheNotReady']]) {
      t3Reply = () => ({ code: 1, out: JSON.stringify({ status: 'failed', reason }) });
      await app.syncAllMagpie('manual', selection);
      assert.equal(host.magpieSync.targets.t3.code, key);
    }
  } finally { host.magpieSync = previous; global.fetch = previousFetch; t3Reply = null; }
});

test('empty catalogs skip unmanaged T3 hosts and report an error for a managed bridge', async () => {
  const fingerprint = { models: [], catalogHash: 'a'.repeat(64) };
  try {
    t3Reply = () => ({ out: JSON.stringify({ status: 'skipped' }) + '\n' });
    assert.equal((await app.syncT3AntigravityCatalog('test-host', fingerprint)).skipped, true);
    t3Reply = () => ({ out: JSON.stringify({ status: 'failed', error: 'Magpie returned no models.' }) + '\n', code: 1 });
    await assert.rejects(app.syncT3AntigravityCatalog('test-host', fingerprint), error => error.msg?.key === 't3CatalogEmpty');
  } finally { t3Reply = null; }
});

test('Antigravity CLI apply, restore and catalog sync use the same isolated native helper', async () => {
  const host = app.getHost('test-host'), original = { ...host }, settings = { ...app.data().settings }, previousFetch = global.fetch;
  const requests = [];
  global.fetch = async () => ({ ok: true, json: async () => ({ data: [{ id: 'gateway/gemini' }, { id: 'gateway/other' }] }) });
  try {
    remoteReply = script => {
      assert.match(script, / > "\$d\/tools\/agy-config\.py"/);
      const request = nativeRequest(script); requests.push(request);
      const data = request.action === 'apply' ? { applied: true, model: request.model, port: request.port,
        native: { active: true, changed: false, model: request.model, port: request.port, profiles: ['.bashrc'] } }
        : request.action === 'agy-catalog' ? { changed: true, count: 2, native: { active: true, model: 'gateway/other', port: 3425 } }
        : ['catalog', 'claude-catalog', 'agy-gateway-catalog'].includes(request.action) ? { skipped: true, native: { active: false } }
        : { restored: true };
      return { out: JSON.stringify({ ok: true, data }) };
    };
    await app.nativeApply(host.alias, 'agy', true);
    assert.equal(requests[0].model, 'gateway/gemini');
    assert.deepEqual(requests[0].extra, ['gateway/gemini', 'gateway/other']);
    assert.equal(host.native.agy.active, true);
    assert.deepEqual(host.native.agy.profiles, ['.bashrc']);
    const sync = await app.syncAllMagpie();
    assert.equal(sync.results[0].agyCatalog, true);
    assert.equal(host.native.agy.model, 'gateway/other');
    await app.nativeRestore(host.alias, 'agy', true);
    assert.equal(host.native.agy.active, false);
    assert.equal(requests.at(-1).tool, 'agy');
    assert.ok(!requests.some(r => r.action === 'daemon-restart'));
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    app.data().settings = settings; global.fetch = previousFetch; remoteReply = null;
  }
});

test('a config edit is not a port change, including hosts with a legacy stale flag', () => {
  const host = { ...app.getHost('test-host'), nativeStale: true, remotePort: 3425,
    native: { claude: { active: true, port: 3425, changed: true }, agy: { active: false, port: 8080 } } };
  assert.equal(app.hostView(host).nativeStale, false);
  host.native.codex = { active: true, port: 3426 };
  assert.equal(app.hostView(host).nativeStale, true);
});

test('managed-field sync conflicts refresh stale status without force or a successful fingerprint', async () => {
  const host = app.getHost('test-host'), original = { ...host }, settings = { ...app.data().settings }, previousFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ data: [{ id: 'live-model' }] }) });
  const actions = [];
  let failCodex = true;
  try {
    app.data().settings.lastMagpieHash = 'unchanged-on-failure';
    remoteReply = script => {
      const request = nativeRequest(script);
      actions.push(request.action);
      assert.equal(request.force, undefined);
      return { out: JSON.stringify(request.action === 'catalog' && failCodex
        ? { ok: false, error: 'Configuration changed after activation; refusing catalog update' }
        : request.action === 'status'
          ? { ok: true, data: { codex: { active: true, changed: true, canRestore: false } } }
          : { ok: true, data: { skipped: true, native: { active: false } } }) };
    };
    const result = await app.syncAllMagpie();
    assert.equal(result.results[0].ok, undefined);
    assert.deepEqual(actions, ['catalog', 'claude-catalog', 'agy-catalog', 'agy-gateway-catalog', 'status']);
    assert.equal(host.native.codex.changed, true);
    assert.equal(app.data().settings.lastMagpieHash, 'unchanged-on-failure');
    assert.equal(app.hostView(host).busy, false);
    assert.equal(host.magpieSync.targets.codex.status, 'failed');
    assert.equal(host.magpieSync.targets.claude.status, 'skipped');
    actions.length = 0;
    failCodex = false;
    const retry = await app.syncAllMagpie('auto');
    assert.equal(retry.results[0].ok, true);
    assert.deepEqual(actions, ['catalog'], 'automatic retry runs only the failed target');
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    app.data().settings = settings; global.fetch = previousFetch; remoteReply = null;
  }
});

test('Claude verification failure schedules bounded trigger retries and stores only verified counts', async () => {
  const host = app.getHost('test-host'), original = { ...host }, settings = { ...app.data().settings };
  const previousFetch = global.fetch, previousTimeout = global.setTimeout;
  const selection = { alias: host.alias, target: 'claude' };
  const delays = [];
  let reply = { ok: false, errorCode: 'claude-cache', error: 'incomplete' };
  try {
    Object.assign(app.data().settings, { autoSyncMagpie: true, magpieSyncMode: 'trigger' });
    Object.defineProperty(app.server, 'listening', { value: true, configurable: true });
    global.fetch = async () => ({ ok: true, json: async () => ({ data: [{ id: 'm' }] }) });
    global.setTimeout = (fn, delay, ...args) => {
      if (![31000, 90000, 300000].includes(delay)) return previousTimeout(fn, delay, ...args);
      delays.push(delay);
      return { run: fn };
    };
    remoteReply = script => {
      assert.equal(nativeRequest(script).action, 'claude-catalog');
      return { out: JSON.stringify(reply) };
    };
    await app.syncAllMagpie('auto', selection);
    assert.equal(host.magpieSync.targets.claude.code, 'claudeCacheFailed');
    await app.syncAllMagpie('auto', selection);
    assert.deepEqual(delays, [31000]);
    reply = { ok: true, data: { count: 1, cacheCount: null } };
    await app.syncAllMagpie('auto', selection);
    assert.equal(host.magpieSync.targets.claude.cacheCount, null);
    delete host.magpieSync.targets.claude.cacheCount;
    reply = { ok: true, data: { count: 1, cacheCount: 1 } };
    await app.syncAllMagpie('auto', selection);
    assert.equal(host.magpieSync.targets.claude.cacheCount, 1);
  } finally {
    delete app.server.listening;
    global.setTimeout = previousTimeout;
    app.updateSettings({ autoSyncMagpie: false });
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    app.data().settings = settings; global.fetch = previousFetch; remoteReply = null;
  }
});

test('manual retry refreshes only the chosen Agent and preserves full-sync status', async () => {
  const host = app.getHost('test-host'), original = { ...host }, previousFetch = global.fetch;
  const settings = { ...app.data().settings };
  const previousSync = host.magpieSync;
  const previousRecords = {
    codex: { fingerprint: 'old', status: 'failed', ok: false, at: 1, code: 'syncTargetFailed' },
    claude: { fingerprint: 'old', status: 'done', ok: true, at: 2 },
  };
  const lastHash = 'keep-full-sync-hash', lastAt = 123456;
  app.data().settings.lastMagpieHash = lastHash;
  app.data().settings.lastMagpieSyncAt = lastAt;
  host.magpieSync = { fingerprint: 'old', syncing: false, completedAt: 2, targets: structuredClone(previousRecords) };
  const actions = [];
  global.fetch = async () => ({ ok: true, json: async () => ({ data: [{ id: 'live-model' }] }) });
  try {
    remoteReply = script => {
      const request = nativeRequest(script);
      actions.push(request.action);
      assert.equal(request.action, 'catalog');
      return { out: JSON.stringify({ ok: true, data: { changed: true, count: 1, native: { active: true } } }) };
    };
    const result = await app.syncAllMagpie('manual', { alias: host.alias, target: 'codex' });
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].ok, true, JSON.stringify(result));
    assert.deepEqual(actions, ['catalog']);
    assert.equal(host.magpieSync.targets.codex.status, 'done');
    assert.deepEqual(host.magpieSync.targets.claude, previousRecords.claude);
    assert.equal(app.data().settings.lastMagpieHash, lastHash);
    assert.equal(app.data().settings.lastMagpieSyncAt, lastAt);
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    host.magpieSync = previousSync;
    app.data().settings = settings; global.fetch = previousFetch; remoteReply = null;
  }
});

test('restart syncs first and returns verified daemon metadata instead of accepting a success marker', async () => {
  const host = app.getHost('test-host'), original = { ...host }, previousFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ data: [{ id: 'live-model' }] }) });
  const actions = [];
  try {
    remoteReply = script => {
      const request = nativeRequest(script); actions.push(request.action);
      if (request.action === 'catalog') return { out: JSON.stringify({ ok: true, data: { changed: true, native: { active: true } } }) };
      assert.match(script, / > "\$d\/tools\/codex-daemon\.py"/);
      assert.match(script, / > "\$d\/tools\/codex-history-repair\/codex_rpc\.py"/);
      assert.equal(request.force, true, 'manual daemon restart is explicitly forced');
      return { out: JSON.stringify({ ok: true, data: { restarted: true, verified: true, modelCount: 1, appServerVersion: 'synthetic' } }) };
    };
    const result = await app.restartCodexDaemon(host.alias);
    assert.deepEqual(actions, ['catalog', 'daemon-restart']);
    assert.equal(result.verified, true);
    assert.equal(host.codexCatalogPending, false);
    assert.equal(host.codexDaemon.modelCount, 1);
    for (const reply of [{ out: 'DAEMON_OK' }, { out: JSON.stringify({ ok: true, data: { restarted: true } }) },
      { code: 1, out: JSON.stringify({ ok: true, data: { restarted: true, verified: true } }) }]) {
      host.codexCatalogPending = true;
      remoteReply = () => reply;
      await assert.rejects(app.restartCodexDaemon(host.alias, false), e => e.msg.key === 'daemonFailed');
      assert.equal(host.codexCatalogPending, true);
    }
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    global.fetch = previousFetch; remoteReply = null;
  }
});

test('automatic Codex refresh passes the non-forced flag and preserves pending state when a turn is active', async () => {
  const host = app.getHost('test-host'), original = { ...host };
  host.native = { codex: { active: true } };
  host.codexCatalogPending = true;
  host.codexCatalogRefreshDeferred = false;
  try {
    remoteReply = script => {
      const request = nativeRequest(script);
      assert.equal(request.action, 'daemon-restart');
      assert.equal(request.automatic, true);
      assert.equal(request.force, false);
      return { out: JSON.stringify({ ok: true, data: { deferred: true, activeThreads: 1 } }) };
    };
    const result = await app.restartCodexDaemon(host.alias, false, false, true);
    assert.deepEqual(result, { deferred: true, activeThreads: 1 });
    assert.equal(host.codexCatalogPending, true);
    assert.equal(host.codexCatalogRefreshDeferred, false);
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    remoteReply = null;
  }
});

test('restart preserves an offline catalog and restore never resyncs the removed integration', async () => {
  const host = app.getHost('test-host'), original = { ...host }, previousFetch = global.fetch;
  const actions = [];
  global.fetch = async () => ({ ok: false, status: 503 });
  remoteReply = script => {
    const request = nativeRequest(script); actions.push(request.action);
    if (request.action === 'daemon-restart') assert.equal(request.force, actions.includes('restore') ? false : true);
    return { out: JSON.stringify({ ok: true, data: request.action === 'restore' ? { restored: true }
      : { restarted: true, verified: true, modelCount: 1 } }) };
  };
  try {
    await app.restartCodexDaemon(host.alias);
    assert.deepEqual(actions, ['daemon-restart']);
    actions.length = 0;
    host.codexCatalogEmpty = true;
    global.fetch = async () => { throw new Error('restore must not query gateway'); };
    await app.nativeRestore(host.alias, 'codex', true);
    assert.deepEqual(actions, ['restore', 'daemon-restart']);
    assert.equal(host.codexCatalogEmpty, false);
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    global.fetch = previousFetch; remoteReply = null;
  }
});

test('empty catalog restart returns actionable preflight failure and retains pending status', async () => {
  const host = app.getHost('test-host'), original = { ...host }, previousFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ data: [] }) });
  try {
    remoteReply = script => {
      const request = nativeRequest(script);
      return { out: JSON.stringify(request.action === 'catalog'
        ? { ok: true, data: { changed: true, count: 0, native: { active: true } } }
        : { ok: false, errorCode: 'daemon-empty-catalog', error: 'empty' }) };
    };
    await assert.rejects(app.restartCodexDaemon(host.alias), e => e.status === 409 && e.msg.key === 'daemonCatalogEmpty');
    assert.equal(host.codexCatalogEmpty, true);
    assert.equal(host.codexCatalogPending, true);
    assert.equal(app.hostView(host).codexCatalogEmpty, true);
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    global.fetch = previousFetch; remoteReply = null;
  }
});

test('pasted errors distinguish resource references, decryption failures and unrelated errors', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const source = html.match(/function inferRepairMode\(text\) \{[\s\S]*?\n\}/)[0];
  const infer = vm.runInNewContext('(' + source + ')');
  for (const error of [
    'The requested item was created under a different Azure OpenAI resource.',
    'The requested item was created under a different *** OpenAI resource.',
    'The requested item was created under a different OpenAI resource.',
    "Item with id 'rs_old' not found. Items are not persisted when 'store' is set to false.",
    'Item rs_old not found (store=false)',
  ]) assert.equal(infer(error), 'combined');
  for (const error of ['The encrypted content abc could not be verified', 'Encrypted content could not be decrypted or parsed']) assert.equal(infer(error), 'combined');
  for (const error of ['401 unauthorized', '429 quota exceeded', 'Item not found', 'network timeout']) assert.equal(infer(error), null);
});

test('repair apply is tied to the inspected thread, mode, source hash and tool version', async () => {
  const thread = '11111111-2222-4333-8444-555555555555';
  const hash = 'a'.repeat(64);
  const initial = { ...remoteSnapshot, thread_id: thread, name: '查看', source_sha256: hash, candidate_sha256: 'b'.repeat(64), mode: 'combined', applied: false };
  const session = "查看 $(touch SHOULD_NOT_RUN); '";
  try {
    const before = children.length;
    await assert.rejects(app.codexRepair('test-host', { session, apply: true, inspectionId: 'missing' }), e => e.status === 409);
    await assert.rejects(app.codexRepair('test-host', { session, mode: '--bad' }), e => e.status === 400);
    await assert.rejects(app.codexRepair('test-host', { session, apply: 'false' }), e => e.status === 400);
    assert.equal(children.length, before);
    remoteReply = script => {
      assert.match(script, / --combined/);
      assert.match(script, / > "\$d\/backups.py"/);
      assert.doesNotMatch(script, / --apply| --verify/);
      assert.ok(!script.includes('SHOULD_NOT_RUN'));
      assert.ok(script.includes(Buffer.from(session).toString('base64')));
      return { code: 0, out: JSON.stringify(initial) };
    };
    const checked = await app.codexRepair('test-host', { session });
    assert.ok(checked.inspectionId);
    for (const body of [{ session: 'other' }]) {
      await assert.rejects(app.codexRepair('test-host', { ...body, apply: true, inspectionId: checked.inspectionId }), e => e.status === 409);
    }
    remoteReply = script => {
      assert.match(script, / --combined --apply --verify/);
      assert.ok(script.includes('--expected-sha256 ' + hash));
      assert.ok(script.includes(Buffer.from(thread).toString('base64')));
      const final = { ...initial, applied: true, resumed_thread_id: thread, verification: 'passed', backup_directory: '/isolated/backup' };
      return { code: 0, out: [initial, final].map(JSON.stringify).join('\n') };
    };
    const applied = await app.codexRepair('test-host', { session, apply: true, verify: true, inspectionId: checked.inspectionId });
    assert.equal(applied.report.applied, true);
    assert.equal(applied.report.verification, 'passed');
    await assert.rejects(app.codexRepair('test-host', { session, apply: true, inspectionId: checked.inspectionId }), e => e.status === 409);

    remoteReply = () => ({ code: 0, out: JSON.stringify(initial) });
    const second = await app.codexRepair('test-host', { session });
    const helper = path.join(dir, 'tools/codex-history-repair/backups.py');
    const original = fs.readFileSync(helper);
    fs.appendFileSync(helper, '\n# tool changed\n');
    try {
      await assert.rejects(app.codexRepair('test-host', { session, apply: true, inspectionId: second.inspectionId }), e => e.status === 409);
    } finally { fs.writeFileSync(helper, original); }
  } finally { remoteReply = null; }
});

function backupRequest(script) {
  const encoded = script.match(/echo '([A-Za-z0-9+/=]+)' \| base64 -d > "\$r"/)[1];
  return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
}

test('backup policy is fixed at one with automatic replacement and validates atomically', () => {
  const host = app.getHost('test-host');
  assert.deepEqual(app.historyBackupPolicy(host), { keepPerSession: 1, autoClean: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(dataFile, 'utf8')).hosts[0].historyBackupPolicy, { keepPerSession: 1, autoClean: true });
  const before = fs.readFileSync(dataFile, 'utf8');
  for (const body of [{ keepPerSession: 0, autoClean: true }, { keepPerSession: true, autoClean: true }, { keepPerSession: 2, autoClean: true }, { keepPerSession: 1, autoClean: false }]) {
    assert.throws(() => app.saveHistoryBackupPolicy('test-host', body));
  }
  assert.equal(fs.readFileSync(dataFile, 'utf8'), before);
});

test('backup cleanup uses only a fresh server-side preview and refuses helper changes or token reuse', async () => {
  const plan = { snapshot: 'snapshot-hash', candidates: [{ name: 'known-backup', fingerprint: 'known-hash' }], entries: [], deleteCount: 1 };
  try {
    const before = children.length;
    await assert.rejects(app.cleanHistoryBackups('test-host', { previewId: 'missing', candidates: ['../sessions'] }), e => e.status === 409);
    assert.equal(children.length, before);
    remoteReply = script => {
      assert.deepEqual(backupRequest(script), { action: 'preview', keepPerSession: 1 });
      return { out: JSON.stringify({ ok: true, data: plan }) };
    };
    const preview = await app.previewHistoryBackups('test-host', 1);
    assert.ok(preview.previewId);
    remoteReply = script => {
      assert.deepEqual(backupRequest(script), { action: 'prune', keepPerSession: 1, snapshot: plan.snapshot, candidates: plan.candidates });
      return { out: JSON.stringify({ ok: true, data: { deletedCount: 1, deletedBytes: 1024 } }) };
    };
    assert.equal((await app.cleanHistoryBackups('test-host', { previewId: preview.previewId, candidates: ['../sessions'] })).ok, true);
    await assert.rejects(app.cleanHistoryBackups('test-host', { previewId: preview.previewId }), e => e.status === 409);

    remoteReply = () => ({ out: JSON.stringify({ ok: true, data: plan }) });
    const next = await app.previewHistoryBackups('test-host', 1);
    const file = path.join(dir, 'tools/codex-history-repair/backups.py');
    const original = fs.readFileSync(file);
    fs.appendFileSync(file, '\n# changed helper\n');
    try {
      await assert.rejects(app.cleanHistoryBackups('test-host', { previewId: next.previewId }), e => e.status === 409);
    } finally { fs.writeFileSync(file, original); }
  } finally { remoteReply = null; }
});

function clearAllPlan(clearAll = { ready: true, snapshot: 'c'.repeat(64), totalCount: 2, totalBytes: 100 }) {
  return { snapshot: 'retention-snapshot', candidates: [{ name: 'old-backup', fingerprint: 'known' }],
    entries: [], deleteCount: 1, clearAll };
}

test('clear all uses the full-tree server preview, ignores client paths and consumes the token', async () => {
  const plan = clearAllPlan();
  try {
    remoteReply = () => ({ out: JSON.stringify({ ok: true, data: plan }) });
    const preview = await app.previewHistoryBackups('test-host');
    remoteReply = script => {
      assert.deepEqual(backupRequest(script), { action: 'clear', snapshot: plan.clearAll.snapshot });
      assert.match(script, /--codex-home "\$CODEX_HOME"/);
      assert.doesNotMatch(script, / --apply| --verify|SHOULD_NOT_RUN/);
      return { out: JSON.stringify({ ok: true, data: { complete: true, deletedCount: 2, deletedBytes: 100, remainingCount: 0, errors: [] } }) };
    };
    const result = await app.cleanHistoryBackups('test-host', { previewId: preview.previewId,
      root: '/sessions', path: '../config.toml', action: 'prune', snapshot: 'forged', candidates: ['SHOULD_NOT_RUN'] }, true);
    assert.equal(result.data.complete, true);
    for (const clearAll of [false, true]) {
      await assert.rejects(app.cleanHistoryBackups('test-host', { previewId: preview.previewId }, clearAll), e => e.status === 409);
    }
  } finally { remoteReply = null; }
});

test('clear all refuses unavailable full-tree previews while ordinary cleanup remains available', async () => {
  try {
    for (const clearAll of [undefined, { ready: false, error: 'unsafe tree' }, { ready: true, snapshot: 'bad' }]) {
      const plan = clearAllPlan(clearAll);
      // The default argument is useful elsewhere, but this case must represent an older helper.
      if (clearAll === undefined) delete plan.clearAll;
      remoteReply = () => ({ out: JSON.stringify({ ok: true, data: plan }) });
      const preview = await app.previewHistoryBackups('test-host');
      const before = children.length;
      await assert.rejects(app.cleanHistoryBackups('test-host', { previewId: preview.previewId }, true), e => e.status === 409);
      assert.equal(children.length, before);
      remoteReply = script => {
        assert.equal(backupRequest(script).action, 'prune');
        return { out: JSON.stringify({ ok: true, data: { deletedCount: 1, errors: [] } }) };
      };
      assert.equal((await app.cleanHistoryBackups('test-host', { previewId: preview.previewId })).ok, true);
    }
  } finally { remoteReply = null; }
});

test('clear all rejects another host, expired previews and changed helper versions before SSH', async () => {
  const hosts = app.data().hosts;
  hosts.push({ alias: 'other-host', remotePort: 3425, autoStart: false });
  const helper = path.join(dir, 'tools/codex-history-repair/backups.py');
  const original = fs.readFileSync(helper);
  const now = Date.now;
  try {
    remoteReply = () => ({ out: JSON.stringify({ ok: true, data: clearAllPlan() }) });
    const preview = await app.previewHistoryBackups('test-host');
    const before = children.length;
    await assert.rejects(app.cleanHistoryBackups('other-host', { previewId: preview.previewId }, true), e => e.status === 409);
    Date.now = () => now() + 15 * 60000 + 1000;
    try {
      await assert.rejects(app.cleanHistoryBackups('test-host', { previewId: preview.previewId }, true), e => e.status === 409);
    } finally { Date.now = now; }
    fs.appendFileSync(helper, '\n# new clear helper version\n');
    await assert.rejects(app.cleanHistoryBackups('test-host', { previewId: preview.previewId }, true), e => e.status === 409);
    assert.equal(children.length, before);
  } finally {
    Date.now = now;
    fs.writeFileSync(helper, original);
    hosts.splice(hosts.findIndex(host => host.alias === 'other-host'), 1);
    remoteReply = null;
  }
});

test('clear all preserves partial results and consumes its preview even on failure', async () => {
  const data = { complete: false, deletedCount: 1, deletedBytes: 73, deletedFiles: 3, remainingCount: null,
    remainingBytes: null, errors: [{ name: 'archive', error: 'permission denied' }] };
  try {
    remoteReply = () => ({ out: JSON.stringify({ ok: true, data: clearAllPlan() }) });
    const preview = await app.previewHistoryBackups('test-host');
    remoteReply = () => ({ code: 1, out: JSON.stringify({ ok: false, error: 'permission denied', data }) });
    const result = await app.cleanHistoryBackups('test-host', { previewId: preview.previewId }, true);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'permission denied');
    assert.deepEqual(result.data, data);
    await assert.rejects(app.cleanHistoryBackups('test-host', { previewId: preview.previewId }, true), e => e.status === 409);
  } finally { remoteReply = null; }
});

test('one-click repair checks automatically, binds the original UUID/hash and reports rotation even if verification fails', async () => {
  const thread = '11111111-2222-4333-8444-555555555555';
  const initial = { ...remoteSnapshot, thread_id: thread, source_sha256: 'a'.repeat(64), candidate_sha256: 'b'.repeat(64), applied: false };
  let failRepair = false, checks = 0, applies = 0;
  remoteReply = script => {
    assert.match(script, / --combined/);
    assert.doesNotMatch(script, /python3 "\$f" --codex-home/);
    if (!script.includes(' --apply')) {
      checks++;
      assert.ok(script.includes(Buffer.from('sample-session').toString('base64')));
      return { out: JSON.stringify(initial) };
    }
    applies++;
    assert.ok(script.includes(Buffer.from(thread).toString('base64')));
    assert.ok(script.includes('--expected-sha256 ' + initial.source_sha256));
    const final = { ...initial, applied: true, resumed_thread_id: thread, backup_retention: { keepPerSession: 1, remainingForSession: 1, deletedCount: 1 }, verification: failRepair ? 'failed' : 'passed', ...(failRepair ? { error: 'different Azure OpenAI resource' } : {}) };
    return { code: failRepair ? 1 : 0, out: [initial, final].map(JSON.stringify).join('\n') };
  };
  async function perform() {
    return app.codexRepair('test-host', { session: 'sample-session', apply: true, verify: true });
  }
  try {
    assert.equal((await perform()).ok, true);
    assert.equal(checks, 1);
    assert.equal(applies, 1);
    failRepair = true;
    const partial = await perform();
    assert.equal(partial.ok, false);
    assert.equal(partial.report.applied, true);
    assert.equal(partial.report.backup_retention.remainingForSession, 1);
    assert.equal(checks, 2);
    assert.equal(applies, 2);
  } finally { remoteReply = null; }
});

test('one-click repair stops on a failed automatic check before applying', async () => {
  let calls = 0;
  remoteReply = script => {
    calls++;
    assert.doesNotMatch(script, / --apply/);
    return { code: 1, err: 'unknown encrypted checkpoint' };
  };
  try {
    const result = await app.codexRepair('test-host', { session: 'sample-session', apply: true });
    assert.equal(result.ok, false);
    assert.equal(calls, 1);
  } finally { remoteReply = null; }
});

test('unexpected snapshot identifiers or hashes cannot become apply arguments', async () => {
  const initial = { ...remoteSnapshot, thread_id: '11111111-2222-4333-8444-555555555555', source_sha256: 'a'.repeat(64), candidate_sha256: 'b'.repeat(64), applied: false };
  try {
    for (const report of [{ ...initial, source_sha256: 'hash; touch injected' }, { ...initial, thread_id: '--apply' },
      { ...initial, configuration_sha256: 'bad; shell' }, { ...initial, codex_home_sha256: 'bad; shell' }]) {
      let calls = 0;
      remoteReply = script => { calls++; assert.doesNotMatch(script, / --apply/); return { out: JSON.stringify(report) }; };
      await assert.rejects(app.codexRepair('test-host', { session: 'sample-session', apply: true }), e => e.status === 502);
      assert.equal(calls, 1);
    }
  } finally { remoteReply = null; }
});

test('repair button sends one combined operation without a preceding manual check or confirmation', async () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /id="repairMode"|id="backupKeep"|id="backupAuto"/);
  const source = html.match(/\$\('repairApply'\)\.onclick = async \(\) => \{[\s\S]*?\n\};/)[0];
  const elements = { repairApply: {}, repairSession: { value: 'sample-session' }, repairVerify: { checked: false } };
  const requests = [];
  const context = { $: id => elements[id], repairPending: false, repairResult: null, repairAlias: 'test-host', enc: encodeURIComponent,
    codexApi: alias => '/api/hosts/' + encodeURIComponent(alias), targetLabel: alias => alias,
    invalidateRepair() {}, setRepairPending() {}, showRepair() {}, refresh() {}, toast() {}, t: x => x,
    api: async (...args) => { requests.push(args); return { ok: true, report: { applied: true } }; } };
  vm.runInNewContext(source, context);
  await elements.repairApply.onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [['POST', '/api/hosts/test-host/codex-repair', { session: 'sample-session', apply: true, verify: false }]]);
});

test('local repair uses local Python, binds original UUID/config and never spawns SSH', { skip: process.platform !== 'win32' }, async () => {
  const report = { thread_id: '11111111-2222-4333-8444-555555555555', source_sha256: 'a'.repeat(64),
    candidate_sha256: 'b'.repeat(64), configuration_sha256: 'c'.repeat(64), applied: false, name: 'local-sample' };
  const requests = [], before = children.length;
  localReply = (request, args, options) => {
    assert.ok(args.includes('-B'));
    assert.equal(args[1], path.join(dir, 'tools/codex-history-repair/local.py'));
    assert.equal(args[2], '--codex-home');
    assert.equal(args[3], path.resolve(process.env.CODEX_HOME || path.join(home, '.codex')));
    assert.equal(options.env.PYTHONIOENCODING, 'utf-8');
    requests.push(request);
    return { out: JSON.stringify({ ...report, applied: request.apply, target: 'local' }) };
  };
  try {
    const result = await app.codexRepair(app.LOCAL_TARGET, { session: 'local-sample', apply: true, codexHome: 'ignored-client-path' });
    assert.equal(result.ok, true);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], { action: 'repair', session: 'local-sample', apply: false, verify: false });
    assert.deepEqual(requests[1], { action: 'repair', session: report.thread_id, apply: true, verify: false,
      expectedHash: report.source_sha256, expectedConfig: report.configuration_sha256 });
    assert.equal(children.length, before + 2);
    assert.equal(app.data().hosts.some(host => host.alias === app.LOCAL_TARGET), false);
  } finally { localReply = null; }
});

test('local inspections expire when native helpers or CODEX_HOME change, and cannot apply on SSH', { skip: process.platform !== 'win32' }, async () => {
  const report = { thread_id: '11111111-2222-4333-8444-555555555555', source_sha256: 'a'.repeat(64),
    candidate_sha256: 'b'.repeat(64), configuration_sha256: 'c'.repeat(64), applied: false };
  const helper = path.join(dir, 'tools/codex-history-repair/windows_io.py');
  const helperBefore = fs.readFileSync(helper);
  const homeBefore = process.env.CODEX_HOME;
  localReply = () => ({ out: JSON.stringify(report) });
  try {
    const result = await app.codexRepair(app.LOCAL_TARGET, { session: 'local-sample' });
    const before = children.length;
    await assert.rejects(app.codexRepair('test-host', { session: 'local-sample', apply: true, inspectionId: result.inspectionId }), error => error.status === 409);
    fs.appendFileSync(helper, '\n# synthetic helper change\n');
    await assert.rejects(app.codexRepair(app.LOCAL_TARGET, { session: 'local-sample', apply: true, inspectionId: result.inspectionId }), error => error.status === 409);
    fs.writeFileSync(helper, helperBefore);
    process.env.CODEX_HOME = path.join(home, 'other-codex-home');
    await assert.rejects(app.codexRepair(app.LOCAL_TARGET, { session: 'local-sample', apply: true, inspectionId: result.inspectionId }), error => error.status === 409);
    assert.equal(children.length, before);
  } finally {
    localReply = null;
    fs.writeFileSync(helper, helperBefore);
    if (homeBefore === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = homeBefore;
  }
});

test('local backup preview tokens are location-bound and include native helper versions', { skip: process.platform !== 'win32' }, async () => {
  const helper = path.join(dir, 'tools/codex-history-repair/windows_io.py');
  const beforeHelper = fs.readFileSync(helper);
  const requests = [];
  localReply = (request, args) => {
    assert.equal(args[1], path.join(dir, 'tools/codex-history-repair/backups.py'));
    requests.push(request);
    return { out: JSON.stringify({ ok: true, data: request.action === 'preview' ? clearAllPlan() : { deletedCount: 2, deletedBytes: 90 } }) };
  };
  try {
    const plan = await app.previewHistoryBackups(app.LOCAL_TARGET);
    const before = children.length;
    await assert.rejects(app.cleanHistoryBackups('test-host', { previewId: plan.previewId }, true), error => error.status === 409);
    fs.appendFileSync(helper, '\n# synthetic native cleanup change\n');
    await assert.rejects(app.cleanHistoryBackups(app.LOCAL_TARGET, { previewId: plan.previewId }, true), error => error.status === 409);
    assert.equal(children.length, before);
    fs.writeFileSync(helper, beforeHelper);
    const result = await app.cleanHistoryBackups(app.LOCAL_TARGET, { previewId: plan.previewId, path: '/ignored/client/path' }, true);
    assert.equal(result.ok, true);
    assert.deepEqual(requests.at(-1), { action: 'clear', snapshot: clearAllPlan().clearAll.snapshot });
    await assert.rejects(app.cleanHistoryBackups(app.LOCAL_TARGET, { previewId: plan.previewId }, true), error => error.status === 409);
  } finally { fs.writeFileSync(helper, beforeHelper); localReply = null; }
});

test('local UI routes use native endpoints and carry the inspected version into apply', async () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const source = html.match(/\$\('repairApply'\)\.onclick = async \(\) => \{[\s\S]*?\n\};/)[0];
  const elements = { repairApply: {}, repairSession: { value: 'local-sample' }, repairVerify: { checked: false } };
  const requests = [];
  const context = { $: id => elements[id], repairPending: false, repairResult: { inspectionId: 'server-inspection' }, repairAlias: '@local',
    codexApi: alias => alias === '@local' ? '/api/local' : '/api/hosts/' + alias, targetLabel: alias => alias,
    invalidateRepair() { context.repairResult = null; }, setRepairPending() {}, showRepair() {}, refresh() {}, toast() {}, t: x => x,
    api: async (...args) => { requests.push(args); return { ok: true, report: { applied: true } }; } };
  vm.runInNewContext(source, context);
  await elements.repairApply.onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [['POST', '/api/local/codex-repair', { session: 'local-sample', apply: true, verify: false, inspectionId: 'server-inspection' }]]);
  assert.match(html, /id="localRepair"/);
  assert.match(html, /id="repairTarget"/);
});

function backupUI(plan, confirmed = true, responder) {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const source = html.match(/async function deleteBackups\(clearAll = false\) \{[\s\S]*?\n\}/)[0];
  const elements = { backupResult: { style: {}, textContent: '' }, backupSummary: { textContent: '' } };
  const requests = [], confirmations = [], pending = [];
  const context = { $: id => elements[id], backupPlan: plan, backupPending: false, backupAlias: 'test-host', enc: encodeURIComponent,
    codexApi: alias => '/api/hosts/' + encodeURIComponent(alias), targetLabel: alias => alias,
    t: (key, vars = {}) => key + ' ' + JSON.stringify(vars), formatBytes: value => value + ' B',
    confirm: message => { confirmations.push(message); return confirmed; },
    setBackupPending(value) { context.backupPending = value; pending.push(value); },
    showBackupPlan(value) { context.backupPlan = value; },
    api: async (...args) => { requests.push(args); return responder ? responder(...args) : { ok: true, data: {} }; } };
  vm.runInNewContext(source, context);
  return { context, elements, requests, confirmations, pending };
}

test('clear-all UI confirms the complete scope once and cancellation sends no request', async () => {
  const plan = { ...clearAllPlan(), previewId: 'preview-token' };
  plan.clearAll.root = '/home/test/.codex/backups/history-repair';
  const ui = backupUI(plan, false);
  await ui.context.deleteBackups(true);
  assert.equal(ui.confirmations.length, 1);
  assert.match(ui.confirmations[0], /^backupClearConfirm /);
  assert.match(ui.confirmations[0], /history-repair/);
  assert.match(ui.confirmations[0], /"n":2/);
  assert.deepEqual(ui.requests, []);
  assert.equal(ui.context.backupPlan, plan);
  assert.deepEqual(ui.pending, []);
});

test('clear-all UI sends only the preview token, reports partial deletion and keeps results if refresh fails', async () => {
  const plan = { ...clearAllPlan(), previewId: 'preview-token' };
  const ui = backupUI(plan, true, async (_method, url) => {
    if (url.endsWith('/preview')) throw new Error('refresh offline');
    return { ok: false, error: 'permission denied', data: { deletedCount: 0, deletedBytes: 5,
      remainingCount: null, remainingBytes: null, errors: [{ name: 'archive/b.txt', error: 'permission denied' }] } };
  });
  await ui.context.deleteBackups(true);
  assert.deepEqual(JSON.parse(JSON.stringify(ui.requests)), [
    ['POST', '/api/hosts/test-host/codex-backups/clear', { previewId: 'preview-token' }],
    ['POST', '/api/hosts/test-host/codex-backups/preview', { keepPerSession: 1 }],
  ]);
  assert.match(ui.elements.backupResult.textContent, /backupClearDone.*"size":"5 B"/);
  assert.match(ui.elements.backupResult.textContent, /"remaining":"—"/);
  assert.match(ui.elements.backupResult.textContent, /archive\/b.txt: permission denied/);
  assert.match(ui.elements.backupResult.textContent, /backupPreviewFailed.*refresh offline/);
  assert.match(ui.elements.backupSummary.textContent, /backupNeedPreview/);
  assert.equal(ui.context.backupPlan, null);
  assert.deepEqual(ui.pending, [true, false]);
});

test('clear-all UI guards busy, empty and unsafe previews and ordinary cleanup still uses its own route', async () => {
  for (const plan of [null, { clearAll: { ready: false, totalCount: 3 } }, { clearAll: { ready: true, totalCount: 0 } }]) {
    const ui = backupUI(plan);
    await ui.context.deleteBackups(true);
    assert.deepEqual(ui.requests, []);
    assert.deepEqual(ui.confirmations, []);
  }
  const busy = backupUI(clearAllPlan());
  busy.context.backupPending = true;
  await busy.context.deleteBackups(true);
  assert.deepEqual(busy.confirmations, []);
  const refreshed = { ...clearAllPlan(), deleteCount: 0 };
  const ui = backupUI({ ...clearAllPlan(), previewId: 'preview-token' }, true, async (_method, url) => url.endsWith('/preview')
    ? refreshed : { ok: true, data: { deletedCount: 1, deletedBytes: 50, remainingCount: 1, remainingBytes: 50 } });
  await ui.context.deleteBackups();
  assert.match(ui.confirmations[0], /^backupConfirm /);
  assert.equal(ui.requests[0][1], '/api/hosts/test-host/codex-backups/cleanup');
  assert.match(ui.elements.backupResult.textContent, /^backupDone /);
  assert.equal(ui.context.backupPlan, refreshed);
});

test('empty model settings pick a fitting live model', () => {
  const models = ['auto/kimi-k3', 'codex/gpt-6.1-sol', 'auto/claude-opus-5-5', 'x/gemini-flash'];
  assert.equal(app.pickModel('codex', models), 'codex/gpt-6.1-sol');
  assert.equal(app.pickModel('claude', models), 'auto/claude-opus-5-5');
  assert.equal(app.pickModel('test', models), 'x/gemini-flash');
  assert.equal(app.pickModel('claude', ['auto/kimi-k3']), 'auto/kimi-k3');
  assert.throws(() => app.pickModel('codex', []));
});

test('hidden log stays under its cap and keeps the newest entries', () => {
  const file = path.join(dir, 'capped.log');
  const max = 4096;
  for (let i = 0; i < 100; i++) app.appendCapped(file, `line ${String(i).padStart(3, '0')} ${'x'.repeat(80)}\n`, max);
  assert.ok(fs.statSync(file).size <= max);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /line 099/);
  assert.doesNotMatch(text, /line 000/);
  assert.ok(text.endsWith('\n'));
  const utf8 = path.join(dir, 'capped-utf8.log');
  app.appendCapped(utf8, '中'.repeat(10), 7);
  assert.ok(fs.statSync(utf8).size <= 7);
});

test('ports reject fractions, invalid ranges and command strings', () => {
  for (const p of [0, 22, 1023, 65536, 3425.2, '3425;echo']) assert.equal(app.validPort(p), null);
  assert.equal(app.validPort('3425'), 3425);
});

test('aliases and addresses cannot inject SSH options or config lines', () => {
  for (const a of ['-oProxyCommand=bad', '../oops', 'a\nHost *', 'a;bad', '']) assert.equal(app.ALIAS_RE.test(a), false);
  for (const h of ['-oBad', 'a\nUser root', 'foo bar']) assert.equal(app.HOSTNAME_RE.test(h), false);
  assert.equal(app.ALIAS_RE.test('server-new_2'), true);
});

test('SSH parser lists literal aliases and preserves shared Host fields', () => {
  const parsed = app.parseSshConfig('Host a b\r\n HostName 10.0.0.1\r\n User ubuntu\r\n Port 2222\r\nHost *\r\n ServerAliveInterval 30\r\nMatch all\r\n User ignored\r\nHost c\r\n HostName example.org');
  assert.deepEqual(parsed.map(e => e.alias), ['a', 'b', 'c']);
  assert.equal(parsed[1].hostname, '10.0.0.1');
  assert.equal(parsed[0].port, '2222');
});

test('SSH discovery handles quotes, comments, defaults, negation and duplicate aliases without executing Match', () => {
  const parsed = app.parseSshConfig('\uFEFFHost prod !prod-skip\n HostName="192.0.2.11" # note\n User deploy\n IdentityFile "C:/keys/private key"\n IdentityFile ~/.ssh/second\nHost prod\n User later-ignored\nHost prod-skip\nHost *\n Port 2201\n ProxyJump bastion\nMatch exec "never-run-this"\n User ignored\nHost PROD\n');
  assert.deepEqual(parsed.map(entry => entry.alias), ['prod', 'prod-skip']);
  assert.equal(parsed[0].hostname, '192.0.2.11');
  assert.equal(parsed[0].user, 'deploy');
  assert.equal(parsed[0].port, '2201');
  assert.deepEqual(parsed[0].identityFiles, ['C:/keys/private key', '~/.ssh/second']);
  assert.equal(parsed[0].proxyJump, 'bastion');
  assert.equal(parsed[1].hostname, 'prod-skip');
  assert.equal(parsed[1].user, '');
});

test('SSH file scanning expands nested Includes, spaces and globs, detects cycles, and does not read private keys', () => {
  const config = path.join(home, '.ssh/config');
  const before = fs.readFileSync(config, 'utf8');
  const included = path.join(home, '.ssh/config parts');
  fs.mkdirSync(included);
  fs.writeFileSync(path.join(included, 'a.conf'), 'Host included-a\n HostName 192.0.2.31\n IdentityFile ~/.ssh/private-key\nInclude "~/\.ssh/config parts/b.conf"\n');
  fs.writeFileSync(path.join(included, 'b.conf'), 'Host included-b\n User tester\nInclude config\n');
  fs.writeFileSync(path.join(home, '.ssh/private-key'), 'not a real private key');
  fs.writeFileSync(config, 'Include "config parts/a*.conf"\nHost primary\n HostName 192.0.2.30\n');
  const read = fs.readFileSync;
  const touched = [];
  fs.readFileSync = (file, ...args) => { touched.push(String(file)); return read(file, ...args); };
  try {
    const count = children.length;
    const scan = app.scanSshConfig();
    assert.deepEqual(scan.entries.map(entry => entry.alias), ['included-a', 'included-b', 'primary']);
    assert.equal(scan.fileCount, 3);
    assert.equal(scan.warnings, 1);
    assert.equal(scan.entries[0].identityFile, '~/.ssh/private-key');
    assert.equal(touched.some(file => file.endsWith('private-key')), false);
    assert.equal(children.length, count);
    assert.equal(read(config, 'utf8'), 'Include "config parts/a*.conf"\nHost primary\n HostName 192.0.2.30\n');
  } finally {
    fs.readFileSync = read;
    fs.writeFileSync(config, before);
    fs.rmSync(included, { recursive: true });
    fs.unlinkSync(path.join(home, '.ssh/private-key'));
  }
});

test('local runtime data migrates outside the checkout and private material is ignored by Git', () => {
  assert.equal(fs.existsSync(path.join(dir, 'hosts.json')), false);
  assert.equal(fs.existsSync(dataFile), true);
  assert.equal(JSON.parse(fs.readFileSync(dataFile, 'utf8')).hosts[0].alias, 'test-host');
  const privateFiles = ['hosts.json', 'hosts.json.tmp', 'hosts-private.json', '.ssh/config', '.ssh/id_ed25519',
    '.env', '.env.local', 'private.pem', 'private.ppk', 'id_rsa', 'magpie_example_ed25519', 'known_hosts',
    'panel.log', 'debug.log', 'backups/archive/file.json', 'screenshots/server.png', 'report.jsonl', 'state.sqlite-wal'];
  const ignoreRepo = path.join(dir, 'ignore-test');
  fs.mkdirSync(ignoreRepo);
  fs.copyFileSync(path.join(__dirname, '.gitignore'), path.join(ignoreRepo, '.gitignore'));
  cp.execFileSync('git', ['init', '--quiet'], { cwd: ignoreRepo });
  const ignored = cp.execFileSync('git', ['check-ignore', '--stdin'], { cwd: ignoreRepo, input: privateFiles.join('\n'), encoding: 'utf8' }).trim().split(/\r?\n/);
  assert.deepEqual(ignored, privateFiles);
  if (fs.existsSync(path.join(__dirname, '.git'))) assert.equal(cp.execFileSync('git', ['ls-files', '--cached', '--ignored', '--exclude-standard'], { cwd: __dirname, encoding: 'utf8' }).trim(), '');
});

test('password connections use process memory and askpass environment for login, commands and reconnects', async () => {
  const secret = 'synthetic-password-for-test-only';
  fs.writeFileSync(path.join(runtime, 'askpass.exe'), 'test helper placeholder');
  const host = app.getHost('test-host');
  const beforeConfig = fs.readFileSync(path.join(home, '.ssh/config'), 'utf8');
  try {
    const before = children.length;
    await app.setHostAuth('test-host', { authMode: 'password', password: secret });
    const login = children[before];
    assert.ok(login.args.includes('PubkeyAuthentication=no'));
    assert.ok(login.args.includes('BatchMode=no'));
    assert.ok(login.args.includes('NumberOfPasswordPrompts=1'));
    assert.equal(login.options.env.MAGPIE_PANEL_PW, secret);
    assert.equal(login.options.env.SSH_ASKPASS_REQUIRE, 'force');
    assert.equal(login.args.join(' ').includes(secret), false);
    assert.equal(fs.readFileSync(path.join(home, '.ssh/config'), 'utf8'), beforeConfig);
    assert.equal(JSON.stringify(host).includes(secret), false);
    assert.equal(fs.readFileSync(dataFile, 'utf8').includes(secret), false);
    assert.equal(JSON.parse(fs.readFileSync(dataFile, 'utf8')).hosts[0].authMode, 'password');
    assert.equal(app.hostView(host).passwordReady, true);
    assert.equal(JSON.stringify(app.hostView(host)).includes(secret), false);
    remoteReply = () => ({ out: JSON.stringify({ ok: true, data: clearAllPlan() }) });
    await app.previewHistoryBackups('test-host');
    assert.equal(children.at(-1).options.env.MAGPIE_PANEL_PW, secret);
    app.startTunnel('test-host');
    const tunnel = children.at(-1);
    assert.equal(tunnel.options.env.MAGPIE_PANEL_PW, secret);
    tunnel.stderr.write('debug1: remote forward success for: listen 127.0.0.1:3425\n');
    assert.equal(app.tstate('test-host').status, 'running');
    tunnel.stderr.write(secret + '\n');
    tunnel.emit('close', 255);
    assert.equal(app.tstate('test-host').status, 'retrying');
    assert.equal(JSON.stringify(app.tstate('test-host').lastError).includes(secret), false);
    assert.match(JSON.stringify(app.tstate('test-host').lastError), /redacted/);
    app.stopTunnel('test-host');
  } finally {
    remoteReply = null;
    app.stopTunnel('test-host');
    await tick();
    await app.setHostAuth('test-host', { authMode: 'key' });
    assert.equal(app.hostView(host).passwordReady, false);
  }
});

test('password failures and invalid authentication leave the previous connection and persisted state intact', async () => {
  const before = fs.readFileSync(dataFile, 'utf8');
  const attempts = children.length;
  for (const body of [{ authMode: 'other' }, { authMode: 'password' }, { authMode: 'password', password: true }, { authMode: 'password', password: 'bad\0value' }]) {
    await assert.rejects(app.setHostAuth('test-host', body), error => error.status === 400);
  }
  assert.equal(children.length, attempts);
  const secret = 'synthetic-rejected-password';
  loginReply = () => ({ code: 255, err: 'Permission denied ' + secret });
  try {
    await assert.rejects(app.setHostAuth('test-host', { authMode: 'password', password: secret }), error => {
      assert.equal(error.message.includes(secret), false);
      return error.status === 400;
    });
    assert.equal(fs.readFileSync(dataFile, 'utf8'), before);
    assert.equal(app.getHost('test-host').authMode, 'key');
    assert.equal(app.hostView(app.getHost('test-host')).passwordReady, false);
  } finally { loginReply = null; }
});

test('a rejected tunnel password is cleared and does not retry until the user enters it again', async () => {
  const host = app.getHost('test-host');
  try {
    await app.setHostAuth('test-host', { authMode: 'password', password: 'synthetic-rejected-tunnel-password' });
    app.startTunnel('test-host');
    const proc = children.at(-1);
    proc.stderr.write('Permission denied (password).\n');
    proc.emit('close', 255);
    assert.equal(app.tstate('test-host').status, 'error');
    assert.equal(app.tstate('test-host').lastError.key, 'sshPasswordRejected');
    assert.equal(app.hostView(host).passwordReady, false);
    const before = children.length;
    app.startTunnel('test-host');
    assert.equal(children.length, before);
  } finally {
    app.stopTunnel('test-host');
    await app.setHostAuth('test-host', { authMode: 'key' });
  }
});

test('password hosts wait for a fresh password after restart instead of spawning an interactive SSH process', () => {
  const host = app.getHost('test-host');
  host.authMode = 'password';
  const before = children.length;
  try {
    app.startTunnel('test-host');
    assert.equal(children.length, before);
    assert.equal(app.tstate('test-host').status, 'error');
    assert.equal(app.tstate('test-host').lastError.key, 'sshPasswordMissing');
  } finally { app.stopTunnel('test-host'); host.authMode = 'key'; }
});

test('authentication UI clears password fields, sends one local request and never uses browser storage for secrets', async () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const source = html.match(/\$\('authSubmit'\)\.onclick = async \(\) => \{[\s\S]*?\n\};/)[0];
  const elements = { authSubmit: {}, authCancel: {}, authMode: { value: 'password' }, authPassword: { value: 'synthetic-ui-password' },
    authResult: {}, authDialog: { close() { elements.closed = true; } } };
  const calls = [];
  const context = { $: id => elements[id], authAlias: 'test-host', authPending: false, busy: new Set(),
    render() {}, refresh() {}, toast() {}, t: key => key, enc: encodeURIComponent,
    api: async (...args) => { assert.equal(elements.authPassword.value, ''); calls.push(args); } };
  vm.runInNewContext(source, context);
  await elements.authSubmit.onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['POST', '/api/hosts/test-host/auth', { authMode: 'password', password: 'synthetic-ui-password', connect: true }]]);
  assert.equal(elements.closed, true);
  assert.equal(elements.authSubmit.disabled, false);
  assert.equal(context.authPending, false);
  assert.doesNotMatch(source, /localStorage|sessionStorage/);
  const storage = [...html.matchAll(/(?:localStorage|sessionStorage)\.setItem\([^\n]+/g)].map(match => match[0]);
  assert.ok(storage.every(statement => statement.includes('LANG_KEY') || statement.includes('THEME_KEY')));
});

test('settings validation is atomic and leaves file unchanged on failure', () => {
  const before = fs.readFileSync(dataFile, 'utf8');
  assert.throws(() => app.updateSettings({ localPort: 5000, codexModel: 'bad;model' }));
  assert.equal(app.data().settings.localPort, 3425);
  assert.equal(fs.readFileSync(dataFile, 'utf8'), before);
  assert.throws(() => app.updateSettings({ localPort: app.PANEL_PORT }), e => e.status === 400);
  assert.equal(app.data().settings.localPort, 3425);
  assert.equal(fs.readFileSync(dataFile, 'utf8'), before);
});

test('sync modes validate their interval and quiet hours pause the automatic schedule', () => {
  const original = { ...app.data().settings };
  try {
    const daytime = new Date(2026, 0, 1, 12, 0, 0);
    const morning = new Date(2026, 0, 1, 8, 30, 0);
    const late = new Date(2026, 0, 1, 23, 30, 0);
    assert.equal(app.isMagpieQuietHours(daytime), false);
    assert.equal(app.isMagpieQuietHours(morning), true);
    assert.equal(app.isMagpieQuietHours(late), true);
    assert.equal(app.magpiePollDelay(daytime), 60000);
    assert.equal(app.magpiePollDelay(morning), 30 * 60000);
    assert.equal(app.magpiePollDelay(late), 9.5 * 60 * 60000);

    app.updateSettings({ magpieSyncMode: 'interval', magpiePollIntervalSeconds: 90 });
    assert.equal(app.data().settings.magpieSyncMode, 'interval');
    assert.equal(app.data().settings.magpiePollIntervalSeconds, 90);
    assert.equal(app.magpiePollDelay(daytime), 90000);
    assert.throws(() => app.updateSettings({ magpieSyncMode: 'unknown' }), e => e.status === 400);
    assert.throws(() => app.updateSettings({ magpiePollIntervalSeconds: 14 }), e => e.status === 400);
    assert.equal(app.data().settings.magpiePollIntervalSeconds, 90);
  } finally {
    app.updateSettings({ magpieSyncMode: original.magpieSyncMode, magpiePollIntervalSeconds: original.magpiePollIntervalSeconds });
  }
});

test('host validation is atomic and does not partially change autoStart', () => {
  assert.throws(() => app.updateHost('test-host', { autoStart: true, remotePort: 0 }));
  assert.equal(app.getHost('test-host').autoStart, false);
});

test('reverse forwarding explicitly binds remote loopback', () => {
  assert.equal(app.forwardSpec(app.getHost('test-host')), '127.0.0.1:3425:127.0.0.1:3425');
});

test('automatic port cleanup only targets an old same-user SSH session', () => {
  const script = app.portCleanupScript(3425);
  assert.match(script, /ss -ltnpe/);
  assert.match(script, /current_session/);
  assert.match(script, /user-\$uid\.slice\/session-\$session\.scope/);
  assert.match(script, /p_comm.*sshd/);
  assert.match(script, /kill -TERM/);
  assert.doesNotMatch(script, /kill -9/);
  assert.match(script, /MAGPIE_CLEANED/);
  assert.match(script, /MAGPIE_CLEANUP_UNSAFE/);
});

test('running state requires SSH forwarding confirmation and stop cancels retry', async () => {
  app.startTunnel('test-host');
  assert.equal(app.tstate('test-host').status, 'starting');
  const p = children.at(-1);
  p.stderr.write('debug1: remote forward success for: listen 127.0.0.1:3425, connect 127.0.0.1:3425\n');
  assert.equal(app.tstate('test-host').status, 'running');
  app.stopTunnel('test-host');
  await tick();
  assert.equal(app.tstate('test-host').status, 'stopped');
  assert.equal(app.tstate('test-host').wanted, false);
  assert.equal(app.tstate('test-host').lastError, null);
});

test('rapid stop/start does not strand wanted tunnel in stopped state', async () => {
  app.startTunnel('test-host');
  const count = children.length;
  app.stopTunnel('test-host');
  app.startTunnel('test-host');
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(children.length, count + 1);
  assert.equal(app.tstate('test-host').wanted, true);
  assert.equal(app.tstate('test-host').status, 'starting');
  app.stopTunnel('test-host'); await tick();
});

test('local port change rebuilds active tunnel to new destination', async () => {
  app.startTunnel('test-host');
  app.updateSettings({ localPort: 3500 });
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.ok(children.at(-1).args.includes('127.0.0.1:3425:127.0.0.1:3500'));
  app.stopTunnel('test-host'); await tick();
});

test('remote port change rebuilds active tunnel and clears stale check', async () => {
  app.getHost('test-host').lastCheck = { gateway: true };
  app.startTunnel('test-host');
  app.updateHost('test-host', { remotePort: 3501 });
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.ok(children.at(-1).args.includes('127.0.0.1:3501:127.0.0.1:3500'));
  assert.equal(app.getHost('test-host').lastCheck, null);
  app.stopTunnel('test-host'); await tick();
});

test('SSH failure schedules retry, and explicit stop cancels it', async () => {
  app.startTunnel('test-host');
  children.at(-1).stderr.write('Warning: remote port forwarding failed for listen port 3501\n');
  children.at(-1).emit('close', 255);
  assert.equal(app.tstate('test-host').status, 'retrying');
  assert.equal(app.tstate('test-host').lastError.key, 'sshPortInUse');
  assert.match(app.I18N.render('en', app.tstate('test-host').lastError), /remote port is in use/i);
  assert.match(app.I18N.render('zh', app.tstate('test-host').lastError), /端口被占用/);
  app.stopTunnel('test-host'); await tick();
  assert.equal(app.tstate('test-host').wanted, false);
  assert.equal(app.tstate('test-host').status, 'stopped');
});

test('a second launch opens the running panel once, honors --no-open and ignores unrelated listeners', async t => {
  const listener = require('node:http').createServer(app.server.listeners('request')[0]);
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => listener.close());
  const port = String(listener.address().port);
  const stub = path.join(dir, 'browser-stub.cjs');
  // Exercise the real port collision in another process without opening a browser.
  fs.writeFileSync(stub, `
    require('node:child_process').spawn = (cmd, args, options) => {
      const child = new (require('node:events').EventEmitter)();
      setImmediate(() => {
        console.log('BROWSER ' + JSON.stringify({ cmd, args, hidden: !!options.windowsHide }));
        child.emit('exit', 0);
      });
      return child;
    };
  `);
  const execFile = require('node:util').promisify(cp.execFile);
  const launch = (...args) => execFile(process.execPath, ['--require', stub, 'server.js', ...args], {
    cwd: dir, windowsHide: true, timeout: 10000,
    env: { ...process.env, MAGPIE_PANEL_PORT: port, MAGPIE_PANEL_LANG: 'en' },
  });
  const { stdout } = await launch('--log', 'panel.log');
  const calls = [...stdout.matchAll(/^BROWSER (.+)$/gm)].map(match => JSON.parse(match[1]));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.at(-1), 'http://127.0.0.1:' + port);
  assert.equal(calls[0].hidden, false);
  if (process.platform === 'win32') assert.equal(calls[0].cmd, 'rundll32.exe');
  assert.doesNotMatch((await launch('--no-open')).stdout, /BROWSER /);
  listener.removeAllListeners('request');
  listener.on('request', (_req, res) => res.end('<title>Another app</title>'));
  await assert.rejects(launch(), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Port \d+ is in use/);
    assert.doesNotMatch(error.stdout, /BROWSER /);
    return true;
  });
});

test('HTTP API rejects missing token, foreign origin, invalid JSON and SSH option injection', async () => {
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const page = await fetch(base);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  const html = await page.text();
  const token = html.match(/const TOKEN = '([a-f0-9]+)'/)[1];
  assert.equal((await fetch(base + '/i18n.js')).status, 200);
  assert.equal((await fetch(base + '/api/logs')).status, 401);
  const zh = await fetch(base + '/api/hosts/nope/check', { method: 'POST', headers: { 'X-Panel-Token': token, 'X-Panel-Lang': 'zh', 'Content-Type': 'application/json' }, body: '{}' });
  assert.match((await zh.json()).error, /面板里没有/);
  const en = await fetch(base + '/api/hosts/nope/check', { method: 'POST', headers: { 'X-Panel-Token': token, 'X-Panel-Lang': 'en', 'Content-Type': 'application/json' }, body: '{}' });
  assert.match((await en.json()).error, /not in the panel/);
  const headers = { 'X-Panel-Token': token, 'Content-Type': 'application/json' };
  assert.equal((await fetch(base + '/api/logs', { headers: { ...headers, Origin: 'https://untrusted.example' } })).status, 403);
  for (const body of ['null', '[]', '{invalid']) {
    assert.equal((await fetch(base + '/api/hosts', { method: 'POST', headers, body })).status, 400);
  }
  const oversized = await fetch(base + '/api/settings', { method: 'POST', headers, body: JSON.stringify({ pad: 'x'.repeat(1100000) }) });
  assert.equal(oversized.status, 413);
  assert.match((await oversized.json()).error, /too large|请求太大/i);
  for (const alias of ['-oProxyCommand=bad', 'x\nHost *', 'test-host']) {
    assert.equal((await fetch(base + '/api/hosts', { method: 'POST', headers, body: JSON.stringify({ alias }) })).status, 400);
  }
  assert.equal((await fetch(base + '/api/logs', { headers })).status, 200);
  const sshBefore = fs.readFileSync(path.join(home, '.ssh/config'), 'utf8');
  const added = await fetch(base + '/api/hosts', { method: 'POST', headers, body: JSON.stringify({ alias: 'imported-host', remotePort: 3426 }) });
  assert.equal(added.status, 200);
  assert.equal((await added.json()).login, true);
  assert.equal(app.getHost('imported-host').remotePort, 3426);
  assert.equal((await fetch(base + '/api/hosts/imported-host', { method: 'DELETE', headers })).status, 200);
  assert.throws(() => app.getHost('imported-host'));
  assert.equal(fs.readFileSync(path.join(home, '.ssh/config'), 'utf8'), sshBefore);
  const newHost = await fetch(base + '/api/hosts', { method: 'POST', headers, body: JSON.stringify({ alias: 'new-host', hostname: '192.0.2.2', user: 'ubuntu', port: 2222 }) });
  assert.equal(newHost.status, 200);
  const sshAfter = fs.readFileSync(path.join(home, '.ssh/config'), 'utf8');
  assert.ok(sshAfter.startsWith(sshBefore));
  assert.match(sshAfter, /Host new-host\n  HostName 192.0.2.2\n  User ubuntu\n  Port 2222/);
  assert.equal(fs.readFileSync(path.join(home, '.ssh/config.magpie-panel.bak'), 'utf8'), sshBefore);
  await fetch(base + '/api/hosts/new-host', { method: 'DELETE', headers });
  assert.equal(fs.readFileSync(path.join(home, '.ssh/config'), 'utf8'), sshAfter);
});

test('direct dialog separates gateway switches, local changes and SSH credentials', async () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const nodes = {}, calls = [], confirmations = [];
  for (const [, id] of html.matchAll(/id="(direct\w+)"/g)) {
    nodes[id] = { value: '', replaceChildren(...items) { this.items = items; }, focus() {},
      addEventListener(name, handler) { this['on' + name] = handler; }, showModal() {}, close() { this.onclose(); } };
  }
  const vendor = { provider: 'vendor', baseUrl: 'https://example.invalid/v1', models: ['raw'], off: false, otherEntries: 1 };
  let accept = false;
  const context = { URL, $: id => nodes[id], t: key => key, toast() {}, refresh() {}, el: (_tag, props) => props,
    confirm(prompt) { confirmations.push(prompt); return accept; },
    async api(method, route, body) {
      if (method === 'GET') return route.includes('/providers/') ? [{ ...vendor }] : { active: false };
      calls.push({ route, body });
      if (route.endsWith('provider-switch')) { vendor.off = body.off; return { ...vendor }; }
      if (route === '/api/local/native/direct' && !body.force) throw Object.assign(new Error('changed'), { code: 'nativeConflict' });
      return {};
    } };
  vm.runInNewContext(html.slice(html.indexOf('async function nativeMode'), html.indexOf('function targetOptions')) +
    html.slice(html.indexOf('let directTarget'), html.indexOf('async function refresh(')), context);
  await nodes.directCodex.onclick();
  nodes.directKey.value = 'previous';
  nodes.directProvider.value = 'vendor';
  nodes.directProvider.onchange();
  assert.equal(nodes.directKey.value, '');
  assert.equal(nodes.directModel.value, 'raw');
  assert.equal(nodes.directUrl.readOnly, true);
  assert.equal(nodes.directAuthRow.hidden, true);
  nodes.directKey.value = 'test-key';
  await nodes.directApply.onclick();
  await nodes.directSwitch.onclick();
  assert.equal(calls.length, 0);
  accept = true;
  await nodes.directSwitch.onclick();
  assert.equal(calls[0].route, '/api/local/provider-switch');
  assert.equal(calls[0].body.off, true);
  assert.ok(!Object.hasOwn(calls[0].body, 'apiKey'));
  assert.match(nodes.directSwitchInfo.textContent, /directOff.*directSharedHost/);
  await nodes.directApply.onclick();
  assert.equal(calls[1].route, '/api/local/native/direct');
  assert.equal(calls[2].body.force, true);
  assert.equal(calls[2].body.apiKey, 'test-key');
  assert.equal(confirmations.at(-1), 'nativeForceConfirm');
  assert.equal(nodes.directKey.value, '');
  await context.openDirect('server', 'claude', { active: true, mode: 'gateway' });
  assert.equal(nodes.directAuthRow.hidden, false);
  nodes.directAuth.value = 'bearer';
  nodes.directUrl.value = 'https://other.invalid';
  nodes.directModel.value = 'model';
  nodes.directKey.value = 'ssh-test-key';
  await nodes.directApply.onclick();
  assert.equal(calls[3].route, '/api/hosts/server/native/direct');
  assert.equal(calls[3].body.auth, 'bearer');
  assert.equal(calls[3].body.provider, null);
  assert.equal(nodes.directKey.value, '');
  await context.openDirect('server', 'claude', { active: true, mode: 'direct', ...vendor });
  assert.equal(nodes.directRestore.hidden, false);
  await nodes.directRestore.onclick();
  assert.equal(calls[4].route, '/api/hosts/server/native/restore');
  assert.ok(!Object.hasOwn(calls[4].body, 'apiKey'));
});

test('direct providers use protocol-specific public fields, confirm global changes and reject stale addresses', async () => {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const html = await (await fetch(base)).text();
  const headers = { 'X-Panel-Token': html.match(/const TOKEN = '([a-f0-9]+)'/)[1], 'Content-Type': 'application/json' };
  const post = (route, body) => fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body) });
  const file = path.join(home, '.config/magpie/providers.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const vendor = { id: 'vendor', responses: 'https://example.invalid/v1/', anthropic: 'https://example.invalid/anthropic',
    models: ['raw/model', 'bad model', 'raw/model'], key: 'private', keys: ['private2'], headers: { 'X-Test': 'hidden-value' } };
  const write = () => fs.writeFileSync(file, JSON.stringify({ providers: [vendor, { id: 'only-chat', chat: vendor.responses },
    { id: 'untrusted', responses: 'https://example.invalid/private4' }, { id: 'bad', responses: 'https://example.invalid/?key=private5' }] }));
  write();
  const original = app.data().settings.magpieExe;
  app.data().settings.magpieExe = path.join(dir, 'synthetic-magpie.exe');
  fs.writeFileSync(app.data().settings.magpieExe, 'synthetic executable');
  const calls = [];
  providerReply = args => { calls.push(args); vendor.off = args[1] === 'off'; write(); return 0; };
  try {
    assert.equal((await fetch(base + '/api/direct/providers/codex')).status, 401);
    const list = async tool => (await fetch(base + '/api/direct/providers/' + tool, { headers })).json();
    const choice = { provider: 'vendor', baseUrl: 'https://example.invalid/v1', models: ['raw/model'], off: false, temporary: false, otherEntries: 3 };
    assert.deepEqual(await list('codex'), [choice]);
    assert.deepEqual(await list('claude'), [{ ...choice, baseUrl: vendor.anthropic }]);
    const request = { tool: 'codex', provider: choice.provider, baseUrl: choice.baseUrl, off: true, confirm: true };
    const route = '/api/local/provider-switch';
    assert.equal((await post(route, { ...request, confirm: false })).status, 400);
    assert.equal((await post(route, { ...request, baseUrl: 'https://other.invalid' })).status, 409);
    assert.equal((await post(route, request)).status, 200);
    assert.deepEqual(await list('codex'), [{ ...choice, off: true }]);
    assert.equal((await post(route, { ...request, off: false })).status, 200);
    assert.deepEqual(calls, [['provider', 'off', 'vendor'], ['provider', 'on', 'vendor']]);
    providerReply = () => 0;
    assert.equal((await post(route, request)).status, 409, 'successful process exit alone cannot verify a toggle');
    vendor.responses = 'https://other.invalid/v1'; write();
    assert.equal((await post('/api/local/native/direct', { ...request, model: 'raw/model', apiKey: 'fake' })).status, 409);
    assert.equal((await post('/api/hosts/%40local/native/direct', request)).status, 404);
  } finally {
    app.data().settings.magpieExe = original;
    providerReply = null;
    fs.unlinkSync(file);
  }
});

test('local and remote direct routes use only the selected credential on stdin, survive sync and restore', async () => {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const token = (await (await fetch(base)).text()).match(/const TOKEN = '([a-f0-9]+)'/)[1];
  const headers = { 'X-Panel-Token': token, 'Content-Type': 'application/json' };
  const post = (route, body) => fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body) });
  const host = app.getHost('test-host'), original = structuredClone(host);
  const fixture = path.join(dir, 'direct-test');
  const body = { tool: 'codex', provider: null, baseUrl: 'https://vendor.invalid/v1', model: 'test/model',
    apiKey: "test-only-$'secret", confirm: true };
  const runHelper = (where, request) => {
    const root = path.join(fixture, where);
    const result = cp.spawnSync(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
      ['-I', '-S', '-B', '-X', 'utf8', path.join(dir, 'native-cli.py')], { input: JSON.stringify(request), encoding: 'utf8',
        windowsHide: true, env: { ...process.env, MAGPIE_NATIVE_HOME: root, CODEX_HOME: path.join(root, '.codex') } });
    return { out: result.stdout, err: result.stderr, code: result.status };
  };
  localReply = (request, args, options) => {
    assert.equal(options.env.MAGPIE_NATIVE_HOME, home);
    assert.equal(args.at(-1), path.join(dir, 'native-cli.py'));
    assert.ok(!JSON.stringify(args).includes(body.apiKey));
    return runHelper('pc', request);
  };
  remoteReply = script => {
    const here = script.match(/<<'PANEL_JSON'\n(.*)\nPANEL_JSON/);
    if (here) assert.ok(!script.includes('"$d/request"'));
    return runHelper('ssh', here ? JSON.parse(here[1]) : nativeRequest(script));
  };
  try {
    const before = children.length;
    for (const fields of [{ baseUrl: 'http://example.invalid' }, { baseUrl: 'https://example.invalid/v1/responses/' },
      { baseUrl: 'https://example.invalid/v1/messages', tool: 'claude', auth: 'apiKey' },
      { apiKey: 'magpie' }, { confirm: false }, { tool: 'agy' }]) {
      assert.equal((await post('/api/local/native/direct', { ...body, ...fields })).status, 400);
    }
    assert.equal(children.length, before);
    const local = await post('/api/local/native/direct', body);
    assert.equal(local.status, 200);
    assert.ok(!(await local.text()).includes(body.apiKey));
    const current = await (await fetch(base + '/api/local/native/codex', { headers })).json();
    assert.equal(current.mode, 'direct');
    assert.equal(current.model, body.model);
    assert.equal((await post('/api/local/native/restore', { tool: 'codex' })).status, 200);
    assert.equal(fs.existsSync(path.join(fixture, 'pc/.codex/config.toml')), false);
    const remote = await post('/api/hosts/test-host/native/direct', { ...body, tool: 'claude', auth: 'apiKey' });
    assert.equal(remote.status, 200);
    assert.equal(host.native.claude.mode, 'direct');
    assert.ok(!JSON.stringify(children.at(-1).args).includes(body.apiKey));
    const saved = path.join(fixture, 'ssh/.claude/settings.json');
    assert.equal(JSON.parse(fs.readFileSync(saved)).env.ANTHROPIC_API_KEY, body.apiKey);
    const sync = await app.nativeCall('test-host', { action: 'claude-catalog', extra: ['gateway/another'] });
    assert.equal(sync.skipped, true);
    assert.equal(sync.native.mode, 'direct');
    for (const value of [await remote.text(), JSON.stringify(host), fs.readFileSync(dataFile, 'utf8'),
      fs.readFileSync(path.join(runtime, 'events.jsonl'), 'utf8'), await (await fetch(base + '/api/logs', { headers })).text()]) {
      assert.ok(!value.includes(body.apiKey));
    }
    assert.equal((await post('/api/hosts/test-host/native/restore', { tool: 'claude' })).status, 200);
    assert.equal(fs.existsSync(saved), false);
    remoteReply = () => ({ out: '', err: body.apiKey, code: 1 });
    const error = await post('/api/hosts/test-host/native/direct', body);
    assert.equal(error.status, 502);
    assert.ok(!(await error.text()).includes(body.apiKey));
  } finally {
    localReply = remoteReply = null;
    Object.assign(host, original);
  }
});

test('HTTP inference handles text, truncation, API errors and malformed responses without external requests', async () => {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const html = await (await fetch(base)).text();
  const token = html.match(/const TOKEN = '([a-f0-9]+)'/)[1];
  const headers = { 'X-Panel-Token': token, 'Content-Type': 'application/json' };
  const host = app.getHost('test-host'), previousTest = host.lastTest;
  let response = { choices: [{ message: { content: 'MAGPIE_OK' }, finish_reason: 'stop' }] };
  remoteReply = script => {
    const payload = script.match(/echo '([A-Za-z0-9+/=]+)' \| base64 -d > "\$f"/)[1];
    const body = JSON.parse(Buffer.from(payload, 'base64').toString());
    assert.equal(body.model, 'synthetic/model');
    assert.equal(body.max_tokens, 256);
    assert.match(script, /http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions/);
    return { out: (typeof response === 'string' ? response : JSON.stringify(response)) + '\nELAPSED=12\n' };
  };
  const request = model => fetch(base + '/api/hosts/test-host/test', {
    method: 'POST', headers, body: JSON.stringify({ model }),
  });
  try {
    let res = await request('synthetic/model');
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.exactMatch, true);
    assert.equal(body.elapsedMs, 12);
    assert.equal(body.truncated, false);
    response.choices[0] = { message: { content: 'partial' }, finish_reason: 'length' };
    body = await (await request('synthetic/model')).json();
    assert.equal(body.exactMatch, false);
    assert.equal(body.truncated, true);
    const successful = host.lastTest;
    for (const failure of [{ error: { message: 'synthetic rate limit' } }, { choices: [] },
      { choices: [{ message: { content: '   ' } }] }, 'not-json', '{invalid']) {
      response = failure;
      res = await request('synthetic/model');
      assert.ok(res.status >= 400);
      assert.equal(typeof (await res.json()).error, 'string');
      assert.equal(host.lastTest, successful);
    }
    const before = children.length;
    assert.equal((await request('bad model;command')).status, 400);
    assert.equal(children.length, before);
  } finally { remoteReply = null; host.lastTest = previousTest; }
});

test('HTTP daemon restart locks sync, restore and host edits until verified completion', async () => {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const html = await (await fetch(base)).text();
  const token = html.match(/const TOKEN = '([a-f0-9]+)'/)[1];
  const headers = { 'X-Panel-Token': token, 'Content-Type': 'application/json' };
  const host = app.getHost('test-host'), original = { ...host }, previousFetch = global.fetch;
  const settings = { ...app.data().settings };
  let release, entered, pending;
  const held = new Promise(resolve => { release = resolve; });
  const waiting = new Promise(resolve => { entered = resolve; });
  global.fetch = (url, ...args) => new URL(url).pathname === '/v1/models'
    ? Promise.resolve({ ok: true, json: async () => ({ data: [{ id: 'synthetic' }] }) })
    : previousFetch(url, ...args);
  const request = route => fetch(base + route, { method: 'POST', headers, body: '{}' });
  remoteReply = async script => {
    const req = nativeRequest(script);
    if (req.action === 'catalog') return { out: JSON.stringify({ ok: true, data: { changed: false, native: { active: true } } }) };
    assert.equal(req.action, 'daemon-restart');
    entered(); await held;
    return { out: JSON.stringify({ ok: true, data: { restarted: true, verified: true, modelCount: 1 } }) };
  };
  try {
    pending = request('/api/hosts/test-host/codex-daemon');
    await Promise.race([waiting, pending.then(r => assert.fail('Daemon request ended before lock check: ' + r.status))]);
    assert.equal(app.hostView(host).busy, true);
    const before = children.length;
    for (const route of ['codex-daemon', 'sync', 'native/restore', 'update', 'test', 'codex-repair']) {
      assert.equal((await request('/api/hosts/test-host/' + route)).status, 409, route);
    }
    const targetRetry = await fetch(base + '/api/hosts/test-host/sync-target', { method: 'POST', headers, body: JSON.stringify({ target: 'codex' }) });
    assert.equal(targetRetry.status, 200);
    assert.ok((await targetRetry.json()).results[0].error, 'a target retry reports the host lock without starting a second SSH operation');
    const all = await (await request('/api/sync/all')).json();
    assert.ok(all.results[0].error);
    assert.equal(children.length, before);
    release();
    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal((await res.json()).verified, true);
    assert.equal(app.hostView(host).busy, false);
  } finally {
    release(); if (pending) await pending;
    global.fetch = previousFetch; remoteReply = null;
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    app.data().settings = settings;
  }
});

test('HTTP clear-all route shares the host lock with repair and cleanup and releases it after failure', async () => {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const html = await (await fetch(base)).text();
  const token = html.match(/const TOKEN = '([a-f0-9]+)'/)[1];
  const headers = { 'X-Panel-Token': token, 'Content-Type': 'application/json' };
  let release, started;
  const blocked = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  let clearRequest;
  try {
    remoteReply = () => ({ out: JSON.stringify({ ok: true, data: clearAllPlan() }) });
    const previewResponse = await fetch(base + '/api/hosts/test-host/codex-backups/preview', { method: 'POST', headers, body: '{}' });
    const preview = await previewResponse.json();
    assert.equal(previewResponse.status, 200);
    remoteReply = async script => {
      assert.deepEqual(backupRequest(script), { action: 'clear', snapshot: 'c'.repeat(64) });
      started();
      await blocked;
      return { out: JSON.stringify({ ok: false, error: 'simulated failure', data: { deletedCount: 0, errors: [] } }) };
    };
    clearRequest = fetch(base + '/api/hosts/test-host/codex-backups/clear', { method: 'POST', headers, body: JSON.stringify({ previewId: preview.previewId }) });
    await entered;
    const before = children.length;
    for (const route of ['codex-repair', 'codex-backups/cleanup', 'codex-backups/clear', 'codex-backups/preview']) {
      const response = await fetch(base + '/api/hosts/test-host/' + route, { method: 'POST', headers, body: '{}' });
      assert.equal(response.status, 409, route);
    }
    assert.equal(children.length, before);
    release();
    const cleared = await clearRequest;
    assert.equal(cleared.status, 200);
    assert.equal((await cleared.json()).ok, false);
    remoteReply = () => ({ out: JSON.stringify({ ok: true, data: clearAllPlan() }) });
    assert.equal((await fetch(base + '/api/hosts/test-host/codex-backups/preview', { method: 'POST', headers, body: '{}' })).status, 200);
    const reused = await fetch(base + '/api/hosts/test-host/codex-backups/clear', { method: 'POST', headers, body: JSON.stringify({ previewId: preview.previewId }) });
    assert.equal(reused.status, 409);
  } finally {
    release();
    if (clearRequest) await clearRequest;
    remoteReply = null;
  }
});

test('HTTP supports password import from local SSH, protects auth changes and omits credentials from results and logs', async () => {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const html = await (await fetch(base)).text();
  const token = html.match(/const TOKEN = '([a-f0-9]+)'/)[1];
  const headers = { 'X-Panel-Token': token, 'Content-Type': 'application/json' };
  const beforeConfig = fs.readFileSync(path.join(home, '.ssh/config'), 'utf8');
  const secret = 'synthetic-http-password';
  try {
    const added = await fetch(base + '/api/hosts', { method: 'POST', headers, body: JSON.stringify({ alias: 'imported-host', authMode: 'password', password: secret }) });
    assert.equal(added.status, 200);
    const result = await added.json();
    assert.equal(result.login, true);
    assert.equal(JSON.stringify(result).includes(secret), false);
    assert.equal(app.hostView(app.getHost('imported-host')).authMode, 'password');
    assert.equal(app.hostView(app.getHost('imported-host')).passwordReady, true);
    assert.equal(fs.readFileSync(path.join(home, '.ssh/config'), 'utf8'), beforeConfig);
    assert.equal(fs.existsSync(path.join(home, '.ssh/magpie_imported-host_ed25519')), false);
    assert.equal(fs.readFileSync(dataFile, 'utf8').includes(secret), false);
    assert.equal((await fetch(base + '/api/hosts/imported-host/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
    assert.equal((await fetch(base + '/api/hosts/imported-host/auth', { method: 'POST', headers: { ...headers, Origin: 'https://foreign.example' }, body: '{}' })).status, 403);
    const switched = await fetch(base + '/api/hosts/imported-host/auth', { method: 'POST', headers, body: JSON.stringify({ authMode: 'key' }) });
    assert.equal(switched.status, 200);
    assert.equal(app.hostView(app.getHost('imported-host')).passwordReady, false);
    const logText = await (await fetch(base + '/api/logs', { headers })).text();
    assert.equal(logText.includes(secret), false);
  } finally {
    await fetch(base + '/api/hosts/imported-host', { method: 'DELETE', headers });
  }
});

test('HTTP private-key paths are local-only and reject SSH config injection atomically', async () => {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const html = await (await fetch(base)).text();
  const token = html.match(/const TOKEN = '([a-f0-9]+)'/)[1];
  const headers = { 'X-Panel-Token': token, 'Content-Type': 'application/json' };
  const config = path.join(home, '.ssh/config');
  const beforeConfig = fs.readFileSync(config, 'utf8');
  for (const identityFile of ['relative-key', '~/.ssh/key\nProxyCommand bad', '~/.ssh/"bad"', '~/.ssh/%d/key']) {
    const response = await fetch(base + '/api/hosts', { method: 'POST', headers, body: JSON.stringify({ alias: 'identity-host', hostname: '192.0.2.21', user: 'tester', identityFile }) });
    assert.equal(response.status, 400);
    assert.equal(fs.readFileSync(config, 'utf8'), beforeConfig);
  }
  try {
    const response = await fetch(base + '/api/hosts', { method: 'POST', headers, body: JSON.stringify({ alias: 'identity-host', hostname: '192.0.2.21', user: 'tester', identityFile: '~/.ssh/private key' }) });
    assert.equal(response.status, 200);
    assert.match(fs.readFileSync(config, 'utf8'), /IdentityFile "~\/\.ssh\/private key"/);
    assert.equal('identityFile' in app.getHost('identity-host'), false);
    assert.equal(children.at(-1).args.includes('-i'), false);
  } finally {
    await fetch(base + '/api/hosts/identity-host', { method: 'DELETE', headers });
    fs.writeFileSync(config, beforeConfig);
  }
});

test('HTTP local history routes require a token, return local sessions and share the repair/backup operation lock', { skip: process.platform !== 'win32' }, async () => {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const html = await (await fetch(base)).text();
  const token = html.match(/const TOKEN = '([a-f0-9]+)'/)[1];
  const headers = { 'X-Panel-Token': token, 'Content-Type': 'application/json' };
  let release, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  localReply = async request => {
    if (request.action === 'status') return { out: JSON.stringify({ target: 'local', codexHome: 'synthetic-home', clients: [], binaryFound: true }) };
    if (request.action === 'sessions') return { out: JSON.stringify({ sessions: [{ id: '11111111-2222-4333-8444-555555555555', name: 'local-sample', at: '2026-01-01' }] }) };
    if (request.action === 'preview') { entered(); await held; return { out: JSON.stringify({ ok: true, data: clearAllPlan() }) }; }
    return { out: '{}', code: 1, err: 'unexpected operation' };
  };
  try {
    assert.equal((await fetch(base + '/api/local/codex-status')).status, 401);
    assert.equal((await fetch(base + '/api/local/codex-repair', { method: 'POST', headers: { ...headers, Origin: 'https://foreign.example' }, body: '{}' })).status, 403);
    const status = await (await fetch(base + '/api/local/codex-status', { headers })).json();
    assert.equal(status.target, 'local');
    const sessions = await (await fetch(base + '/api/local/codex-sessions', { headers })).json();
    assert.equal(sessions.sessions[0].name, 'local-sample');
    const preview = fetch(base + '/api/local/codex-backups/preview', { method: 'POST', headers, body: '{}' });
    await waiting;
    const before = children.length;
    for (const route of ['codex-repair', 'codex-backups/clear', 'codex-backups/cleanup']) {
      const result = await fetch(base + '/api/local/' + route, { method: 'POST', headers, body: JSON.stringify({ session: 'local-sample' }) });
      assert.equal(result.status, 409);
    }
    assert.equal(children.length, before);
    release();
    assert.equal((await preview).status, 200);
    assert.equal((await fetch(base + '/api/local/codex-backups/preview', { method: 'POST', headers, body: '{}' })).status, 200);
  } finally { release(); localReply = null; }
});

test('cloud Magpie verifies credentials, syncs protocol configs to every Agent and keeps secrets off responses and argv', async () => {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const html = await (await fetch(base)).text();
  const headers = { 'X-Panel-Token': html.match(/const TOKEN = '([a-f0-9]+)'/)[1], 'Content-Type': 'application/json' };
  const previousFetch = global.fetch;
  const cloudKey = 'synthetic-cloud-key-for-sync';
  const cloudUrl = 'https://cloud-magpie.invalid/v1';
  const host = app.getHost('test-host');
  const previousCloudSync = host.cloudMagpieSync;
  const previousSettings = { ...app.data().settings };
  let nativeRequests;
  global.fetch = async (url, options) => {
    if (String(url).startsWith(base)) return previousFetch(url, options);
    assert.ok([cloudUrl + '/models', cloudUrl + '/models?client_version=0.180.0'].includes(String(url)));
    assert.equal(options.headers.Authorization, 'Bearer ' + cloudKey);
    if (String(url).includes('?client_version=')) return { ok: true, json: async () => ({ models: [
      { slug: 'gpt-cloud', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'ultra' }, { effort: 'persistent' }] },
      { slug: 'codex-only-extra', supported_reasoning_levels: [{ effort: 'high' }] },
    ] }) };
    return { ok: true, json: async () => ({ data: [
      { id: 'omni/gpt-cloud', reasoning_levels: ['low', 'high'], context_length: 128000, max_output_tokens: 16000 },
      { id: 'claude-cloud', reasoning_levels: ['high'] }, { id: 'gemini-cloud' },
    ] }) };
  };
  remoteReply = script => {
    if (script.includes('# MAGPIE_T3_CATALOG_SYNC')) return { out: '{"status":"skipped"}\n' };
    const match = script.match(/<<'PANEL_JSON'\n([\s\S]*?)\nPANEL_JSON/);
    assert.ok(match, 'cloud credentials are sent over SSH stdin');
    assert.doesNotMatch(JSON.stringify(children.at(-1).args), new RegExp(cloudKey));
    const request = JSON.parse(match[1]);
    assert.equal(request.action, 'sync-batch');
    nativeRequests = request.requests;
    assert.equal(JSON.stringify(request).includes(cloudKey), true);
    return { out: JSON.stringify({ ok: true, data: { results: request.requests.map(item => ({ ok: true,
      action: item.action, syncTarget: item.syncTarget,
      data: item.syncTarget === 'opencode' ? { changed: true, count: 3 } :
        { applied: true, changed: true, model: item.model, count: 3,
          native: { active: false, mode: item.tool === 'codex' || item.tool === 'claude' ? 'direct' : 'gateway', model: item.model } },
    })) } }) };
  };
  try {
    app.data().settings.codexModel = 'claude-cloud';
    const response = await fetch(base + '/api/cloud-magpie/sync', { method: 'POST', headers,
      body: JSON.stringify({ baseUrl: cloudUrl, apiKey: cloudKey }) });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(!body.includes(cloudKey));
    const result = JSON.parse(body);
    assert.equal(result.source.modelCount, 3);
    assert.equal(result.results[0].ok, true);
    assert.deepEqual(result.results[0].targets.t3, { ok: true, changed: false, skipped: true, count: 3 });
    const byTarget = Object.fromEntries(nativeRequests.map(item => [item.syncTarget, item]));
    assert.equal(byTarget.codex.direct.baseUrl, cloudUrl);
    assert.equal(byTarget.codex.direct.apiKey, cloudKey);
    assert.equal(byTarget.codex.model, 'claude-cloud');
    assert.deepEqual(byTarget.codex.direct.models, ['claude-cloud', 'gemini-cloud', 'omni/gpt-cloud']);
    assert.deepEqual(byTarget.codex.direct.codexLevels['omni/gpt-cloud'], ['low', 'ultra', 'persistent']);
    assert.equal(byTarget.claude.direct.baseUrl, 'https://cloud-magpie.invalid');
    assert.equal(byTarget.opencode.providerName, 'magpie-cloud');
    assert.equal(byTarget.opencode.provider.options.apiKey, cloudKey);
    assert.equal(byTarget.agy.gateway.baseUrl, 'https://cloud-magpie.invalid');
    assert.equal(byTarget.agyGateway.gateway.apiKey, cloudKey);
    const state = await (await fetch(base + '/api/state', { headers })).text();
    assert.ok(!state.includes(cloudKey));
    assert.equal(JSON.parse(state).cloudMagpie.baseUrl, cloudUrl);
    assert.ok(!fs.readFileSync(path.join(runtime, 'events.jsonl'), 'utf8').includes(cloudKey));
    const stored = fs.readFileSync(path.join(runtime, 'cloud-magpie.json'), 'utf8');
    assert.ok(stored.includes(cloudKey), 'credential stays in the private local cloud configuration file');
    global.fetch = async (url, options) => String(url).startsWith(base) ? previousFetch(url, options) : ({ ok: false, status: 401 });
    const failed = await fetch(base + '/api/cloud-magpie/sync', { method: 'POST', headers,
      body: JSON.stringify({ baseUrl: cloudUrl, apiKey: cloudKey }) });
    assert.equal(failed.status, 401);
    assert.ok(!(await failed.text()).includes(cloudKey));
    global.fetch = async (url, options) => String(url).startsWith(base) ? previousFetch(url, options) : ({ ok: false, status: 500 });
    const catalogFailed = await fetch(base + '/api/cloud-magpie/sync', { method: 'POST', headers,
      body: JSON.stringify({ baseUrl: cloudUrl, apiKey: cloudKey }) });
    assert.equal(catalogFailed.status, 502);
    assert.match(await catalogFailed.text(), /HTTP 500/);
  } finally {
    global.fetch = previousFetch;
    remoteReply = null;
    host.cloudMagpieSync = previousCloudSync;
    app.data().settings = previousSettings;
    try { fs.unlinkSync(path.join(runtime, 'cloud-magpie.json')); } catch {}
  }
});

test('switching to cloud Magpie refreshes an active managed Codex daemon automatically', async () => {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const html = await (await fetch(base)).text();
  const headers = { 'X-Panel-Token': html.match(/const TOKEN = '([a-f0-9]+)'/)[1], 'Content-Type': 'application/json' };
  const previousFetch = global.fetch;
  const cloudKey = 'synthetic-cloud-key-for-codex-refresh';
  const cloudUrl = 'https://cloud-magpie.invalid/v1';
  const host = app.getHost('test-host');
  const original = structuredClone(host);
  const settings = { ...app.data().settings };
  const actions = [];
  let codexCatalogChanged = true;
  global.fetch = async (url, options) => String(url).startsWith(base) ? previousFetch(url, options) : ({ ok: true, json: async () => ({ data: [
    { id: 'gpt-cloud', reasoning_levels: ['low', 'ultra', 'persistent'] },
  ] }) });
  remoteReply = script => {
    if (script.includes('# MAGPIE_T3_CATALOG_SYNC')) return { out: '{"status":"skipped"}\n' };
    const batch = script.match(/<<'PANEL_JSON'\n([\s\S]*?)\nPANEL_JSON/);
    if (batch) {
      const request = JSON.parse(batch[1]);
      assert.equal(request.action, 'sync-batch');
      const results = request.requests.map(item => {
        actions.push(item.action);
        const data = item.action === 'opencode-cloud'
          ? { changed: true, count: 1 }
          : { applied: true, changed: item.syncTarget === 'codex' ? codexCatalogChanged : true, model: item.model, count: 1,
            native: { active: true, mode: item.tool === 'codex' || item.tool === 'claude' ? 'direct' : 'gateway',
              provider: item.tool === 'codex' || item.tool === 'claude' ? 'magpie-cloud' : undefined, model: item.model } };
        return { ok: true, action: item.action, syncTarget: item.syncTarget, data };
      });
      return { out: JSON.stringify({ ok: true, data: { results } }) };
    }
    const request = nativeRequest(script);
    actions.push(request.action);
    if (request.action === 'daemon-restart') {
      return { out: JSON.stringify({ ok: true, data: { restarted: true, verified: true, modelCount: 1, appServerVersion: 'synthetic' } }) };
    }
    const data = request.action === 'opencode-cloud'
      ? { changed: true, count: 1 }
      : { applied: true, changed: true, model: request.model, count: 1,
        native: { active: true, mode: request.tool === 'codex' || request.tool === 'claude' ? 'direct' : 'gateway',
          provider: request.tool === 'codex' || request.tool === 'claude' ? 'magpie-cloud' : undefined, model: request.model } };
    return { out: JSON.stringify({ ok: true, data }) };
  };
  try {
    Object.assign(app.data().settings, { magpieSource: 'local', autoSyncMagpie: false });
    host.native = { codex: { active: true, mode: 'direct', provider: 'magpie-cloud', model: 'gpt-cloud' } };
    const response = await fetch(base + '/api/magpie/source', { method: 'POST', headers,
      body: JSON.stringify({ source: 'cloud', baseUrl: cloudUrl, apiKey: cloudKey, auth: 'bearer' }) });
    assert.equal(response.status, 200);
    await new Promise(resolve => setTimeout(resolve, 1800));
    assert.ok(actions.includes('daemon-restart'));
    assert.equal(host.codexCatalogPending, false);
    const restarts = actions.filter(action => action === 'daemon-restart').length;
    codexCatalogChanged = false;
    const unchanged = await app.syncCloudMagpie({ baseUrl: cloudUrl, auth: 'bearer', apiKey: cloudKey }, 'auto');
    assert.equal(unchanged.results[0].targets.codex.changed, false);
    assert.equal(actions.filter(action => action === 'daemon-restart').length, restarts);
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    app.data().settings = settings;
    global.fetch = previousFetch;
    remoteReply = null;
    try { fs.unlinkSync(path.join(runtime, 'cloud-magpie.json')); } catch {}
  }
});

test('cloud sync skips standalone agy when the shared Antigravity gateway is already active', async () => {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const html = await (await fetch(base)).text();
  const headers = { 'X-Panel-Token': html.match(/const TOKEN = '([a-f0-9]+)'/)[1], 'Content-Type': 'application/json' };
  const previousFetch = global.fetch;
  const cloudKey = 'synthetic-cloud-key-for-shared-gateway';
  const cloudUrl = 'https://cloud-magpie.invalid/v1';
  const host = app.getHost('test-host');
  const original = structuredClone(host);
  let nativeRequests = [];
  host.lastCheck = { tools: { agy: true } };
  host.native = { 'agy-gateway': { active: true } };
  global.fetch = async url => String(url).startsWith(base) ? previousFetch(url) : ({ ok: true, json: async () => ({ data: [{ id: 'gemini-cloud' }] }) });
  remoteReply = script => {
    if (script.includes('# MAGPIE_T3_CATALOG_SYNC')) return { out: '{"status":"skipped"}\n' };
    const match = script.match(/<<'PANEL_JSON'\n([\s\S]*?)\nPANEL_JSON/);
    assert.ok(match, 'cloud credentials are sent over SSH stdin');
    const request = JSON.parse(match[1]);
    nativeRequests = request.requests;
    assert.equal(request.action, 'sync-batch');
    return { out: JSON.stringify({ ok: true, data: { results: request.requests.map(item => ({ ok: true,
      action: item.action, syncTarget: item.syncTarget,
      data: item.syncTarget === 'opencode' ? { changed: false, count: 1 } :
        { applied: true, changed: false, model: item.model, count: 1,
          native: { active: true, mode: item.tool === 'codex' || item.tool === 'claude' ? 'direct' : 'gateway', model: item.model } },
    })) } }) };
  };
  try {
    const result = await app.syncCloudMagpie({ baseUrl: cloudUrl, auth: 'bearer', apiKey: cloudKey });
    assert.equal(result.results[0].targets.agy.skipped, true);
    assert.equal(result.results[0].targets.agy.reason, 'the Antigravity shared gateway is already active');
    assert.equal(nativeRequests.some(item => item.syncTarget === 'agy'), false);
    assert.equal(result.results[0].targets.agyGateway.ok, true);
    assert.equal(result.results[0].ok, true, JSON.stringify(result.results[0]));
  } finally {
    global.fetch = previousFetch;
    remoteReply = null;
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    try { fs.unlinkSync(path.join(runtime, 'cloud-magpie.json')); } catch {}
  }
});
