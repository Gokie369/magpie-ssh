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
function readUiSource() { return fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8') + String.fromCharCode(10) + fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8'); }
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
fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
fs.copyFileSync(path.join(__dirname, 'lib/panel-events.js'), path.join(dir, 'lib/panel-events.js'));
fs.copyFileSync(path.join(__dirname, 'lib/http-api.js'), path.join(dir, 'lib/http-api.js'));
fs.copyFileSync(path.join(__dirname, 'lib/cloud-direct-settings.js'), path.join(dir, 'lib/cloud-direct-settings.js'));
fs.copyFileSync(path.join(__dirname, 'lib/cloud-direct-service.js'), path.join(dir, 'lib/cloud-direct-service.js'));
fs.copyFileSync(path.join(__dirname, 'lib/ssh-config.js'), path.join(dir, 'lib/ssh-config.js'));
fs.copyFileSync(path.join(__dirname, 'index.html'), path.join(dir, 'index.html'));
fs.copyFileSync(path.join(__dirname, 'i18n.js'), path.join(dir, 'i18n.js'));
for (const file of ['app.js', 'app.css']) fs.copyFileSync(path.join(__dirname, file), path.join(dir, file));
fs.mkdirSync(path.join(dir, 'tools/codex-history-repair'), { recursive: true });
for (const file of ['repair.py', 'codex_rpc.py', 'backups.py', 'local.py', 'windows_io.py']) fs.copyFileSync(path.join(__dirname, 'tools/codex-history-repair', file), path.join(dir, 'tools/codex-history-repair', file));
fs.copyFileSync(path.join(__dirname, 'tools/codex-history-repair/discovery.py'), path.join(dir, 'tools/codex-history-repair/discovery.py'));
for (const file of ['toml-config.py', 'sync-opencode.py', 'codex-daemon.py', 'agy-config.py', 'agy-gateway.py', 'cloud-direct.py', 'cloud-transaction.py', 'agy-magpie-acp.mjs', 'sync-t3-antigravity.mjs']) fs.copyFileSync(path.join(__dirname, 'tools', file), path.join(dir, 'tools', file));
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
let nativeBatchCalls = 0;
async function apiResult(response) {
  const payload = await response.json();
  if (payload?.ok === true) return payload.data;
  if (payload?.ok === false && payload.error && typeof payload.error === 'object') {
    return { error: payload.error.message, code: payload.error.code, requestId: payload.error.requestId };
  }
  return payload;
}
async function runNativeScript(script, child) {
  const match = script.match(/echo '([A-Za-z0-9+/=]+)' \| base64 -d > "\$d\/request"/);
  if (!match) return remoteReply(script, child);
  const request = JSON.parse(Buffer.from(match[1], 'base64').toString());
  if (request.action !== 'sync-batch') return remoteReply(script, child);
  nativeBatchCalls++;
  const results = [];
  for (const item of request.requests) {
    const encoded = Buffer.from(JSON.stringify(item)).toString('base64');
    const nestedScript = script.replace(match[1], encoded);
    const response = await remoteReply(nestedScript, child);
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
  assert.ok(['ssh', 'python', 'python3', 'powershell.exe', path.join(dir, 'synthetic-magpie.exe')].includes(cmd));
  const p = new EventEmitter();
  p.pid = 100000 + children.length;
  p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.stdin = new PassThrough();
  p.input = '';
  p.stdin.on('data', d => { p.input += d.toString(); });
  p.args = args;
  p.options = options;
  p.unref = () => {};
  p.kill = () => { p.killed = true; process.nextTick(() => p.emit('close', 0)); return true; };
  if (cmd !== 'powershell.exe') children.push(p);
  if (cmd === 'powershell.exe') p.stdin.on('finish', () => {
    const script = args.at(-1);
    const encoded = script.includes('ConvertFrom-SecureString')
      ? 'TESTDPAPI:' + Buffer.from(p.input).toString('base64')
      : Buffer.from(p.input.replace(/^TESTDPAPI:/, ''), 'base64').toString();
    p.stdout.end(encoded); p.stderr.end(''); p.emit('close', 0);
  });
  if (cmd === path.join(dir, 'synthetic-magpie.exe')) process.nextTick(() => p.emit('spawn'));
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
        : remoteReply ? await runNativeScript(p.input, p) : { out: 'MAGPIE_CLEANUP_UNSAFE\n', code: 0 };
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
  const html = readUiSource();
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
  const html = readUiSource();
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
  const html = readUiSource();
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
  const loaded = originalSpawn(process.execPath, ['-e', `const p=require(${JSON.stringify(path.join(dir, 'server.js'))});p.server.listen(0,'127.0.0.1',async()=>{const base='http://127.0.0.1:'+p.server.address().port;const html=await(await fetch(base)).text();const token=html.match(/<meta name="panel-token" content="([a-f0-9]+)">/)[1];const logs=await(await fetch(base+'/api/logs',{headers:{'X-Panel-Token':token}})).json();console.log(JSON.stringify(logs.data));p.server.close();});`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
  global.fetch = async () => ({ ok: true, json: async () => ({ data: [{ id: 'local/model' }] }) });
  remoteReply = script => {
    const request = nativeRequest(script);
    actions.push(request.action);
    return { out: JSON.stringify({ ok: true, data: { skipped: true, native: { active: false } } }) };
  };
  let t3Attempts = 0;
  t3Reply = script => {
    t3Attempts++;
    // Simulate the shell's early exit on a host with an active cloud bridge.
    const guard = script.match(/if \[ -e "\$HOME\/\.t3\/userdata\/antigravity-magpie-cloud\.json" \]; then\r?\n +printf [^\n]*'\{"status":"skipped"\}'\r?\n +exit 0\r?\nfi/);
    assert.ok(guard, 'local T3 sync must stop when the remote cloud bridge exists');
    assert.ok(guard.index < script.indexOf('"$d/sync.mjs"'));
    return { out: '{"status":"skipped"}\n' };
  };
  try {
    await app.syncAllMagpie('auto', null, false);
    assert.ok(actions.includes('agy-catalog'));
    assert.ok(actions.includes('agy-gateway-catalog'));
    assert.equal(t3Attempts, 1);
    assert.equal(host.magpieSync.targets.t3.status, 'skipped');
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    app.data().settings = settings;
    global.fetch = previousFetch; remoteReply = null; t3Reply = null;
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
    const html = readUiSource();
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
  const html = readUiSource();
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
  const html = readUiSource();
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
  const html = readUiSource();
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
  const html = readUiSource();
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
  const html = readUiSource();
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

test('frontend API client unwraps the standard envelope and retains error request IDs', async () => {
  const html = readUiSource();
  const start = html.indexOf('async function api(method, path, body) {');
  const end = html.indexOf('async function nativeMode(', start);
  assert.ok(start >= 0 && end > start);
  const requests = [];
  const context = {
    TOKEN: 'test-token', LANG: 'en', t: key => key,
    fetch: async (route, options) => {
      requests.push({ route, options });
      return { ok: true, status: 200, headers: { get: () => 'request-ok' },
        json: async () => ({ ok: true, data: { value: 7 } }) };
    },
  };
  vm.runInNewContext(html.slice(start, end), context);
  assert.deepEqual(JSON.parse(JSON.stringify(await context.api('POST', '/api/example', { value: 4 }))), { value: 7 });
  assert.equal(requests[0].route, '/api/v1/example');
  assert.equal(requests[0].options.headers['X-Panel-Token'], 'test-token');
  assert.deepEqual(JSON.parse(requests[0].options.body), { value: 4 });

  context.fetch = async () => ({ ok: false, status: 409, headers: { get: () => 'request-conflict' },
    json: async () => ({ ok: false, error: { code: 'opBusy', message: 'Busy', requestId: 'request-conflict' } }) });
  await assert.rejects(context.api('POST', '/api/example'), error => {
    assert.equal(error.code, 'opBusy');
    assert.equal(error.status, 409);
    assert.equal(error.requestId, 'request-conflict');
    return true;
  });
  context.fetch = async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) });
  await assert.rejects(context.api('GET', '/api/example'), error => error.code === 'apiInvalidResponse');
});

test('HTTP API rejects missing token, foreign origin, invalid JSON and SSH option injection', async () => {
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const page = await fetch(base);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.doesNotMatch(page.headers.get('content-security-policy'), /script-src[^;]*unsafe-inline/);
  const html = await page.text();
  const token = html.match(/<meta name="panel-token" content="([a-f0-9]+)">/)[1];
  assert.equal((html.match(/<script src="\/i18n\.js"/g) || []).length, 1, 'the translation module is loaded once');
  assert.match(html, /<script src="\/i18n\.js" defer><\/script>\s*<script src="\/app\.js" defer>/,
    'deferred app assets keep deterministic load order');
  assert.equal((await fetch(base + '/i18n.js')).status, 200);
  const appScript = await fetch(base + '/app.js');
  assert.equal(appScript.status, 200);
  assert.match(appScript.headers.get('content-type'), /javascript/);
  assert.match(await appScript.text(), /name=panel-token/);
  const appStyles = await fetch(base + '/app.css');
  assert.equal(appStyles.status, 200);
  assert.match(appStyles.headers.get('content-type'), /text\/css/);
  assert.match(await appStyles.text(), /--accent:/);
  const unauthenticated = await fetch(base + '/api/logs');
  assert.equal(unauthenticated.status, 401);
  const failureEnvelope = await unauthenticated.json();
  assert.deepEqual(Object.keys(failureEnvelope), ['ok', 'error']);
  assert.equal(failureEnvelope.ok, false);
  assert.equal(failureEnvelope.error.code, 'sessionExpired');
  assert.equal(typeof failureEnvelope.error.message, 'string');
  assert.equal(typeof failureEnvelope.error.requestId, 'string');
  assert.equal(unauthenticated.headers.get('x-request-id'), failureEnvelope.error.requestId);
  assert.equal(unauthenticated.headers.get('x-magpie-api-version'), '1');
  const stateEnvelopeResponse = await fetch(base + '/api/state', { headers: { 'X-Panel-Token': token } });
  const stateEnvelope = await stateEnvelopeResponse.json();
  assert.deepEqual(Object.keys(stateEnvelope), ['ok', 'data']);
  assert.equal(stateEnvelope.ok, true);
  assert.equal(typeof stateEnvelope.data.settings, 'object');
  const versionedStateResponse = await fetch(base + '/api/v1/state', { headers: { 'X-Panel-Token': token } });
  assert.equal(versionedStateResponse.status, 200);
  assert.equal(versionedStateResponse.headers.get('x-magpie-api-version'), '1');
  assert.equal((await versionedStateResponse.json()).ok, true);
  const wrongMethod = await fetch(base + '/api/state', { method: 'POST', headers: { 'X-Panel-Token': token, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  assert.equal((await apiResult(wrongMethod)).code, 'methodNotAllowed');
  const diagnostics = await apiResult(await fetch(base + '/api/v1/logs', { headers: { 'X-Panel-Token': token } }));
  const methodEvent = diagnostics.find(row => row.requestId === wrongMethod.headers.get('x-request-id'));
  assert.equal(methodEvent.errorCode, 'methodNotAllowed');
  assert.equal(methodEvent.msg.params.status, 405);
  assert.equal(diagnostics.some(row => row.requestId === failureEnvelope.error.requestId), false);
  const zh = await fetch(base + '/api/hosts/nope/check', { method: 'POST', headers: { 'X-Panel-Token': token, 'X-Panel-Lang': 'zh', 'Content-Type': 'application/json' }, body: '{}' });
  assert.match((await apiResult(zh)).error, /面板里没有/);
  const en = await fetch(base + '/api/hosts/nope/check', { method: 'POST', headers: { 'X-Panel-Token': token, 'X-Panel-Lang': 'en', 'Content-Type': 'application/json' }, body: '{}' });
  assert.match((await apiResult(en)).error, /not in the panel/);
  const headers = { 'X-Panel-Token': token, 'Content-Type': 'application/json' };
  assert.equal((await fetch(base + '/api/logs', { headers: { ...headers, Origin: 'https://untrusted.example' } })).status, 403);
  for (const body of ['null', '[]', '{invalid']) {
    assert.equal((await fetch(base + '/api/hosts', { method: 'POST', headers, body })).status, 400);
  }
  const oversized = await fetch(base + '/api/settings', { method: 'POST', headers, body: JSON.stringify({ pad: 'x'.repeat(1100000) }) });
  assert.equal(oversized.status, 413);
  assert.match((await apiResult(oversized)).error, /too large|请求太大/i);
  for (const alias of ['-oProxyCommand=bad', 'x\nHost *', 'test-host']) {
    assert.equal((await fetch(base + '/api/hosts', { method: 'POST', headers, body: JSON.stringify({ alias }) })).status, 400);
  }
  assert.equal((await fetch(base + '/api/logs', { headers })).status, 200);
  const sshBefore = fs.readFileSync(path.join(home, '.ssh/config'), 'utf8');
  const added = await fetch(base + '/api/hosts', { method: 'POST', headers, body: JSON.stringify({ alias: 'imported-host', remotePort: 3426 }) });
  assert.equal(added.status, 200);
  assert.equal((await apiResult(added)).login, true);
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

test('HTTP inference handles text, truncation, API errors and malformed responses without external requests', async () => {
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const html = await (await fetch(base)).text();
  const token = html.match(/<meta name="panel-token" content="([a-f0-9]+)">/)[1];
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
    let body = await apiResult(res);
    assert.equal(body.exactMatch, true);
    assert.equal(body.elapsedMs, 12);
    assert.equal(body.truncated, false);
    response.choices[0] = { message: { content: 'partial' }, finish_reason: 'length' };
    body = await apiResult(await request('synthetic/model'));
    assert.equal(body.exactMatch, false);
    assert.equal(body.truncated, true);
    const successful = host.lastTest;
    for (const failure of [{ error: { message: 'synthetic rate limit' } }, { choices: [] },
      { choices: [{ message: { content: '   ' } }] }, 'not-json', '{invalid']) {
      response = failure;
      res = await request('synthetic/model');
      assert.ok(res.status >= 400);
      assert.equal(typeof (await apiResult(res)).error, 'string');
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
  const token = html.match(/<meta name="panel-token" content="([a-f0-9]+)">/)[1];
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
    assert.ok((await apiResult(targetRetry)).results[0].error, 'a target retry reports the host lock without starting a second SSH operation');
    const all = await apiResult(await request('/api/sync/all'));
    assert.ok(all.results[0].error);
    assert.equal(children.length, before);
    release();
    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal((await apiResult(res)).verified, true);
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
  const token = html.match(/<meta name="panel-token" content="([a-f0-9]+)">/)[1];
  const headers = { 'X-Panel-Token': token, 'Content-Type': 'application/json' };
  let release, started;
  const blocked = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  let clearRequest;
  try {
    remoteReply = () => ({ out: JSON.stringify({ ok: true, data: clearAllPlan() }) });
    const previewResponse = await fetch(base + '/api/hosts/test-host/codex-backups/preview', { method: 'POST', headers, body: '{}' });
    const preview = await apiResult(previewResponse);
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
    assert.equal((await apiResult(cleared)).ok, false);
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
  const token = html.match(/<meta name="panel-token" content="([a-f0-9]+)">/)[1];
  const headers = { 'X-Panel-Token': token, 'Content-Type': 'application/json' };
  const beforeConfig = fs.readFileSync(path.join(home, '.ssh/config'), 'utf8');
  const secret = 'synthetic-http-password';
  try {
    const added = await fetch(base + '/api/hosts', { method: 'POST', headers, body: JSON.stringify({ alias: 'imported-host', authMode: 'password', password: secret }) });
    assert.equal(added.status, 200);
    const result = await apiResult(added);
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
  const token = html.match(/<meta name="panel-token" content="([a-f0-9]+)">/)[1];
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
  const token = html.match(/<meta name="panel-token" content="([a-f0-9]+)">/)[1];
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
    const status = await apiResult(await fetch(base + '/api/local/codex-status', { headers }));
    assert.equal(status.target, 'local');
    const sessions = await apiResult(await fetch(base + '/api/local/codex-sessions', { headers }));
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


async function cloudDirectPanel() {
  if (!app.server.listening) await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const html = await (await fetch(base)).text();
  const headers = { 'X-Panel-Token': html.match(/<meta name="panel-token" content="([a-f0-9]+)">/)[1], 'Content-Type': 'application/json' };
  const post = async (route, body) => {
    const response = await fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body) });
    const payload = await response.json();
    const value = payload.ok ? payload.data : { error: payload.error?.message, code: payload.error?.code };
    return { status: response.status, ok: response.ok, json: async () => value, text: async () => JSON.stringify(value) };
  };
  return { base, headers, post };
}

test('cloud-direct settings persist Base URL and key locally without returning the secret', async () => {
  const { base, headers } = await cloudDirectPanel();
  const route = '/api/cloud-direct/settings';
  const apiKey = cloudDirectFixture.apiKey;
  const settingsFile = path.join(runtime, 'cloud-direct.json');
  const before = children.length;
  assert.equal((await fetch(base + route)).status, 401, 'settings reads require panel authentication');
  assert.equal((await fetch(base + route, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl: cloudDirectFixture.baseUrl, apiKey }) })).status, 401);
  assert.equal((await fetch(base + route, { method: 'DELETE' })).status, 401);
  const emptySettings = await apiResult(await fetch(base + route, { headers }));
  assert.deepEqual(emptySettings, { baseUrl: '', keySaved: false });
  const missingKey = await fetch(base + route, { method: 'PUT', headers, body: JSON.stringify({ baseUrl: cloudDirectFixture.baseUrl }) });
  assert.equal(missingKey.status, 400, 'initial settings require a key');
  assert.equal((await apiResult(missingKey)).code, 'cloudDirectKeyRequired');
  const firstSave = await fetch(base + route, { method: 'PUT', headers, body: JSON.stringify({ baseUrl: cloudDirectFixture.baseUrl, apiKey }) });
  assert.equal(firstSave.status, 200, await firstSave.text());
  let savedResponse = await fetch(base + route, { headers });
  assert.equal(savedResponse.status, 200);
  let saved = await apiResult(savedResponse);
  assert.deepEqual(saved, { baseUrl: cloudDirectFixture.baseUrl, keySaved: true });
  assert.equal(Object.hasOwn(saved, 'apiKey'), false);
  assert.ok(!JSON.stringify(saved).includes(apiKey));

  const record = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(record.baseUrl, cloudDirectFixture.baseUrl);
  assert.equal(record.version, 2);
  assert.equal(Object.hasOwn(record, 'auth'), false);
  assert.equal(record.key.scheme, process.platform === 'win32' ? 'dpapi-user' : 'private-file');
  if (process.platform === 'win32') assert.ok(!record.key.value.includes(apiKey), 'Windows stores a DPAPI-protected value');
  else assert.equal(fs.statSync(settingsFile).mode & 0o077, 0, 'non-Windows settings are readable only by the current user');

  record.version = 1;
  record.auth = 'apiKey';
  fs.writeFileSync(settingsFile, JSON.stringify(record));
  const legacy = await apiResult(await fetch(base + route, { headers }));
  assert.deepEqual(legacy, { baseUrl: cloudDirectFixture.baseUrl, keySaved: true }, 'legacy x-api-key records load without exposing an auth choice');
  const update = await fetch(base + route, { method: 'PUT', headers, body: JSON.stringify({
    baseUrl: 'https://second-cloud.invalid/v1', auth: 'apiKey',
  }) });
  assert.equal(update.status, 200, 'an empty key keeps the previously saved key');
  saved = await apiResult(await fetch(base + route, { headers }));
  assert.deepEqual(saved, { baseUrl: 'https://second-cloud.invalid/v1', keySaved: true });
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).version, 2, 'legacy auth metadata migrates on save');

  const reusedWithoutKey = await fetch(base + route, { method: 'PUT', headers, body: JSON.stringify({ baseUrl: cloudDirectFixture.baseUrl }) });
  assert.equal(reusedWithoutKey.status, 200, 'the stored key can be reused after changing back the URL');
  const cleared = await fetch(base + route, { method: 'DELETE', headers });
  assert.deepEqual(await apiResult(cleared), { baseUrl: '', keySaved: false });
  assert.equal(fs.existsSync(settingsFile), false);
  saved = await apiResult(await fetch(base + route, { headers }));
  assert.deepEqual(saved, { baseUrl: '', keySaved: false });
  assert.equal(children.length, before, 'saving connection settings never starts an SSH operation');
});

test('cloud settings survive separate panel processes with the real platform key store', () => {
  const settings = path.join(runtime, 'cloud-direct.json');
  const before = fs.existsSync(settings) ? fs.readFileSync(settings) : null;
  const runPanel = input => {
    const program = [
      'const { server } = require(process.argv[1]);',
      'const input = require("node:fs").readFileSync(0, "utf8");',
      'server.listen(0, "127.0.0.1", async () => {',
      '  const base = "http://127.0.0.1:" + server.address().port;',
      '  const page = await (await fetch(base)).text();',
      '  const token = page.match(/name="panel-token" content="([a-f0-9]+)"/)[1];',
      '  const headers = { "X-Panel-Token": token, "Content-Type": "application/json" };',
      '  const response = await fetch(base + "/api/v1/cloud-direct/settings",',
      '    input ? { method: "PUT", headers, body: input } : { headers });',
      '  console.log(await response.text());',
      '  server.close(); server.closeAllConnections?.();',
      '});',
    ].join('\n');
    return JSON.parse(cp.execFileSync(process.execPath, ['-e', program, path.join(dir, 'server.js')], {
      input, encoding: 'utf8', windowsHide: true, timeout: 25000,
    }));
  };
  try {
    const baseUrl = cloudDirectFixture.baseUrl;
    const apiKey = 'synthetic-test-'.padEnd(4096, 'x');
    const expected = { ok: true, data: { baseUrl, keySaved: true } };
    assert.deepEqual(runPanel(JSON.stringify({ baseUrl, apiKey })), expected);
    assert.deepEqual(runPanel(''), expected);
    if (process.platform === 'win32') assert.ok(!fs.readFileSync(settings, 'utf8').includes(apiKey));
  } finally {
    if (before) fs.writeFileSync(settings, before);
    else fs.rmSync(settings, { force: true });
  }
});

test('cloud-direct settings UI leaves the key blank when loading and reuses saved keys without sending them again', async () => {
  const html = readUiSource();
  const loadStart = html.indexOf('async function loadCloudDirectSettings(');
  const loadEnd = html.indexOf('async function saveCloudDirectPanelSettings()', loadStart);
  assert.ok(loadStart >= 0 && loadEnd > loadStart);
  const fields = { cloudDirectBase: { value: '' }, cloudDirectKey: { value: '' } };
  const context = { cloudDirectSettingsPending: false, cloudDirectSettingsLoaded: false, cloudDirectSettingsSaved: false,
    cloudDirectSettingsMessage: null, cloudDirectSavedBaseUrl: '',
    exited: false, $: id => fields[id], renderCloudDirectControls() {},
    api: async () => ({ baseUrl: 'https://saved-cloud.invalid/v1', keySaved: true }), URL };
  const dirtyStart = html.indexOf('function normalizedCloudDirectBase(value) {');
  const dirtyEnd = html.indexOf('function renderCloudDirectControls()', dirtyStart);
  assert.ok(dirtyStart >= 0 && dirtyEnd > dirtyStart);
  vm.runInNewContext(html.slice(dirtyStart, dirtyEnd), context);
  vm.runInNewContext(html.slice(loadStart, loadEnd), context);
  await context.loadCloudDirectSettings();
  assert.equal(fields.cloudDirectBase.value, 'https://saved-cloud.invalid/v1');
  assert.equal(fields.cloudDirectKey.value, '', 'the saved secret is not returned to the browser');
  assert.equal(context.cloudDirectSettingsSaved, true);

  const saveStart = html.indexOf('async function saveCloudDirectPanelSettings() {');
  const saveEnd = html.indexOf('async function clearCloudDirectPanelSettings()', saveStart);
  assert.ok(saveStart >= 0 && saveEnd > saveStart);
  const requests = [];
  fields.cloudDirectKey.value = '';
  context.cloudDirectSettingsPending = false;
  context.cloudDirectPending = false;
  context.t = key => key;
  context.api = async (method, route, body) => { requests.push({ method, route, body }); return { baseUrl: body.baseUrl, keySaved: true }; };
  vm.runInNewContext(html.slice(saveStart, saveEnd), context);
  await context.saveCloudDirectPanelSettings();
  assert.equal(requests.length, 1);
  assert.equal(Object.hasOwn(requests[0].body, 'apiKey'), false);
  assert.equal(context.cloudDirectSettingsSaved, true);

  assert.equal(context.cloudDirectSettingsDirty(), false, 'the just-saved Base URL and key are clean');
  fields.cloudDirectBase.value += '/';
  assert.equal(context.cloudDirectSettingsDirty(), false, 'a trailing slash does not make a normalized URL look unsaved');
  fields.cloudDirectKey.value = 'replacement-key';
  assert.equal(context.cloudDirectSettingsDirty(), true, 'a replacement key is treated as an unsaved edit');
});

test('cloud-direct probe UI sends one read-only request and redacts an entered key from errors', async () => {
  const html = readUiSource();
  const start = html.indexOf('async function probeCloudDirect() {');
  const end = html.indexOf('async function loadCloudDirectSettings(', start);
  assert.ok(start >= 0 && end > start);
  const fields = { cloudDirectBase: { value: 'https://cloud.invalid/v1' }, cloudDirectKey: { value: 'ui-secret-key' } };
  const requests = [];
  const context = {
    cloudDirectPending: false, cloudDirectSettingsPending: false, cloudDirectProbePending: false,
    cloudDirectProbeReport: null, cloudDirectSettingsSaved: false, exited: false, URL,
    cloudDirectSelection: () => ['server-a'], t: key => key, $: id => fields[id], renderCloudDirectControls() {},
    api: async (...args) => { requests.push(args); return { success: true, results: [
      { alias: 'server-a', success: true, modelCount: 75, catalogHash: 'a'.repeat(64) },
    ] }; },
  };
  vm.runInNewContext(html.slice(start, end), context);
  await context.probeCloudDirect();
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], 'POST');
  assert.equal(requests[0][1], '/api/cloud-direct/probe');
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0][2])), { aliases: ['server-a'],
    baseUrl: 'https://cloud.invalid/v1', apiKey: 'ui-secret-key' });
  assert.equal(context.cloudDirectProbeReport.results[0].modelCount, 75);
  assert.equal(context.cloudDirectProbeReport.results[0].catalogHash, 'a'.repeat(64),
    'the probe UI keeps the exact catalog fingerprint for each host');
  assert.equal(fields.cloudDirectKey.value, 'ui-secret-key', 'probe does not clear or persist the entered key');
  context.api = async () => { throw new Error('upstream rejected ui-secret-key'); };
  await context.probeCloudDirect();
  assert.equal(context.cloudDirectProbeReport.results[0].error, 'upstream rejected [redacted]');
});

