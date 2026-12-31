'use strict';
// magpie SSH tunnel panel: a local web page plus backend that manages SSH reverse
// tunnels from this Windows machine to Linux servers. Listens on 127.0.0.1 only;
// quitting the panel closes every tunnel it opened.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const I18N = require('./i18n.js');

const HOME = os.homedir();
const APP_DIR = __dirname;
const SERVER_BOOT_STAT = (() => { try { const s = fs.statSync(__filename); return { size: s.size, mtimeMs: s.mtimeMs }; } catch { return null; } })();
const LOCAL_DIR = path.join(process.platform === 'win32' ? process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local') : process.env.XDG_STATE_HOME || path.join(HOME, '.local', 'state'), 'magpie-ssh-panel');
const DATA_FILE = path.join(LOCAL_DIR, 'hosts.json');
const CLOUD_DIRECT_SETTINGS_FILE = path.join(LOCAL_DIR, 'cloud-direct.json');
const LEGACY_DATA_FILE = path.join(APP_DIR, 'hosts.json');
const SSH_DIR = path.join(HOME, '.ssh');
const SSH_CONFIG = path.join(SSH_DIR, 'config');
const OPENCODE_CFG = path.join(HOME, '.config', 'opencode', 'opencode.json');
const MAGPIE_DIR = path.join(HOME, '.config', 'magpie');
const PANEL_PORT = Number(process.env.MAGPIE_PANEL_PORT || 3480);
const PANEL_URL = `http://127.0.0.1:${PANEL_PORT}`;
const TOKEN = crypto.randomBytes(18).toString('hex');
const CONSOLE_LANG = /^zh/i.test(process.env.MAGPIE_PANEL_LANG || Intl.DateTimeFormat().resolvedOptions().locale || '') ? 'zh' : 'en';

// Hidden-launcher mode: append console output to a UTF-8 log file capped at 1 MB.
// Old lines are dropped from the front, so the newest diagnostics always survive.
const MAX_LOG_BYTES = 1024 * 1024;
function appendCapped(file, text, max = MAX_LOG_BYTES) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length >= max) {
    let tail = buf.subarray(buf.length - max);
    while (tail.length && (tail[0] & 0xC0) === 0x80) tail = tail.subarray(1);
    fs.writeFileSync(file, tail);
    return;
  }
  let size = 0;
  try { size = fs.statSync(file).size; } catch { /* file does not exist yet */ }
  if (size + buf.length > max) {
    let old = Buffer.alloc(0);
    try { old = fs.readFileSync(file); } catch { /* keep an empty tail */ }
    // Trim to half the cap so a full log does not cause a full-file rewrite
    // for every following line.
    let tail = old.subarray(Math.max(0, old.length - Math.min(max - buf.length, Math.floor(max / 2))));
    while (tail.length && (tail[0] & 0xC0) === 0x80) tail = tail.subarray(1);
    fs.writeFileSync(file, tail);
  }
  fs.appendFileSync(file, buf);
}
const LOG_FILE = (() => {
  const i = process.argv.indexOf('--log');
  return i > 0 && process.argv[i + 1] ? path.resolve(LOCAL_DIR, process.argv[i + 1]) : '';
})();
if (LOG_FILE) {
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true, mode: 0o700 });
  const write = (level, args) => {
    try {
      const text = args.map(a => (a instanceof Error ? (a.stack || a.message) : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
      appendCapped(LOG_FILE, `${new Date().toISOString()} ${level} ${text}\n`);
    } catch { /* a log failure must never stop the panel */ }
  };
  const out = console.log.bind(console), err = console.error.bind(console);
  console.log = (...a) => { write('INFO', a); out(...a); };
  console.error = (...a) => { write('ERROR', a); err(...a); };
  process.on('uncaughtException', e => { write('FATAL', [e]); process.exit(1); });
}

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HOSTNAME_RE = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;
const USER_RE = /^[A-Za-z0-9._-]{1,64}$/;
// Match the remote helpers' Unicode letters/numbers and the same route punctuation.
const MODEL_RE = /^[\p{L}\p{N}._/:[\]-]{1,128}$/u;
const MAGPIE_SYNC_MODES = ['trigger', 'interval'];
const DEFAULT_MAGPIE_POLL_INTERVAL_SECONDS = 60;
const MIN_MAGPIE_POLL_INTERVAL_SECONDS = 15;
const MAX_MAGPIE_POLL_INTERVAL_SECONDS = 86400;
function validMagpiePollInterval(value) {
  const seconds = Number(value);
  return Number.isInteger(seconds) && seconds >= MIN_MAGPIE_POLL_INTERVAL_SECONDS && seconds <= MAX_MAGPIE_POLL_INTERVAL_SECONDS
    ? seconds : null;
}

// ---------- messages ----------
// Errors and log lines carry a message key so the page can show them in either language.
const M = (key, params) => ({ key, params });
const raw = text => M('raw', { text: String(text || '') });
function httpError(status, key, params) {
  const e = new Error(I18N.format('en', key, params));
  e.status = status;
  e.msg = M(key, params);
  return e;
}
function errMsg(e) { return e && e.msg ? e.msg : raw(e && e.message ? e.message : e); }
function say(key, params) { return I18N.format(CONSOLE_LANG, key, params); }

// ---------- data ----------
function defaults() {
  return {
    settings: {
      localPort: 3425,
      magpieExe: '',
      testModel: '',
      codexModel: '',
      claudeModel: '',
      agyModel: '',
      autoSyncMagpie: true,
      magpieSyncMode: 'trigger',
      magpiePollIntervalSeconds: DEFAULT_MAGPIE_POLL_INTERVAL_SECONDS,
      claudeBypass: false,
      lastMagpieHash: '',
      lastMagpieSyncAt: 0,
    },
    hosts: [],
  };
}
function loadData() {
  const file = fs.existsSync(DATA_FILE) ? DATA_FILE : LEGACY_DATA_FILE;
  if (!fs.existsSync(file)) return defaults();
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const settings = { ...defaults().settings, ...(d.settings || {}) };
    const localPort = validPort(settings.localPort);
    if (!localPort) throw new Error(I18N.format(CONSOLE_LANG, 'hostsBadPort'));
    if (localPort === PANEL_PORT) throw new Error(I18N.format(CONSOLE_LANG, 'localPortConflict', { port: PANEL_PORT }));
    settings.localPort = localPort;
    if (settings.magpieSource === 'cloud') settings.lastMagpieHash = '';
    delete settings.magpieSource;
    settings.magpieSyncMode = MAGPIE_SYNC_MODES.includes(settings.magpieSyncMode) ? settings.magpieSyncMode : 'trigger';
    settings.magpiePollIntervalSeconds = validMagpiePollInterval(settings.magpiePollIntervalSeconds)
      || DEFAULT_MAGPIE_POLL_INTERVAL_SECONDS;
    if (!Array.isArray(d.hosts)) throw new Error(I18N.format(CONSOLE_LANG, 'hostsNotArray'));
    const aliases = new Set();
    for (const h of d.hosts) {
      const remotePort = validPort(h.remotePort);
      if (!ALIAS_RE.test(h.alias) || !remotePort || aliases.has(h.alias.toLowerCase()) ||
          (h.authMode !== undefined && !['key', 'password'].includes(h.authMode))) throw new Error(I18N.format(CONSOLE_LANG, 'hostsBadHost'));
      delete h.cloudMagpieSync;
      h.remotePort = remotePort;
      h.codexHome = validCodexHome(h.codexHome);
      if (h.magpieSync?.syncing) {
        h.magpieSync.syncing = false;
        h.magpieSync.ok = false;
        for (const target of Object.values(h.magpieSync.targets || {})) if (target.status === 'working') {
          target.status = 'failed';
          target.ok = false;
        }
      }
      aliases.add(h.alias.toLowerCase());
    }
    return { settings, hosts: d.hosts };
  } catch (e) { throw new Error(say('hostsInvalid', { error: e.message })); }
}
let data = loadData();
function validCloudBase(value) {
  if (typeof value !== 'string' || value.length > 512 || !/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/[A-Za-z0-9._~/-]*)?$/.test(value)) return '';
  try {
    const url = new URL(value);
    if (!url.hostname || url.port === '0' || url.username || url.password || url.search || url.hash ||
        /^(?:localhost\.?$|127\.|0\.0\.0\.0$)/i.test(url.hostname) || value.split('/').some(part => part === '.' || part === '..') ||
        /\/(?:models|responses|messages|chat\/completions|v1beta)(?:\/.*)?$/i.test(url.pathname)) return '';
    return url.href.replace(/\/+$/, '');
  } catch { return ''; }
}
function readCloudDirectSettingsRecord() {
  let record;
  try { record = JSON.parse(fs.readFileSync(CLOUD_DIRECT_SETTINGS_FILE, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw httpError(500, 'cloudDirectSettingsUnavailable');
  }
  if (!record || record.version !== 1 || !validCloudBase(record.baseUrl) || !['bearer', 'apiKey'].includes(record.auth) ||
      !record.key || typeof record.key.value !== 'string' || !record.key.value ||
      !['dpapi-user', 'private-file'].includes(record.key.scheme)) throw httpError(500, 'cloudDirectSettingsUnavailable');
  return record;
}
async function cloudDirectKeyTransform(value, protect) {
  if (process.platform !== 'win32') {
    if (protect) return { scheme: 'private-file', value };
    if (typeof value !== 'string') throw httpError(500, 'cloudDirectSettingsUnavailable');
    return value;
  }
  const script = protect
    ? "$ErrorActionPreference='Stop';$text=[Console]::In.ReadToEnd();$secure=ConvertTo-SecureString -String $text -AsPlainText -Force;[Console]::Write((ConvertFrom-SecureString -SecureString $secure))"
    : "$ErrorActionPreference='Stop';$text=[Console]::In.ReadToEnd();$secure=ConvertTo-SecureString -String $text;$ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure);try{[Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr))}finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)}";
  const result = await run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: value, timeout: 15000, maxOutput: 16384,
  });
  const output = result.out.trim();
  if (result.code !== 0 || !output) throw httpError(500, 'cloudDirectSettingsUnavailable');
  return protect ? { scheme: 'dpapi-user', value: output } : output;
}
async function loadCloudDirectSettings() {
  const record = readCloudDirectSettingsRecord();
  if (!record) return { baseUrl: '', auth: 'bearer', apiKey: '' };
  if (process.platform === 'win32' && record.key.scheme !== 'dpapi-user' ||
      process.platform !== 'win32' && record.key.scheme !== 'private-file') throw httpError(500, 'cloudDirectSettingsUnavailable');
  const apiKey = await cloudDirectKeyTransform(record.key.value, false);
  if (typeof apiKey !== 'string' || !/^[!-~]{1,4096}$/.test(apiKey)) throw httpError(500, 'cloudDirectSettingsUnavailable');
  return { baseUrl: record.baseUrl, auth: record.auth, apiKey };
}
function cloudDirectSettingsMetadata() {
  const record = readCloudDirectSettingsRecord();
  return record
    ? { baseUrl: record.baseUrl, auth: record.auth, keySaved: true }
    : { baseUrl: '', auth: 'bearer', keySaved: false };
}
async function saveCloudDirectSettings(body) {
  const baseUrl = validCloudBase(typeof body?.baseUrl === 'string' ? body.baseUrl.trim() : '');
  const auth = body?.auth || 'bearer';
  if (!baseUrl || !['bearer', 'apiKey'].includes(auth)) throw httpError(400, 'cloudDirectInvalid');
  const suppliedKey = typeof body.apiKey === 'string' ? body.apiKey : '';
  if (suppliedKey && !/^[!-~]{1,4096}$/.test(suppliedKey)) throw httpError(400, 'cloudDirectInvalid');
  const previous = suppliedKey ? null : await loadCloudDirectSettings();
  const apiKey = suppliedKey || previous?.apiKey || '';
  if (!apiKey || !/^[!-~]{1,4096}$/.test(apiKey)) throw httpError(400, 'cloudDirectKeyRequired');
  const key = await cloudDirectKeyTransform(apiKey, true);
  fs.mkdirSync(LOCAL_DIR, { recursive: true, mode: 0o700 });
  atomicWrite(CLOUD_DIRECT_SETTINGS_FILE, JSON.stringify({ version: 1, baseUrl, auth, key }), 0o600, false);
  if (process.platform !== 'win32') fs.chmodSync(CLOUD_DIRECT_SETTINGS_FILE, 0o600);
  return { baseUrl, auth, keySaved: true };
}
function clearCloudDirectSettings() {
  try { fs.unlinkSync(CLOUD_DIRECT_SETTINGS_FILE); }
  catch (error) { if (error.code !== 'ENOENT') throw httpError(500, 'cloudDirectSettingsUnavailable'); }
  return { baseUrl: '', auth: 'bearer', keySaved: false };
}
function atomicWrite(file, text, mode = 0o600, preserveExistingMode = true) {
  let existingMode = mode;
  if (preserveExistingMode) {
    try { existingMode = fs.statSync(file).mode & 0o777; } catch { /* new file */ }
  }
  const temporary = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  try {
    fs.writeFileSync(temporary, text, { mode: existingMode });
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* nothing to clean up */ }
    throw error;
  }
}
function saveData() {
  fs.mkdirSync(LOCAL_DIR, { recursive: true, mode: 0o700 });
  atomicWrite(DATA_FILE, JSON.stringify(data, (key, value) => ['password', 'passphrase', 'privateKey', 'apiKey'].includes(key) ? undefined : value, 2));
}
if (!fs.existsSync(DATA_FILE) && fs.existsSync(LEGACY_DATA_FILE)) {
  saveData();
  fs.unlinkSync(LEGACY_DATA_FILE);
}
if (data.hosts.some(h => h.historyBackupPolicy?.keepPerSession !== 1 || h.historyBackupPolicy?.autoClean !== true)) {
  for (const h of data.hosts) h.historyBackupPolicy = historyBackupPolicy(h);
  saveData();
}
function getHost(alias) {
  const h = data.hosts.find(x => x.alias === alias);
  if (!h) throw httpError(404, 'hostNotFound', { alias });
  return h;
}

// ---------- log ----------
const logs = [];
const EVENT_FILE = path.join(LOCAL_DIR, 'events.jsonl');
const EVENT_PARAM_KEYS = Object.fromEntries(Object.entries(I18N.MESSAGES.en).map(([key, message]) => [
  key, [...message.matchAll(/\{(\w+)\}/g)].map(match => match[1]),
]));
function eventRecord(entry) {
  if (!entry || !Number.isFinite(entry.t) || !ALIAS_RE.test(entry.alias) && !['', '@local'].includes(entry.alias) ||
      !entry.msg || !Object.hasOwn(I18N.MESSAGES.en, entry.msg.key) || entry.msg.key === 'raw') return null;
  const params = Object.fromEntries(EVENT_PARAM_KEYS[entry.msg.key].map(key => [key, '—']));
  // Errors, model replies, session names and command output stay in memory only.
  for (const [key, value] of Object.entries(entry.msg.params || {})) {
    if (['port', 'n', 'count', 'ok', 'total', 'delay', 'added', 'removed'].includes(key) && Number.isFinite(value)) params[key] = value;
    if (key === 'tool' && ['Codex', 'Claude Code', 'Antigravity CLI', 'Antigravity Gateway'].includes(value)) params[key] = value;
  }
  return { t: entry.t, alias: entry.alias, msg: M(entry.msg.key, params) };
}
try {
  const size = fs.statSync(EVENT_FILE).size;
  if (size <= MAX_LOG_BYTES) for (const line of fs.readFileSync(EVENT_FILE, 'utf8').split('\n')) {
    try { const entry = eventRecord(JSON.parse(line)); if (entry) logs.push(entry); } catch { /* truncated or old record */ }
  }
  logs.splice(0, Math.max(0, logs.length - 400));
} catch { /* no event history yet */ }
function log(alias, key, params) {
  const msg = typeof key === 'object' ? key : M(key, params);
  logs.push({ t: Date.now(), alias: alias || '', msg });
  if (logs.length > 400) logs.shift();
  try {
    const entry = eventRecord(logs.at(-1));
    if (entry) {
      fs.mkdirSync(LOCAL_DIR, { recursive: true, mode: 0o700 });
      appendCapped(EVENT_FILE, JSON.stringify(entry) + '\n');
    }
  } catch { /* diagnostics must never break an operation */ }
}
function clearLogs() {
  logs.length = 0;
  for (const file of [EVENT_FILE, LOG_FILE]) {
    if (!file) continue;
    try { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, ''); }
    catch { /* the in-memory log is still cleared */ }
  }
  return { cleared: true };
}
function serverChangedOnDisk() {
  try {
    const current = fs.statSync(__filename);
    return !SERVER_BOOT_STAT || current.size !== SERVER_BOOT_STAT.size || current.mtimeMs !== SERVER_BOOT_STAT.mtimeMs;
  } catch { return false; }
}

// ---------- processes ----------
function tail(s, n = 300) { s = String(s || '').trim(); return s.length > n ? '…' + s.slice(-n) : s; }
const sshPasswords = new Map();
function redactPasswords(text, extra) {
  for (const password of [extra, ...[...sshPasswords.values()].map(auth => auth.password)]) {
    if (password) text = String(text).split(password).join('[redacted]');
  }
  return text;
}

function run(cmd, args, { input, timeout = 60000, env, maxOutput = 1024 * 1024 } = {}) {
  return new Promise(resolve => {
    let out = '', err = '', done = false, timedOut = false;
    let timer;
    const finish = code => { if (!done) { done = true; clearTimeout(timer); resolve({ code, out: redactPasswords(out, env?.MAGPIE_PANEL_PW), err: redactPasswords(err, env?.MAGPIE_PANEL_PW) }); } };
    let child;
    try {
      child = spawn(cmd, args, { env: env ? { ...process.env, ...env } : process.env, windowsHide: true });
    } catch (e) { return resolve({ code: -1, out: '', err: e.message }); }
    timer = setTimeout(() => { timedOut = true; err += '\n[timeout]'; terminateChild(child).then(() => finish(-1)); }, timeout);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { out = (out + d).slice(-maxOutput); });
    child.stderr.on('data', d => { err = (err + d).slice(-65536); });
    child.on('error', e => { err += e.code === 'ENOENT' ? 'ENOENT ' + cmd : e.message; finish(-1); });
    child.on('close', code => finish(timedOut ? -1 : code));
    child.stdin.on('error', () => {});
    child.stdin.end(input == null ? '' : input);
  });
}

