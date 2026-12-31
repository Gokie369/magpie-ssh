'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { createPanelEvents } = require('./panel-events.js');
const { isCloudDiagnosticCode } = require('./cloud-direct-service.js');
const { MESSAGES } = require('../i18n.js');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-events-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const open = () => createPanelEvents({ directory, aliasPattern: /^[a-z0-9-]+$/, messages: MESSAGES.en,
    isCloudCode: isCloudDiagnosticCode });
  return { open, file: path.join(directory, 'events.jsonl') };
}

test('cloud and authenticated API diagnostics retain only trusted IDs, codes and outcomes after reload', t => {
  const { open, file } = fixture(t);
  const { log } = open();
  const requestId = randomUUID();
  log('alpha', 'logCloudDirect', { operation: 'probe', status: 'FAILED', apiKey: 'private-value' },
    { requestId, errorCode: 'gateway-auth' });
  log('beta', 'logCloudDirect', { operation: 'probe', status: 'OK' }, { requestId });
  log('', 'logApiFailure', { status: 400 }, { requestId: randomUUID(), errorCode: 'cloudDirectInvalid' });
  log('alpha', 'logCloudDirect', { operation: 'private-value', status: 'private-value' },
    { requestId: 'private-value', errorCode: 'private-value' });
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private-value/);
  fs.appendFileSync(file, '{"truncated":');
  const reloaded = open();
  const rows = reloaded.recentEvents();
  assert.equal(rows.length, 4);
  assert.equal(rows[0].requestId, requestId);
  assert.equal(rows[0].errorCode, 'gateway-auth');
  assert.deepEqual(rows[0].msg.params, { operation: 'probe', status: 'FAILED' });
  assert.equal(rows[1].requestId, requestId);
  assert.deepEqual(rows[1].msg.params, { operation: 'probe', status: 'OK' });
  assert.equal(rows[2].errorCode, 'cloudDirectInvalid');
  assert.equal(rows[2].msg.params.status, 400);
  assert.equal(rows[3].requestId, undefined);
  assert.equal(rows[3].errorCode, undefined);
  reloaded.clearLogs();
  assert.deepEqual(reloaded.recentEvents(), []);
  assert.deepEqual(open().recentEvents(), []);
});

test('activity log returns only the most recent 200 events across reloads', t => {
  const { open, file } = fixture(t);
  const entries = Array.from({ length: 500 }, (_, t) => JSON.stringify({ t, alias: 'test',
    msg: { key: 'logCloudDirect', params: { operation: 'restore', status: 'OK' } } }));
  fs.writeFileSync(file, entries.join('\n') + '\n');
  const panel = open();
  assert.equal(panel.recentEvents().length, 200);
  assert.equal(panel.recentEvents()[0].t, 300);
  panel.log('test', 'logCloudDirect', { operation: 'apply', status: 'PARTIAL' },
    { requestId: randomUUID(), errorCode: 'daemon-failed' });
  assert.equal(open().recentEvents().at(-1).errorCode, 'daemon-failed');
});