test('cloud-direct probe renders the full model catalog fingerprint', () => {
  const html = readUiSource();
  const start = html.indexOf('function renderCloudDirectProbe() {');
  const end = html.indexOf('async function probeCloudDirect()', start);
  assert.ok(start >= 0 && end > start);
  const box = { hidden: false, className: '', children: [], replaceChildren(...children) { this.children = children; },
    append(child) { this.children.push(child); } };
  const makeElement = (tag, attrs, ...children) => ({ tag, attrs: attrs || {}, children: children.flat().filter(value => value != null) });
  const context = { cloudDirectProbePending: false, cloudDirectProbeReport: { results: [
    { alias: 'server-a', success: true, modelCount: 75, catalogHash: 'b'.repeat(64) },
  ] }, $: () => box, el: makeElement, t: (key, params) => key === 'cloudDirectProbeModels' ? `${params.n} models` : key };
  vm.runInNewContext(html.slice(start, end), context);
  context.renderCloudDirectProbe();
  const flatten = node => typeof node === 'string' ? node : [node.attrs?.title || '', ...node.children.map(flatten)].join(' ');
  const rendered = flatten({ children: box.children });
  assert.match(rendered, /cloudDirectProbeFingerprint/);
  assert.match(rendered, new RegExp('b'.repeat(64)));
  context.cloudDirectProbeReport = { requestId: 'probe-id', results: [{ alias: 'server-a', success: false, error: 'gateway-auth' }] };
  context.renderCloudDirectProbe();
  assert.match(flatten({ children: box.children }), /probe-id/);
});