// Remote scripts are fed to `sh -s` on stdin, which avoids login-shell quoting differences.
const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=accept-new'];
function sshConnection(alias, auth) {
  const mode = auth?.mode || data.hosts.find(h => h.alias === alias)?.authMode || 'key';
  if (mode === 'key') return { args: SSH_OPTS, env: undefined };
  const secret = auth || sshPasswords.get(alias);
  if (!secret?.password || !secret.askpass) throw httpError(409, 'sshPasswordMissing');
  return { args: ['-o', 'BatchMode=no', '-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'PubkeyAuthentication=no', '-o', 'PasswordAuthentication=yes', '-o', 'KbdInteractiveAuthentication=yes',
    '-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'NumberOfPasswordPrompts=1'],
    env: { SSH_ASKPASS: secret.askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || 'magpie-panel:0', MAGPIE_PANEL_PW: secret.password } };
}
function remoteScript(alias, script, timeout = 60000, maxOutput) {
  const connection = sshConnection(alias);
  return run('ssh', [...connection.args, alias, 'sh -s'], { input: script.replace(/\r/g, ''), timeout, maxOutput, env: connection.env });
}
const encodedBuffers = new WeakMap();
function b64(s) {
  if (Buffer.isBuffer(s) && encodedBuffers.has(s)) return encodedBuffers.get(s);
  const value = Buffer.from(s, 'utf8').toString('base64');
  if (Buffer.isBuffer(s)) encodedBuffers.set(s, value);
  return value;
}
const appFileCache = new Map();
function cachedAppFile(relative) {
  const file = path.join(APP_DIR, relative);
  const stat = fs.statSync(file);
  const stamp = stat.size + ':' + stat.mtimeMs;
  const cached = appFileCache.get(file);
  if (cached && cached.stamp === stamp) return cached;
  const buffer = fs.readFileSync(file);
  const value = { stamp, buffer, base64: buffer.toString('base64') };
  appFileCache.set(file, value);
  return value;
}
function pythonCheck() {
  return `command -v python3 >/dev/null 2>&1 || { echo NEED_PYTHON3; exit 3; }
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 7) else 1)' || { echo NEED_PYTHON3; exit 3; }`;
}
function validCodexHome(value) {
  const text = String(value || '').trim();
  if (text && (text.length > 1024 || /[\x00-\x1f\x7f]/.test(text) || !/^(?:\/|~(?:\/|$))/.test(text))) throw httpError(400, 'codexHomeInvalid');
  return text;
}
function remoteCodexEnv(alias) {
  const configured = getHost(alias).codexHome || '';
  return `${pythonCheck()}
codex_home=$(printf '%s' '${b64(configured)}' | base64 -d)
if [ -z "$codex_home" ]; then
  codex_home="\${CODEX_HOME:-}"
  if [ -z "$codex_home" ] && command -v bash >/dev/null 2>&1; then
    codex_home=$(bash -lic 'printf "\\nMAGPIE_CODEX_HOME=%s\\n" "\${CODEX_HOME:-}"' 2>/dev/null | sed -n 's/^MAGPIE_CODEX_HOME=//p' | tail -n 1)
  fi
fi
case "$codex_home" in
  "") codex_home="$HOME/.codex" ;;
  "~") codex_home="$HOME" ;;
  "~/"*) codex_home="$HOME/\${codex_home#\~/}" ;;
esac
case "$codex_home" in /*) ;; *) echo INVALID_CODEX_HOME >&2; exit 3;; esac
export CODEX_HOME="$codex_home"
`;
}

// ---------- SSH config ----------
function readSshConfig() { try { return fs.readFileSync(SSH_CONFIG, 'utf8'); } catch { return ''; } }
function sshTokens(value) {
  const tokens = [];
  let token = '', quote = '';
  for (const char of value.trim()) {
    if (quote) { if (char === quote) quote = ''; else token += char; }
    else if (char === '"' || char === "'") quote = char;
    else if (char === '#') break;
    else if (/\s/.test(char)) { if (token) { tokens.push(token); token = ''; } }
    else token += char;
  }
  if (token) tokens.push(token);
  return tokens;
}
function sshDirectives(text) {
  return text.replace(/^\uFEFF/, '').split(/\r?\n/).flatMap(line => {
    const match = line.trim().match(/^([A-Za-z][A-Za-z0-9]*)\s*(?:=|\s)\s*(.*)$/);
    return match ? [{ key: match[1].toLowerCase(), values: sshTokens(match[2]) }] : [];
  });
}
function sshPattern(pattern, value) {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + source + '$', 'i').test(value);
}
function sshEntries(directives) {
  const aliases = new Map();
  for (const { key, values } of directives) if (key === 'host') {
    for (const alias of values) if (ALIAS_RE.test(alias) && !aliases.has(alias.toLowerCase())) aliases.set(alias.toLowerCase(), alias);
  }
  return [...aliases.values()].map(alias => {
    const props = {}, identityFiles = [];
    let active = true;
    for (const { key, values } of directives) {
      if (key === 'host') {
        active = values.some(p => !p.startsWith('!') && sshPattern(p, alias)) && !values.some(p => p.startsWith('!') && sshPattern(p.slice(1), alias));
      } else if (key === 'match') active = false;
      else if (active && values.length) {
        if (key === 'identityfile') identityFiles.push(values.join(' '));
        else if (!(key in props)) props[key] = values.join(' ');
      }
    }
    return { alias, hostname: props.hostname?.replace(/%h/g, alias) || alias, user: props.user || '', port: props.port || '22',
      identityFile: identityFiles[0] || '', identityFiles, proxyJump: props.proxyjump || '' };
  });
}
function parseSshConfig(text) { return sshEntries(sshDirectives(text)); }
function includeFiles(pattern) {
  if (/^~[/\\]/.test(pattern)) pattern = path.join(HOME, pattern.slice(2));
  else if (!path.isAbsolute(pattern)) pattern = path.join(SSH_DIR, pattern);
  const absolute = path.resolve(pattern), root = path.parse(absolute).root;
  let paths = [root];
  for (const part of absolute.slice(root.length).split(path.sep)) {
    if (!part) continue;
    paths = paths.flatMap(parent => {
      if (!/[*?]/.test(part)) return [path.join(parent, part)];
      try { return fs.readdirSync(parent).filter(name => sshPattern(part, name)).sort().map(name => path.join(parent, name)); }
      catch { return []; }
    });
    if (paths.length > 500) throw new Error('SSH Include file limit exceeded');
  }
  return paths.filter(file => { try { return fs.statSync(file).isFile(); } catch { return false; } });
}
let sshStateCache = null;
function stateSshConfig(fresh = false) {
  // /api/state is polled every few seconds; a full Include scan is only needed
  // after an explicit rescan or after the panel itself edits SSH config.
  if (!fresh && sshStateCache && Date.now() - sshStateCache.at < 30000) return sshStateCache.value;
  const value = scanSshConfig();
  sshStateCache = { at: Date.now(), value };
  return value;
}
function scanSshConfig() {
  const directives = [], files = new Set();
  let warnings = 0, visits = 0;
  function visit(file, ancestors = new Set()) {
    if (ancestors.size >= 16 || visits++ >= 500) { warnings++; return; }
    let real, text;
    try {
      real = fs.realpathSync(file);
      if (ancestors.has(real)) { warnings++; return; }
      if (fs.statSync(real).size > 2 * 1024 * 1024) { warnings++; return; }
      text = fs.readFileSync(real, 'utf8');
    } catch (error) { if (error.code !== 'ENOENT') warnings++; return; }
    files.add(real);
    const chain = new Set([...ancestors, real]);
    for (const directive of sshDirectives(text)) {
      if (directive.key !== 'include') directives.push(directive);
      else for (const pattern of directive.values) {
        try { for (const included of includeFiles(pattern)) visit(included, chain); }
        catch { warnings++; }
      }
    }
  }
  visit(SSH_CONFIG);
  return { entries: sshEntries(directives), fileCount: files.size, warnings };
}
function sshEntry(alias) { return scanSshConfig().entries.find(e => e.alias.toLowerCase() === alias.toLowerCase()) || null; }
function eolOf(text) { return text.includes('\r\n') ? '\r\n' : '\n'; }
function backupSshConfig() {
  if (fs.existsSync(SSH_CONFIG)) fs.copyFileSync(SSH_CONFIG, SSH_CONFIG + '.magpie-panel.bak');
}
function appendSshHost({ alias, hostname, user, port, identityFile }) {
  fs.mkdirSync(SSH_DIR, { recursive: true });
  backupSshConfig();
  const text = readSshConfig();
  const eol = eolOf(text);
  const lines = [`Host ${alias}`, `  HostName ${hostname}`, `  User ${user}`];
  if (port && Number(port) !== 22) lines.push(`  Port ${port}`);
  if (identityFile) lines.push(`  IdentityFile "${identityFile.replace(/\\/g, '/')}"`);
  const sep = text && !text.endsWith('\n') ? eol : '';
  atomicWrite(SSH_CONFIG, text + sep + eol + lines.join(eol) + eol);
  sshStateCache = null;
}
function addIdentityToHost(alias, identityFile) {
  const text = readSshConfig();
  const eol = eolOf(text);
  const lines = text.split(/\r?\n/);
  const idx = lines.findIndex(l => {
    const m = l.trim().match(/^host\s+(.+)$/i);
    return m && m[1].split(/\s+/).includes(alias);
  });
  // Included aliases can be extended by an IdentityFile-only block in the main file.
  if (idx < 0) {
    backupSshConfig();
    atomicWrite(SSH_CONFIG, `${text && !text.endsWith('\n') ? eol : ''}${eol}Host ${alias}${eol}  IdentityFile ${identityFile}${eol}`);
    sshStateCache = null;
    return true;
  }
  for (let i = idx + 1; i < lines.length && !/^\s*(host|match)\s/i.test(lines[i]); i++) {
    if (lines[i].trim().toLowerCase() === ('identityfile ' + identityFile).toLowerCase()) return true;
  }
  backupSshConfig();
  lines.splice(idx + 1, 0, `  IdentityFile ${identityFile}`);
  atomicWrite(SSH_CONFIG, lines.join(eol));
  sshStateCache = null;
  return true;
}

