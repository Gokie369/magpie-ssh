'use strict';

const fs = require('node:fs');
const path = require('node:path');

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

// Keep a small in-memory activity log. Only allowlisted, non-sensitive fields
// survive a restart. Apply the same filter on input from old or truncated files.
function createPanelEvents({ directory, consoleFile, aliasPattern, messages, isCloudCode }) {
  const logs = [];
  const eventFile = path.join(directory, 'events.jsonl');
  const paramKeys = Object.fromEntries(Object.entries(messages).map(([key, message]) => [
    key, [...message.matchAll(/\{(\w+)\}/g)].map(match => match[1]),
  ]));
  function diagnostics({ requestId, errorCode } = {}) {
    const result = {};
    if (typeof requestId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId)) {
      result.requestId = requestId;
    }
    if (typeof errorCode === 'string' && (errorCode === 'internalError' || Object.hasOwn(messages, errorCode) || isCloudCode(errorCode))) {
      result.errorCode = errorCode;
    }
    return result;
  }

  function eventRecord(entry) {
    if (!entry || !Number.isFinite(entry.t) || typeof entry.alias !== 'string' ||
        (!aliasPattern.test(entry.alias) && !['', '@local'].includes(entry.alias)) ||
        typeof entry.msg?.key !== 'string' || !Object.hasOwn(messages, entry.msg.key) || entry.msg.key === 'raw') return null;
    const params = Object.fromEntries(paramKeys[entry.msg.key].map(key => [key, '—']));
    for (const [key, value] of Object.entries(entry.msg.params || {})) {
      if (['port', 'n', 'count', 'ok', 'total', 'delay', 'added', 'removed'].includes(key) && Number.isFinite(value)) params[key] = value;
      if (key === 'tool' && ['Codex', 'Claude Code', 'Antigravity CLI', 'Antigravity Gateway'].includes(value)) params[key] = value;
      if (entry.msg.key === 'logCloudDirect') {
        if (key === 'operation' && ['apply', 'restore', 'probe'].includes(value)) params.operation = value;
        if (key === 'status' && ['OK', 'FAILED', 'PARTIAL'].includes(value)) params.status = value;
      }
      if (entry.msg.key === 'logApiFailure' && key === 'status' && Number.isInteger(value) && value >= 400 && value <= 599) {
        params.status = value;
      }
    }
    return { t: entry.t, alias: entry.alias, msg: { key: entry.msg.key, params }, ...diagnostics(entry) };
  }

  try {
    if (fs.statSync(eventFile).size <= MAX_LOG_BYTES) {
      for (const line of fs.readFileSync(eventFile, 'utf8').split('\n').slice(-401)) {
        try { const entry = eventRecord(JSON.parse(line)); if (entry) logs.push(entry); } catch { /* truncated or old record */ }
      }
      if (logs.length > 400) logs.shift();
    }
  } catch { /* no event history yet */ }

  function log(alias, key, params, metadata) {
    const msg = typeof key === 'object' ? key : { key, params };
    const record = { t: Date.now(), alias: alias || '', msg, ...diagnostics(metadata) };
    logs.push(record);
    if (logs.length > 400) logs.shift();
    try {
      const entry = eventRecord(record);
      if (entry) {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        appendCapped(eventFile, JSON.stringify(entry) + '\n');
      }
    } catch { /* diagnostics must never break an operation */ }
  }

  function clearLogs() {
    logs.length = 0;
    for (const file of [eventFile, consoleFile]) {
      if (!file) continue;
      try { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, ''); }
      catch { /* the in-memory log is still cleared */ }
    }
    return { cleared: true };
  }
  return Object.freeze({ log, clearLogs, eventRecord, recentEvents: () => logs.slice(-200) });
}

module.exports = { appendCapped, createPanelEvents };