test('cloud UI distinguishes a successful write with a failed refresh and links it to the same log entry', async () => {
  const source = readUiSource();
  const start = source.indexOf('function renderCloudDirectResults() {');
  const end = source.indexOf("$('cloudDirectForm').addEventListener", start);
  assert.ok(start >= 0 && end > start);
  const fields = { cloudDirectKey: { value: '' }, cloudDirectBase: { value: 'https://cloud.invalid/v1' },
    cloudDirectResults: {}, cloudDirectMessage: {}, cloudDirectSummary: {},
    cloudDirectResultList: { replaceChildren(...children) { this.children = children; } } };
  const requestId = require('node:crypto').randomUUID();
  const context = {
    URL, cloudDirectPending: false, exited: false, cloudDirectSettingsSaved: true,
    CLOUD_DIRECT_AGENT_LABELS: { codex: 'codexLabel' }, CLOUD_DIRECT_DAEMON: { failed: ['err', 'daemonFailed'] }, CLOUD_DIRECT_T3: {},
    cloudDirectSelection: id => id === 'cloudDirectHosts' ? ['server-a'] : ['codex'],
    $: id => fields[id], t: key => key, el: (tag, attrs, ...children) => ({ tag, attrs, children }),
    renderCloudDirectControls() {}, normalizedCloudDirectBase: value => value, refresh: async () => {},
    api: async () => ({ requestId, success: true, results: [{ alias: 'server-a', success: true, outcome: 'PARTIAL',
      results: [{ tool: 'codex', ok: true }], daemon: { status: 'failed' } }] }),
  };
  vm.runInNewContext(source.slice(start, end), context);
  await context.submitCloudDirect('apply');
  assert.equal(fields.cloudDirectSummary.textContent, 'cloudDirectApplyPartialSummary');
  const output = JSON.stringify(fields.cloudDirectResultList.children);
  assert.ok(output.includes(requestId));
  assert.match(output, /daemonFailed/);
  assert.match(output, /cloudDirectApplied/);
});