// ---------- key login ----------
let askpassBuild = null;
async function ensureAskpass() {
  if (!askpassBuild) askpassBuild = buildAskpass().finally(() => { askpassBuild = null; });
  return askpassBuild;
}
async function buildAskpass() {
  // Windows OpenSSH starts askpass with CreateProcess, so it needs a real executable rather than a .cmd file.
  fs.mkdirSync(LOCAL_DIR, { recursive: true, mode: 0o700 });
  const exe = path.join(LOCAL_DIR, 'askpass.exe');
  if (!fs.existsSync(exe)) {
    const source = path.join(LOCAL_DIR, 'askpass.cs');
    fs.writeFileSync(source, 'using System; public class Askpass { public static void Main() { Console.WriteLine(Environment.GetEnvironmentVariable("MAGPIE_PANEL_PW") ?? ""); } }\n');
    const quote = s => "'" + s.replace(/'/g, "''") + "'";
    const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Add-Type -Path ${quote(source)} -OutputAssembly ${quote(exe)} -OutputType ConsoleApplication`], { timeout: 30000 });
    if (result.code !== 0 || !fs.existsSync(exe)) throw httpError(500, 'askpassFailed', { error: tail(result.err) });
  }
  return exe;
}
async function prepareSshAuth(mode = 'key', password) {
  if (!['key', 'password'].includes(mode)) throw httpError(400, 'sshAuthInvalid');
  if (mode === 'key') return { mode };
  if (typeof password !== 'string' || !password || password.length > 4096 || password.includes('\0')) throw httpError(400, 'passwordRequired');
  return { mode, password, askpass: await ensureAskpass() };
}
async function testLogin(alias, auth) {
  const connection = sshConnection(alias, auth);
  const r = await run('ssh', [...connection.args, alias, 'echo MAGPIE_LOGIN_OK'], { timeout: 20000, env: connection.env });
  return { ok: r.code === 0 && r.out.includes('MAGPIE_LOGIN_OK'), err: tail(r.err) };
}
function keyInstallScript(pub) {
  const pub64 = b64(pub);
  return `set -e
umask 077
mkdir -p "$HOME/.ssh"
f="$HOME/.ssh/authorized_keys"
touch "$f"
k=$(printf '%s' '${pub64}' | base64 -d)
grep -qxF "$k" "$f" || printf '%s\\n' "$k" >> "$f"
echo KEY_INSTALLED
`;
}
async function setupKeyLogin(alias, password) {
  const keyPath = path.join(SSH_DIR, `magpie_${alias}_ed25519`);
  if (!fs.existsSync(keyPath)) {
    fs.mkdirSync(SSH_DIR, { recursive: true });
    const g = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', `magpie-panel@${alias}`, '-f', keyPath], { timeout: 20000 });
    if (g.code !== 0) throw httpError(500, 'keygenFailed', { error: tail(g.err) });
    log(alias, 'logKeyGenerated', { path: keyPath });
  }
  const pub = fs.readFileSync(keyPath + '.pub', 'utf8').trim();
  if (!/^ssh-ed25519 [A-Za-z0-9+\/=]+(?: [^\r\n]*)?$/.test(pub) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(pub)) {
    throw httpError(500, 'pubkeyInvalid');
  }
  // Never interpolate attacker-controlled public-key comments into shell source.
  const script = keyInstallScript(pub);
  const r = await run('ssh', [
    '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10',
    '-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=password,keyboard-interactive',
    '-o', 'NumberOfPasswordPrompts=1', alias, 'sh -s',
  ], {
    input: script, timeout: 40000,
    env: { SSH_ASKPASS: await ensureAskpass(), SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || 'magpie-panel:0', MAGPIE_PANEL_PW: password },
  });
  if (!r.out.includes('KEY_INSTALLED')) throw httpError(500, 'keyInstallFailed', { error: tail(r.err) || M('noOutput') });
  const idf = `~/.ssh/${path.basename(keyPath)}`;
  addIdentityToHost(alias, idf);
  log(alias, 'logKeyInstalled');
  return idf;
}

// ---------- tunnels ----------
// state: { proc, wanted, status: 'stopped'|'stopping'|'starting'|'running'|'retrying', since, lastError, restarts, timer }
const tunnels = new Map();
function tstate(alias) {
  if (!tunnels.has(alias)) tunnels.set(alias, { proc: null, wanted: false, status: 'stopped', since: null, lastError: null, restarts: 0, timer: null });
  return tunnels.get(alias);
}
function forwardSpec(h) { return `127.0.0.1:${h.remotePort}:127.0.0.1:${data.settings.localPort}`; }

// Only clean up a port when the listener belongs to an old SSH session owned by
// the same remote user. Never touch service listeners or another user's SSH.
function portCleanupScript(port) {
  return [
    'set -u',
    `port=${port}`,
    'uid=$(id -u)',
    "current_session=$(sed -n 's#.*session-\\([0-9][0-9]*\\)\\.scope.*#\\1#p' /proc/self/cgroup | head -n 1)",
    'line=$(ss -ltnpe "sport = :$port" 2>/dev/null | awk \'$1 == "LISTEN" { print; exit }\')',
    "session=$(printf '%s\\n' \"$line\" | sed -n 's#.*session-\\([0-9][0-9]*\\)\\.scope.*#\\1#p')",
    'case "$session" in',
    '  ""|"$current_session") echo MAGPIE_CLEANUP_UNSAFE; exit 0 ;;',
    'esac',
    'case "$line" in',
    '  *"/user-$uid.slice/session-$session.scope"*) ;;',
    '  *) echo MAGPIE_CLEANUP_UNSAFE; exit 0 ;;',
    'esac',
    'cgroup="/sys/fs/cgroup/user.slice/user-$uid.slice/session-$session.scope/cgroup.procs"',
    '[ -r "$cgroup" ] || { echo MAGPIE_CLEANUP_UNSAFE; exit 0; }',
    'killed=0',
    'while read -r pid; do',
    '  [ -r "/proc/$pid/status" ] || continue',
    '  p_uid=$(awk \'/^Uid:/{print $2; exit}\' "/proc/$pid/status" 2>/dev/null || true)',
    '  p_comm=$(awk \'/^Name:/{print $2; exit}\' "/proc/$pid/status" 2>/dev/null || true)',
    '  if [ "$p_uid" = "$uid" ] && [ "$p_comm" = "sshd" ]; then',
    '    kill -TERM "$pid" 2>/dev/null && killed=1',
    '  fi',
    'done < "$cgroup"',
    'if [ "$killed" = 1 ]; then',
    '  for i in 1 2 3 4 5; do',
    '    if ! ss -ltnH "sport = :$port" 2>/dev/null | grep -q LISTEN; then',
    '      echo MAGPIE_CLEANED',
    '      exit 0',
    '    fi',
    '    sleep 0.2',
    '  done',
    'fi',
    'echo MAGPIE_CLEANUP_UNSAFE',
  ].join('\n') + '\n';
}
async function cleanupRemotePort(alias, port) {
  const r = await remoteScript(alias, portCleanupScript(port), 20000);
  return r.out.includes('MAGPIE_CLEANED');
}

function startTunnel(alias) {
  const h = getHost(alias);
  const st = tstate(alias);
  st.wanted = true;
  clearTimeout(st.timer);
  if (st.proc) {
    if (st.status === 'stopping') st.restartRequested = true;
    return;
  }
  st.status = 'starting';
  st.lastError = null;
  st.restartRequested = false;
  let connection;
  try { connection = sshConnection(alias); }
  catch (error) { st.status = 'error'; st.lastError = errMsg(error); return; }
  const args = ['-v', '-N', '-T', '-R', forwardSpec(h), ...connection.args,
    '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', '-o', 'ExitOnForwardFailure=yes', alias];
  const proc = spawn('ssh', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: connection.env ? { ...process.env, ...connection.env } : process.env });
  st.proc = proc;
  let stderr = '';
  let notFound = false;
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', d => {
    stderr = redactPasswords((stderr + d).slice(-8192), connection.env?.MAGPIE_PANEL_PW);
    // Only show "running" after the server confirms the forward, not just because ssh is alive.
    if (st.proc === proc && st.status === 'starting' && /remote forward success for:/.test(stderr)) {
      st.status = 'running'; st.since = Date.now();
      log(alias, st.restarts ? 'logTunnelUpRetry' : 'logTunnelUp', { port: h.remotePort, n: st.restarts });
      st.restarts = 0;
    }
  });
  const upTimer = setTimeout(() => {
    if (st.proc === proc && st.status === 'starting') { stderr += '\nMAGPIE_SETUP_TIMEOUT'; terminateChild(proc); }
  }, 25000);
  proc.on('error', e => { if (e.code === 'ENOENT') notFound = true; stderr += e.message; });
  proc.on('close', async code => {
    clearTimeout(upTimer);
    if (st.proc !== proc || tunnels.get(alias) !== st) return;
    st.proc = null;
    st.since = null;
    if (!st.wanted) { st.status = 'stopped'; st.lastError = null; log(alias, 'logTunnelClosed'); return; }
    if (st.restartRequested) {
      st.restartRequested = false;
      st.timer = setTimeout(() => { if (st.wanted) startTunnel(alias); }, 250);
      return;
    }
    const errors = stderr.split(/\r?\n/).filter(l => l && !/^debug\d:/.test(l));
    st.lastError = notFound ? M('sshNotFound')
      : /MAGPIE_SETUP_TIMEOUT/.test(stderr) ? M('sshSetupTimeout')
      : explainSshError(tail(errors.join('\n'), 400)) || M('sshExit', { code });
    if (h.authMode === 'password' && st.lastError.key === 'sshDenied') {
      sshPasswords.delete(alias);
      st.status = 'error';
      st.lastError = M('sshPasswordRejected');
      log(alias, 'logSshPasswordRejected');
      return;
    }
    const portInUse = st.lastError && st.lastError.key === 'sshPortInUse';
    if (portInUse && (!st.lastPortCleanupAt || Date.now() - st.lastPortCleanupAt >= 60000)) {
      st.lastPortCleanupAt = Date.now();
      st.status = 'retrying';
      log(alias, 'logPortCleanup');
      try {
        const cleaned = await cleanupRemotePort(alias, h.remotePort);
        if (!st.wanted || tunnels.get(alias) !== st) return;
        if (cleaned) {
          st.restarts = 0;
          log(alias, 'logPortCleanupDone');
          st.timer = setTimeout(() => { if (st.wanted) startTunnel(alias); }, 300);
          return;
        }
      } catch { /* fall through to normal backoff, leaving the port untouched */ }
      if (!st.wanted || tunnels.get(alias) !== st) return;
      log(alias, 'logPortCleanupSkipped');
    }
    st.restarts++;
    const delay = Math.min(60, 3 * 2 ** Math.min(st.restarts - 1, 4));
    st.status = 'retrying';
    log(alias, 'logTunnelDropped', { error: st.lastError, delay });
    st.timer = setTimeout(() => { if (st.wanted) startTunnel(alias); }, delay * 1000);
  });
  log(alias, 'logTunnelConnecting');
}
function terminateChild(proc, grace = 1500) {
  if (proc.exitCode != null || proc.signalCode != null) return Promise.resolve();
  return new Promise(resolve => {
    let forceTimer, deadline;
    const finish = () => { clearTimeout(forceTimer); clearTimeout(deadline); proc.removeListener('close', finish); resolve(); };
    proc.once('close', finish);
    forceTimer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* already gone */ } }, grace);
    deadline = setTimeout(finish, grace + 1500);
    try { proc.kill(); } catch { /* force timer still applies */ }
  });
}
function stopTunnel(alias) {
  const st = tstate(alias);
  st.wanted = false;
  clearTimeout(st.timer);
  st.restarts = 0;
  st.restartRequested = false;
  st.lastError = null;
  if (st.proc) { st.status = 'stopping'; return terminateChild(st.proc); }
  st.status = 'stopped';
  return Promise.resolve();
}
function restartTunnel(alias) {
  const st = tstate(alias);
  st.wanted = true;
  st.restartRequested = true;
  st.restarts = 0;
  clearTimeout(st.timer);
  if (st.proc) { st.status = 'stopping'; return terminateChild(st.proc); }
  startTunnel(alias);
}
function explainSshError(s) {
  if (!s) return null;
  if (/remote port forwarding failed/i.test(s)) return M('sshPortInUse');
  if (/Permission denied/i.test(s)) return M('sshDenied');
  if (/Host key verification failed/i.test(s)) return M('sshHostKey');
  if (/Could not resolve hostname/i.test(s)) return M('sshResolve');
  if (/timed out|Connection timed out/i.test(s)) return M('sshTimeout');
  if (/Connection refused/i.test(s)) return M('sshRefused');
  if (/ENOENT ssh/.test(s)) return M('sshNotFound');
  return raw(s);
}

// ssh tunnels to the same magpie port that this panel did not start; shown as a warning only.
let externalCache = null, externalScan = null;
async function findExternalTunnels(fresh = false) {
  if (process.platform !== 'win32') return [];
  if (!fresh && externalCache && Date.now() - externalCache.at < 60000) return externalCache.value;
  if (!fresh && externalScan) return externalScan;
  const scan = scanExternalTunnels();
  externalScan = scan;
  try { return await scan; } finally { if (externalScan === scan) externalScan = null; }
}
async function scanExternalTunnels() {
  const r = await run('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='ssh.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"], { timeout: 15000 });
  const own = new Set([...tunnels.values()].filter(t => t.proc).map(t => t.proc.pid));
  const port = data.settings.localPort;
  const pattern = new RegExp('(?:^|\\s)-R\\s+"?(?:127\\.0\\.0\\.1:)?\\d+:127\\.0\\.0\\.1:' + port + '(?:"|\\s|$)');
  const value = r.out.split(/\r?\n/).map(l => l.split('\t')).filter(p => p.length === 2 && pattern.test(p[1]) && !own.has(Number(p[0])))
    .map(([pid, cmd]) => {
      const match = pattern.exec(cmd);
      return { pid: Number(pid), forward: match ? match[0].trim() : '' };
    });
  externalCache = { at: Date.now(), value };
  return value;
}
async function killExternal(pid) {
  const ext = await findExternalTunnels(true);
  if (!ext.some(e => e.pid === pid)) throw httpError(400, 'notExternal');
  process.kill(pid);
  externalCache = null;
}

// ---------- local magpie ----------
const validLimit = n => Number.isSafeInteger(n) && n > 0 && n <= 10000000;
const validContext = n => validLimit(n) && n >= 1024;
const effortNames = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
function codexCapabilities(model) {
  // No instructions, tools, URLs, headers or access policy from gateway JSON.
  const result = metadataFields(model, {
    context_window: validContext, max_context_window: validContext, auto_compact_token_limit: validContext,
    effective_context_window_percent: n => Number.isInteger(n) && n > 0 && n <= 100,
    default_reasoning_level: oneOf(effortNames), support_verbosity: boolean,
    default_verbosity: oneOf(['low', 'medium', 'high']), supports_search_tool: boolean,
    supports_parallel_tool_calls: boolean, supports_reasoning_summaries: boolean,
    supports_reasoning_effort_updates: boolean, supports_image_detail_original: boolean,
    multi_agent_version: oneOf(['v1', 'v2']),
  });
  if (!result.context_window && validContext(model.context_length)) result.context_window = model.context_length;
  const input = model.input_modalities ?? model.modalities?.input;
  if (Array.isArray(input) && input.includes('text')) result.input_modalities = ['text', 'image', 'audio'].filter(t => input.includes(t));
  if (Array.isArray(model.service_tiers)) {
    result.service_tiers = model.service_tiers.filter(t => ['priority', 'ultrafast', 'flex'].includes(t?.id) && safeText(t.name))
      .map(t => ({ id: t.id, name: t.name, description: safeText(t.description) ? t.description : '' }));
  }
  if (Array.isArray(model.additional_speed_tiers)) result.additional_speed_tiers = model.additional_speed_tiers.filter(oneOf(['fast', 'ultrafast']));
  return result;
}

// The versioned catalog is several MB. Read it once locally per actual Codex
// sync, never on a status refresh, and send only validated fields over SSH.
async function codexSyncFields(fp) {
  const fields = { codexLevels: { ...fp.codexLevels }, codexCapabilities: { ...fp.codexCapabilities } };
  if (!fp.up || !fp.models.length) return fields;
  try {
    const version = '0.180.0'; // Catalog schema, gated again by the installed CLI's bundled models.
    const response = await fetch('http://127.0.0.1:' + data.settings.localPort + '/v1/models?client_version=' + version, {
      headers: { 'User-Agent': 'codex_cli_rs/' + version, Authorization: 'Bearer magpie' },
      redirect: 'error', signal: AbortSignal.timeout(6000),
    });
    if ([400, 404, 405].includes(response.status)) return fields;
    if (!response.ok) throw new Error('Codex catalog unavailable');
    const { models, data: legacy } = await response.json();
    if (!models && Array.isArray(legacy)) return fields; // Older Magpie returns only data[].
    if (!Array.isArray(models)) throw new Error('Malformed Codex catalog');
    const index = new Map(models.map(m => [m?.slug, m]));
    if (index.size !== models.length || index.size !== fp.models.length || !fp.models.every(id => index.has(id))) {
      throw new Error('Magpie catalog changed during sync');
    }
    for (const id of fp.models) {
      const m = index.get(id);
      const levels = m.supported_reasoning_levels;
      if (Array.isArray(levels) && levels.every(x => effortNames.includes(x?.effort))) {
        fields.codexLevels[id] = levels.map(x => x.effort);
      }
      fields.codexCapabilities[id] = { ...fields.codexCapabilities[id], ...codexCapabilities(m) };
    }
  } catch { throw httpError(502, 'codexInventoryFailed'); }
  return fields;
}

function normalizedMagpieCatalog(items) {
  const stringValue = value => typeof value === 'string' && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value) ? value : '';
  const levels = value => Array.isArray(value) ? value.filter(item => typeof item === 'string' && /^[a-z0-9_-]{1,32}$/i.test(item)) : [];
  return items.filter(model => model && typeof model.id === 'string' && MODEL_RE.test(model.id)).map(model => ({
    id: model.id,
    magpie_label: stringValue(model.magpie_label),
    display_name: stringValue(model.display_name),
    reasoning: typeof model.reasoning === 'boolean' ? model.reasoning : null,
    reasoning_levels: levels(model.reasoning_levels),
    supported_reasoning_levels: Array.isArray(model.supported_reasoning_levels)
      ? model.supported_reasoning_levels.map(level => typeof level === 'string' ? level : level?.effort).filter(item => typeof item === 'string' && /^[a-z0-9_-]{1,32}$/i.test(item)) : [],
    max_output_tokens: validLimit(model.max_output_tokens) ? model.max_output_tokens : null,
    tool_call: typeof model.tool_call === 'boolean' ? model.tool_call : null,
    modalities: safeModel({ modalities: model.modalities }).modalities,
    codex: codexCapabilities(model),
  }));
}
let magpieStatusCache = null;
let magpieFingerprintCache = null;
async function magpieStatus(force = true) {
  if (!force && magpieStatusCache) return magpieStatusCache;
  let result;
  try {
    // Magpie's generic inventory omits Codex-only efforts. Keep the regular
    // /v1/models format so the same probe supplies the model IDs for all agents.
    const res = await fetch(`http://127.0.0.1:${data.settings.localPort}/v1/models`, {
      headers: { 'User-Agent': 'codex_cli_rs/magpie-ssh' }, signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) result = { up: false, error: 'HTTP ' + res.status };
    else {
      const j = await res.json();
      if (!Array.isArray(j.data)) result = { up: false, error: 'Invalid model inventory' };
      else {
        const catalog = normalizedMagpieCatalog(j.data);
        const stableCatalog = catalog.slice().sort((a, b) => a.id.localeCompare(b.id));
        const codexLevels = Object.fromEntries(catalog.flatMap(model => {
          const levels = model.supported_reasoning_levels.length ? model.supported_reasoning_levels : model.reasoning_levels;
          return levels.length || model.reasoning === false ? [[model.id, levels]] : [];
        }));
        result = { up: true, models: [...new Set(catalog.map(model => model.id))], codexLevels,
          codexCapabilities: Object.fromEntries(catalog.map(m => [m.id, m.codex])),
          liveModels: Object.fromEntries(catalog.map(m => [m.id, m])),
          catalogHash: hashText(JSON.stringify(stableCatalog)) };
      }
    }
  } catch (e) { result = { up: false, error: e.name === 'TimeoutError' ? 'timeout' : e.message }; }
  magpieStatusCache = result;
  return result;
}

// Model defaults: an empty setting means "pick from what magpie serves".
const MODEL_HINTS = { codex: [/gpt|codex/i], claude: [/claude/i], agy: [/gemini/i], 'agy-gateway': [/gemini/i], test: [/flash|mini|luna|haiku/i] };
function pickModel(kind, models) {
  const configured = data.settings[kind === 'agy-gateway' ? 'agyModel' : kind + 'Model'];
  if (configured && models.includes(configured)) return configured;
  for (const re of MODEL_HINTS[kind] || []) {
    const hit = models.find(id => re.test(id));
    if (hit) return hit;
  }
  if (models.length) return models[0];
  throw httpError(400, 'noModelForTool', { tool: kind === 'claude' ? 'Claude Code' : kind === 'codex' ? 'Codex' : kind === 'agy' ? 'Antigravity CLI' : kind === 'agy-gateway' ? 'Antigravity Gateway' : 'test' });
}
function selectedModel(kind, models, current = '') {
  const configured = data.settings[kind === 'agy-gateway' ? 'agyModel' : kind + 'Model'];
  if (configured && models.includes(configured)) return configured;
  if (current && models.includes(current)) return current;
  return pickModel(kind, models);
}

let magpieExeCache = null;
function findMagpieExe() {
  const now = Date.now();
  const cacheKey = [data.settings.magpieExe, process.env.PATH || '', process.env.LOCALAPPDATA || ''].join('\0');
  if (magpieExeCache && magpieExeCache.key === cacheKey && now - magpieExeCache.at < 60000) return magpieExeCache.value;
  const names = ['magpie-windows-amd64.exe', 'magpie-windows-arm64.exe', 'magpie.exe'];
  const candidates = [data.settings.magpieExe];
  for (const n of names) candidates.push(path.join(HOME, 'Downloads', n));
  if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'magpie', 'magpie.exe'));
  for (const dir of (process.env.PATH || '').split(path.delimiter)) if (dir) for (const n of names) candidates.push(path.join(dir, n));
  const value = candidates.find(f => f && fs.existsSync(f)) || '';
  magpieExeCache = { key: cacheKey, at: now, value };
  return value;
}

