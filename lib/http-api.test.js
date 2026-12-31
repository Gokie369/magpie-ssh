'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { ApiRouter, apiFailure, apiSuccess, readJsonBody } = require('./http-api.js');

test('API response envelopes have one stable success and error shape', () => {
  assert.deepEqual(apiSuccess({ value: 3 }), { ok: true, data: { value: 3 } });
  assert.deepEqual(apiSuccess(undefined), { ok: true, data: {} });
  assert.deepEqual(apiFailure('badInput', 'Invalid input', 'request-1'), {
    ok: false, error: { code: 'badInput', message: 'Invalid input', requestId: 'request-1' },
  });
});

test('router validates registrations, decodes params and distinguishes methods', async () => {
  const router = new ApiRouter();
  router.add('post', '/hosts/([^/]+)', match => ({ alias: match[1] }));
  assert.throws(() => router.add('POST', '/hosts/([^/]+)', () => {}), /Duplicate API route/);
  assert.throws(() => router.add('TRACE', '/hosts', () => {}), /Unsupported API method/);
  const makeError = (status, code) => Object.assign(new Error(code), { status, code });
  const resolved = router.resolve('POST', '/hosts/remote%20box', makeError);
  assert.equal((await router.invoke(resolved, {}, new URL('http://panel.test'), new Set(), makeError)).alias, 'remote box');
  assert.throws(() => router.resolve('GET', '/hosts/remote', makeError), error =>
    error.status === 405 && error.code === 'methodNotAllowed' && error.allow.join(',') === 'POST');
  assert.throws(() => router.resolve('GET', '/missing', makeError), error => error.status === 404 && error.code === 'notFound');
  assert.throws(() => router.resolve('POST', '/hosts/%E0%A4%A', makeError), error => error.status === 400 && error.code === 'aliasInvalid');
});

test('versioned API paths are canonical and legacy paths remain compatible', async () => {
  const router = new ApiRouter();
  const makeError = (status, code) => Object.assign(new Error(code), { status, code });
  router.add('GET', '/api/state', () => ({ ready: true }));
  const canonical = router.resolve('GET', '/api/v1/state', makeError);
  const legacy = router.resolve('GET', '/api/state', makeError);
  assert.equal((await router.invoke(canonical, {}, new URL('http://panel.test'), new Set(), makeError)).ready, true);
  assert.equal((await router.invoke(legacy, {}, new URL('http://panel.test'), new Set(), makeError)).ready, true);
  assert.throws(() => router.resolve('GET', '/api/v10/state', makeError), error => error.status === 404);
});

test('route-declared locks reject overlap and release after success or failure', async () => {
  const router = new ApiRouter();
  const makeError = (status, code) => Object.assign(new Error(code), { status, code });
  const locks = new Set();
  let release;
  let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  router.add('POST', '/hosts/([^/]+)/apply', async match => {
    entered();
    await blocked;
    return match[1];
  }, { lockKey: match => match[1] });
  const resolved = router.resolve('POST', '/hosts/a/apply', makeError);
  const pending = router.invoke(resolved, {}, new URL('http://panel.test'), locks, makeError);
  await waiting;
  assert.equal(locks.has('a'), true);
  await assert.rejects(router.invoke(resolved, {}, new URL('http://panel.test'), locks, makeError),
    error => error.status === 409 && error.code === 'opBusy');
  release();
  assert.equal(await pending, 'a');
  assert.equal(locks.has('a'), false);

  router.add('POST', '/hosts/([^/]+)/fail', () => { throw new Error('handler failure'); }, { lockKey: match => match[1] });
  const failing = router.resolve('POST', '/hosts/a/fail', makeError);
  await assert.rejects(router.invoke(failing, {}, new URL('http://panel.test'), locks, makeError), /handler failure/);
  assert.equal(locks.has('a'), false);
});

test('JSON request bodies enforce a byte limit and reject non-object payloads', async () => {
  const makeError = (status, code) => Object.assign(new Error(code), { status, code });
  const parse = (bytes, maxBytes) => {
    const request = new PassThrough();
    const pending = readJsonBody(request, maxBytes, makeError);
    request.end(bytes);
    return pending;
  };
  assert.deepEqual(await parse(Buffer.from('{"ok":true}'), 11), { ok: true });
  await assert.rejects(parse(Buffer.from('"你"'), 4), error => error.status === 413 && error.code === 'bodyTooLarge');
  await assert.rejects(parse(Buffer.from('[]'), 10), error => error.status === 400 && error.code === 'bodyNotJson');
  await assert.rejects(parse(Buffer.from('{broken'), 10), error => error.status === 400 && error.code === 'bodyNotJson');
});