test('cloud-direct status view preserves direct mode in legacy and current status records', () => {
  const html = readUiSource();
  const start = html.indexOf('function cloudDirectStatus(agent) {');
  const end = html.indexOf('function renderCloudDirectStatus()', start);
  assert.ok(start >= 0 && end > start, 'the status-mode mapper is present');
  const context = {};
  vm.runInNewContext(html.slice(start, end), context);
  const mode = agent => JSON.parse(JSON.stringify(context.cloudDirectStatus(agent)));
  assert.deepEqual(mode({ active: true, mode: 'direct', provider: 'magpie-cloud' }), ['cloudDirectModeDirect', 'info']);
  assert.deepEqual(mode({ active: true, cloud: true }), ['cloudDirectModeDirect', 'info']);
  assert.deepEqual(mode({ active: true, mode: 'direct', provider: 'another-provider' }), ['cloudDirectModeOtherDirect', 'info']);
  assert.deepEqual(mode({ active: true, mode: 'gateway', port: 3425 }), ['cloudDirectModeGateway', 'ok']);
  assert.deepEqual(mode({ active: false, mode: 'original' }), ['cloudDirectModeOriginal', '']);
  assert.deepEqual(mode({ active: true, mode: 'direct', configurationMismatch: true }), ['cloudDirectModeConflict', 'err']);
  assert.deepEqual(mode(null), ['cloudDirectStatusUnknown', '']);
});