function readOpencodeConfig() {
  try { return JSON.parse(fs.readFileSync(OPENCODE_CFG, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}
function opencodeMagpie(cfg, providerName = 'magpie') {
  if (!cfg) return null;
  for (const section of ['providers', 'provider']) {
    if (cfg[section] && cfg[section][providerName]) return { section, magpie: cfg[section][providerName], providerName };
  }
  return null;
}
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
function metadataFields(value, fields) {
  const result = {};
  if (!object(value)) return result;
  for (const [key, validate] of Object.entries(fields)) if (validate(value[key])) result[key] = value[key];
  return result;
}
const safeText = value => typeof value === 'string' && value.length <= 256 && !/[\x00-\x1f]|\{(?:env|file):/i.test(value);
const positive = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const boolean = value => typeof value === 'boolean';
const oneOf = values => value => values.includes(value);
const RUNTIME_PACKAGES = ['@ai-sdk/openai', '@ai-sdk/openai-compatible', '@ai-sdk/anthropic',
  '@opencode/ai/providers/openai', '@opencode/ai/providers/openai/chat', '@opencode/ai/providers/openai/responses',
  '@opencode/ai/providers/openai-compatible', '@opencode/ai/providers/openai-compatible/responses',
  '@opencode/ai/providers/anthropic', '@opencode/ai/providers/anthropic-compatible'];
function safeOptions(value) {
  return metadataFields(value, {
    reasoningEffort: oneOf(effortNames),
    reasoningSummary: oneOf(['auto', 'concise', 'detailed']), textVerbosity: oneOf(['low', 'medium', 'high']),
    temperature: positive, topP: positive, maxOutputTokens: positive, maxTokens: positive,
    timeout: value => positive(value) || value === false,
    headerTimeout: value => positive(value) || value === false, chunkTimeout: value => positive(value) || value === false,
    setCacheKey: boolean, store: boolean, parallelToolCalls: boolean,
    transport: oneOf(['http', 'websocket']), encoding: oneOf(['none', 'gzip', 'zstd']),
  });
}
function safeCompatibility(value) {
  return metadataFields(value, {
    reasoningField: value => ['reasoning', 'reasoning_content', 'reasoning_text'].includes(value),
    maxTokensField: oneOf(['max_tokens', 'max_completion_tokens']), cacheFormat: oneOf(['anthropic', 'alibaba']),
    requireReasoning: boolean, requireFinishReason: boolean, requireAssistantAfterTool: boolean,
    supportsPromptCacheKey: boolean, streamUsage: boolean, supportsThinkingBlockBinding: boolean, supportsEffortUpdates: boolean,
  });
}
function safeModel(value) {
  const result = metadataFields(value, { name: safeText, modelID: value => typeof value === 'string' && MODEL_RE.test(value),
    family: safeText, type: oneOf(['chat', 'image', 'decision']), releaseDate: value => /^\d{4}-\d\d(?:-\d\d)?$/.test(value),
    reasoning: boolean, temperature: boolean, tool_call: boolean, attachment: boolean, disabled: boolean });
  if (!object(value)) return result;
  for (const key of ['settings', 'options']) if (object(value[key])) result[key] = safeOptions(value[key]);
  if (object(value.compatibility)) result.compatibility = safeCompatibility(value.compatibility);
  if (object(value.limit)) result.limit = metadataFields(value.limit, { context: positive, input: positive, output: positive });
  if (object(value.cost)) result.cost = metadataFields(value.cost, { input: positive, output: positive, cache_read: positive, cache_write: positive });
  const media = value => Array.isArray(value) && value.every(item => ['text', 'image', 'audio', 'video', 'pdf'].includes(item));
  if (object(value.modalities)) result.modalities = metadataFields(value.modalities, { input: media, output: media });
  if (object(value.capabilities)) {
    result.capabilities = metadataFields(value.capabilities, { tools: boolean, temperature: boolean, input: media, output: media });
    const reasoning = value.capabilities.reasoning;
    if (object(reasoning)) result.capabilities.reasoning = metadataFields(reasoning, {
      supported: boolean, toggle: boolean, effort: value => Array.isArray(value) && value.every(item => typeof item === 'string' && Object.keys(safeOptions({ reasoningEffort: item })).length),
    });
  }
  if (object(value.interleaved)) result.interleaved = metadataFields(value.interleaved, { field: oneOf(['reasoning_content', 'reasoning_details']) });
  if (Array.isArray(value.variants)) result.variants = value.variants.filter(item => object(item) && safeText(item.id)).map(item => ({ id: item.id, settings: safeOptions(item.settings) }));
  else if (object(value.variants)) {
    result.variants = Object.fromEntries(Object.entries(value.variants).filter(([id, options]) => safeText(id) && object(options)).map(([id, options]) => [id, safeOptions(options)]));
  }
  return result;
}
function sanitizeOpencodeProvider(provider) {
  const copy = metadataFields(provider, { name: safeText, package: oneOf(RUNTIME_PACKAGES), npm: oneOf(RUNTIME_PACKAGES) });
  const optionsKey = provider?.package || provider?.settings ? 'settings' : 'options';
  copy[optionsKey] = { ...safeOptions(provider?.[optionsKey]), apiKey: 'magpie' };
  if (object(provider?.compatibility)) copy.compatibility = safeCompatibility(provider.compatibility);
  copy.models = Object.fromEntries(Object.entries(object(provider?.models) ? provider.models : {}).filter(([id]) => MODEL_RE.test(id)).map(([id, value]) => [id, safeModel(value)]));
  return copy;
}
// Per-model metadata (reasoning variants, context limit) from the local OpenCode magpie provider, if any.
function sanitizeModelMetadata(models) {
  if (!models || typeof models !== 'object' || Array.isArray(models)) return {};
  const result = {};
  for (const [id, value] of Object.entries(models)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const entry = {};
    if (value.variants && typeof value.variants === 'object') {
      entry.variants = {};
      const variants = Array.isArray(value.variants) ? value.variants.map(item => [item.id, item.settings]) : Object.entries(value.variants);
      for (const [variant, options] of variants) {
        if (!options || typeof options !== 'object' || Array.isArray(options)) continue;
        const effort = typeof options.reasoningEffort === 'string' ? options.reasoningEffort : undefined;
        entry.variants[variant] = effort ? { reasoningEffort: effort } : {};
      }
    }
    const context = Number(value.limit && value.limit.context);
    if (Number.isFinite(context) && context >= 1024 && context <= 10000000) entry.limit = { context };
    const output = Number(value.limit && value.limit.output);
    if (Number.isFinite(output) && output > 0 && output <= 10000000) {
      entry.limit = { ...(entry.limit || {}), output };
    }
    result[id] = entry;
  }
  return result;
}
function gatewayEfforts(model) {
  if (model.reasoning === false) return [];
  const values = model.reasoning_levels.length ? model.reasoning_levels : model.supported_reasoning_levels;
  return [...new Set(values.filter(oneOf(effortNames)))];
}
function modelMetadata(fp) {
  const found = opencodeMagpie(readOpencodeConfig());
  const metadata = sanitizeModelMetadata(found && found.magpie.models);
  for (const [id, m] of Object.entries(fp?.liveModels || {})) {
    const entry = Object.hasOwn(metadata, id) ? metadata[id] : {};
    const limit = { ...entry.limit };
    if (m.codex.context_window) limit.context = m.codex.context_window;
    if (m.max_output_tokens) limit.output = m.max_output_tokens;
    if (Object.keys(limit).length) entry.limit = limit;
    const efforts = gatewayEfforts(m);
    if (m.reasoning === false) entry.variants = {};
    else if (efforts.length) entry.variants = Object.fromEntries(efforts.map(name => [name, { reasoningEffort: name }]));
    if (Object.keys(entry).length) metadata[id] = entry;
  }
  return metadata;
}

// Fingerprint of the local magpie setup: provider/settings files, OpenCode config and the live model list.
function hashText(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
const fileHashCache = new Map();
function hashFile(file) {
  try {
    const st = fs.statSync(file, { bigint: true });
    const stamp = String(st.size) + ':' + String(st.mtimeNs) + ':' + String(st.ctimeNs);
    const cached = fileHashCache.get(file);
    if (cached && cached.stamp === stamp) return cached.hash;
    const hash = hashText(fs.readFileSync(file));
    fileHashCache.set(file, { stamp, hash });
    return hash;
  } catch {
    fileHashCache.delete(file);
    return 'missing';
  }
}
async function magpieFingerprint(status) {
  const st = status || await magpieStatus();
  const files = ['providers.json', 'settings.json'].map(f => hashFile(path.join(MAGPIE_DIR, f)));
  files.push(hashFile(OPENCODE_CFG));
  const models = st.up ? st.models.slice().sort() : [];
  const result = {
    up: !!st.up,
    modelCount: models.length,
    models,
    catalogHash: st.up ? st.catalogHash : '',
    codexLevels: st.codexLevels,
    codexCapabilities: st.codexCapabilities,
    liveModels: st.liveModels,
    hash: hashText(files.join('|') + '|' + models.join('\n') + '|' + (st.up ? st.catalogHash : '')),
    at: Date.now(),
  };
  magpieFingerprintCache = result;
  return result;
}

let magpieSyncing = false;
let activeMagpieHash = '';
let magpieSyncPending = false;
let magpiePolling = false;
let magpieSyncTimer = null;
let lastSyncAttempt = { hash: '', at: 0 };
const MAGPIE_QUIET_START_HOUR = 23;
const MAGPIE_QUIET_END_HOUR = 9;
let magpieTriggerTimer = null;
let triggerRetries = 0;
function resetTriggerRetries() {
  clearTimeout(magpieTriggerTimer);
  magpieTriggerTimer = null;
  triggerRetries = 0;
}
function retryMagpieTrigger() {
  if (!server.listening || closing || !data.settings.autoSyncMagpie ||
      data.settings.magpieSyncMode !== 'trigger' || magpieTriggerTimer) return;
  const delay = [31000, 90000, 300000][triggerRetries];
  if (!delay) return;
  triggerRetries++;
  magpieTriggerTimer = setTimeout(() => {
    magpieTriggerTimer = null;
    if (!magpiePollTimeout) scheduleMagpieTriggerCheck(0);
  }, delay);
  magpieTriggerTimer.unref?.();
}
const magpieWatchers = new Set();
function isMagpieQuietHours(now = new Date()) {
  const hour = now.getHours();
  return hour >= MAGPIE_QUIET_START_HOUR || hour < MAGPIE_QUIET_END_HOUR;
}
function magpiePollIntervalSeconds() {
  return validMagpiePollInterval(data.settings.magpiePollIntervalSeconds) || DEFAULT_MAGPIE_POLL_INTERVAL_SECONDS;
}
function magpiePollDelay(now = new Date()) {
  if (!isMagpieQuietHours(now)) return magpiePollIntervalSeconds() * 1000;
  const resume = new Date(now);
  resume.setHours(MAGPIE_QUIET_END_HOUR, 0, 0, 0);
  if (now.getHours() >= MAGPIE_QUIET_START_HOUR) resume.setDate(resume.getDate() + 1);
  return Math.max(1000, resume.getTime() - now.getTime());
}
function stopMagpieWatchers() {
  for (const watcher of magpieWatchers) {
    try { watcher.close(); } catch { /* watcher already closed */ }
  }
  magpieWatchers.clear();
  resetTriggerRetries();
}
function magpieWatchSpecs() {
  const specs = new Map();
  const add = (directory, names) => {
    const current = specs.get(directory) || new Set();
    for (const name of names) current.add(name);
    specs.set(directory, current);
  };
  if (fs.existsSync(MAGPIE_DIR)) add(MAGPIE_DIR, ['providers.json', 'settings.json']);
  else add(path.dirname(MAGPIE_DIR), ['magpie']);
  const opencodeDir = path.dirname(OPENCODE_CFG);
  if (fs.existsSync(opencodeDir)) add(opencodeDir, ['opencode.json', 'opencode.jsonc']);
  else add(path.dirname(opencodeDir), ['opencode']);
  return specs;
}
function scheduleMagpieTriggerCheck(delay = 1000) {
  if (closing || data.settings.autoSyncMagpie === false || data.settings.magpieSyncMode !== 'trigger') return;
  clearTimeout(magpiePollTimeout);
  const nextDelay = isMagpieQuietHours() ? magpiePollDelay() : Math.max(0, delay);
  magpiePollTimeout = setTimeout(() => {
    magpiePollTimeout = null;
    if (closing || data.settings.autoSyncMagpie === false || data.settings.magpieSyncMode !== 'trigger') return;
    if (isMagpieQuietHours()) { scheduleMagpieTriggerCheck(magpiePollDelay()); return; }
    if (magpiePolling || magpieSyncing) { scheduleMagpieTriggerCheck(5000); return; }
    pollMagpieConfig().catch(error => log('', 'logPollFailed', { error: errMsg(error) }));
  }, nextDelay);
  magpiePollTimeout.unref?.();
}
function startMagpieWatchers() {
  stopMagpieWatchers();
  for (const [directory, names] of magpieWatchSpecs()) {
    try {
      const watcher = fs.watch(directory, { persistent: false }, (_event, filename) => {
        const name = filename ? path.basename(String(filename)) : '';
        if (filename && !names.has(name)) return;
        if (name === 'magpie' || name === 'opencode') startMagpieWatchers();
        if (data.settings.autoSyncMagpie === false || data.settings.magpieSyncMode !== 'trigger') return;
        resetTriggerRetries();
        scheduleMagpieTriggerCheck(isMagpieQuietHours() ? magpiePollDelay() : 1000);
      });
      watcher.on('error', () => magpieWatchers.delete(watcher));
      magpieWatchers.add(watcher);
    } catch { /* a missing directory will be picked up by the next manual sync */ }
  }
}
const SYNC_TARGET_ACTIONS = {
  opencode: 'opencode-catalog', codex: 'catalog', claude: 'claude-catalog',
  agy: 'agy-catalog', agyGateway: 'agy-gateway-catalog',
};

function syncTargetError(message, errorCode) {
  if (errorCode === 'claude-cache') return httpError(409, 'claudeCacheFailed');
  if (errorCode === 'daemon-unsupported') return httpError(400, 'daemonUnsupported');
  if (errorCode === 'daemon-empty-catalog') return httpError(409, 'daemonCatalogEmpty');
  if (errorCode === 'daemon-unmanaged') return httpError(409, 'daemonUnmanaged');
  if (/Configuration changed after activation/i.test(message || '')) {
    const err = httpError(409, 'nativeConflict');
    err.code = 'config-changed';
    return err;
  }
  return httpError(409, 'raw', { text: message || 'native CLI helper failed' });
}

async function syncNativeBatch(alias, requests) {
  const response = await nativeCall(alias, { action: 'sync-batch', requests });
  if (!Array.isArray(response?.results)) throw httpError(502, 'helperBad');
  return Object.fromEntries(response.results.map(item => [item.syncTarget || item.action, item.ok
    ? { ok: true, data: item.data }
    : { ok: false, error: syncTargetError(item.error, item.errorCode) }]));
}

function setTargetSync(host, target, fingerprint, status, details = {}) {
  host.magpieSync ||= { fingerprint, targets: {} };
  host.magpieSync.fingerprint = fingerprint;
  host.magpieSync.targets ||= {};
  host.magpieSync.targets[target] = {
    fingerprint, status, ok: status === 'done' || status === 'skipped', at: Date.now(), ...details,
  };
}

const SYNC_SKIPPED_TTL_MS = 5 * 60 * 1000;
function syncTargetIsCurrent(saved, fingerprint, force) {
  if (force || !saved || !saved.ok || saved.fingerprint !== fingerprint) return false;
  return saved.status !== 'skipped' || Date.now() - saved.at < SYNC_SKIPPED_TTL_MS;
}

function applyCatalogResult(host, result) {
  if (result.native) host.native = { ...(host.native || {}), codex: result.native };
  host.codexCatalogEmpty = !result.skipped && result.count === 0;
  if (result.changed) {
    host.codexCatalogPending = true;
    host.codexCatalogRefreshDeferred = false;
  }
}

async function syncAllMagpie(reason = 'manual', selection = null, autoRefresh = reason === 'auto') {
  if (magpieSyncing) {
    if (reason === 'auto') { magpieSyncPending = true; return { queued: true, results: [] }; }
    throw httpError(409, 'syncBusy');
  }
  magpieSyncing = true;
  try {
    const fp = await magpieFingerprint();
    if (!fp.up) throw httpError(503, 'magpieDown');
    lastSyncAttempt = { hash: fp.hash, at: Date.now() };
    const opencodeConfig = readOpencodeConfig();
    const hasOpencode = !!opencodeMagpie(opencodeConfig);
    const metadata = modelMetadata(fp);
    let codexFields;
    activeMagpieHash = fp.hash;
    const hosts = selection?.alias ? [getHost(selection.alias)] : data.hosts.slice();
    const validTargets = new Set(['opencode', 'codex', 'claude', 'agy', 'agyGateway', 't3']);
    if (selection?.target && !validTargets.has(selection.target)) throw httpError(400, 'syncTargetInvalid');
    const results = new Array(hosts.length);

    async function syncHost(h, index) {
      const result = { alias: h.alias };
      let locked = false;
      try {
        if (operationLocks.has(h.alias)) throw httpError(409, 'opBusy');
        operationLocks.add(h.alias);
        locked = true;
        const errors = [];
        let activeTargets = ['codex', 'claude', 'agy', 'agyGateway', 't3'];
        if (hasOpencode) activeTargets.unshift('opencode');
        const previousTargets = h.magpieSync?.targets || {};
        const native = h.native || {};
        if (selection?.target && !activeTargets.includes(selection.target)) throw httpError(400, 'syncTargetUnavailable');
        if (selection?.target) activeTargets = activeTargets.filter(target => target === selection.target);
        const targetStates = selection?.target ? { ...previousTargets } : {};
        const pendingTargets = activeTargets.filter(target => {
          const saved = previousTargets[target];
          if (!needsClaudeVerification(target, saved) && syncTargetIsCurrent(saved, fp.hash, reason !== 'auto')) {
            targetStates[target] = saved;
            return false;
          }
          targetStates[target] = { fingerprint: fp.hash, status: 'working', ok: false, at: Date.now() };
          return true;
        });
        h.magpieSync = { fingerprint: fp.hash, startedAt: Date.now(), syncing: true, targets: targetStates };
        saveData();

        const nativeTargets = pendingTargets.filter(target => target !== 't3');
        if (nativeTargets.length) {
          const claudeModel = fp.models.length ? selectedModel('claude', fp.models, native.claude?.model || '') : (native.claude?.model || '');
          const windows = Object.fromEntries(Object.entries(metadata).filter(([id]) => /claude/i.test(id)).map(([id, m]) => [id, m?.limit?.context]).filter(([, v]) => v));
          const contextWindow = Number(metadata[claudeModel]?.limit?.context) || 400000;
          const codexModel = fp.models.length ? selectedModel('codex', fp.models, native.codex?.model || '')
            : (native.codex?.model || data.settings.codexModel || '');
          const requests = [];
          if (nativeTargets.includes('opencode')) requests.push(opencodeSyncRequest(h.alias, fp));
          let codexError;
          if (nativeTargets.includes('codex')) {
            try {
              codexFields ??= codexSyncFields(fp);
              requests.push({ action: 'catalog', activeOnly: true, model: codexModel,
                extra: fp.models, metadata, ...await codexFields, authoritative: true,
                updateModel: !!data.settings.codexModel && fp.models.includes(data.settings.codexModel) });
            } catch (error) { codexError = error; }
          }
          if (nativeTargets.includes('claude')) requests.push({ action: 'claude-catalog', model: claudeModel,
            extra: fp.models, metadata, contextWindow, windows });
          if (nativeTargets.includes('agy')) requests.push({ action: 'agy-catalog', extra: fp.models, metadata });
          if (nativeTargets.includes('agyGateway')) requests.push({ action: 'agy-gateway-catalog', extra: fp.models, metadata });

          let batch;
          try {
            batch = requests.length ? await syncNativeBatch(h.alias, requests) : {};
            if (codexError) batch.catalog = { ok: false, error: codexError };
          }
          catch (error) {
            for (const target of nativeTargets) {
              setTargetSync(h, target, fp.hash, 'failed', { code: error.msg?.key || 'syncTargetFailed' });
              errors.push(target + ': ' + I18N.render(CONSOLE_LANG, errMsg(error)));
            }
            batch = null;
          }
          if (batch) for (const target of nativeTargets) {
            const action = SYNC_TARGET_ACTIONS[target];
            const entry = batch[target] || batch[action];
            try {
              if (!entry) throw httpError(502, 'helperBad');
              if (!entry.ok) throw entry.error;
              const value = entry.data;
              if (target === 'opencode') {
                result.opencode = true;
                if (value.changed) log(h.alias, 'logOpencodeSynced', { count: value.count, added: value.added, removed: value.removed });
              } else if (target === 'codex') {
                applyCatalogResult(h, value);
                result.codexCatalog = !value.skipped;
                result.codexCatalogChanged = !!(value.changed || value.applied || value.catalogChanged);
                if (!value.skipped && (h.codexCatalogEmpty || value.changed)) log(h.alias, h.codexCatalogEmpty ? 'logCatalogEmpty' : 'logCatalogUpdated', { count: fp.modelCount });
              } else if (target === 'claude') {
                if (value.native) h.native = { ...(h.native || {}), claude: value.native };
                result.claudeCatalog = !value.skipped;
                if (!value.skipped && value.changed) log(h.alias, value.cacheCount == null ? 'claudeCacheUnknown' : 'logClaudeVerified', { count: value.cacheCount });
              } else if (target === 'agy') {
                if (value.native) h.native = { ...(h.native || {}), agy: value.native };
                result.agyCatalog = !value.skipped;
                if (value.changed) log(h.alias, 'logAgyCatalog', { count: value.count });
              } else if (target === 'agyGateway') {
                if (value.native) h.native = { ...(h.native || {}), 'agy-gateway': value.native };
                result.agyGatewayCatalog = !value.skipped;
                if (value.changed) log(h.alias, 'logAgyGatewayCatalog', { count: value.count });
              }
              setTargetSync(h, target, fp.hash, value.skipped ? 'skipped' : 'done', {
                changed: !!value.changed,
                ...(target === 'claude' && !value.skipped ? { cacheCount: value.cacheCount ?? null } : {}),
              });
            } catch (error) {
              if (error.code === 'config-changed') {
                await refreshNativeStatus(h.alias);
              }
              setTargetSync(h, target, fp.hash, 'failed', { code: error.msg?.key || 'syncTargetFailed' });
              errors.push(target + ': ' + I18N.render(CONSOLE_LANG, errMsg(error)));
            }
          }
        }
        try {
          if (pendingTargets.includes('t3')) {
            const t3Catalog = await syncT3AntigravityCatalog(h.alias, fp);
            result.t3AntigravityCatalog = !t3Catalog.skipped;
            result.t3AntigravityCatalogChanged = !!t3Catalog.changed;
            setTargetSync(h, 't3', fp.hash, t3Catalog.skipped ? 'skipped' : 'done', { changed: !!t3Catalog.changed });
          } else {
            const saved = targetStates.t3 || {};
            result.t3AntigravityCatalog = saved.status === 'done';
            result.t3AntigravityCatalogChanged = !!saved.changed;
          }
        } catch (error) {
          // Persist only translated error codes and model counts, never raw SSH output.
          const code = error.msg?.key || 'syncTargetFailed';
          setTargetSync(h, 't3', fp.hash, 'failed', { code,
            ...(code === 't3CatalogMismatch' ? { params: error.msg.params } : {}) });
          errors.push('T3 Antigravity: ' + I18N.render(CONSOLE_LANG, errMsg(error)));
        }
        if (autoRefresh && result.codexCatalogChanged && h.native?.codex?.active) {
          const refresh = await refreshCodexAfterSync(h.alias, true);
          if (refresh?.status === 'waiting' || refresh?.status === 'failed') {
            setTargetSync(h, 'codex', fp.hash, refresh.status, { code: refresh.code, ...(refresh.params ? { params: refresh.params } : {}) });
            errors.push('Codex: ' + I18N.render(CONSOLE_LANG, { key: refresh.code, params: refresh.params }));
          }
        }
        h.magpieSync.syncing = false;
        h.magpieSync.completedAt = Date.now();
        h.magpieSync.ok = errors.length === 0;
        if (errors.length) {
          result.error = errors.join('; ');
          log(h.alias, 'logSyncHostFailed', { error: result.error });
        } else {
          result.ok = true;
        }
      } catch (e) {
        if (locked && e.code === 'config-changed') await refreshNativeStatus(h.alias);
        result.error = I18N.render(CONSOLE_LANG, errMsg(e));
        log(h.alias, 'logSyncHostFailed', { error: errMsg(e) });
      } finally {
        if (locked) operationLocks.delete(h.alias);
      }
      results[index] = result;
    }
    let nextHost = 0;
    const workerCount = Math.min(3, hosts.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (nextHost < hosts.length) {
        const index = nextHost++;
        await syncHost(hosts[index], index);
      }
    }));
    // Keep retrying later if any server failed.
    if (!selection) {
      if (results.every(r => r?.ok)) data.settings.lastMagpieHash = fp.hash;
      data.settings.lastMagpieSyncAt = Date.now();
    }
    saveData();
    const ok = results.filter(r => r.ok).length;
    if (ok < results.length) retryMagpieTrigger();
    else if (!selection) resetTriggerRetries();
    if (selection) log(selection.alias, 'logSyncTargetRetried', { target: selection.target });
    else log('', reason === 'auto' ? 'logSyncDoneAuto' : 'logSyncDoneManual', { ok, total: results.length, count: fp.modelCount });
    return { results, at: Date.now(), modelCount: fp.modelCount };
  } finally {
    magpieSyncing = false;
    activeMagpieHash = '';
    if (magpieSyncPending && !closing) {
      magpieSyncPending = false;
      clearTimeout(magpieSyncTimer);
      magpieSyncTimer = setTimeout(() => {
        magpieSyncTimer = null;
        if (isMagpieQuietHours()) scheduleMagpieWake(magpiePollDelay());
        else pollMagpieConfig();
      }, 0);
    }
  }
}

function needsClaudeVerification(target, record) {
  return target === 'claude' && record?.status === 'done' && record.cacheCount === undefined;
}
async function pollMagpieConfig() {
  if (magpiePolling || closing) return;
  magpiePolling = true;
  try {
    const fp = await magpieFingerprint();
    if (!fp.up) { retryMagpieTrigger(); return; }
    const targetsNeedRefresh = data.hosts.some(host => Object.entries(host.magpieSync?.targets || {}).some(([key, target]) =>
      needsClaudeVerification(key, target) || target.status === 'failed' || target.status === 'skipped' && Date.now() - target.at >= SYNC_SKIPPED_TTL_MS));
    if (!data.settings.lastMagpieHash) {
      if (!data.hosts.length || !data.settings.autoSyncMagpie) {
        data.settings.lastMagpieHash = fp.hash;
        saveData();
        return;
      }
    } else if (fp.hash === data.settings.lastMagpieHash && !targetsNeedRefresh) return;
    if (magpieSyncing) {
      if (fp.hash !== activeMagpieHash || targetsNeedRefresh) magpieSyncPending = true;
      return;
    }
    // Retry a failed sync after 30 seconds instead of stalling for 5 minutes.
    if (fp.hash === lastSyncAttempt.hash && Date.now() - lastSyncAttempt.at < 30000) {
      retryMagpieTrigger();
      return;
    }
    if (fp.hash !== data.settings.lastMagpieHash) log('', 'logConfigChanged', { count: fp.modelCount });
    if (data.settings.autoSyncMagpie) {
      clearTimeout(magpieSyncTimer);
      lastSyncAttempt = { hash: fp.hash, at: Date.now() };
      magpieSyncTimer = setTimeout(() => {
        magpieSyncTimer = null;
        if (!data.settings.autoSyncMagpie) return;
        if (isMagpieQuietHours()) { scheduleMagpieWake(magpiePollDelay()); return; }
        syncAllMagpie('auto').catch(e => {
          log('', 'logAutoSyncFailed', { error: errMsg(e) });
          if (data.settings.magpieSyncMode === 'trigger') retryMagpieTrigger();
          else scheduleMagpieWake(30000);
        });
      }, 1000);
    } else {
      lastSyncAttempt = { hash: fp.hash, at: Date.now() };
      log('', 'logAutoSyncOff');
    }
  } catch (e) { log('', 'logPollFailed', { error: errMsg(e) }); }
  finally { magpiePolling = false; }
}
function scheduleMagpiePoll(delay) {
  if (closing || data.settings.autoSyncMagpie === false || data.settings.magpieSyncMode === 'trigger') return;
  clearTimeout(magpiePollTimeout);
  const nextDelay = Number.isFinite(delay) && delay >= 0 ? delay : magpiePollDelay();
  magpiePollTimeout = setTimeout(() => {
    magpiePollTimeout = null;
    if (closing || data.settings.autoSyncMagpie === false || data.settings.magpieSyncMode === 'trigger') return;
    if (isMagpieQuietHours()) { scheduleMagpiePoll(); return; }
    Promise.resolve(pollMagpieConfig())
      .catch(error => log('', 'logPollFailed', { error: errMsg(error) }))
      .finally(() => scheduleMagpiePoll());
  }, nextDelay);
  magpiePollTimeout.unref?.();
}
function scheduleMagpieWake(delay) {
  if (data.settings.magpieSyncMode === 'trigger') scheduleMagpieTriggerCheck(delay);
  else scheduleMagpiePoll(delay);
}
function configureMagpieSync() {
  clearTimeout(magpiePollTimeout);
  magpiePollTimeout = null;
  stopMagpieWatchers();
  if (closing || !server.listening || data.settings.autoSyncMagpie === false) return;
  if (data.settings.magpieSyncMode === 'trigger') {
    startMagpieWatchers();
    scheduleMagpieTriggerCheck(2000);
  } else scheduleMagpiePoll(2000);
}
let magpieStarting = null;
function startMagpie() {
  if (!magpieStarting) magpieStarting = launchMagpie().finally(() => { magpieStarting = null; });
  return magpieStarting;
}
async function launchMagpie() {
  if ((await magpieStatus()).up) return;
  const exe = findMagpieExe();
  if (!exe) throw httpError(400, data.settings.magpieExe ? 'magpieNotFound' : 'magpieExeUnset', { path: data.settings.magpieExe });
  const child = spawn(exe, ['tray'], { detached: true, stdio: 'ignore', windowsHide: true });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', error => { log('', 'logMagpieStartFailed', { error: error.message }); reject(httpError(500, 'logMagpieStartFailed', { error: error.message })); });
  });
  child.unref();
  for (let i = 0; i < 10; i++) {
    if ((await magpieStatus()).up) { log('', 'logMagpieStarted'); return; }
    await new Promise(r => setTimeout(r, 1500));
  }
  throw httpError(500, 'magpieStillDown');
}

// ---------- remote checks ----------
async function checkHost(alias) {
  const h = getHost(alias);
  const script = `p=${h.remotePort}
code=$(curl --noproxy '*' -s -m 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:$p/v1/models 2>/dev/null || true)
echo "gateway=\${code:-none}"
lookup() {
  if command -v bash >/dev/null 2>&1; then bash -lic "command -v $1" 2>/dev/null | tail -n 1; fi
  command -v "$1" 2>/dev/null
  ls "$HOME/.opencode/bin/$1" "$HOME/.local/bin/$1" "$HOME"/.nvm/versions/node/*/bin/"$1" 2>/dev/null
}
for c in opencode codex claude agy; do
  b=$(lookup $c | grep '^/' | head -n 1)
  echo "$c=\${b:-}"
done
[ -f "$HOME/.config/opencode/opencode.json" ] && grep -q '"magpie"' "$HOME/.config/opencode/opencode.json" && echo "opencodecfg=magpie" || echo "opencodecfg="
echo "user=$(id -un)"
`;
  const r = await remoteScript(alias, script, 30000);
  const kv = {};
  for (const line of r.out.split(/\r?\n/)) { const i = line.indexOf('='); if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1).trim(); }
  if (r.code !== 0 || !('user' in kv)) {
    const result = { ok: false, error: explainSshError(tail(r.err)) || M('connectFailed'), at: Date.now() };
    h.nativeCheckError = result.error;
    h.lastCheck = result; saveData();
    return result;
  }
  const result = {
    ok: true, at: Date.now(), user: kv.user,
    gateway: kv.gateway === '200',
    gatewayCode: kv.gateway,
    tools: { opencode: !!kv.opencode, codex: !!kv.codex, claude: !!kv.claude, agy: !!kv.agy },
    opencodeConfigured: kv.opencodecfg === 'magpie',
  };
  const native = await nativeStatus(alias);
  if (!native.error) {
    const checkedAt = Date.now();
    result.native = native;
    h.native = native;
    h.nativeAt = Object.fromEntries(Object.keys(native).filter(tool => tool !== 't3AgyCloud').map(tool => [tool, checkedAt]));
    h.nativeCheckError = null;
  } else {
    result.nativeError = native.error;
    h.nativeCheckError = native.error;
  }
  h.lastCheck = result; saveData();
  return result;
}

