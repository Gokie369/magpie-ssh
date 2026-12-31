'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { entriesFromSshDirectives, matchesSshPattern, parseSshDirectives, tokenizeSshValues } = require('./ssh-config.js');

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

test('SSH value parsing handles quoted paths, comments and equals syntax', () => {
  assert.deepEqual(tokenizeSshValues('IdentityFile "C:/Users/Name With Space/key" # comment'),
    ['IdentityFile', 'C:/Users/Name With Space/key']);
  assert.deepEqual(parseSshDirectives('\uFEFFHost one\nHostName = server.example # note\nUser tester'), [
    { key: 'host', values: ['one'] }, { key: 'hostname', values: ['server.example'] }, { key: 'user', values: ['tester'] },
  ]);
});

test('SSH aliases honor global defaults, wildcard negation and first-value semantics', () => {
  const directives = parseSshDirectives('User default\nHost *\n Port 2200\nHost app-* !app-bad\n HostName %h.example\nHost app-one\nHostName fixed.example\nHost app-bad\n HostName blocked.example\n');
  const entries = entriesFromSshDirectives(directives, ALIAS_RE);
  assert.deepEqual(entries.map(entry => [entry.alias, entry.hostname, entry.user, entry.port]), [
    ['app-one', 'app-one.example', 'default', '2200'], ['app-bad', 'blocked.example', 'default', '2200'],
  ]);
  assert.equal(matchesSshPattern('app-?', 'app-a'), true);
  assert.equal(matchesSshPattern('app-*', 'app-a'), true);
  assert.equal(matchesSshPattern('app-*', 'other'), false);
});