test('cloud-direct status refresh is explicit and reports servers whose native config could not be read', async () => {
  const html = readUiSource();
  const start = html.indexOf('async function refreshCloudDirectStatus() {');
  const end = html.indexOf('function renderCloudDirectResults()', start);
  assert.ok(start >= 0 && end > start, 'the manual refresh action is present');
  const requests = [];
  const context = {
    state: { hosts: [{ alias: 'one' }, { alias: 'two' }, { alias: 'three' }] },
    cloudDirectStatusPending: false, cloudDirectStatusMessage: null, exited: false,
    enc: encodeURIComponent, renderCloudDirectStatus() {},
    api: async (method, route) => {
      requests.push([method, route]);
      return route.includes('/two/') ? { ok: true, nativeError: 'unavailable' } : { ok: true, native: { codex: { active: true, mode: 'direct' } } };
    },
    refresh: async () => {},
  };
  vm.runInNewContext(html.slice(start, end), context);
  await context.refreshCloudDirectStatus();
  assert.equal(requests.length, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(requests.map(item => item[1]))), [
    '/api/hosts/one/check', '/api/hosts/two/check', '/api/hosts/three/check',
  ]);
  assert.equal(context.cloudDirectStatusMessage.failed, 1);
  assert.equal(context.cloudDirectStatusPending, false);
});