function opencodeSyncRequest(alias, live) {
  const config = readOpencodeConfig();
  const found = opencodeMagpie(config) || opencodeMagpie(config, 'magpie-cloud');
  if (!found) throw httpError(400, 'raw', { text: OPENCODE_CFG + ': no "magpie" provider' });
  const { section, magpie, providerName } = found;
  const request = { action: 'opencode-catalog', section, authoritative: live.up,
    provider: opencodeProvider(alias, live, section, magpie), providerName: 'magpie',
    legacyProviderName: providerName === 'magpie-cloud' ? 'magpie-cloud' : undefined };
  // Magpie can publish both schemas. OpenCode 1.x ignores the 2.x providers section.
  if (section === 'providers' && object(config.provider?.[providerName])) {
    request.legacyProvider = opencodeProvider(alias, live, 'provider', config.provider[providerName]);
  }
  return request;
}
function opencodeProvider(alias, live, section, magpie) {
  const provider = sanitizeOpencodeProvider(magpie);
  const optionsKey = provider.package || provider.settings ? 'settings' : 'options';
  provider[optionsKey] = { ...(provider[optionsKey] || {}), baseURL: 'http://127.0.0.1:' + getHost(alias).remotePort + '/v1' };
  if (live.up) provider.models = Object.fromEntries(live.models.map(id => {
    const model = Object.hasOwn(provider.models, id) ? provider.models[id] : { name: id };
    const info = live.liveModels?.[id];
    if (!info) return [id, model];
    // Fill missing declarations in the selected OpenCode dialect without
    // replacing custom options, variants or explicit tighter limits.
    const context = model.limit?.context ?? info.codex.context_window;
    const output = model.limit?.output ?? info.max_output_tokens;
    if (context && output) model.limit = { ...model.limit, context, output };
    const modalities = { ...info.modalities };
    if (!modalities.input && info.codex.input_modalities) modalities.input = info.codex.input_modalities;
    const efforts = gatewayEfforts(info);
    if (section === 'providers') {
      if (modalities.input || info.tool_call != null || info.reasoning != null || efforts.length) {
        model.capabilities = { ...modalities, ...(info.tool_call != null ? { tools: info.tool_call } : {}), ...model.capabilities };
        if (info.reasoning != null || efforts.length) {
          model.capabilities.reasoning = { supported: info.reasoning ?? true, ...(efforts.length ? { effort: efforts } : {}),
            ...model.capabilities.reasoning };
        }
      }
    } else {
      if (modalities.input) model.modalities = { output: ['text'], ...modalities, ...model.modalities };
      if (info.tool_call != null) model.tool_call ??= info.tool_call;
      if (info.reasoning != null || efforts.length) model.reasoning ??= info.reasoning ?? true;
    }
    if (!model.variants && model.reasoning !== false && model.capabilities?.reasoning?.supported !== false && efforts.length) {
      model.variants = section === 'providers' ? efforts.map(id => ({ id, settings: { reasoningEffort: id } }))
        : Object.fromEntries(efforts.map(id => [id, { reasoningEffort: id }]));
    }
    return [id, model];
  }));
  return provider;
}
async function syncOpencode(alias) {
  const live = await magpieStatus(true);
  const request = opencodeSyncRequest(alias, live);
  const result = await nativeCall(alias, request);
  log(alias, result.changed ? 'logOpencodeSynced' : 'logOpencodeUnchanged', {
    count: result.count, added: result.added, removed: result.removed });
  return result;
}
async function testInference(alias, model) {
  const h = getHost(alias);
  if (!model) {
    const st = await magpieStatus();
    model = pickModel('test', st.up ? st.models : []);
  }
  if (!MODEL_RE.test(model)) throw httpError(400, 'invalidModel');
  const body = JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with exactly: MAGPIE_OK' }], max_tokens: 256 });
  const script = `set -e
umask 077
f=$(mktemp)
trap 'rm -f "$f"' EXIT HUP INT TERM
echo '${b64(body)}' | base64 -d > "$f"
start=$(date +%s%N 2>/dev/null || date +%s)
curl --noproxy '*' -sS -m 90 http://127.0.0.1:${h.remotePort}/v1/chat/completions -H 'Content-Type: application/json' -H 'Authorization: Bearer magpie' --data-binary @"$f"
echo
end=$(date +%s%N 2>/dev/null || date +%s)
echo "ELAPSED=$(( (end - start) / 1000000 ))"
`;
  const r = await remoteScript(alias, script, 120000);
  const lines = r.out.trim().split(/\r?\n/);
  const elapsed = Number((lines.find(l => l.startsWith('ELAPSED=')) || '').slice(8)) || null;
  const jsonLine = lines.find(l => l.startsWith('{'));
  if (!jsonLine) throw httpError(500, 'noResponse', { error: explainSshError(tail(r.err)) || M('tunnelMaybeOff') });
  let j; try { j = JSON.parse(jsonLine); } catch { throw httpError(500, 'notJson', { text: tail(jsonLine) }); }
  if (j.error) throw httpError(500, 'modelError', { error: j.error.message || JSON.stringify(j.error) });
  const reply = j.choices && j.choices[0] && j.choices[0].message ? j.choices[0].message.content : '';
  if (typeof reply !== 'string' || !reply.trim()) throw httpError(502, 'noText');
  const result = { model, reply: reply.slice(0, 2000), elapsedMs: elapsed, exactMatch: reply.replace(/\s+/g, '').toUpperCase() === 'MAGPIE_OK', truncated: j.choices?.[0]?.finish_reason === 'length', at: Date.now() };
  h.lastTest = result; saveData();
  log(alias, 'logInferenceOk', { model, reply: tail(reply, 100), ms: elapsed });
  return result;
}

