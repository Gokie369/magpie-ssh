'use strict';

function tokenizeSshValues(value) {
  const tokens = [];
  let token = '', quote = '';
  for (const char of String(value).trim()) {
    if (quote) { if (char === quote) quote = ''; else token += char; }
    else if (char === '"' || char === "'") quote = char;
    else if (char === '#') break;
    else if (/\s/.test(char)) { if (token) { tokens.push(token); token = ''; } }
    else token += char;
  }
  if (token) tokens.push(token);
  return tokens;
}

function parseSshDirectives(text) {
  return String(text).replace(/^\uFEFF/, '').split(/\r?\n/).flatMap(line => {
    const match = line.trim().match(/^([A-Za-z][A-Za-z0-9]*)\s*(?:=|\s)\s*(.*)$/);
    return match ? [{ key: match[1].toLowerCase(), values: tokenizeSshValues(match[2]) }] : [];
  });
}

function matchesSshPattern(pattern, value) {
  const source = String(pattern).replace(/[.+^\x24{}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + source + '$', 'i').test(value);
}

function entriesFromSshDirectives(directives, aliasPattern) {
  const aliases = new Map();
  for (const { key, values } of directives) if (key === 'host') {
    for (const alias of values) if (aliasPattern.test(alias) && !aliases.has(alias.toLowerCase())) aliases.set(alias.toLowerCase(), alias);
  }
  return [...aliases.values()].map(alias => {
    const props = {}, identityFiles = [];
    let active = true;
    for (const { key, values } of directives) {
      if (key === 'host') {
        active = values.some(pattern => !pattern.startsWith('!') && matchesSshPattern(pattern, alias)) &&
          !values.some(pattern => pattern.startsWith('!') && matchesSshPattern(pattern.slice(1), alias));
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

module.exports = { tokenizeSshValues, parseSshDirectives, matchesSshPattern, entriesFromSshDirectives };