function cloudDirectRequest(script) {
  assert.match(script, / > "\$d\/tools\/cloud-direct\.py"/, 'the Python worker is staged remotely');
  const heredoc = script.match(/(?:^|\n)[^\n]*python3[^\n]*cloud-direct\.py["']?\s+<<\s*'([A-Z_0-9]+)'\r?\n([^\r\n]+)\r?\n\1(?:\r?\n|$)/);
  assert.ok(heredoc, 'the Python worker reads the request from a literal SSH heredoc');
  assert.doesNotMatch(script, /> "\$d\/request(?:\.json)?"/, 'the request is never staged as a file');
  return JSON.parse(heredoc[2]);
}

function cloudDirectReply(operation, results, modelCount) {
  return { out: JSON.stringify({ ok: true, data: { operation, success: results.every(item => item.ok), results, modelCount,
    catalogHash: 'c'.repeat(64) } }) };
}

const cloudDirectFixture = { baseUrl: 'https://cloud-magpie.invalid/v1', apiKey: "synthetic-cloud-$'key" };

test('cloud-direct HTTP requires panel auth and validates the entire batch before starting SSH', async () => {
  const { base, headers, post } = await cloudDirectPanel();
  const apply = '/api/cloud-direct/apply', restore = '/api/cloud-direct/restore';
  const body = { ...cloudDirectFixture, aliases: ['test-host'], tools: ['claude'] };
  const before = children.length;
  assert.equal((await fetch(base + apply, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body) })).status, 401);
  for (const fields of [{ aliases: [] }, { aliases: 'test-host' }, { aliases: ['test-host', 'unknown-host'] },
    { aliases: ['test-host', '@local'] }, { tools: [] }, { tools: 'claude' }, { tools: ['claude', 'unknown-agent'] },
    { baseUrl: 'http://cloud-magpie.invalid' }, { baseUrl: 'https://test-user@cloud-magpie.invalid' },
    { baseUrl: 'https://cloud-magpie.invalid/v1?key=x' }, { apiKey: '' }, { apiKey: 'line\nbreak' }, { auth: 'unknown' }]) {
    const response = await post(apply, { ...body, ...fields });
    assert.ok([400, 404].includes(response.status), JSON.stringify(fields) + ' returned ' + response.status);
    assert.ok(!(await response.text()).includes(body.apiKey));
  }
  const duplicateCaseHost = { alias: 'TEST-HOST', remotePort: 3425, autoStart: false };
  app.data().hosts.push(duplicateCaseHost);
  try {
    const beforeCaseDuplicate = children.length;
    const response = await post(apply, { ...body, aliases: ['test-host', 'TEST-HOST'] });
    assert.equal(response.status, 400, 'aliases are unique without regard to case');
    assert.equal(children.length, beforeCaseDuplicate, 'case-insensitive duplicates fail before SSH starts');
  } finally { app.data().hosts.pop(); }
  assert.equal((await post(restore, { aliases: ['test-host'], tools: [] })).status, 400);
  for (const route of ['/api/cloud-magpie', '/api/magpie/source', '/api/direct/providers/codex']) {
    assert.equal((await fetch(base + route, { headers })).status, 404, route);
  }
  for (const route of ['/api/cloud-magpie', '/api/cloud-magpie/sync', '/api/magpie/source', '/api/local/native/direct',
    '/api/hosts/test-host/native/direct', '/api/local/provider-switch']) {
    assert.equal((await post(route, {})).status, 404, route);
  }
  assert.equal(children.length, before, 'failed validation does not start even the first host in the batch');
});

test('cloud-direct probe reads the cloud catalog on selected servers without saving or applying settings', async () => {
  const { post } = await cloudDirectPanel();
  const host = app.getHost('test-host');
  const settingsFile = path.join(runtime, 'cloud-direct.json');
  const before = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile) : null;
  const requests = [];
  remoteReply = script => {
    const request = cloudDirectRequest(script);
    requests.push(request);
    return { out: JSON.stringify({ ok: true, data: { operation: 'probe', success: true,
      modelCount: 75, catalogHash: 'a'.repeat(64), results: [] } }) };
  };
  try {
    const response = await post('/api/cloud-direct/probe', { aliases: [host.alias], ...cloudDirectFixture });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.success, true);
    assert.equal(result.results[0].modelCount, 75);
    assert.equal(result.results[0].catalogHash, 'a'.repeat(64));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].operation, 'probe');
    assert.deepEqual(requests[0].tools, []);
    assert.equal(requests[0].apiKey, cloudDirectFixture.apiKey);
    assert.equal(Object.hasOwn(requests[0], 'auth'), false);
    assert.deepEqual(fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile) : null, before,
      'a probe does not persist a newly supplied key');
  } finally { remoteReply = null; }
});

test('a cloud transport failure ties the UI report to the HTTP header and safe event record', async () => {
  const { base, headers } = await cloudDirectPanel();
  remoteReply = () => ({ code: 255, out: 'PRIVATE_STDOUT', err: 'PRIVATE_STDERR' });
  try {
    const response = await fetch(base + '/api/v1/cloud-direct/probe', { method: 'POST', headers,
      body: JSON.stringify({ aliases: ['test-host'], ...cloudDirectFixture, requestId: 'PRIVATE_INPUT' }) });
    const reply = await apiResult(response);
    assert.equal(reply.requestId, response.headers.get('x-request-id'));
    assert.equal(reply.success, false);
    const events = await apiResult(await fetch(base + '/api/v1/logs', { headers }));
    const matching = events.filter(row => row.requestId === reply.requestId);
    assert.equal(matching.length, 1);
    assert.equal(matching[0].errorCode, 'cloudDirectTransport');
    assert.deepEqual(matching[0].msg.params, { operation: 'probe', status: 'FAILED' });
    const persisted = fs.readFileSync(path.join(runtime, 'events.jsonl'), 'utf8');
    assert.ok(persisted.includes(reply.requestId));
    const report = JSON.stringify([reply, matching, persisted]);
    assert.doesNotMatch(report, /PRIVATE_(STDOUT|STDERR|INPUT)/);
    assert.ok(!report.includes(cloudDirectFixture.apiKey));
  } finally { remoteReply = null; }
});

test('cloud-direct HTTP consumes the staged Python probe, rejection, apply and restore envelopes', async () => {
  const { post } = await cloudDirectPanel();
  const host = app.getHost('test-host'), original = structuredClone(host);
  const stage = fs.mkdtempSync(path.join(dir, 'staged-cloud-'));
  const target = path.join(stage, 'remote-home');
  fs.mkdirSync(target);
  const settings = path.join(runtime, 'cloud-direct.json');
  const before = fs.existsSync(settings) ? fs.readFileSync(settings) : null;
  const aliases = [host.alias], tools = ['claude'];
  remoteReply = script => {
    const cardRestore = script.includes('"$d/tools/cloud-direct.py" < "$d/request"');
    const request = cardRestore ? nativeRequest(script) : cloudDirectRequest(script);
    if (cardRestore) assert.equal(request.action, 'restore');
    const staged = new Set();
    for (const match of script.matchAll(/(?:echo|printf '%s') '([A-Za-z0-9+/=]+)' \| base64 -d > "\$d\/([^"\n]+)"/g)) {
      const name = match[2] === 'native.py' ? 'native-cli.py' : match[2];
      staged.add(name);
      const file = path.resolve(stage, name);
      assert.ok(file.startsWith(stage + path.sep));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(match[1], 'base64'));
    }
    assert.ok(staged.has('tools/cloud-direct.py') && staged.has('tools/cloud-transaction.py'));
    // Use the files and stdin generated by the panel. Only the HTTPS peer is simulated here.
    const code = [
      'import io, runpy, sys, urllib.request, urllib.error',
      'class Reply(io.BytesIO):',
      '    def getcode(self): return 200',
      'class Gateway:',
      '    def open(self, req, timeout):',
      '        if req.get_header("Authorization") == "Bearer invalid-test-key":',
      '            raise urllib.error.HTTPError(req.full_url, 401, "rejected", {}, None)',
      '        return Reply(b\'{"data":[{"id":"claude-one"},{"id":"gpt-two"}]}\')',
      'urllib.request.build_opener = lambda *args: Gateway()',
      'runpy.run_path(sys.argv[1], run_name="__main__")',
    ].join('\n');
    const executable = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const out = cp.execFileSync(executable, ['-S', '-B', '-X', 'utf8', '-c', code, path.join(stage, 'tools/cloud-direct.py')], {
      input: JSON.stringify(request), encoding: 'utf8', windowsHide: true, timeout: 15000,
      env: { ...process.env, HOME: target, USERPROFILE: target, CODEX_HOME: '' },
    });
    assert.ok(!out.includes(cloudDirectFixture.apiKey));
    return { out };
  };
  try {
    const probe = await (await post('/api/v1/cloud-direct/probe', { aliases, ...cloudDirectFixture })).json();
    assert.equal(probe.success, true, JSON.stringify(probe));
    assert.equal(probe.results[0].modelCount, 2);
    const rejected = await (await post('/api/v1/cloud-direct/probe', { aliases, ...cloudDirectFixture, apiKey: 'invalid-test-key' })).json();
    assert.equal(rejected.success, false);
    assert.equal(rejected.results[0].errorCode, 'gateway-auth');
    assert.match(rejected.results[0].error, /gateway key was rejected/);
    assert.deepEqual(fs.readdirSync(target), []);
    const applied = await (await post('/api/v1/cloud-direct/apply', { aliases, tools, ...cloudDirectFixture })).json();
    assert.equal(applied.success, true, JSON.stringify(applied));
    assert.equal(applied.results[0].catalogHash, probe.results[0].catalogHash);
    assert.equal(applied.results[0].results[0].data.cacheCount, 2);
    assert.equal(host.native.claude.cloud, true);
    const config = path.join(target, '.claude/settings.json');
    assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).env.ANTHROPIC_AUTH_TOKEN, cloudDirectFixture.apiKey);
    const restored = await (await post('/api/v1/cloud-direct/restore', { aliases, tools })).json();
    assert.equal(restored.success, true, JSON.stringify(restored));
    assert.equal(fs.existsSync(config), false);
    const repeated = await (await post('/api/v1/cloud-direct/restore', { aliases, tools })).json();
    assert.equal(repeated.results[0].results[0].skipped, true);
    const reapplied = await (await post('/api/v1/cloud-direct/apply', { aliases, tools, baseUrl: cloudDirectFixture.baseUrl })).json();
    assert.equal(reapplied.success, true);
    host.native.claude = { active: true, mode: 'gateway' };
    const card = await (await post('/api/v1/hosts/test-host/native/restore', { tool: 'claude' })).json();
    assert.equal(card.restored, true, JSON.stringify(card));
    assert.equal(fs.existsSync(config), false);
    assert.equal(host.native.claude.active, false);
    assert.equal(fs.existsSync(path.join(target, '.magpie-tunet/cloud-direct.pending.json')), false);
  } finally {
    remoteReply = null;
    for (const key of Object.keys(host)) delete host[key];
    Object.assign(host, original);
    if (before) fs.writeFileSync(settings, before);
    else fs.rmSync(settings, { force: true });
  }
});