// ---------- native CLI integration ----------
async function nativeCall(alias, request) {
  if (alias === LOCAL_TARGET) {
    const r = await run(process.platform === 'win32' ? 'python' : 'python3',
      ['-I', '-S', '-B', '-X', 'utf8', path.join(APP_DIR, 'native-cli.py')], {
        input: JSON.stringify(request), env: { MAGPIE_NATIVE_HOME: HOME }, timeout: 30000,
      });
    if (r.code === -1 && /ENOENT/.test(r.err)) throw httpError(500, 'localPythonMissing');
    return nativeResponse(r, request);
  }
  getHost(alias);
  const cloudDirect = request.action === 'cloud-direct';
  const helper = cachedAppFile('native-cli.py').buffer;
  const tomlHelper = cachedAppFile('tools/toml-config.py').buffer;
  const agyHelper = cachedAppFile('tools/agy-config.py').buffer;
  const agyGwHelper = cachedAppFile('tools/agy-gateway.py').buffer;
  const opencodeHelper = cachedAppFile('tools/sync-opencode.py').buffer;
  const tomliFiles = ['__init__.py', '_parser.py', '_re.py', '_types.py', 'LICENSE'];
  const tomliStage = tomliFiles.map(name => `printf '%s' '${b64(fs.readFileSync(path.join(APP_DIR, 'tools/vendor/tomli', name)))}' | base64 -d > "$d/tools/vendor/tomli/${name}"`).join('\n');
  const daemonStage = request.action === 'daemon-restart' ? ['tools/codex-daemon.py', 'tools/codex-history-repair/codex_rpc.py']
    .map(name => `printf '%s' '${b64(fs.readFileSync(path.join(APP_DIR, name)))}' | base64 -d > "$d/${name}"`).join('\n') : '';
  // A direct credential travels only on SSH stdin, never in argv or a staged request file.
  const includesDirectSecret = cloudDirect || !!request.direct || request.action === 'sync-batch' &&
    Array.isArray(request.requests) && request.requests.some(item => !!item?.direct || !!item?.gateway?.apiKey ||
      !!item?.provider?.options?.apiKey || !!item?.provider?.options?.headers?.['x-api-key']);
  const invoke = cloudDirect
    ? `python3 -B -X utf8 "$d/tools/cloud-direct.py" <<'PANEL_JSON'\n${JSON.stringify(request)}\nPANEL_JSON`
    : includesDirectSecret
    ? `python3 "$d/native.py" <<'PANEL_JSON'\n${JSON.stringify(request)}\nPANEL_JSON`
    : `echo '${b64(JSON.stringify(request))}' | base64 -d > "$d/request"\npython3 "$d/native.py" < "$d/request"`;
  const script = `set -e
umask 077
${remoteCodexEnv(alias)}
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT HUP INT TERM
mkdir -p "$d/tools/vendor/tomli" "$d/tools/codex-history-repair"
echo '${b64(helper)}' | base64 -d > "$d/native.py"
${cloudDirect ? `mv "$d/native.py" "$d/native-cli.py"\nprintf '%s' '${cachedAppFile('tools/cloud-direct.py').base64}' | base64 -d > "$d/tools/cloud-direct.py"` : ''}
echo '${b64(tomlHelper)}' | base64 -d > "$d/tools/toml-config.py"
echo '${b64(agyHelper)}' | base64 -d > "$d/tools/agy-config.py"
echo '${b64(agyGwHelper)}' | base64 -d > "$d/tools/agy-gateway.py"
echo '${b64(opencodeHelper)}' | base64 -d > "$d/tools/sync-opencode.py"
${tomliStage}
${daemonStage}
${invoke}
`;
  const r = await remoteScript(alias, script, cloudDirect || request.action === 'daemon-restart' ? 150000 : 60000,
    cloudDirect ? 8 * 1024 * 1024 : undefined);
  if (cloudDirect) {
    // Transport diagnostics may quote SSH stdin. Use only a structured reply.
    const line = r.out.trimEnd().split(/\r?\n/).at(-1);
    if (r.code !== 0 || !line?.startsWith('{')) {
      throw httpError(502, /NEED_PYTHON3/.test(r.out) ? 'helperNoPython' : 'cloudDirectTransport');
    }
    let response;
    try { response = JSON.parse(line); } catch { throw httpError(502, 'helperBad'); }
    if (response.ok !== true) throw httpError(502, 'raw', { text: directErrorText(response.error, request.apiKey) });
    return response.data;
  }
  return nativeResponse(r, request);
}
function nativeResponse(r, request) {
  const line = r.out.split(/\r?\n/).find(l => l.startsWith('{'));
  if (!line && request.direct) throw httpError(502, 'directWriteFailed');
  if (!line) throw httpError(502, 'helperNoOutput', { error: explainSshError(tail(r.err)) || M('helperNoPython') });
  let result;
  try { result = JSON.parse(line); } catch { throw httpError(502, 'helperBad'); }
  if (!result.ok) {
    if (result.errorCode === 'daemon-unsupported') throw httpError(400, 'daemonUnsupported');
    if (result.errorCode === 'daemon-empty-catalog') throw httpError(409, 'daemonCatalogEmpty');
    if (result.errorCode === 'daemon-unmanaged') throw httpError(409, 'daemonUnmanaged');
    const message = result.error || 'native CLI helper failed';
    if (/Configuration changed after activation/i.test(message)) {
      const err = httpError(409, 'nativeConflict');
      err.code = 'config-changed';
      throw err;
    }
    if (request.direct) throw httpError(409, 'directWriteFailed');
    throw httpError(409, 'raw', { text: message });
  }
  if (r.code !== 0) throw httpError(502, 'helperBad');
  return result.data;
}
async function nativeStatus(alias) {
  try { return await nativeCall(alias, { action: 'status' }); }
  catch (e) { return { error: e.message }; }
}
async function refreshNativeStatus(alias) {
  const native = await nativeStatus(alias);
  if (!native.error) {
    const host = getHost(alias), checkedAt = Date.now();
    host.native = native;
    host.nativeAt = Object.fromEntries(Object.keys(native).filter(tool => tool !== 't3AgyCloud').map(tool => [tool, checkedAt]));
    host.nativeCheckError = null;
    saveData();
  }
  return native;
}
async function syncCodexCatalog(alias, fp, metadata = modelMetadata(fp)) {
  const h = getHost(alias);
  const result = await nativeCall(alias, { action: 'catalog', activeOnly: true,
    model: fp.models.length ? selectedModel('codex', fp.models, h.native?.codex?.model || '')
      : (h.native?.codex?.model || data.settings.codexModel || ''),
    extra: fp.models, metadata, ...await codexSyncFields(fp), authoritative: true,
    updateModel: !!data.settings.codexModel && fp.models.includes(data.settings.codexModel) });
  if (result.native) h.native = { ...(h.native || {}), codex: result.native };
  h.codexCatalogEmpty = !result.skipped && result.count === 0;
  if (result.changed) {
    h.codexCatalogPending = true;
    h.codexCatalogRefreshDeferred = false;
  }
  saveData();
  if (!result.skipped) log(alias, h.codexCatalogEmpty ? 'logCatalogEmpty' : result.changed ? 'logCatalogUpdated' : 'logCatalogUnchanged', { count: fp.modelCount });
  return result;
}
async function syncT3AntigravityCatalog(alias, fp, { cloudDirect = false } = {}) {
  getHost(alias);
  const helper = fs.readFileSync(path.join(APP_DIR, 'tools/sync-t3-antigravity.mjs'));
  const bridge = fs.readFileSync(path.join(APP_DIR, 'tools/agy-magpie-acp.mjs'));
  const request = JSON.stringify({ modelIds: fp.models, catalogHash: fp.catalogHash });
  const lines = [
    '# MAGPIE_T3_CATALOG_SYNC',
    'set -eu',
    'umask 077',
    ...(cloudDirect ? [] : ['if [ -e "$HOME/.t3/userdata/antigravity-magpie-cloud.json" ]; then',
      "  printf '%s\\n' '{\"status\":\"skipped\"}'", '  exit 0', 'fi']),
    'if [ ! -x "$HOME/.t3/tools/antigravity-magpie/bin/agy" ] || [ ! -f "$HOME/.t3/userdata/settings.json" ] || ! grep -Fq "antigravity-magpie/bin/agy" "$HOME/.t3/userdata/settings.json"; then',
    "  printf '%s\\n' '{\"status\":\"skipped\"}'",
    '  exit 0',
    'fi',
    'bridge_dir="$HOME/.t3/tools/antigravity-magpie"',
    'bridge_file="$bridge_dir/agy-magpie-acp.mjs"',
    '  bridge_tmp="$bridge_dir/.agy-magpie-acp.mjs.$$"',
    "  printf '%s' '" + b64(bridge) + "' | base64 -d > \"$bridge_tmp\"",
    '  if [ -f "$bridge_file" ] && cmp -s "$bridge_file" "$bridge_tmp"; then rm -f "$bridge_tmp"; else',
    '    if [ -f "$bridge_file" ] && [ ! -e "$bridge_file.before-cloud-sync.bak" ]; then cp -p "$bridge_file" "$bridge_file.before-cloud-sync.bak"; fi',
    '  chmod 700 "$bridge_tmp"',
    '  mv -f "$bridge_tmp" "$bridge_file"',
    '  fi',
    'node_bin=""',
    'for candidate in "$HOME"/.nvm/versions/node/v*/bin/node "$HOME"/.local/bin/node /usr/local/bin/node /usr/bin/node; do',
    '  [ -x "$candidate" ] || continue',
    '  if "$candidate" --no-warnings -e \'process.exit(typeof WebSocket === "function" ? 0 : 1)\' >/dev/null 2>&1; then node_bin=$candidate; break; fi',
    'done',
    '[ -n "$node_bin" ] || { printf \'%s\\n\' \'{"status":"failed","error":"Node.js 22 or newer is required on the server."}\'; exit 1; }',
    't3_bin=$(find "$HOME/.t3/runtime/versions" -maxdepth 2 -type f -name t3 -perm -u+x 2>/dev/null | sort -V | tail -n 1)',
    '[ -n "$t3_bin" ] || { printf \'%s\\n\' \'{"status":"failed","error":"T3 runtime executable was not found."}\'; exit 1; }',
    'd=$(mktemp -d)',
    'trap \'rm -rf "$d"\' EXIT HUP INT TERM',
    "printf '%s' '" + b64(helper) + "' | base64 -d > \"$d/sync.mjs\"",
    "printf '%s' '" + b64(request) + "' | base64 -d > \"$d/request.json\"",
    '"$node_bin" --no-warnings "$d/sync.mjs" "$t3_bin" < "$d/request.json"',
  ];
  const r = await remoteScript(alias, lines.join('\n') + '\n', 90000);
  let response;
  try { response = JSON.parse(r.out.trim().split(/\r?\n/).at(-1)); }
  catch { throw httpError(502, 't3CatalogSyncFailed', { error: explainSshError(r.err) || tail(r.err) || tail(r.out) || M('helperBad') }); }
  if (response.status === 'skipped') return { ...response, skipped: true };
  if (r.code !== 0 || response.status === 'failed') {
    if (!fp.models.length) throw httpError(409, 't3CatalogEmpty');
    if (response.reason === 'service-unavailable') throw httpError(503, 't3ServiceUnavailable');
    if (response.reason === 'cache-not-ready') throw httpError(503, 't3CacheNotReady');
    if (response.reason === 'catalog-mismatch' && Number.isSafeInteger(response.modelCount) && response.modelCount >= 0) {
      throw httpError(409, 't3CatalogMismatch', { local: fp.models.length, remote: response.modelCount });
    }
    throw httpError(502, 't3CatalogSyncFailed', { error: response.error || tail(r.err) || M('helperBad') });
  }
  if (!['refreshed', 'unchanged'].includes(response.status) || response.modelCount !== fp.models.length) {
    throw httpError(502, 't3CatalogSyncFailed', { error: M('helperBad') });
  }
  log(alias, 'logT3AntigravityCatalog', { count: response.modelCount });
  return { ...response, skipped: false, changed: response.status === 'refreshed' };
}
async function nativeCallSafe(alias, request) {
  return nativeCall(alias, request);
}
const codexRefreshTimers = new Map();
function scheduleCodexDaemonRefresh(alias, delay = 1500) {
  if (closing || codexRefreshTimers.has(alias)) return;
  const timer = setTimeout(() => {
    codexRefreshTimers.delete(alias);
    autoRefreshCodexDaemon(alias).catch(error => log(alias, 'logDaemonAutoRefreshFailed', { error: errMsg(error) }));
  }, delay);
  timer.unref?.();
  codexRefreshTimers.set(alias, timer);
}
async function autoRefreshCodexDaemon(alias) {
  if (closing) return;
  const h = getHost(alias);
  if (!h.codexCatalogPending) return;
  if (operationLocks.has(alias)) {
    scheduleCodexDaemonRefresh(alias, 5000);
    return;
  }
  operationLocks.add(alias);
  h.codexCatalogRefreshDeferred = false;
  saveData();
  try {
    const result = await restartCodexDaemon(alias, false, false, true);
    if (result?.deferred) {
      h.codexCatalogRefreshDeferred = true;
      saveData();
      scheduleCodexDaemonRefresh(alias, 30000);
      return;
    }
    log(alias, 'logDaemonAutoRefreshed', { version: result.appServerVersion || '?', n: result.modelCount });
    {
      const sync = h.magpieSync;
      const target = sync?.targets?.codex;
      if (target && target.fingerprint === sync.fingerprint && ['waiting', 'failed'].includes(target.status)) {
        target.status = 'done';
        target.ok = true;
        target.at = Date.now();
        delete target.code;
        delete target.params;
        sync.ok = Object.values(sync.targets).every(item => item.ok);
        sync.completedAt = Date.now();
      }
    }
    saveData();
  } catch (error) {
    if (['daemonUnsupported', 'daemonUnmanaged'].includes(error.msg?.key)) {
      h.codexCatalogPending = h.codexCatalogRefreshDeferred = false;
      saveData();
      log(alias, 'logDaemonAutoRefreshFailed', { error: M(error.msg.key) });
      return;
    }
    scheduleCodexDaemonRefresh(alias, 60000);
    throw error;
  } finally {
    operationLocks.delete(alias);
  }
}
async function refreshCloudCodex(alias) {
  const host = getHost(alias);
  try {
    const result = await restartCodexDaemon(alias, false, false, true);
    if (!result.deferred) return { status: 'done' };
    host.codexCatalogRefreshDeferred = true;
    scheduleCodexDaemonRefresh(alias, 30000);
    return { status: 'waiting', code: 'daemonRefreshWaiting', params: { activeThreads: result.activeThreads || 0 } };
  } catch (error) {
    host.codexCatalogPending = false;
    const code = error.msg?.key;
    if (code === 'daemonUnsupported' || code === 'daemonUnmanaged') return { status: 'unsupported', code };
    return { status: 'failed', ...(code === 'daemonCatalogEmpty' ? { code } : {}) };
  }
}
function codexRefreshFailure(error) {
  if (error?.msg?.key === 'daemonRefreshWaiting') return { code: 'daemonRefreshWaiting' };
  return { code: 'daemonFailed', params: { error: I18N.render(CONSOLE_LANG, errMsg(error)) } };
}
async function refreshCodexAfterSync(alias, autoRefresh) {
  if (!autoRefresh) return null;
  try {
    const result = await restartCodexDaemon(alias, false, false, true);
    if (result?.deferred) {
      scheduleCodexDaemonRefresh(alias, 5000);
      return { status: 'waiting', code: 'daemonRefreshWaiting', params: { activeThreads: result.activeThreads || 0 } };
    }
    return { status: 'done', daemon: result };
  } catch (error) {
    scheduleCodexDaemonRefresh(alias, 60000);
    return { status: 'failed', ...codexRefreshFailure(error) };
  }
}
function nativeToolLabel(tool) {
  return tool === 'codex' ? 'Codex' : tool === 'agy' ? 'Antigravity CLI' : tool === 'agy-gateway' ? 'Antigravity Gateway' : 'Claude Code';
}
async function nativeApply(alias, tool, force) {
  const h = getHost(alias);
  if (!['codex', 'claude', 'agy', 'agy-gateway'].includes(tool)) throw httpError(400, 'unknownCli');
  const fp = await magpieFingerprint(await magpieStatus(true));
  const model = pickModel(tool, fp.models);
  const metadata = modelMetadata(fp);
  const contextWindow = Number(metadata[model]?.limit?.context) || 400000;
  const windows = Object.fromEntries(Object.entries(metadata).filter(([id]) => /claude/i.test(id)).map(([id, m]) => [id, m?.limit?.context]).filter(([, v]) => v));
  const request = {
    action: 'apply', tool, port: h.remotePort, model, force: !!force, requireCloudRestore: true,
    ...(tool === 'codex' ? await codexSyncFields(fp) : {}),
    extra: fp.models, metadata, contextWindow, windows, bypass: !!data.settings.claudeBypass,
  };
  const result = await nativeCallSafe(alias, request);
  h.native = { ...(h.native || {}), [tool]: result.native || { active: true, changed: false, canRestore: true, port: result.port, model: result.model, backup: result.backup } };
  if (h.magpieSync?.targets) delete h.magpieSync.targets[tool];
  if (tool === 'codex') {
    if (result.changed || result.catalogChanged) {
      h.codexCatalogPending = true;
      h.codexCatalogRefreshDeferred = false;
      h.codexCatalogEmpty = false;
      if (h.native.codex?.active) scheduleCodexDaemonRefresh(alias, 1500);
    }
  }
  saveData();
  log(alias, 'logNativeApplied', { tool: nativeToolLabel(tool) });
  return result;
}
async function nativeRestore(alias, tool, force) {
  if (!['codex', 'claude', 'agy', 'agy-gateway'].includes(tool)) throw httpError(400, 'unknownCli');
  const result = await nativeCallSafe(alias, { action: 'restore', tool, force: !!force });
  log(alias, 'logNativeRestored', { tool: nativeToolLabel(tool) });
  if (alias === LOCAL_TARGET) return result;
  const h = getHost(alias);
  h.native = { ...(h.native || {}), [tool]: { active: false, changed: false, canRestore: false } };
  if (h.magpieSync?.targets) delete h.magpieSync.targets[tool];
  if (tool === 'codex') h.codexCatalogPending = h.codexCatalogEmpty = h.codexCatalogRefreshDeferred = false;
  saveData();
  if (tool === 'codex') {
    // The daemon keeps serving the old catalog until it restarts, even though
    // the config no longer references it. Report a failure instead of claiming
    // a complete restore that still has a stale cached catalog.
    try { await restartCodexDaemon(alias, false, false); }
    catch (e) {
      if (!(e && e.msg && e.msg.key === 'daemonUnsupported')) {
        result.daemonError = errMsg(e);
        log(alias, 'logDaemonRestartFailed', { error: result.daemonError });
      } else {
        result.daemonUnsupported = true;
      }
    }
  }
  return result;
}
// Newer Codex versions keep a background app server that caches the model catalog.
async function restartCodexDaemon(alias, syncCatalog = true, force = true, automatic = false) {
  const h = getHost(alias);
  // A successful restart of an old on-disk catalog cannot fix failed sync.
  // Refresh the catalog first when the gateway is available; preserve it offline.
  if (syncCatalog && h.native?.codex?.mode !== 'direct') {
    const fp = await magpieFingerprint();
    if (fp.up) {
      try { await syncCodexCatalog(alias, fp); }
      catch (e) { if (e.code === 'config-changed') await refreshNativeStatus(alias); throw e; }
    }
  }
  let result;
  try {
    result = await nativeCall(alias, { action: 'daemon-restart', force: !!force, automatic: !!automatic });
    if (result?.deferred) return result;
    if (result?.restarted !== true || result?.verified !== true) throw httpError(502, 'helperBad');
  } catch (e) {
    if (['daemonUnsupported', 'daemonCatalogEmpty', 'daemonUnmanaged'].includes(e.msg?.key)) throw e;
    throw httpError(500, 'daemonFailed', { error: errMsg(e) });
  }
  h.codexCatalogPending = false;
  h.codexCatalogRefreshDeferred = false;
  h.codexCatalogEmpty = false;
  h.codexDaemon = { ...result, at: Date.now() };
  saveData();
  log(alias, 'logDaemonVerified');
  return result;
}

// ---------- Codex history compatibility repair ----------
// One operation checks the current transcript, then repairs all three error types.
const CODEX_REPAIR_DIR = path.join(APP_DIR, 'tools', 'codex-history-repair');
const LOCAL_TARGET = '@local';
const repairInspections = new Map();
function repairTarget(alias) {
  if (alias !== LOCAL_TARGET) return getHost(alias);
  if (process.platform !== 'win32') throw httpError(400, 'localRepairWindows');
  return { alias: LOCAL_TARGET, codexHome: path.resolve(process.env.CODEX_HOME || path.join(HOME, '.codex')) };
}
function repairHelpers(alias) {
  const names = alias === LOCAL_TARGET ? ['repair.py', 'codex_rpc.py', 'backups.py', 'local.py', 'windows_io.py', 'discovery.py'] : ['repair.py', 'codex_rpc.py', 'backups.py', 'discovery.py'];
  try {
    const files = Object.fromEntries(names.map(name => [name, fs.readFileSync(path.join(CODEX_REPAIR_DIR, name))]));
    return { files, hash: names.map(name => hashText(files[name])).join('') +
      hashText(alias === LOCAL_TARGET ? repairTarget(alias).codexHome : getHost(alias).codexHome || '') };
  } catch (error) { if (error.status) throw error; throw httpError(500, 'repairMissing'); }
}
async function localHistoryCall(request, helper = 'local.py') {
  const target = repairTarget(LOCAL_TARGET);
  const result = await run('python', ['-B', path.join(CODEX_REPAIR_DIR, helper), '--codex-home', target.codexHome], {
    input: JSON.stringify(request), timeout: request.apply || request.action === 'clear' ? 300000 : 120000,
    env: { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  if (result.code === -1 && /ENOENT/.test(result.err)) throw httpError(500, 'localPythonMissing');
  return result;
}
function helperJson(result) {
  const line = result.out.split(/\r?\n/).reverse().find(item => item.trim().startsWith('{'));
  let parsed;
  try { parsed = JSON.parse(line); } catch { throw httpError(502, 'raw', { text: tail(result.err, 800) || say('helperBad') }); }
  if (result.code !== 0 && parsed.ok !== false) throw httpError(502, 'raw', { text: tail(result.err, 800) || say('helperBad') });
  return parsed;
}
async function localHistoryStatus() {
  return helperJson(await localHistoryCall({ action: 'status' }));
}
function validSessionRef(value) {
  const s = String(value || '').trim();
  if (!s || s.length > 128 || s.startsWith('-') || /[\x00-\x1f\x7f]/.test(s)) throw httpError(400, 'repairBadSession');
  return s;
}
function codexRepairScript({ repair, rpc, backups, discovery, session, apply, verify, expectedHash, expectedConfig, expectedHome, homeScript = pythonCheck() }) {
  return `set -e
umask 077
${homeScript}
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT HUP INT TERM
echo '${b64(repair)}' | base64 -d > "$d/repair.py"
echo '${b64(rpc)}' | base64 -d > "$d/codex_rpc.py"
echo '${b64(backups)}' | base64 -d > "$d/backups.py"
echo '${b64(discovery || fs.readFileSync(path.join(CODEX_REPAIR_DIR, 'discovery.py')))}' | base64 -d > "$d/discovery.py"
echo '${b64(session)}' | base64 -d > "$d/session"
cd "$d"
python3 repair.py "$(cat "$d/session")" --codex-home "\${CODEX_HOME:-$HOME/.codex}" --combined${apply ? ' --apply' : ''}${verify ? ' --verify' : ''}${expectedHash ? ' --expected-sha256 ' + expectedHash : ''}${expectedConfig ? ' --expected-config-sha256 ' + expectedConfig : ''}${expectedHome ? ' --expected-home-sha256 ' + expectedHome : ''}
`;
}
function parseCodexRepairResult(r) {
  const output = [];
  for (const line of r.out.split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    try { output.push(JSON.parse(s)); } catch { /* partial line */ }
  }
  const report = output.filter(x => x && x.thread_id && x.source_sha256).at(-1) || null;
  const ok = r.code === 0 && !!report;
  const error = ok ? null : report?.error || explainSshError(r.err) || tail(r.err, 800) || say('helperBad');
  return { ok, error, output, report };
}
function validRepairSnapshot(report, local = false) {
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(report.thread_id) &&
    /^[0-9a-f]{64}$/.test(report.source_sha256) && /^[0-9a-f]{64}$/.test(report.candidate_sha256) &&
    /^[0-9a-f]{64}$/.test(report.configuration_sha256) &&
    (local || /^[0-9a-f]{64}$/.test(report.codex_home_sha256));
}
async function codexRepair(alias, body) {
  repairTarget(alias);
  const session = validSessionRef(body.session);
  const mode = body.mode || 'combined';
  if (mode !== 'combined' || [body.apply, body.verify].some(v => v !== undefined && typeof v !== 'boolean') || (body.verify && !body.apply)) {
    throw httpError(400, 'repairBadMode');
  }
  const apply = body.apply === true;
  const verify = body.verify === true;
  const helpers = repairHelpers(alias);
  const [repair, rpc, backups] = ['repair.py', 'codex_rpc.py', 'backups.py'].map(name => helpers.files[name]);
  const toolHash = helpers.hash;
  const executeRepair = (reference, applying = false, snapshot) => alias === LOCAL_TARGET ?
    localHistoryCall({ action: 'repair', session: reference, apply: applying, verify: applying && verify,
      expectedHash: snapshot?.sourceHash, expectedConfig: snapshot?.configHash }) :
    remoteScript(alias, codexRepairScript({ repair, rpc, backups, discovery: helpers.files['discovery.py'], homeScript: remoteCodexEnv(alias), session: reference, apply: applying,
      verify: applying && verify, expectedHash: snapshot?.sourceHash, expectedConfig: snapshot?.configHash, expectedHome: snapshot?.homeHash }), applying ? 300000 : 120000);
  let inspection;
  if (apply && body.inspectionId !== undefined) {
    inspection = repairInspections.get(body.inspectionId);
    if (!inspection || inspection.alias !== alias || inspection.session !== session || inspection.mode !== mode || inspection.toolHash !== toolHash || inspection.expires < Date.now()) {
      throw httpError(409, 'repairNeedCheck');
    }
    repairInspections.delete(body.inspectionId);
  }
  if (apply && !inspection) {
    const checked = parseCodexRepairResult(await executeRepair(session));
    if (!checked.ok) {
      log(alias, 'logRepairFailed', { error: checked.error });
      return checked;
    }
    const report = checked.report;
    if (!validRepairSnapshot(report, alias === LOCAL_TARGET)) {
      throw httpError(502, 'helperBad');
    }
    inspection = { threadId: report.thread_id, sourceHash: report.source_sha256, configHash: report.configuration_sha256, homeHash: report.codex_home_sha256 };
  }
  const r = await executeRepair(inspection?.threadId || session, apply, inspection);
  const result = parseCodexRepairResult(r);
  if (!result.ok) {
    log(alias, 'logRepairFailed', { error: result.error });
    return result;
  }
  const report = result.report;
  if (!validRepairSnapshot(report, alias === LOCAL_TARGET)) throw httpError(502, 'helperBad');
  if (!apply && report.source_sha256 !== report.candidate_sha256) {
    for (const [key, entry] of repairInspections) if (entry.expires < Date.now()) repairInspections.delete(key);
    if (repairInspections.size >= 100) repairInspections.delete(repairInspections.keys().next().value);
    result.inspectionId = crypto.randomBytes(18).toString('hex');
    repairInspections.set(result.inspectionId, { alias, session, mode, toolHash,
      threadId: report.thread_id, sourceHash: report.source_sha256, configHash: report.configuration_sha256, homeHash: report.codex_home_sha256, expires: Date.now() + 15 * 60000 });
  }
  log(alias, report.applied ? 'logRepairApplied' : 'logRepairChecked', { session: report.name || session });
  if (report.backup_retention?.deletedCount) log(alias, 'logBackupsCleaned', { count: report.backup_retention.deletedCount });
  return result;
}
async function codexSessions(alias) {
  repairTarget(alias);
  if (alias === LOCAL_TARGET) return helperJson(await localHistoryCall({ action: 'sessions' }));
  const helper = fs.readFileSync(path.join(CODEX_REPAIR_DIR, 'discovery.py'));
  const script = `set -e
${remoteCodexEnv(alias)}
f=$(mktemp)
trap 'rm -f "$f"' EXIT HUP INT TERM
printf '%s' '${b64(helper)}' | base64 -d > "$f"
python3 "$f" --codex-home "$CODEX_HOME"
`;
  const r = await remoteScript(alias, script, 30000);
  if (r.code !== 0) throw httpError(502, 'raw', { text: explainSshError(r.err) || tail(r.err) || say('noOutput') });
  const line = r.out.split(/\r?\n/).reverse().find(l => l.trim().startsWith('{'));
  let parsed; try { parsed = JSON.parse(line); } catch { throw httpError(502, 'raw', { text: tail(r.out) || say('noOutput') }); }
  return { sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [] };
}

// Backup cleanup is restricted to the repair tool's own snapshot directory.
const backupCleanupPreviews = new Map();
function historyBackupPolicy(_host) {
  return { keepPerSession: 1, autoClean: true };
}
function validBackupKeep(value) {
  if (value !== 1) throw httpError(400, 'backupBadPolicy');
  return value;
}
function saveHistoryBackupPolicy(alias, body) {
  const host = repairTarget(alias);
  const keepPerSession = validBackupKeep(body.keepPerSession);
  if (body.autoClean !== true) throw httpError(400, 'backupBadPolicy');
  host.historyBackupPolicy = { keepPerSession, autoClean: true };
  if (alias !== LOCAL_TARGET) saveData();
  return { policy: historyBackupPolicy(host) };
}
async function callHistoryBackups(alias, request) {
  repairTarget(alias);
  const helper = fs.readFileSync(path.join(CODEX_REPAIR_DIR, 'backups.py'));
  if (alias === LOCAL_TARGET) {
    const result = helperJson(await localHistoryCall(request, 'backups.py'));
    return { ...result, helperHash: repairHelpers(alias).hash };
  }
  const script = `set -e
umask 077
${remoteCodexEnv(alias)}
f=$(mktemp)
r=$(mktemp)
trap 'rm -f "$f" "$r"' EXIT HUP INT TERM
echo '${b64(helper)}' | base64 -d > "$f"
echo '${b64(JSON.stringify(request))}' | base64 -d > "$r"
python3 "$f" --codex-home "$CODEX_HOME" < "$r"
`;
  const result = await remoteScript(alias, script, request.action === 'clear' ? 300000 : 120000);
  const line = result.out.split(/\r?\n/).reverse().find(item => item.trim().startsWith('{'));
  let parsed;
  try { parsed = JSON.parse(line); } catch { throw httpError(502, 'raw', { text: explainSshError(result.err) || tail(result.err) || say('helperBad') }); }
  if (result.code !== 0 && parsed.ok) throw httpError(502, 'helperBad');
  return { ...parsed, helperHash: hashText(helper) + hashText(getHost(alias).codexHome || '') };
}
async function previewHistoryBackups(alias, keep) {
  const host = repairTarget(alias);
  const keepPerSession = validBackupKeep(keep === undefined ? historyBackupPolicy(host).keepPerSession : keep);
  const result = await callHistoryBackups(alias, { action: 'preview', keepPerSession });
  if (!result.ok) throw httpError(502, 'raw', { text: result.error || say('helperBad') });
  for (const [key, preview] of backupCleanupPreviews) if (preview.expires < Date.now()) backupCleanupPreviews.delete(key);
  if (backupCleanupPreviews.size >= 100) backupCleanupPreviews.delete(backupCleanupPreviews.keys().next().value);
  const previewId = crypto.randomBytes(18).toString('hex');
  backupCleanupPreviews.set(previewId, { alias, keepPerSession, helperHash: result.helperHash,
    homeHash: result.data.codexHomeHash,
    snapshot: result.data.snapshot, candidates: result.data.candidates,
    clearAllSnapshot: result.data.clearAll?.ready === true ? result.data.clearAll.snapshot : null,
    expires: Date.now() + 15 * 60000 });
  return { ...result.data, previewId, policy: historyBackupPolicy(host) };
}
async function cleanHistoryBackups(alias, body, clearAll = false) {
  repairTarget(alias);
  const preview = backupCleanupPreviews.get(body.previewId);
  if (!preview || preview.alias !== alias || preview.expires < Date.now() ||
      (clearAll && !/^[0-9a-f]{64}$/.test(preview.clearAllSnapshot || '')) ||
      preview.helperHash !== (alias === LOCAL_TARGET ? repairHelpers(alias).hash : hashText(fs.readFileSync(path.join(CODEX_REPAIR_DIR, 'backups.py'))) + hashText(getHost(alias).codexHome || ''))) {
    throw httpError(409, 'backupNeedPreview');
  }
  backupCleanupPreviews.delete(body.previewId);
  const request = clearAll ? { action: 'clear', snapshot: preview.clearAllSnapshot } : {
    action: 'prune', keepPerSession: preview.keepPerSession, snapshot: preview.snapshot, candidates: preview.candidates };
  if (preview.homeHash) request.expectedHome = preview.homeHash;
  const result = await callHistoryBackups(alias, request);
  if (result.ok) log(alias, clearAll ? 'logBackupsCleared' : 'logBackupsCleaned', { count: result.data.deletedCount });
  else log(alias, 'logBackupsCleanupFailed', { error: result.error });
  return result;
}

// ---------- add / remove servers ----------
function validPort(p) { p = Number(p); return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : null; }

async function addHost(body) {
  const alias = String(body.alias || '').trim();
  if (!ALIAS_RE.test(alias)) throw httpError(400, 'aliasInvalid');
  if (data.hosts.some(h => h.alias.toLowerCase() === alias.toLowerCase())) throw httpError(400, 'aliasExists');
  const remotePort = body.remotePort ? validPort(body.remotePort) : data.settings.localPort;
  if (!remotePort) throw httpError(400, 'remotePortInvalid');
  const auth = await prepareSshAuth(body.authMode || 'key', body.password);

  if (!sshEntry(alias)) {
    const hostname = String(body.hostname || '').trim();
    const user = String(body.user || '').trim();
    const port = body.port ? Number(body.port) : 22;
    if (!HOSTNAME_RE.test(hostname)) throw httpError(400, 'hostnameRequired');
    if (!USER_RE.test(user)) throw httpError(400, 'userInvalid');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw httpError(400, 'sshPortInvalid');
    const identityFile = String(body.identityFile || '').trim();
    if (identityFile && (identityFile.length > 1024 || /[\x00-\x1f\x7f"%]/.test(identityFile) ||
        (!path.isAbsolute(identityFile) && !/^~[/\\]/.test(identityFile)))) throw httpError(400, 'sshIdentityInvalid');
    appendSshHost({ alias, hostname, user, port, identityFile });
    log(alias, 'logSshConfigWritten');
  }

  const login = await testLogin(alias, auth);
  if (auth.mode === 'password' && login.ok) sshPasswords.set(alias, auth);
  data.hosts.push({ alias, remotePort, authMode: auth.mode, autoStart: !!body.autoStart, addedAt: Date.now() });
  saveData();
  const loginError = login.ok ? null : explainSshError(login.err) || M('connectFailed');
  if (login.ok) log(alias, 'logHostAddedOk');
  else log(alias, 'logHostAddedNoLogin', { error: loginError });
  if (login.ok && body.autoStart) startTunnel(alias);
  return { alias, login: login.ok, loginError };
}
async function setHostAuth(alias, body) {
  const host = getHost(alias);
  const auth = await prepareSshAuth(body.authMode, body.password);
  const login = await testLogin(alias, auth);
  if (!login.ok) throw httpError(400, 'sshAuthFailed', { error: explainSshError(login.err) || M('connectFailed') });
  if (auth.mode === 'password') sshPasswords.set(alias, auth);
  else sshPasswords.delete(alias);
  host.authMode = auth.mode;
  saveData();
  log(alias, 'logSshAuthUpdated');
  if (tstate(alias).wanted) restartTunnel(alias);
  else if (body.connect === true) startTunnel(alias);
  return { ok: true };
}
function removeHost(alias) {
  getHost(alias);
  stopTunnel(alias);
  tunnels.delete(alias);
  sshPasswords.delete(alias);
  data.hosts = data.hosts.filter(h => h.alias !== alias);
  saveData();
  log(alias, 'logHostRemoved');
}
function updateHost(alias, body) {
  const h = getHost(alias);
  const next = { ...h };
  if ('remotePort' in body) {
    const p = validPort(body.remotePort);
    if (!p) throw httpError(400, 'remotePortInvalid');
    next.remotePort = p;
  }
  if ('autoStart' in body) next.autoStart = !!body.autoStart;
  if ('codexHome' in body) next.codexHome = validCodexHome(body.codexHome);
  const changedPort = next.remotePort !== h.remotePort;
  const changedHome = next.codexHome !== h.codexHome;
  Object.assign(h, next);
  if (changedPort) { h.lastCheck = null; h.lastTest = null; }
  if (changedHome) { h.native = null; h.lastCheck = null; h.codexDaemon = null; h.codexCatalogPending = false; h.codexCatalogEmpty = false; }
  saveData();
  if (changedPort && tstate(alias).wanted) restartTunnel(alias);
}
function updateSettings(body) {
  const s = { ...data.settings };
  if ('localPort' in body) {
    const p = validPort(body.localPort);
    if (!p) throw httpError(400, 'localPortInvalid');
    if (p === PANEL_PORT) throw httpError(400, 'localPortConflict', { port: PANEL_PORT });
    s.localPort = p;
  }
  if ('magpieExe' in body) s.magpieExe = String(body.magpieExe).trim();
  if ('autoSyncMagpie' in body) s.autoSyncMagpie = !!body.autoSyncMagpie;
  if ('magpieSyncMode' in body) {
    const mode = String(body.magpieSyncMode || '').trim();
    if (!MAGPIE_SYNC_MODES.includes(mode)) throw httpError(400, 'settingInvalid', { name: 'magpieSyncMode' });
    s.magpieSyncMode = mode;
  }
  if ('magpiePollIntervalSeconds' in body) {
    const seconds = validMagpiePollInterval(body.magpiePollIntervalSeconds);
    if (seconds === null) throw httpError(400, 'settingInvalid', { name: 'magpiePollIntervalSeconds' });
    s.magpiePollIntervalSeconds = seconds;
  }
  if ('claudeBypass' in body) s.claudeBypass = !!body.claudeBypass;
  for (const k of ['testModel', 'codexModel', 'claudeModel', 'agyModel']) {
    if (k in body) {
      const v = String(body[k]).trim();
      if (v && !MODEL_RE.test(v)) throw httpError(400, 'settingInvalid', { name: k });
      s[k] = v;
    }
  }
  const changedPort = s.localPort !== data.settings.localPort;
  data.settings = s;
  if (!s.autoSyncMagpie) { clearTimeout(magpieSyncTimer); magpieSyncTimer = null; }
  saveData();
  if (typeof configureMagpieSync === 'function') configureMagpieSync();
  if (changedPort) {
    magpieStatusCache = null;
    magpieFingerprintCache = null;
    externalCache = null;
    for (const h of data.hosts) if (tstate(h.alias).wanted) restartTunnel(h.alias);
  }
}

// ---------- state ----------
function hostView(h, entries) {
  const st = tstate(h.alias);
  const e = entries ? entries.find(entry => entry.alias.toLowerCase() === h.alias.toLowerCase()) : sshEntry(h.alias);
  return {
    alias: h.alias, remotePort: h.remotePort, autoStart: !!h.autoStart, codexHome: h.codexHome || '',
    authMode: h.authMode || 'key', passwordReady: sshPasswords.has(h.alias),
    ssh: e ? { hostname: e.hostname, user: e.user, port: e.port } : null,
    native: h.native || null,
    nativeAt: h.nativeAt || null,
    nativeCheckError: h.nativeCheckError || null,
    magpieSync: h.magpieSync || null,
    nativeStale: Object.values(h.native || {}).some(n => n?.active && n.port && n.port !== h.remotePort),
    busy: operationLocks.has(h.alias),
    codexCatalogPending: !!h.codexCatalogPending,
    codexCatalogRefreshDeferred: !!h.codexCatalogRefreshDeferred,
    codexCatalogEmpty: !!h.codexCatalogEmpty,
    codexDaemon: h.codexDaemon || null,
    historyBackupPolicy: historyBackupPolicy(h),
    tunnel: { wanted: st.wanted, status: st.status, since: st.since, lastError: st.lastError, restarts: st.restarts, pid: st.proc ? st.proc.pid : null },
    lastCheck: h.lastCheck || null,
    lastTest: h.lastTest || null,
  };
}

// ---------- HTTP ----------
const routes = [];
function route(method, pattern, handler) { routes.push({ method, re: new RegExp('^' + pattern + '$'), handler }); }

const CLOUD_DIRECT_TOOLS = ['codex', 'claude', 'agy', 'agy-gateway'];
const countValue = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
function directErrorText(value, key) {
  const message = typeof value === 'string' && value.trim() ? value : say('helperBad');
  return (key ? message.split(key).join('[redacted]') : message).slice(0, 800);
}
function cloudNativeView(value, key) {
  if (!value || typeof value.active !== 'boolean') return null;
  return Object.fromEntries(['active', 'canRestore', 'conflict', 'configurationMismatch', 'changed', 'cloud',
    'provider', 'baseUrl', 'auth', 'mode', 'port', 'model', 'count'].filter(name => value[name] === null ||
      ['boolean', 'string', 'number'].includes(typeof value[name])).map(name => [name,
      typeof value[name] === 'string' && key ? value[name].split(key).join('[redacted]') : value[name]]));
}
async function cloudDirect(operation, body) {
  const { aliases, tools, auth = 'bearer' } = body || {};
  const aliasKeys = Array.isArray(aliases) ? aliases.map(alias => typeof alias === 'string' ? alias.toLowerCase() : alias) : [];
  if (!Array.isArray(aliases) || !aliases.length || aliases.length > data.hosts.length ||
      !aliases.every(alias => typeof alias === 'string' && ALIAS_RE.test(alias)) || new Set(aliasKeys).size !== aliases.length ||
      !Array.isArray(tools) || !tools.length || new Set(tools).size !== tools.length || !tools.every(tool => CLOUD_DIRECT_TOOLS.includes(tool))) {
    throw httpError(400, 'cloudDirectInvalid');
  }
  const hosts = aliases.map(getHost);
  const request = { action: 'cloud-direct', operation, tools };
  if (operation === 'apply') {
    const baseUrl = validCloudBase(typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '');
    const suppliedKey = typeof body.apiKey === 'string' ? body.apiKey : '';
    if (!baseUrl || (suppliedKey && !/^[!-~]{1,4096}$/.test(suppliedKey)) ||
        !['bearer', 'apiKey'].includes(auth)) throw httpError(400, 'cloudDirectInvalid');
    const saved = suppliedKey ? null : await loadCloudDirectSettings();
    const apiKey = suppliedKey || saved?.apiKey || '';
    if (!apiKey || !/^[!-~]{1,4096}$/.test(apiKey)) throw httpError(400, 'cloudDirectKeyRequired');
    await saveCloudDirectSettings({ baseUrl, apiKey, auth });
    Object.assign(request, { baseUrl, apiKey, auth });
  }
  const results = new Array(hosts.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(3, hosts.length) }, async () => {
    while (next < hosts.length) {
      const index = next++;
      const host = hosts[index];
      const alias = host.alias;
      const result = results[index] = { alias, success: false };
      if (operationLocks.has(alias)) { result.error = say('opBusy'); continue; }
      operationLocks.add(alias);
      try {
        const reply = await nativeCall(alias, request);
        if (reply?.operation !== operation || typeof reply.success !== 'boolean' || !Array.isArray(reply.results) ||
            !reply.results.length || reply.results.length > tools.length || new Set(reply.results.map(item => item?.tool)).size !== reply.results.length ||
            !reply.results.every(item => tools.includes(item?.tool) && typeof item.ok === 'boolean')) throw httpError(502, 'helperBad');
        result.modelCount = countValue(reply.modelCount);
        result.results = reply.results.map(item => {
          const entry = { tool: item.tool, ok: item.ok };
          if (item.skipped === true) entry.skipped = true;
          if (item.rolledBack === true) entry.rolledBack = true;
          if (item.rollbackError) entry.rollbackError = directErrorText(item.rollbackError, request.apiKey);
          if (item.error) entry.error = directErrorText(item.error, request.apiKey);
          if (item.ok && !item.skipped && !item.rolledBack && !item.rollbackError) {
            const value = item.data || {};
            const native = cloudNativeView(value.native, request.apiKey);
            entry.data = { count: countValue(value.count), cacheCount: countValue(value.cacheCount),
              t3CacheCount: countValue(value.t3CacheCount),
              changed: operation === 'restore' || !!(value.changed || value.catalogChanged) };
            if (native) {
              host.native = { ...host.native, [entry.tool]: native };
              host.nativeAt = { ...host.nativeAt, [entry.tool]: Date.now() };
            } else if (operation === 'restore' && value.restored) {
              host.native = { ...host.native, [entry.tool]: { active: false } };
              host.nativeAt = { ...host.nativeAt, [entry.tool]: Date.now() };
            }
            if (host.magpieSync?.targets) {
              delete host.magpieSync.targets[entry.tool === 'agy-gateway' ? 'agyGateway' : entry.tool];
              if (value.t3Bridge?.changed) delete host.magpieSync.targets.t3;
            }
          }
          return entry;
        });
        result.success = reply.success && result.results.length === tools.length &&
          result.results.every(item => item.ok && !item.rolledBack && !item.rollbackError);
        const codex = result.results.find(item => item.tool === 'codex' && item.data);
        if (codex && (codex.data.changed || host.codexCatalogPending)) {
          host.codexCatalogPending = true;
          host.codexCatalogRefreshDeferred = false;
          host.codexCatalogEmpty = false;
          host.codexDaemon = null;
          result.daemon = await refreshCloudCodex(alias);
        }
        if (operation === 'apply' && reply.results.some(item => item.ok && !item.skipped && !item.rolledBack &&
            !item.rollbackError && item.data?.t3Bridge?.cloud) && Array.isArray(reply.modelIds) &&
            reply.modelIds.length === result.modelCount && reply.modelIds.every(id => typeof id === 'string' && MODEL_RE.test(id))) {
          try {
            const t3 = await syncT3AntigravityCatalog(alias, { models: reply.modelIds, catalogHash: reply.catalogHash }, { cloudDirect: true });
            result.t3 = { status: t3.skipped ? 'skipped' : 'done' };
          } catch (error) {
            result.t3 = { status: 'failed', error: directErrorText(I18N.render(CONSOLE_LANG, errMsg(error)), request.apiKey) };
          }
        }
        saveData();
        log(alias, 'logCloudDirect', { operation, status: result.success ? 'OK' : 'FAILED' });
      } catch (error) {
        result.error = directErrorText(I18N.render(CONSOLE_LANG, errMsg(error)), request.apiKey);
        log(alias, 'logCloudDirect', { operation, status: 'FAILED' });
      } finally { operationLocks.delete(alias); }
    }
  }));
  return { operation, success: results.every(result => result.success), results };
}

route('GET', '/api/state', async (_m, _b, url) => {
  const probe = url?.searchParams.get('probe') === '1';
  const magpie = await magpieStatus(probe);
  const fp = await magpieFingerprint(magpie);
  const ssh = stateSshConfig();
  const available = ssh.entries.filter(e => !data.hosts.some(h => h.alias.toLowerCase() === e.alias.toLowerCase()));
  return {
    magpie: { ...magpie, codexLevels: undefined, codexCapabilities: undefined, liveModels: undefined },
    settings: data.settings,
    magpieExeFound: findMagpieExe(),
    hosts: data.hosts.map(h => hostView(h, ssh.entries)),
    external: await findExternalTunnels(),
    sshConfigHosts: available.map(e => e.alias),
    sshConfigEntries: available.map(({ alias, hostname, user, port }) => ({ alias, hostname, user, port })),
    sshScan: { fileCount: ssh.fileCount, hostCount: ssh.entries.length, warnings: ssh.warnings },
    sync: {
      auto: data.settings.autoSyncMagpie !== false,
      changed: !!data.settings.lastMagpieHash && fp.hash !== data.settings.lastMagpieHash,
      syncing: magpieSyncing,
      lastAt: data.settings.lastMagpieSyncAt || 0,
      modelCount: fp.modelCount,
      mode: data.settings.magpieSyncMode,
      pollIntervalSeconds: magpiePollIntervalSeconds(),
      quietHours: { start: '23:00', end: '09:00', paused: isMagpieQuietHours() },
    },
    restartRequired: serverChangedOnDisk(),
  };
});
route('POST', '/api/sync/all', async () => syncAllMagpie('manual', null, true));
route('GET', '/api/cloud-direct/settings', async () => {
  return cloudDirectSettingsMetadata();
});
route('PUT', '/api/cloud-direct/settings', async (_m, b) => saveCloudDirectSettings(b));
route('DELETE', '/api/cloud-direct/settings', async () => clearCloudDirectSettings());
route('POST', '/api/cloud-direct/(apply|restore)', async (m, b) => cloudDirect(m[1], b));
route('POST', '/api/hosts/([^/]+)/sync-target', async (m, b) => syncAllMagpie('manual', { alias: m[1], target: String(b.target || '') }, true));
route('POST', '/api/logs/clear', async () => clearLogs());
route('POST', '/api/ssh/rescan', async () => {
  const ssh = stateSshConfig(true);
  return { hostCount: ssh.entries.length, fileCount: ssh.fileCount, warnings: ssh.warnings };
});
route('GET', '/api/logs', async () => logs.slice(-200));
route('POST', '/api/magpie/start', async () => { await startMagpie(); return {}; });
route('POST', '/api/settings', async (m, b) => { updateSettings(b); return {}; });
route('POST', '/api/hosts', async (m, b) => addHost(b));
route('DELETE', '/api/hosts/([^/]+)', async m => { removeHost(m[1]); return {}; });
route('POST', '/api/hosts/([^/]+)/update', async (m, b) => { updateHost(m[1], b); return {}; });
route('POST', '/api/hosts/([^/]+)/auth', async (m, b) => setHostAuth(m[1], b));
route('POST', '/api/hosts/([^/]+)/start', async m => { startTunnel(getHost(m[1]).alias); return {}; });
route('POST', '/api/hosts/([^/]+)/stop', async m => { stopTunnel(getHost(m[1]).alias); return {}; });
route('POST', '/api/hosts/([^/]+)/restart', async m => { restartTunnel(getHost(m[1]).alias); return {}; });
route('POST', '/api/hosts/([^/]+)/check', async m => checkHost(m[1]));
route('POST', '/api/hosts/([^/]+)/key', async (m, b) => {
  const host = getHost(m[1]);
  if (typeof b.password !== 'string' || !b.password || b.password.length > 4096 || b.password.includes('\0')) throw httpError(400, 'passwordRequired');
  await setupKeyLogin(m[1], b.password);
  const t = await testLogin(m[1], { mode: 'key' });
  if (!t.ok) throw httpError(500, 'keyStillFails', { error: explainSshError(t.err) || M('connectFailed') });
  host.authMode = 'key';
  sshPasswords.delete(m[1]);
  saveData();
  if (tstate(m[1]).wanted) restartTunnel(m[1]);
  return {};
});
route('POST', '/api/hosts/([^/]+)/sync', async m => syncOpencode(m[1]));
route('GET', '/api/local/native/(codex|claude)', async m => nativeCall(LOCAL_TARGET, { action: 'cli-status', tool: m[1] }));
route('POST', '/api/local/native/restore', async (_m, b) => {
  if (!['codex', 'claude'].includes(b.tool)) throw httpError(400, 'unknownCli');
  return nativeRestore(LOCAL_TARGET, b.tool, b.force === true);
});
route('POST', '/api/hosts/([^/]+)/native/(apply|restore)', async (m, b) => {
  getHost(m[1]);
  const tool = String(b.tool || '');
  return m[2] === 'apply' ? nativeApply(m[1], tool, b.force) : nativeRestore(m[1], tool, b.force);
});
route('POST', '/api/hosts/([^/]+)/codex-daemon', async (m, b) => restartCodexDaemon(m[1], true, b.force !== false));
route('POST', '/api/hosts/([^/]+)/codex-repair', async (m, b) => codexRepair(m[1], b));
route('GET', '/api/hosts/([^/]+)/codex-sessions', async m => codexSessions(m[1]));
route('GET', '/api/hosts/([^/]+)/codex-backups', async m => previewHistoryBackups(m[1]));
route('POST', '/api/hosts/([^/]+)/codex-backups/preview', async (m, b) => previewHistoryBackups(m[1], b.keepPerSession));
route('POST', '/api/hosts/([^/]+)/codex-backups/cleanup', async (m, b) => cleanHistoryBackups(m[1], b));
route('POST', '/api/hosts/([^/]+)/codex-backups/clear', async (m, b) => cleanHistoryBackups(m[1], b, true));
route('POST', '/api/hosts/([^/]+)/codex-backups/policy', async (m, b) => saveHistoryBackupPolicy(m[1], b));
route('GET', '/api/local/codex-status', async () => localHistoryStatus());
route('GET', '/api/local/codex-sessions', async () => codexSessions(LOCAL_TARGET));
route('POST', '/api/local/codex-repair', async (_m, b) => codexRepair(LOCAL_TARGET, b));
route('POST', '/api/local/codex-backups/preview', async (_m, b) => previewHistoryBackups(LOCAL_TARGET, b.keepPerSession));
route('POST', '/api/local/codex-backups/cleanup', async (_m, b) => cleanHistoryBackups(LOCAL_TARGET, b));
route('POST', '/api/local/codex-backups/clear', async (_m, b) => cleanHistoryBackups(LOCAL_TARGET, b, true));
route('POST', '/api/hosts/([^/]+)/test', async (m, b) => testInference(m[1], b.model));
route('POST', '/api/all/(start|stop)', async m => {
  for (const h of data.hosts) (m[1] === 'start' ? startTunnel : stopTunnel)(h.alias);
  return {};
});
route('POST', '/api/external/(\\d+)/kill', async m => { await killExternal(Number(m[1])); return {}; });
route('POST', '/api/shutdown', async () => { setTimeout(shutdown, 200); return { ok: true }; });
const operationLocks = new Set();

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '', tooLarge = false;
    req.on('data', d => {
      if (tooLarge) return;
      s += d;
      if (s.length > 1e6) {
        tooLarge = true;
        // Keep consuming the remaining bytes so the client can read the 413
        // response instead of seeing a connection reset.
        s = '';
        reject(httpError(413, 'bodyTooLarge'));
      }
    });
    req.on('error', reject);
    req.on('end', () => {
      try {
        const b = s ? JSON.parse(s) : {};
        if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error();
        resolve(b);
      } catch { reject(httpError(400, 'bodyNotJson')); }
    });
  });
}
function send(res, status, obj, type = 'application/json; charset=utf-8') {
  const body = typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const lang = req.headers['x-panel-lang'] === 'en' ? 'en' : req.headers['x-panel-lang'] === 'zh' ? 'zh' : CONSOLE_LANG;
  const fail = (status, key) => send(res, status, { error: I18N.format(lang, key), code: key });
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    const host = (req.headers.host || '').split(':')[0];
    if (host !== '127.0.0.1' && host !== 'localhost') return fail(403, 'forbidden');
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}`) return fail(403, 'crossSite');

    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = cachedAppFile('index.html').buffer.toString('utf8').replace('__TOKEN__', TOKEN);
      return send(res, 200, html, 'text/html; charset=utf-8');
    }
    if (url.pathname === '/i18n.js') return send(res, 200, cachedAppFile('i18n.js').buffer, 'text/javascript; charset=utf-8');
    if (!url.pathname.startsWith('/api/')) return fail(404, 'notFound');
    if (req.headers['x-panel-token'] !== TOKEN) return fail(401, 'sessionExpired');

    const r = routes.find(x => x.method === req.method && x.re.test(url.pathname));
    if (!r) return fail(404, 'notFound');
    let m;
    try { m = url.pathname.match(r.re).map((v, i) => (i ? decodeURIComponent(v) : v)); }
    catch { return fail(400, 'aliasInvalid'); }
    const body = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : {};
    const lock = req.method === 'POST' && url.pathname === '/api/hosts' ? 'add-host' :
      req.method === 'DELETE' && /^\/api\/hosts\/[^/]+$/.test(url.pathname) ? m[1] :
      req.method === 'POST' && /\/(update|sync|auth|key|test|check|codex-daemon|codex-repair|native\/(?:apply|restore)|codex-backups\/(?:preview|cleanup|clear|policy))$/.test(url.pathname) ? url.pathname.startsWith('/api/local/') ? LOCAL_TARGET : m[1] : null;
    if (lock && operationLocks.has(lock)) throw httpError(409, 'opBusy');
    if (lock) operationLocks.add(lock);
    try { send(res, 200, (await r.handler(m, body, url)) || {}); }
    finally { if (lock) operationLocks.delete(lock); }
  } catch (e) {
    send(res, e.status || 500, { error: I18N.render(lang, errMsg(e)), code: e.msg?.key || null });
  }
});

let closing = false;
let magpiePollTimeout = null;
function shutdown() {
  if (closing) return;
  closing = true;
  stopMagpieWatchers();
  clearTimeout(magpiePollTimeout);
  clearTimeout(magpieSyncTimer);
  for (const timer of codexRefreshTimers.values()) clearTimeout(timer);
  codexRefreshTimers.clear();
  magpiePollTimeout = magpieSyncTimer = null;
  server.close();
  const stopped = [...tunnels.keys()].map(stopTunnel);
  sshPasswords.clear();
  const deadline = setTimeout(() => process.exit(0), 3500);
  Promise.all(stopped)
    .then(() => { clearTimeout(deadline); process.exit(0); });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);

function openBrowser() {
  if (process.argv.includes('--no-open')) return;
  // Use the Windows URL handler with normal window visibility even when the
  // shortcut starts the Node console hidden.
  const [cmd, args] = process.platform === 'win32'
    ? ['rundll32.exe', ['url.dll,FileProtocolHandler', PANEL_URL]]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [PANEL_URL]];
  const child = spawn(cmd, args, { stdio: 'ignore' });
  const failed = error => console.error(say('consoleBrowserFailed', { error, url: PANEL_URL }));
  child.once('error', e => failed(e.message));
  child.once('exit', code => { if (code) failed(`${cmd} (${code})`); });
}
async function readPanelToken() {
  const response = await fetch(PANEL_URL, { redirect: 'error', signal: AbortSignal.timeout(3000) });
  const html = await response.text();
  const token = html.match(/const TOKEN = '([a-f0-9]+)'/)?.[1];
  if (!response.ok || !token) throw new Error(say('consolePortInUse', { port: PANEL_PORT }));
  return token;
}
async function panelCommand(action) {
  try {
    const token = await readPanelToken();
    const res = await fetch(PANEL_URL + (action === 'stop' ? '/api/shutdown' : '/api/state'), {
      method: action === 'stop' ? 'POST' : 'GET', headers: { 'X-Panel-Token': token }, signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    if (action === 'stop') {
      // The shutdown API replies before cleaning up; wait until the port closes so an immediate restart works.
      for (let i = 0; i < 40; i++) {
        await new Promise(resolve => setTimeout(resolve, 100));
        try { await fetch(PANEL_URL, { signal: AbortSignal.timeout(500) }); } catch { break; }
        if (i === 39) throw new Error('shutdown did not finish');
      }
    }
    console.log(action === 'stop' ? 'Panel stopped. Its tunnels are closed.' : JSON.stringify(await res.json(), null, 2));
  } catch (e) { console.error('Panel not reachable: ' + e.message); process.exitCode = 1; }
}
server.on('error', e => {
  if (e.code !== 'EADDRINUSE') throw e;
  // Let the launcher finish handing the URL to the browser before Node exits.
  readPanelToken().then(() => {
    console.log(say('consoleAlreadyRunning', { url: PANEL_URL }));
    openBrowser();
  }, () => {
    console.error(say('consolePortInUse', { port: PANEL_PORT }));
    process.exitCode = 1;
  });
});
function startPanel() {
  server.listen(PANEL_PORT, '127.0.0.1', () => {
    console.log(say('consoleStarted', { url: PANEL_URL }));
    console.log(say('consoleHint'));
    log('', 'logPanelStarted');
    for (const h of data.hosts) if (h.autoStart) startTunnel(h.alias);
    for (const h of data.hosts) if (h.codexCatalogPending) scheduleCodexDaemonRefresh(h.alias, 3000);
    configureMagpieSync();
    openBrowser();
  });
}
if (require.main === module) {
  if (Number(process.versions.node.split('.')[0]) < 18) {
    console.error(say('consoleNodeOld', { version: process.version }));
    process.exit(1);
  }
  if (process.argv.includes('--stop')) panelCommand('stop');
  else if (process.argv.includes('--status')) panelCommand('status');
  else startPanel();
}
module.exports = { parseSshConfig, scanSshConfig, setHostAuth, validPort, forwardSpec, portCleanupScript, cleanupRemotePort, updateSettings, updateHost, getHost, startTunnel, stopTunnel, restartTunnel, hostView, tstate, data: () => data, server, startPanel, PANEL_PORT, ALIAS_RE, HOSTNAME_RE, ensureAskpass, keyInstallScript, nativeCall, nativeStatus, nativeApply, nativeRestore, pickModel, appendCapped, sanitizeOpencodeProvider, sanitizeModelMetadata, normalizedMagpieCatalog, magpieFingerprint, syncT3AntigravityCatalog, I18N, validSessionRef, codexRepair, codexRepairScript, parseCodexRepairResult, historyBackupPolicy, saveHistoryBackupPolicy, previewHistoryBackups, cleanHistoryBackups, LOCAL_TARGET, terminateChild, startMagpie, syncOpencode, remoteCodexEnv, eventRecord, pollMagpieConfig, syncAllMagpie, restartCodexDaemon, isMagpieQuietHours, magpiePollDelay };