test('cloud-direct HTTP applies selected Agents over SSH stdin and restores them without a gateway key', async () => {
  const { base, headers, post } = await cloudDirectPanel();
  const host = app.getHost('test-host'), original = structuredClone(host);
  const tools = ['codex', 'claude', 'agy', 'agy-gateway'];
  const body = { ...cloudDirectFixture, aliases: [host.alias], tools, auth: 'apiKey' };
  const requests = [];
  remoteReply = (script, child) => {
    assert.ok(!JSON.stringify(child.args).includes(body.apiKey));
    assert.ok(!JSON.stringify(child.options?.env || {}).includes(body.apiKey));
    if (!script.includes('cloud-direct.py')) {
      assert.equal(nativeRequest(script).action, 'status');
      return { out: JSON.stringify({ ok: true, data: {} }) };
    }
    const request = cloudDirectRequest(script);
    requests.push(request);
    assert.deepEqual(request.tools, tools);
    if (request.operation === 'apply') {
      assert.equal(request.baseUrl.replace(/\/$/, ''), body.baseUrl);
      assert.equal(request.apiKey, body.apiKey);
      assert.equal(Object.hasOwn(request, 'auth'), false, 'the SSH helper contract has one canonical Bearer credential');
      return cloudDirectReply('apply', tools.map(tool => ({ tool, ok: true, data: { applied: true, changed: false } })), 17);
    }
    assert.equal(request.operation, 'restore');
    assert.equal(Object.hasOwn(request, 'apiKey'), false);
    assert.equal(Object.hasOwn(request, 'baseUrl'), false);
    assert.ok(!script.includes(body.apiKey));
    return cloudDirectReply('restore', tools.map(tool => tool === 'agy'
      ? { tool, ok: true, skipped: true } : { tool, ok: true, data: { restored: true } }));
  };
  try {
    const applied = await post('/api/cloud-direct/apply', body);
    assert.equal(applied.status, 200);
    const appliedText = await applied.text();
    const report = JSON.parse(appliedText);
    assert.equal(report.success, true);
    assert.equal(report.operation, 'apply');
    assert.equal(report.results.length, 1);
    assert.equal(report.results[0].alias, host.alias);
    assert.equal(report.results[0].success, true);
    assert.equal(report.results[0].modelCount, 17);
    assert.equal(report.results[0].catalogHash, 'c'.repeat(64));
    assert.deepEqual(report.results[0].results.map(item => [item.tool, item.ok]), tools.map(tool => [tool, true]));
    assert.equal(report.results[0].daemon, undefined, 'an unchanged Codex configuration is not restarted');
    const reused = await post('/api/cloud-direct/apply', { aliases: [host.alias], tools, baseUrl: body.baseUrl, auth: body.auth });
    assert.equal(reused.status, 200, 'a later apply can use the saved key with the panel key field left blank');
    const reusedText = await reused.text();
    assert.ok(!reusedText.includes(body.apiKey));
    const restored = await post('/api/cloud-direct/restore', { aliases: [host.alias], tools });
    assert.equal(restored.status, 200);
    const restoredText = await restored.text();
    const restoreReport = JSON.parse(restoredText);
    assert.equal(restoreReport.operation, 'restore');
    assert.equal(restoreReport.success, true);
    assert.deepEqual(restoreReport.results[0].results.map(item => [item.tool, item.ok]), tools.map(tool => [tool, true]));
    assert.equal(restoreReport.results[0].results.find(item => item.tool === 'agy').skipped, true);
    assert.deepEqual(requests.map(request => request.operation), ['apply', 'apply', 'restore']);
    for (const value of [appliedText, reusedText, restoredText, JSON.stringify(app.data()), fs.readFileSync(dataFile, 'utf8'),
      fs.readFileSync(path.join(runtime, 'events.jsonl'), 'utf8'), await (await fetch(base + '/api/logs', { headers })).text()]) {
      assert.ok(!value.includes(body.apiKey));
    }
    assert.equal(fs.existsSync(path.join(runtime, 'cloud-magpie.json')), false);
  } finally {
    for (const key of Object.keys(host)) delete host[key]; Object.assign(host, original);
    remoteReply = null;
  }
});

test('cloud-direct HTTP preserves per-host failures and Agent rollback results without leaking the key', async () => {
  const { base, headers, post } = await cloudDirectPanel();
  const hosts = app.data().hosts;
  const extra = ['cloud-ok', 'cloud-rollback', 'cloud-ssh-failure'].map(alias => ({ alias, remotePort: 3425 }));
  app.data().hosts = [...hosts, ...extra];
  const aliases = extra.map(host => host.alias), tools = ['codex', 'claude'];
  const body = { ...cloudDirectFixture, aliases, tools };
  const restarts = [];
  remoteReply = (script, child) => {
    const alias = child.args.at(-2);
    if (!script.includes('cloud-direct.py')) {
      const request = nativeRequest(script);
      if (request.action === 'daemon-restart') restarts.push(alias);
      return { out: JSON.stringify({ ok: true, data: {} }) };
    }
    const request = cloudDirectRequest(script);
    assert.equal(request.auth ?? 'bearer', 'bearer');
    if (alias === 'cloud-ssh-failure') return { err: 'SSH command failed with ' + body.apiKey, code: 255 };
    if (alias === 'cloud-rollback') return cloudDirectReply('apply', [
      { tool: 'codex', ok: true, data: { applied: true, changed: true }, rolledBack: true },
      { tool: 'claude', ok: false, error: 'configuration conflict' },
    ], 4);
    assert.equal(alias, 'cloud-ok');
    return cloudDirectReply('apply', tools.map(tool => ({ tool, ok: true, data: { changed: false } })), 4);
  };
  try {
    const response = await post('/api/cloud-direct/apply', body);
    assert.equal(response.status, 200);
    const bodyText = await response.text();
    assert.ok(!bodyText.includes(body.apiKey));
    const report = JSON.parse(bodyText);
    assert.equal(report.success, false);
    assert.equal(report.operation, 'apply');
    assert.deepEqual(report.results.map(result => result.alias), aliases);
    assert.deepEqual(report.results.map(result => result.success), [true, false, false]);
    assert.equal(report.results[1].results[0].rolledBack, true);
    assert.match(report.results[1].results[1].error, /configuration conflict/);
    assert.ok(report.results[2].error);
    assert.deepEqual(restarts, [], 'unchanged and rolled-back Codex configurations do not trigger daemon refresh');
    assert.ok(!(await (await fetch(base + '/api/logs', { headers })).text()).includes(body.apiKey));
    assert.ok(!fs.readFileSync(path.join(runtime, 'events.jsonl'), 'utf8').includes(body.apiKey));
  } finally { app.data().hosts = hosts; remoteReply = null; }
});

test('cloud-direct HTTP limits SSH concurrency to three and shares the host operation lock', async () => {
  const { post } = await cloudDirectPanel();
  const hosts = app.data().hosts;
  const selected = Array.from({ length: 5 }, (_, i) => ({ alias: 'cloud-parallel-' + i, remotePort: 3425 }));
  app.data().hosts = [...hosts, ...selected];
  const body = { ...cloudDirectFixture, aliases: selected.map(host => host.alias), tools: ['claude'] };
  let running = 0, peak = 0, firstAlias;
  let signalStarted, release;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const seen = [];
  remoteReply = async (script, child) => {
    if (!script.includes('cloud-direct.py')) {
      assert.equal(nativeRequest(script).action, 'status');
      return { out: JSON.stringify({ ok: true, data: {} }) };
    }
    const request = cloudDirectRequest(script);
    const alias = child.args.at(-2);
    seen.push(alias);
    peak = Math.max(peak, ++running);
    if (!firstAlias) { firstAlias = alias; signalStarted(); }
    if (request.operation === 'apply') await hold;
    running--;
    return cloudDirectReply(request.operation, [{ tool: 'claude', ok: true, data: { changed: false } }], 1);
  };
  const pending = post('/api/cloud-direct/apply', body);
  try {
    await Promise.race([started, pending.then(() => assert.fail('cloud-direct finished without starting an SSH worker'))]);
    const update = await post('/api/hosts/' + firstAlias + '/update', { remotePort: 3426 });
    assert.equal(update.status, 409);
    const overlapping = await post('/api/cloud-direct/restore', { aliases: [firstAlias], tools: ['claude'] });
    if (overlapping.status === 200) assert.equal((await overlapping.json()).results[0].success, false);
    else assert.equal(overlapping.status, 409);
    assert.equal(seen.filter(alias => alias === firstAlias).length, 1);
    assert.equal(peak, 3);
    release();
    const report = await (await pending).json();
    assert.equal(report.success, true);
    assert.deepEqual(seen.slice().sort(), body.aliases.slice().sort());
    assert.equal((await post('/api/hosts/' + firstAlias + '/update', { remotePort: 3426 })).status, 200);
  } finally {
    release();
    await pending;
    app.data().hosts = hosts;
    remoteReply = null;
  }
});

test('cloud-direct HTTP safely refreshes changed Codex and reports a deferred refresh', async () => {
  const { post } = await cloudDirectPanel();
  const hosts = app.data().hosts;
  const selected = ['cloud-daemon-ok', 'cloud-daemon-busy', 'cloud-daemon-old', 'cloud-daemon-fail']
    .map(alias => ({ alias, remotePort: 3425 }));
  app.data().hosts = [...hosts, ...selected];
  const body = { ...cloudDirectFixture, aliases: selected.map(host => host.alias), tools: ['codex'] };
  const daemonRequests = [];
  remoteReply = (script, child) => {
    if (script.includes('cloud-direct.py')) {
      const request = cloudDirectRequest(script);
      assert.equal(request.operation, 'apply');
      return cloudDirectReply('apply', [{ tool: 'codex', ok: true, data: { applied: true, changed: true,
        native: { active: true, mode: 'direct', provider: 'magpie-cloud' } } }], 6);
    }
    const request = nativeRequest(script);
    const alias = child.args.at(-2);
    if (request.action === 'status') return { out: JSON.stringify({ ok: true, data: { codex: { active: true, mode: 'direct' } } }) };
    assert.equal(request.action, 'daemon-restart', 'refresh must not replace the cloud catalog with a local catalog');
    assert.equal(request.automatic, true);
    assert.equal(request.force, false, 'active user work must never be forcibly interrupted');
    daemonRequests.push(alias);
    const result = alias === 'cloud-daemon-busy' ? { ok: true, data: { deferred: true, activeThreads: 1 } }
      : alias === 'cloud-daemon-old' ? { ok: false, errorCode: 'daemon-unsupported' }
        : alias === 'cloud-daemon-fail' ? { ok: false, error: 'daemon did not respond' }
          : { ok: true, data: { restarted: true, verified: true, modelCount: 6 } };
    return { out: JSON.stringify(result) };
  };
  try {
    const response = await post('/api/cloud-direct/apply', body);
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.success, true, 'daemon refresh is separate from application of the Agent config');
    assert.deepEqual(report.results.map(result => result.outcome), ['OK', 'OK', 'OK', 'PARTIAL']);
    assert.deepEqual(report.results.map(result => result.daemon?.status), ['done', 'waiting', 'unsupported', 'failed']);
    assert.equal(report.results[1].daemon.params?.activeThreads, 1);
    assert.deepEqual(daemonRequests.slice().sort(), body.aliases.slice().sort());
    assert.equal(selected[0].codexCatalogPending, false);
    assert.equal(selected[1].codexCatalogPending, true);
  } finally { app.data().hosts = hosts; remoteReply = null; }
});
