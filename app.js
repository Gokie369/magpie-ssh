
const TOKEN = document.querySelector('[name=panel-token]')?.content || '';
const $ = id => document.getElementById(id);
const LANG_KEY = 'magpie-panel-lang';
let LANG = localStorage.getItem(LANG_KEY) || (/^zh/i.test(navigator.language || '') ? 'zh' : 'en');
const t = (key, params) => I18N.format(LANG, key, params);
const R = msg => I18N.render(LANG, msg);
let state = null;
let latestLogs = [], refreshing = false, exited = false, keyAlias = null, repairAlias = null;
const renderedHosts = new Map();
let renderedSidebarSignature = null;
let syncDetailsSignature = null;
let externalSignature = null, sshSignature = null, sshEntriesSignature = null, modelSignature = null, logSignature = null;
let repairPending = false, repairResult = null;
let repairVerificationAvailable = true;
let backupAlias = null, backupPlan = null, backupPending = false;
let authAlias = null, authPending = false;
const openDetails = new Set();
const busy = new Set();
const VIEW_COPY = {
  dashboard: ['dashboardTitle', 'dashboardSubtitle'],
  sync: ['syncPageTitle', 'syncPageSubtitle'],
  'cloud-direct': ['cloudDirectTitle', 'cloudDirectSubtitle'],
  add: ['addPageTitle', 'addPageSubtitle'],
  settings: ['settingsPageTitle', 'settingsPageSubtitle'],
  usage: ['usagePageTitle', 'usagePageSubtitle'],
  logs: ['logsPageTitle', 'logsPageSubtitle'],
};
let activeView = 'dashboard';
let selectedHostAlias = '';
let cloudDirectHostSignature = null;
let cloudDirectPending = false, cloudDirectReport = null, cloudDirectMessage = null;
let cloudDirectStatusPending = false, cloudDirectStatusMessage = null;
let cloudDirectSettingsPending = false, cloudDirectSettingsLoaded = false, cloudDirectSettingsSaved = false;
let cloudDirectSettingsMessage = null;
let cloudDirectSavedBaseUrl = '';
let cloudDirectProbePending = false, cloudDirectProbeReport = null;

function el(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e && typeof v !== 'string') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k.nodeType ? k : String(k));
  return e;
}
function applyStatic() {
  document.documentElement.lang = LANG === 'zh' ? 'zh-CN' : 'en';
  document.title = t('title');
  document.querySelectorAll('[data-i18n]').forEach(n => { n.textContent = t(n.dataset.i18n); });
  // Only our own message table is rendered as HTML.
  document.querySelectorAll('[data-i18n-html]').forEach(n => { n.innerHTML = t(n.dataset.i18nHtml); });
  document.querySelectorAll('[data-i18n-ph]').forEach(n => { n.placeholder = t(n.dataset.i18nPh); });
  document.querySelectorAll('[data-i18n-title]').forEach(n => { n.title = t(n.dataset.i18nTitle); });
  for (const [id, key] of [['repairSession', 'repairSession'], ['repairError', 'repairErrorLabel'], ['repairVerify', 'repairVerify']]) $(id).setAttribute('aria-label', t(key));
  $('lang').textContent = t('langSwitch');
  $('usageCode').textContent = [
    'codex                            ' + t('usageComment1'),
    'claude                           ' + t('usageComment1'),
    'agy                              ' + t('usageComment1'),
    'codex -m <magpie-model>          ' + t('usageComment2'),
    'claude --model <magpie-model>',
  ].join('\n');
  if (!state) {
    $('magpieInfo').textContent = t('checking');
    $('syncAll').textContent = t('syncAll');
    $('addBtn').textContent = t('add');
    $('hostHeading').textContent = t('hostHeading', { running: 0, total: 0 });
    updateAliasHint();
  }
  activateView(activeView);
}
function toast(msg, kind) {
  const d = el('div', { class: kind || '' }, msg);
  $('toast').append(d);
  setTimeout(() => d.remove(), kind === 'err' ? 9000 : 4500);
}
async function api(method, path, body) {
  const apiPath = path.startsWith('/api/v1/') || path === '/api/v1' ? path
    : path.startsWith('/api/') ? '/api/v1/' + path.slice('/api/'.length) : path;
  const res = await fetch(apiPath, {
    method, headers: { 'Content-Type': 'application/json', 'X-Panel-Token': TOKEN, 'X-Panel-Lang': LANG },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await res.json().catch(() => null);
  if (!j || typeof j !== 'object' || typeof j.ok !== 'boolean') {
    const error = new Error(t('apiInvalidResponse'));
    error.status = res.status;
    error.code = 'apiInvalidResponse';
    error.requestId = res.headers.get('x-request-id');
    throw error;
  }
  if (!res.ok || !j.ok) {
    const detail = j.error && typeof j.error === 'object' ? j.error : {};
    const error = new Error(detail.message || ('HTTP ' + res.status));
    error.status = res.status;
    error.code = detail.code || null;
    error.requestId = detail.requestId || res.headers.get('x-request-id');
    if (error.requestId && !apiPath.startsWith('/api/v1/cloud-direct/') && !['sessionExpired', 'forbidden', 'crossSite'].includes(error.code)) {
      error.message += ' · ' + t('requestIdLabel') + ' ' + error.requestId;
    }
    throw error;
  }
  return j.data;
}
async function nativeMode(alias, tool, action, label, fields = {}) {
  const url = codexApi(alias) + '/native/' + action;
  try { return await api('POST', url, { ...fields, tool }); }
  catch (error) {
    if (error.code !== 'nativeConflict' || !confirm(t('nativeForceConfirm', { label }))) throw error;
    return api('POST', url, { ...fields, tool, force: true });
  }
}
async function act(key, fn, okMsg) {
  if (busy.has(key)) return;
  busy.add(key); render();
  try { const r = await fn(); if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg, 'ok'); return r; }
  catch (e) { toast(e.message, 'err'); }
  finally { busy.delete(key); await refresh(); }
}
const enc = encodeURIComponent;
const LOCAL_TARGET = '@local';
const codexApi = alias => alias === LOCAL_TARGET ? '/api/local' : `/api/hosts/${enc(alias)}`;
const targetLabel = alias => alias === LOCAL_TARGET ? t('localCodexTarget') : alias;
function targetOptions(select, selected) {
  select.replaceChildren(el('option', { value: LOCAL_TARGET }, t('localCodexTarget')),
    ...(state?.hosts || []).map(host => el('option', { value: host.alias }, 'SSH · ' + host.alias)));
  select.value = selected;
}

function activateView(view) {
  if (!Object.hasOwn(VIEW_COPY, view)) view = 'dashboard';
  activeView = view;
  document.querySelectorAll('.view[data-view]').forEach(section => { section.hidden = section.dataset.view !== view; });
  document.querySelectorAll('.side-nav [data-view]').forEach(button => button.classList.toggle('active', button.dataset.view === view));
  const [titleKey, subtitleKey] = VIEW_COPY[view];
  $('pageTitle').textContent = t(titleKey);
  $('pageSubtitle').textContent = t(subtitleKey);
  $('pageEyebrow').textContent = t(view === 'sync' ? 'syncEyebrow' : 'workspaceLabel');
  $('allStart').hidden = $('allStop').hidden = $('syncAll').hidden = view === 'cloud-direct';
  if (view === 'sync' && state) { syncDetailsSignature = null; renderSyncDetails(); }
  if (view === 'cloud-direct') {
    renderCloudDirectHosts();
    renderCloudDirectStatus();
    renderCloudDirectResults();
    if (!cloudDirectSettingsLoaded && !cloudDirectSettingsPending) loadCloudDirectSettings();
  }
}

function ago(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return t('agoSec', { n: s });
  if (s < 3600) return t('agoMin', { n: Math.floor(s / 60) });
  if (s < 86400) return t('agoHour', { h: Math.floor(s / 3600), m: Math.floor(s % 3600 / 60) });
  return t('agoDay', { n: Math.floor(s / 86400) });
}
const TUNNEL_TEXT = { stopped: ['stStopped', ''], stopping: ['stStopping', 'warn'], starting: ['stStarting', 'info'], running: ['stRunning', 'ok'], retrying: ['stRetrying', 'warn'], error: ['stError', 'err'] };

function hostCard(h) {
  const tn = h.tunnel;
  const [tKey, tKind] = TUNNEL_TEXT[tn.status] || [null, ''];
  const tText = tKey ? t(tKey) : tn.status;
  const on = tn.wanted == null ? tn.status !== 'stopped' : tn.wanted;
  const b = k => busy.has(h.alias + ':' + k);
  const working = !!h.busy || !!state.sync?.syncing || busy.has('syncAll') || [...busy].some(k => k.startsWith(h.alias + ':'));
  const c = h.lastCheck;
  const native = h.native || (c && c.native) || {};
  const checks = [];
  if (c && c.ok) {
    checks.push(el('span', { class: 'badge ' + (c.gateway ? 'ok' : 'err') }, c.gateway ? t('remoteOk') : t('remoteFail', { code: c.gatewayCode })));
    checks.push(el('span', { class: 'badge ' + (c.opencodeConfigured ? 'ok' : '') },
      !c.tools.opencode ? t('ocMissing') : c.opencodeConfigured ? t('ocConfigured') : t('ocNotConfigured')));
    for (const [tool, label] of [['codex', 'Codex'], ['claude', 'Claude Code'], ['agy', 'Antigravity CLI']]) {
      const n = native[tool];
      if (n && n.active) checks.push(el('span', { class: 'badge ' + (n.conflict || n.mode === 'direct' || n.cloud === true ? 'info' : 'ok') }, t(n.conflict ? 'nativeChanged' : n.mode === 'direct' || n.cloud === true ? 'directActive' : 'nativeActive', { label })));
    }
    checks.push(el('span', { class: 'small muted' }, t('checkedAgo', { ago: ago(c.at) })));
  } else if (c && !c.ok) {
    checks.push(el('span', { class: 'badge err' }, t('checkFailed', { error: R(c.error) })));
  }
  if (h.codexCatalogEmpty || h.codexCatalogPending) checks.push(el('span', { class: 'badge warn' }, t(
    h.codexCatalogEmpty
      ? 'catalogEmpty'
      : h.codexCatalogRefreshDeferred
        ? 'catalogRestartWaiting'
        : 'catalogRestartPending'
  )));
  if (h.codexDaemon) checks.push(el('span', { class: 'small muted' }, t('daemonVerified', {
    version: h.codexDaemon.appServerVersion || '?', n: h.codexDaemon.modelCount, ago: ago(h.codexDaemon.at) })));

  const toggle = el('label', { class: 'switch', title: on ? t('tunnelOff') : t('tunnelOn') },
    el('input', { type: 'checkbox', checked: on, disabled: b('toggle') || busy.has('all'), 'aria-label': t('tunnelToggle', { alias: h.alias }), onchange: e => {
      const action = e.target.checked ? 'start' : 'stop';
      if (action === 'start' && h.authMode === 'password' && !h.passwordReady) { e.target.checked = false; openSshAuth(h); return; }
      act(h.alias + ':toggle', () => api('POST', `/api/hosts/${enc(h.alias)}/${action}`));
    } }),
    el('span'));

  // Keep this available after "Restore Codex": the daemon caches the old catalog
  // even once the config no longer references magpie.
  const codexDaemonButton = (c && c.ok && c.tools && c.tools.codex) || (native.codex && native.codex.active)
    ? el('button', { disabled: working, class: h.codexCatalogPending ? 'accent' : '', onclick: () => {
      if (!confirm(t('daemonConfirm', { alias: h.alias }))) return;
      act(h.alias + ':codex-daemon', () => api('POST', `/api/hosts/${enc(h.alias)}/codex-daemon`, { force: true }),
        r => t('daemonDone', { alias: h.alias, version: r.appServerVersion || '?', n: r.modelCount }));
    } }, t('daemonRestart'))
    : null;
  const agyHint = native.agy?.active ? t('agyShellHint') : c?.ok && c.tools?.agy === false ? t('agyMissing') : '';
  const syncNotice = hostSyncNotice(h, working);

  const modeItems = [
    ['agy-gateway', t('agyGatewayLabel')],
    ['agy', t('agyCliLabel')],
    ['codex', t('codexLabel')],
    ['claude', t('claudeLabel')],
  ].map(([tool, label]) => {
    const current = native[tool] || {};
    const n = current.active && current.cloud === true
      ? { ...current, mode: 'direct', provider: current.provider || t('cloudDirectModeShort'), port: null }
      : current;
    const active = !!n.active;
    // Older Antigravity status records report cloud=true without a mode field.
    // Treat those cached records as direct so reopening the panel cannot show
    // an active cloud config as the local gateway.
    const direct = active && (n.mode === 'direct' || n.cloud === true);
    const disabledByMissing = tool === 'agy' && !active && c?.ok && c.tools?.agy === false;
    const wrongPort = active && !direct && n.port && n.port !== h.remotePort;
    const warning = n.conflict || wrongPort;
    const sub = active
      ? (wrongPort ? t('nativeStale', { old: n.port, port: h.remotePort })
        : n.conflict ? t('nativeChanged', { label }) : direct ? n.provider + ' · ' + n.model : n.model || `:${n.port || h.remotePort}`)
      : t('modeLogin');
    return el('div', { class: 'mode-card' + (active ? (warning ? ' is-gateway is-warn' : ' is-gateway') : '') },
      el('div', { class: 'mode-meta' },
        el('div', { class: 'mode-title' },
          el('span', { class: 'dot ' + (active ? (warning ? 'warn' : 'ok') : '') }),
          label),
        el('div', { class: 'mode-sub mono', title: sub }, sub),
      ),
      el('div', { class: 'mode-actions' },
        active && !direct ? el('button', {
          class: 'ghost small',
          title: t('reapply', { label }),
          disabled: working,
          onclick: () => act(h.alias + ':native', () => nativeMode(h.alias, tool, 'apply', label), t('reapplyDone', { alias: h.alias, label })),
        }, '↻') : null,
        el('div', { class: 'seg' },
          el('button', {
            class: !active ? 'active' : '',
            disabled: working || !active,
            onclick: () => act(h.alias + ':native', () => nativeMode(h.alias, tool, 'restore', label),
              r => t(r.daemonError ? 'restoreDoneWarning' : 'restoreDone', { alias: h.alias, label, error: r.daemonError ? R(r.daemonError) : '' })),
          }, t('modeLogin')),
          el('button', {
            class: active && !direct ? 'active gw' : '',
            disabled: working || disabledByMissing,
            onclick: () => act(h.alias + ':native', () => nativeMode(h.alias, tool, 'apply', label),
              t(tool === 'agy' ? 'applyDoneAgy' : 'applyDone', { alias: h.alias, label, tool })),
          }, t('modeGateway')),
        ),
      ),
    );
  });

  const diagVisible = checks.length || agyHint || h.lastTest;
  const moreId = 'more-' + h.alias;

  return el('div', { class: 'card host' + (tn.status === 'running' ? ' is-running' : ''), 'data-alias': h.alias },
    el('div', { class: 'host-head' },
      toggle,
      el('div', { class: 'host-identity grow' },
        el('div', { class: 'host-title-line' },
          el('span', { class: 'dot ' + tKind }),
          el('span', { class: 'name' }, h.alias),
          el('span', { class: 'badge ' + (tKind || '') }, tText + (tn.status === 'running' ? ' · ' + ago(tn.since) : '') + (tn.restarts ? t('restartsCount', { n: tn.restarts }) : '')),
        ),
        el('div', { class: 'host-addr mono' }, h.ssh ? `${h.ssh.user || '?'}@${h.ssh.hostname}${h.ssh.port !== '22' ? ':' + h.ssh.port : ''}` : t('notInSshConfig')),
      ),
      el('div', { class: 'row' },
        on ? el('button', { class: 'ghost', disabled: b('restart'), onclick: () => act(h.alias + ':restart', () => api('POST', `/api/hosts/${enc(h.alias)}/restart`)) }, t('reconnect')) : null,
        el('button', { disabled: working, onclick: () => act(h.alias + ':check', () => api('POST', `/api/hosts/${enc(h.alias)}/check`)) }, b('check') ? t('checking') : t('check')),
        el('button', { disabled: working, onclick: () => act(h.alias + ':test', () => api('POST', `/api/hosts/${enc(h.alias)}/test`, {}), r => t('testToast', { alias: h.alias, ms: r.elapsedMs, reply: r.reply.slice(0, 120) })) }, b('test') ? t('testing') : t('test')),
      ),
    ),
    el('div', { class: 'host-meta-bar' },
      el('div', { class: 'port-pill' },
        el('span', {}, t('remotePortLabel')),
        el('input', { type: 'number', min: 1024, max: 65535, value: h.remotePort, 'aria-label': h.alias + ' ' + t('remoteTunnelPort'), onchange: e => {
          const remotePort = Number(e.target.value);
          act(h.alias + ':port', () => api('POST', `/api/hosts/${enc(h.alias)}/update`, { remotePort }), t('portChanged'));
        } }),
        el('span', { class: 'mono muted' }, `← :${state.settings.localPort}`),
      ),
      el('label', { class: 'row', style: 'cursor:pointer' },
        el('input', { type: 'checkbox', checked: h.autoStart, 'aria-label': h.alias + ' ' + t('autoStartLabel'), onchange: e => {
          const autoStart = e.target.checked;
          act(h.alias + ':auto', () => api('POST', `/api/hosts/${enc(h.alias)}/update`, { autoStart }));
        } }),
        t('autoStartLabel')),
      el('span', { class: 'badge' }, t(h.authMode === 'password' ? h.passwordReady ? 'sshPasswordReady' : 'sshPasswordNeeded' : 'sshAuthKey')),
      el('span', { class: 'grow' }),
      el('button', { class: 'ghost small', disabled: working, onclick: () => openSshAuth(h) }, t('sshAuthTitle')),
    ),
    el('div', { class: 'host-body' },
      tn.lastError && tn.status !== 'running' ? el('div', { class: 'err-text' }, R(tn.lastError)) : null,
      el('div', {},
        el('div', { class: 'sub-label' }, t('sectionAgents')),
        el('div', { class: 'mode-grid' }, modeItems),
        syncNotice,
      ),
      diagVisible ? el('div', { class: 'diag-box' },
        checks.length ? el('div', { class: 'checks' }, checks) : null,
        agyHint ? el('div', { class: 'small muted' }, agyHint) : null,
        h.lastTest ? el('div', { class: 'small muted' },
          el('div', { class: 'row' },
            el('span', { class: 'badge ok' }, t('inferenceOk')),
            el('span', {}, t('lastTestLine', { model: h.lastTest.model, ms: h.lastTest.elapsedMs, ago: ago(h.lastTest.at) })),
          ),
          el('details', {
            id: 'lasttest-' + h.alias,
            style: 'margin-top:6px',
            open: openDetails.has('lasttest-' + h.alias),
            ontoggle: e => { if (e.target.open) openDetails.add(e.target.id); else openDetails.delete(e.target.id); },
          }, el('summary', {}, t('viewReply')), el('pre', { class: 'mono', style: 'white-space:pre-wrap' }, h.lastTest.reply)),
        ) : null,
      ) : null,
    ),
    el('div', { class: 'host-foot' },
      el('button', { disabled: working, onclick: () => act(h.alias + ':sync', () => api('POST', `/api/hosts/${enc(h.alias)}/sync`), t('syncOpencodeDone', { alias: h.alias })) }, b('sync') ? t('syncing') : t('syncOpencode')),
      codexDaemonButton,
      el('button', { disabled: working, onclick: () => openRepair(h.alias) }, t('historyRepair')),
      el('button', { disabled: working, onclick: () => openBackups(h.alias) }, t('backupManage')),
      el('details', {
        class: 'more-menu',
        id: moreId,
        open: openDetails.has(moreId),
        ontoggle: e => { if (e.target.open) openDetails.add(e.target.id); else openDetails.delete(e.target.id); },
      },
        el('summary', {}, t('advancedTools') + ' ▾'),
        el('div', { class: 'more-panel' },
          el('button', { disabled: working, onclick: () => {
            keyAlias = h.alias;
            $('keyHost').textContent = h.alias;
            $('keyPassword').value = '';
            $('keyDialog').showModal();
            $('keyPassword').focus();
          } }, b('key') ? t('settingUp') : t('setupKey')),
          el('label', { class: 'f grow', style: 'min-width:220px' },
            el('span', {}, t('codexHomeLabel')),
            el('input', { type: 'text', value: h.codexHome || '', placeholder: t('codexHomeAuto'),
              'aria-label': h.alias + ' ' + t('codexHomeLabel'), disabled: working,
              onchange: e => act(h.alias + ':home', () => api('POST', `/api/hosts/${enc(h.alias)}/update`, { codexHome: e.target.value }), t('codexHomeSaved')) }),
          ),
        ),
      ),
      el('span', { class: 'grow' }),
      el('button', { class: 'danger', onclick: () => { if (confirm(t('removeConfirm', { alias: h.alias }))) act(h.alias + ':rm', () => api('DELETE', `/api/hosts/${enc(h.alias)}`)); } }, t('remove')),
    ),
  );
}

const SYNC_TARGETS_UI = [
  ['opencode', null], ['codex', 'codexLabel'], ['claude', 'claudeLabel'],
  ['agy', 'agyCliLabel'], ['agyGateway', 'agyGatewayLabel'], ['t3', null],
];
function syncTargetLabel(key) {
  if (key === 't3') return 'T3 Antigravity';
  const target = SYNC_TARGETS_UI.find(([name]) => name === key);
  return target?.[1] ? t(target[1]) : key === 'opencode' ? 'OpenCode' : key;
}

function syncFailureText(record) {
  // Older records only carry a code. Never display a raw key or an unfilled placeholder.
  const text = t(record.code || 'syncTargetFailed', record.params);
  return text === record.code || /\{\w+\}/.test(text) ? t('syncTargetFailed') : text;
}

function syncRetryButton(host, key, disabled) {
  const operationKey = host.alias + ':sync-target:' + key;
  const target = syncTargetLabel(key);
  return el('button', { type: 'button', class: 'small', disabled: disabled || busy.has(operationKey),
    'aria-label': t('syncRetryTarget') + ' · ' + host.alias + ' · ' + target,
    onclick: () => act(operationKey, async () => {
      const result = await api('POST', '/api/hosts/' + enc(host.alias) + '/sync-target', { target: key });
      const hostResult = result.results?.[0];
      if (!hostResult?.ok) throw new Error(hostResult?.error || t('syncTargetFailed'));
      return hostResult;
    }, t('syncRetryTargetDone', { alias: host.alias, target })) },
    busy.has(operationKey) ? t('syncing') : t('syncRetryTarget'));
}

function hostSyncNotice(host, working) {
  if (host.magpieSync?.syncing) return el('div', { class: 'small info-text', role: 'status' }, t('hostSyncInProgress'));
  const failed = Object.entries(host.magpieSync?.targets || {}).filter(([, record]) => record.status === 'failed');
  if (!failed.length) return null;
  const [key, record] = failed[0];
  const single = failed.length === 1;
  return el('div', { class: 'row err-text', role: 'status', style: 'margin-top:10px' },
    el('span', { class: 'grow' }, single ? syncTargetLabel(key) + ' · ' + syncFailureText(record)
      : t('hostSyncFailed', { targets: failed.map(([name]) => syncTargetLabel(name)).join(', ') })),
    single ? syncRetryButton(host, key, working)
      : el('button', { type: 'button', class: 'small', onclick: () => activateView('sync') }, t('navSync')));
}

function renderSidebarHosts() {
  const box = $('sidebarHosts');
  const hosts = state.hosts || [];
  if (hosts.length && !hosts.some(host => host.alias === selectedHostAlias)) {
    selectedHostAlias = hosts[0].alias;
  }
  const signature = JSON.stringify([hosts.map(host => [host.alias, host.ssh, host.tunnel?.status, host.lastCheck?.at]), selectedHostAlias, LANG]);
  if (signature === renderedSidebarSignature) return;
  renderedSidebarSignature = signature;
  box.replaceChildren(...hosts.map(host => {
    const status = host.tunnel?.status;
    const dotKind = status === 'running' ? 'ok' : status === 'error' ? 'err' : ['starting', 'stopping', 'retrying'].includes(status) ? 'warn' : '';
    const address = host.ssh ? (host.ssh.user || '?') + '@' + host.ssh.hostname + (host.ssh.port !== '22' ? ':' + host.ssh.port : '') : t('notInSshConfig');
    return el('button', { type: 'button', class: 'server-select' + (host.alias === selectedHostAlias ? ' active' : ''), onclick: () => {
      if (selectedHostAlias === host.alias) return;
      selectedHostAlias = host.alias;
      renderedSidebarSignature = null;
      renderSidebarHosts();
      renderHostCards();
    } },
      el('span', { class: 'dot ' + dotKind }),
      el('span', { class: 'grow' }, el('span', { class: 'server-name' }, host.alias), el('span', { class: 'server-address' }, address)),
    );
  }));
}

function syncStatusText(status) {
  return t({ done: 'syncTargetDone', skipped: 'syncTargetSkipped', working: 'syncTargetWorking', failed: 'syncTargetFailed', waiting: 'syncTargetWaiting' }[status] || 'syncTargetWaiting');
}

function renderSyncDetails() {
  if (!state) return;
  const sync = state.sync || {};
  const automatic = sync.auto;
  const magpie = state.magpie || {};
  const failures = state.hosts.reduce((count, host) => count + Object.values(host.magpieSync?.targets || {}).filter(target => target.status === 'failed').length, 0);
  $('syncIssueCount').hidden = failures === 0;
  $('syncIssueCount').textContent = failures > 99 ? '99+' : String(failures);
  if (activeView !== 'sync') return;
  const signature = JSON.stringify([sync, state.settings.localPort, magpie.up, magpie.models?.length,
    state.hosts.map(host => [host.alias, host.ssh, host.tunnel?.status, host.magpieSync, host.lastCheck?.tools, host.busy]), LANG,
    [...busy], Math.floor(Date.now() / 60000)]);
  if (signature === syncDetailsSignature) return;
  syncDetailsSignature = signature;
  const fingerprint = (state.hosts || []).map(host => host.magpieSync?.fingerprint).find(Boolean) || '';
  $('syncSourceBadge').className = 'badge ' + (magpie.up ? 'ok' : 'err');
  $('syncSourceBadge').textContent = t(magpie.up ? 'syncSourceUp' : 'syncSourceDown');
  $('syncSourceInfo').textContent = t('syncSourceModelCount', { port: state.settings.localPort, n: magpie.models?.length || 0, fingerprint: fingerprint ? fingerprint.slice(0, 8) : '—' });
  $('syncSourceChanged').textContent = t(sync.changed ? 'syncSourceChanged' : 'syncSourceStable');
  $('syncDetailsSummary').textContent = sync.syncing ? t('syncSummaryRunning')
    : sync.changed ? t('syncSummaryPending')
      : sync.lastAt ? t('syncSummaryLast', { ago: ago(sync.lastAt), n: sync.modelCount }) : t('syncSummaryNever');
  $('syncPathSubtitle').textContent = t('syncPathSubtitle', { n: state.hosts.length });
  $('syncParallelRule').textContent = t('syncParallelRule', { n: 3 });
  $('syncSkipRule').textContent = t('syncSkipRule');

  const hostsBox = $('syncDetailsHosts');
  if (!state.hosts.length) {
    hostsBox.replaceChildren(el('div', { class: 'card sync-empty' }, t('syncNoHosts')));
  } else {
    hostsBox.replaceChildren(...state.hosts.map(host => {
      const records = host.magpieSync?.targets || {};
      const targetDefs = SYNC_TARGETS_UI.filter(([key]) => key !== 'opencode' || records.opencode || host.lastCheck?.tools?.opencode === true);
      const failed = targetDefs.filter(([key]) => records[key]?.status === 'failed').length;
      const completed = targetDefs.filter(([key]) => ['done', 'skipped'].includes(records[key]?.status)).length;
      const hostStatus = host.magpieSync?.syncing ? 'syncHostSyncing' : failed ? 'syncHostFailed' : 'syncHostReady';
      const rows = targetDefs.map(([key]) => {
        const record = records[key];
        const status = record?.status || 'waiting';
        const targetName = syncTargetLabel(key);
        const fingerprintValue = record?.fingerprint ? record.fingerprint.slice(0, 8) : '—';
        const detail = key === 'claude' && status === 'done'
          ? record.cacheCount == null ? t('claudeCacheUnknown') : t('claudeCacheVerified', { count: record.cacheCount })
          : status === 'failed'
          ? syncFailureText(record)
          : !record && key === 'agy' && host.lastCheck?.tools?.agy === false
            ? t('syncTargetNotEnabled')
            : record?.changed ? t('syncTargetChanged')
              : record ? t('syncTargetUnchanged') : t('syncTargetNoRecord');
        const retry = status === 'failed' ? syncRetryButton(host, key, host.busy || host.magpieSync?.syncing || sync.syncing || busy.has('syncAll'))
          : el('span', { class: 'muted small' }, '—');
        return el('tr', {},
          el('td', {}, el('span', { class: 'sync-agent-name' }, targetName), el('span', { class: 'sync-detail-note' }, detail)),
          el('td', {}, el('span', { class: 'sync-target-status ' + status }, syncStatusText(status))),
          el('td', { class: 'mono muted' }, fingerprintValue),
          el('td', { class: 'small muted' }, record?.at ? ago(record.at) : '—'),
          el('td', {}, retry),
        );
      });
      const statusBadge = host.magpieSync?.syncing ? 'info' : failed ? 'err' : completed ? 'ok' : '';
      const address = host.ssh ? (host.ssh.user || '?') + '@' + host.ssh.hostname + (host.ssh.port !== '22' ? ':' + host.ssh.port : '') : t('notInSshConfig');
      return el('article', { class: 'card sync-host-card' },
        el('div', { class: 'sync-host-head' },
          el('span', { class: 'dot ' + (host.tunnel?.status === 'running' ? 'ok' : host.tunnel?.status === 'error' ? 'err' : '') }),
          el('div', { class: 'sync-host-title' }, el('strong', {}, host.alias), el('span', { class: 'sync-host-sub mono' }, address)),
          el('span', { class: 'badge ' + statusBadge }, t(hostStatus)),
          el('span', { class: 'small muted' }, t('syncHostTargetCount', { ok: completed, total: targetDefs.length })),
        ),
        el('div', { class: 'sync-host-table-wrap' }, el('table', { class: 'sync-host-table' },
          el('thead', {}, el('tr', {},
            el('th', {}, t('syncColTarget')), el('th', {}, t('syncColStatus')), el('th', {}, t('syncColFingerprint')), el('th', {}, t('syncColAt')), el('th', {}, t('syncColAction')))),
          el('tbody', {}, rows))),
        el('div', { class: 'sync-host-foot' },
          el('span', { class: 'small muted' }, host.magpieSync?.completedAt ? t('syncHostCompleted', { ago: ago(host.magpieSync.completedAt) }) : t('syncTargetNoRecord')),
          el('span', { class: 'small muted' }, host.magpieSync?.fingerprint ? t('syncTargetFingerprint', { hash: host.magpieSync.fingerprint.slice(0, 8) }) : ''),
        ),
      );
    }));
  }

  const activity = [];
  for (const host of state.hosts) for (const [key, record] of Object.entries(host.magpieSync?.targets || {})) {
    if (record?.at) activity.push({ host: host.alias, key, record });
  }
  activity.sort((a, b) => b.record.at - a.record.at);
  const activityBox = $('syncActivity');
  activityBox.replaceChildren(...(activity.length ? activity.slice(0, 6).map(({ host, key, record }) => {
    const status = syncStatusText(record.status || 'waiting');
    const label = syncTargetLabel(key);
    const text = record.status === 'failed' ? t('syncActivityTarget', { target: host + ' · ' + label, status: syncFailureText(record) })
      : host + ' · ' + label + ' · ' + t(record.changed ? 'syncActivityChanged' : 'syncActivityChecked');
    return el('div', { class: 'sync-activity-item' },
      el('span', { class: 'sync-activity-mark' + (record.status === 'failed' ? ' failed' : '') }, record.status === 'failed' ? '!' : record.status === 'working' ? '…' : '✓'),
      el('span', {}, text, el('span', { class: 'sync-detail-note' }, status)),
      el('span', { class: 'sync-activity-time' }, new Date(record.at).toLocaleTimeString(LANG === 'zh' ? 'zh-CN' : undefined, { hour: '2-digit', minute: '2-digit' })),
    );
  }) : [el('div', { class: 'sync-empty' }, t('syncActivityEmpty'))]));

  $('syncPolicyDetails').replaceChildren(
    el('div', { class: 'sync-rule' }, t('syncAutoPolicy'), el('strong', {}, t(automatic ? 'syncModeAuto' : 'syncModeManual'))),
    el('div', { class: 'sync-rule' }, t(sync.mode === 'trigger' ? 'syncScheduleTrigger' : 'syncScheduleInterval', { n: sync.pollIntervalSeconds || 60 })),
    el('div', { class: 'sync-rule' }, t('syncParallelRule', { n: 3 })),
    el('div', { class: 'sync-rule' }, t('syncSkipRule')),
  );
}
let emptyHostNode = null;
function renderHostCards() {
  const box = $('hosts');
  const seen = new Set();
  if (!state.hosts.length) {
    for (const entry of renderedHosts.values()) entry.node.remove();
    renderedHosts.clear();
    if (!emptyHostNode) emptyHostNode = el('div', { class: 'card muted' }, t('noHosts'));
    box.append(emptyHostNode);
    return;
  }
  if (emptyHostNode) { emptyHostNode.remove(); emptyHostNode = null; }
  const selectedHost = state.hosts.find(host => host.alias === selectedHostAlias);
  for (const host of selectedHost ? [selectedHost] : []) {
    seen.add(host.alias);
    const active = [...busy].filter(key => key === 'syncAll' || key.startsWith(host.alias + ':'));
    const signature = JSON.stringify([host, state.settings.localPort, state.sync?.syncing, active, LANG, Math.floor(Date.now() / 30000)]);
    let entry = renderedHosts.get(host.alias);
    if (!entry || entry.signature !== signature) {
      if (entry && entry.node.contains(document.activeElement) && document.activeElement.matches('input, select, textarea')) continue;
      const node = hostCard(host);
      if (entry) entry.node.replaceWith(node);
      else box.append(node);
      entry = { node, signature };
      renderedHosts.set(host.alias, entry);
    } else box.append(entry.node);
  }
  for (const [alias, entry] of renderedHosts) {
    if (seen.has(alias)) continue;
    entry.node.remove();
    renderedHosts.delete(alias);
  }
}

function render() {
  if (!state || exited) return;
  const m = state.magpie;
  $('magpieDot').className = 'dot ' + (m.up ? 'ok' : 'err');
  $('sidebarMagpieDot').className = 'dot ' + (m.up ? 'ok' : 'err');
  $('magpieAddr').textContent = '127.0.0.1:' + state.settings.localPort;
  $('magpieInfo').textContent = $('sidebarMagpieInfo').textContent = m.up ? t('magpieUp', { n: m.models.length })
    : t('magpieDownInfo', { error: m.error === 'timeout' ? t('magpieTimeoutShort') : m.error });
  $('magpieStart').hidden = m.up;
  $('magpieStart').disabled = busy.has('magpie');
  $('allStart').disabled = $('allStop').disabled = busy.has('all');
  $('addBtn').disabled = busy.has('add');
  $('addBtn').textContent = busy.has('add') ? t('adding') : t('add');
  $('saveSettings').disabled = busy.has('settings');
  $('hostHeading').textContent = t('hostHeading', { running: state.hosts.filter(h => h.tunnel.status === 'running').length, total: state.hosts.length });
  const sy = state.sync || {};
  const autoOn = state.settings.autoSyncMagpie !== false;
  $('quickAutoSync').checked = autoOn;
  $('quickAutoSync').disabled = busy.has('settings');
  $('syncAll').disabled = busy.has('syncAll') || sy.syncing || state.hosts.some(h => h.busy || [...busy].some(k => k.startsWith(h.alias + ':')));
  $('syncAll').textContent = sy.syncing ? t('syncing') : t('syncAll');
  $('syncInfo').textContent = sy.changed ? t('syncPending')
    : sy.lastAt ? t('syncLast', { ago: ago(sy.lastAt), n: sy.modelCount }) : t('syncNever');
  $('backendUpdate').hidden = !state.restartRequired;

  const ext = state.external || [];
  const nextExternalSignature = JSON.stringify(ext) + LANG;
  if (nextExternalSignature !== externalSignature) {
  $('externalBox').replaceChildren(ext.length ? el('div', { class: 'card warnbox', style: 'margin-top:12px' },
    el('b', {}, t('externalTitle')),
    el('p', { class: 'hint' }, t('externalHint')),
    ext.map(x => el('div', { class: 'row', style: 'margin-top:6px' },
      el('span', { class: 'mono small grow' }, `PID ${x.pid}  ${x.forward || 'ssh -R …'}`),
      el('button', { class: 'danger', onclick: () => { if (confirm(t('endConfirm', { pid: x.pid }))) act('ext' + x.pid, () => api('POST', `/api/external/${x.pid}/kill`), t('ended')); } }, t('end')),
    )),
  ) : '');
    externalSignature = nextExternalSignature;
  }

  renderSidebarHosts();
  renderHostCards();
  renderSyncDetails();
  if (activeView === 'cloud-direct') {
    renderCloudDirectHosts();
    renderCloudDirectStatus();
  }

  const nextSshSignature = JSON.stringify(state.sshConfigHosts) + LANG;
  if (nextSshSignature !== sshSignature) {
    $('sshAliases').replaceChildren(...state.sshConfigHosts.map(a => el('option', { value: a })));
    sshSignature = nextSshSignature;
  }
  const nextSshEntriesSignature = JSON.stringify(state.sshConfigEntries || []) + LANG;
  if (nextSshEntriesSignature !== sshEntriesSignature) {
  const selected = $('sshHostSelect').value;
  $('sshHostSelect').replaceChildren(el('option', { value: '' }, t('sshSelectHost')),
    ...(state.sshConfigEntries || []).map(entry => el('option', { value: entry.alias }, `${entry.alias} · ${entry.user ? entry.user + '@' : ''}${entry.hostname}:${entry.port}`)));
  $('sshHostSelect').value = state.sshConfigHosts.includes(selected) ? selected : '';
    sshEntriesSignature = nextSshEntriesSignature;
  }
  $('sshScanInfo').textContent = t(state.sshScan?.warnings ? 'sshScanWarnings' : 'sshScanSummary', {
    files: state.sshScan?.fileCount || 0, hosts: state.sshScan?.hostCount || 0, warnings: state.sshScan?.warnings || 0 });
  const models = m.models || [];
  const nextModelSignature = JSON.stringify(models);
  if (nextModelSignature !== modelSignature) {
    $('modelList').replaceChildren(...models.map(a => el('option', { value: a })));
    modelSignature = nextModelSignature;
  }
  updateAliasHint();
}
const CLOUD_DIRECT_AGENT_LABELS = {
  codex: 'codexLabel', claude: 'claudeLabel', agy: 'agyCliLabel', 'agy-gateway': 'cloudDirectAgyGateway',
};
const CLOUD_DIRECT_DAEMON = {
  done: ['ok', 'cloudDirectDaemonDone'], waiting: ['info', 'cloudDirectDaemonWaiting'],
  unsupported: ['', 'cloudDirectDaemonUnsupported'], failed: ['err', 'cloudDirectDaemonFailed'],
};
const CLOUD_DIRECT_T3 = {
  done: ['ok', 'cloudDirectT3Done'], skipped: ['', 'cloudDirectT3Skipped'], failed: ['err', 'cloudDirectT3Failed'],
};
const cloudDirectSelection = id => Array.from($(id).querySelectorAll('input:checked'), input => input.value);
function normalizedCloudDirectBase(value) {
  try { return new URL(String(value || '').trim()).href.replace(/\/+$/, ''); }
  catch { return String(value || '').trim(); }
}
function cloudDirectSettingsDirty() {
  return cloudDirectSettingsLoaded && (!!$('cloudDirectKey').value.trim() ||
    normalizedCloudDirectBase($('cloudDirectBase').value) !== cloudDirectSavedBaseUrl);
}

function renderCloudDirectControls() {
  const ready = cloudDirectSelection('cloudDirectHosts').length && cloudDirectSelection('cloudDirectAgentGroup').length;
  const pending = cloudDirectPending || cloudDirectSettingsPending || cloudDirectProbePending;
  const baseUrl = $('cloudDirectBase').value.trim();
  const hasKey = !!$('cloudDirectKey').value.trim() || cloudDirectSettingsSaved;
  $('cloudDirectApply').disabled = $('cloudDirectRestore').disabled = pending || !ready;
  $('cloudDirectApply').disabled ||= !baseUrl || !hasKey;
  $('cloudDirectSaveSettings').disabled = pending || !baseUrl || !hasKey;
  $('cloudDirectClearSettings').disabled = pending || !cloudDirectSettingsSaved;
  $('cloudDirectProbe').disabled = pending || cloudDirectProbePending || !cloudDirectSelection('cloudDirectHosts').length || !baseUrl || !hasKey;
  for (const id of ['cloudDirectBase', 'cloudDirectKey', 'cloudDirectServerGroup', 'cloudDirectAgentGroup']) {
    $(id).disabled = pending;
  }
  $('cloudDirectForm').setAttribute('aria-busy', String(pending));
  const status = $('cloudDirectCredentialStatus');
  status.className = 'cloud-direct-credential-status small ' + (cloudDirectSettingsMessage?.kind || 'muted');
  status.textContent = cloudDirectSettingsMessage
    ? t(cloudDirectSettingsMessage.key)
    : !cloudDirectSettingsLoaded ? t('cloudDirectSettingsLoading')
      : cloudDirectSettingsDirty() ? t('cloudDirectSettingsUnsavedHint')
        : cloudDirectSettingsSaved ? t('cloudDirectSettingsSavedHint') : t('cloudDirectSettingsMissingHint');
  if (cloudDirectSettingsMessage?.requestId) status.textContent += ' · ' + t('requestIdLabel') + ' ' + cloudDirectSettingsMessage.requestId;
  $('cloudDirectKeyHint').textContent = t(cloudDirectSettingsSaved ? 'cloudDirectKeyReuseHint' : 'cloudDirectKeyHint');
  renderCloudDirectProbe();
}

function renderCloudDirectProbe() {
  const box = $('cloudDirectProbeResult');
  box.hidden = !cloudDirectProbePending && !cloudDirectProbeReport;
  box.replaceChildren();
  if (cloudDirectProbePending) {
    box.className = 'cloud-direct-probe-result small info-text';
    box.textContent = t('cloudDirectProbing');
    return;
  }
  if (!cloudDirectProbeReport) return;
  const report = cloudDirectProbeReport;
  const successes = report.results.filter(item => item.success).length;
  box.className = 'cloud-direct-probe-result small ' + (successes === report.results.length ? 'ok-text' : successes ? 'info-text' : 'err-text');
  box.append(el('strong', {}, t('cloudDirectProbeSummary', { ok: successes, total: report.results.length })));
  if (report.requestId && successes < report.results.length) box.append(el('div', {}, t('requestIdLabel') + ' ' + report.requestId));
  box.append(el('ul', { class: 'cloud-direct-probe-list' }, ...report.results.map(item => el('li', {},
    el('span', {}, item.alias),
    item.success ? el('span', { class: 'cloud-direct-probe-catalog' },
      el('span', {}, t('cloudDirectProbeModels', { n: item.modelCount })),
      el('span', { class: 'cloud-direct-fingerprint' },
        el('span', {}, t('cloudDirectProbeFingerprint')),
        el('code', { title: item.catalogHash }, item.catalogHash)))
      : el('span', { class: 'err-text' }, item.error || t('cloudDirectProbeFailed'))))));
}

async function probeCloudDirect() {
  if (cloudDirectPending || cloudDirectSettingsPending || cloudDirectProbePending || exited) return;
  const aliases = cloudDirectSelection('cloudDirectHosts');
  const baseUrl = $('cloudDirectBase').value.trim();
  const apiKey = $('cloudDirectKey').value.trim();
  let url;
  try { url = new URL(baseUrl); } catch { /* Show localized validation below. */ }
  if (!aliases.length) return;
  const baseValid = !!url && url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  if (!baseValid || (apiKey && !/^[!-~]{1,4096}$/.test(apiKey))) {
    cloudDirectProbeReport = { results: aliases.map(alias => ({ alias, success: false, error: t('cloudDirectInvalid') })) };
    renderCloudDirectProbe();
    return;
  }
  if (!apiKey && !cloudDirectSettingsSaved) {
    cloudDirectProbeReport = { results: aliases.map(alias => ({ alias, success: false, error: t('cloudDirectKeyRequired') })) };
    renderCloudDirectProbe();
    return;
  }
  cloudDirectProbePending = true;
  cloudDirectProbeReport = null;
  renderCloudDirectControls();
  try {
    const reply = await api('POST', '/api/cloud-direct/probe', { aliases, baseUrl, ...(apiKey ? { apiKey } : {}) });
    if (!Array.isArray(reply.results)) throw Object.assign(new Error(t('cloudDirectTransport')), { code: 'cloudDirectTransport' });
    const redact = value => typeof value === 'string' && apiKey ? value.replaceAll(apiKey, '[redacted]') : value;
    cloudDirectProbeReport = { requestId: reply.requestId, success: reply.success === true, results: aliases.map(alias => {
      const item = reply.results.find(value => value.alias === alias);
      return item ? { alias, success: item.success === true, modelCount: item.modelCount,
        catalogHash: item.catalogHash, error: redact(item.error) }
        : { alias, success: false, error: t('cloudDirectTransport') };
    }) };
  } catch (error) {
    cloudDirectProbeReport = { requestId: error.requestId, results: aliases.map(alias => ({ alias, success: false, error: error.code === 'cloudDirectInvalid'
      ? t('cloudDirectInvalid') : error.code === 'cloudDirectKeyRequired' ? t('cloudDirectKeyRequired')
        : redactProbeError(error.message, apiKey) })) };
  } finally {
    cloudDirectProbePending = false;
    renderCloudDirectControls();
  }
}
function redactProbeError(value, key) {
  return typeof value === 'string' && key ? value.replaceAll(key, '[redacted]') : String(value || t('cloudDirectProbeFailed'));
}

async function loadCloudDirectSettings(force = false) {
  if (cloudDirectSettingsPending || (cloudDirectSettingsLoaded && !force) || exited) return;
  cloudDirectSettingsPending = true;
  cloudDirectSettingsMessage = null;
  renderCloudDirectControls();
  try {
    const settings = await api('GET', '/api/cloud-direct/settings');
    $('cloudDirectBase').value = settings.baseUrl || '';
    $('cloudDirectKey').value = '';
    cloudDirectSettingsSaved = settings.keySaved === true;
    cloudDirectSavedBaseUrl = normalizedCloudDirectBase(settings.baseUrl || '');
    cloudDirectSettingsLoaded = true;
  } catch (error) {
    cloudDirectSettingsMessage = { key: 'cloudDirectSettingsLoadFailed', kind: 'err-text', requestId: error.requestId };
  } finally {
    cloudDirectSettingsPending = false;
    renderCloudDirectControls();
  }
}

async function saveCloudDirectPanelSettings() {
  if (cloudDirectSettingsPending || cloudDirectPending || exited) return;
  const baseUrl = $('cloudDirectBase').value.trim();
  const apiKey = $('cloudDirectKey').value.trim();
  let url;
  try { url = new URL(baseUrl); } catch { /* Show the localized validation message below. */ }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      (apiKey && !/^[!-~]{1,4096}$/.test(apiKey))) {
    cloudDirectSettingsMessage = { key: 'cloudDirectInvalid', kind: 'err-text' };
    renderCloudDirectControls();
    return;
  }
  if (!apiKey && !cloudDirectSettingsSaved) {
    cloudDirectSettingsMessage = { key: 'cloudDirectKeyRequired', kind: 'err-text' };
    renderCloudDirectControls();
    return;
  }
  cloudDirectSettingsPending = true;
  cloudDirectSettingsMessage = { key: 'cloudDirectSettingsSaving', kind: 'info-text' };
  renderCloudDirectControls();
  try {
    const settings = await api('PUT', '/api/cloud-direct/settings', { baseUrl, ...(apiKey ? { apiKey } : {}) });
    $('cloudDirectBase').value = settings.baseUrl || baseUrl;
    $('cloudDirectKey').value = '';
    cloudDirectSettingsSaved = settings.keySaved === true;
    cloudDirectSavedBaseUrl = normalizedCloudDirectBase(settings.baseUrl || baseUrl);
    cloudDirectSettingsLoaded = true;
    cloudDirectSettingsMessage = { key: 'cloudDirectSettingsSaveDone', kind: 'ok-text' };
  } catch (error) {
    cloudDirectSettingsMessage = { key: error.code === 'cloudDirectKeyRequired' ? 'cloudDirectKeyRequired'
      : error.code === 'cloudDirectInvalid' ? 'cloudDirectInvalid' : 'cloudDirectSettingsSaveFailed', kind: 'err-text', requestId: error.requestId };
  } finally {
    cloudDirectSettingsPending = false;
    renderCloudDirectControls();
  }
}

async function clearCloudDirectPanelSettings() {
  if (cloudDirectSettingsPending || cloudDirectPending || exited || !cloudDirectSettingsSaved) return;
  if (!confirm(t('cloudDirectSettingsClearConfirm'))) return;
  cloudDirectSettingsPending = true;
  cloudDirectSettingsMessage = { key: 'cloudDirectSettingsSaving', kind: 'info-text' };
  renderCloudDirectControls();
  try {
    await api('DELETE', '/api/cloud-direct/settings');
    $('cloudDirectBase').value = '';
    $('cloudDirectKey').value = '';
    cloudDirectSettingsSaved = false;
    cloudDirectSavedBaseUrl = '';
    cloudDirectSettingsLoaded = true;
    cloudDirectSettingsMessage = { key: 'cloudDirectSettingsClearDone', kind: 'ok-text' };
  } catch (error) {
    cloudDirectSettingsMessage = { key: 'cloudDirectSettingsClearFailed', kind: 'err-text', requestId: error.requestId };
  } finally {
    cloudDirectSettingsPending = false;
    renderCloudDirectControls();
  }
}

function renderCloudDirectHosts() {
  const aliases = (state?.hosts || []).map(host => host.alias);
  const signature = JSON.stringify(aliases);
  if (signature === cloudDirectHostSignature) return;
  cloudDirectHostSignature = signature;
  const box = $('cloudDirectHosts');
  const selected = new Set(cloudDirectSelection('cloudDirectHosts'));
  box.replaceChildren(...aliases.map(alias => el('label', { class: 'cloud-direct-option' },
    el('input', { type: 'checkbox', value: alias, checked: selected.has(alias) }), el('span', {}, alias))));
  $('cloudDirectNoHosts').hidden = !state || aliases.length > 0;
  renderCloudDirectControls();
}

const CLOUD_DIRECT_STATUS_AGENTS = [
  ['codex', 'codexLabel'], ['claude', 'claudeLabel'], ['agy', 'agyCliLabel'], ['agy-gateway', 'cloudDirectAgyGateway'],
];
function cloudDirectStatus(agent) {
  if (!agent || typeof agent.active !== 'boolean') return ['cloudDirectStatusUnknown', ''];
  if (agent.conflict || agent.configurationMismatch) return ['cloudDirectModeConflict', 'err'];
  if (!agent.active) return ['cloudDirectModeOriginal', ''];
  if (agent.cloud === true || agent.provider === 'magpie-cloud') return ['cloudDirectModeDirect', 'info'];
  if (agent.mode === 'direct') return ['cloudDirectModeOtherDirect', 'info'];
  return ['cloudDirectModeGateway', 'ok'];
}
function renderCloudDirectStatus() {
  const hosts = state?.hosts || [];
  const button = $('cloudDirectRefreshStatus');
  button.disabled = cloudDirectStatusPending || !hosts.length;
  button.textContent = t(cloudDirectStatusPending ? 'cloudDirectStatusRefreshing' : 'cloudDirectRefreshStatus');
  const message = $('cloudDirectStatusMessage');
  message.hidden = !cloudDirectStatusMessage;
  message.className = 'cloud-direct-status-message small ' + (cloudDirectStatusMessage?.failed ? 'err-text' : 'ok-text');
  message.textContent = cloudDirectStatusMessage
    ? cloudDirectStatusMessage.failed
      ? t('cloudDirectStatusRefreshPartial', { failed: cloudDirectStatusMessage.failed })
      : t('cloudDirectStatusRefreshDone')
    : '';
  if (!hosts.length) {
    $('cloudDirectStatusList').replaceChildren(el('div', { class: 'small muted' }, t('cloudDirectStatusNoHosts')));
    return;
  }
  $('cloudDirectStatusList').replaceChildren(...hosts.map(host => {
    const agents = CLOUD_DIRECT_STATUS_AGENTS.map(([tool, label]) => {
      const entry = host.native?.[tool];
      const [modeKey, kind] = cloudDirectStatus(entry);
      const checkedAt = host.nativeAt?.[tool];
      const title = checkedAt ? t('cloudDirectStatusReadAt', { ago: ago(checkedAt) }) : '';
      return el('span', { class: 'cloud-direct-agent-state', title },
        el('span', { class: 'cloud-direct-agent-name' }, t(label)),
        el('span', { class: 'badge ' + kind }, t(modeKey)));
    });
    return el('article', { class: 'cloud-direct-status-host' },
      el('div', { class: 'cloud-direct-status-host-title' },
        el('strong', {}, host.alias),
        host.ssh ? el('span', { class: 'small muted' }, (host.ssh.user ? host.ssh.user + '@' : '') + host.ssh.hostname) : null),
      el('div', { class: 'cloud-direct-status-agents' }, agents),
      host.nativeCheckError ? el('div', { class: 'cloud-direct-status-warning' }, t('cloudDirectStatusReadFailed')) : null);
  }));
}

async function refreshCloudDirectStatus() {
  if (cloudDirectStatusPending || exited) return;
  const aliases = (state?.hosts || []).map(host => host.alias);
  if (!aliases.length) return;
  cloudDirectStatusPending = true;
  cloudDirectStatusMessage = null;
  renderCloudDirectStatus();
  let next = 0, failed = 0;
  try {
    await Promise.all(Array.from({ length: Math.min(3, aliases.length) }, async () => {
      while (next < aliases.length) {
        const alias = aliases[next++];
        try {
          const result = await api('POST', '/api/hosts/' + enc(alias) + '/check');
          if (!result?.ok || !result.native || result.nativeError) failed++;
        } catch { failed++; }
      }
    }));
    cloudDirectStatusMessage = { failed };
    await refresh();
  } finally {
    cloudDirectStatusPending = false;
    renderCloudDirectStatus();
  }
}

function renderCloudDirectResults() {
  const message = $('cloudDirectMessage');
  message.hidden = !cloudDirectMessage;
  message.className = 'cloud-direct-message small ' + (cloudDirectMessage?.kind || '');
  message.textContent = cloudDirectMessage ? t(cloudDirectMessage.key) + (cloudDirectMessage.detail ? ' ' + cloudDirectMessage.detail : '') : '';
  if (cloudDirectMessage?.requestId) message.textContent += ' · ' + t('requestIdLabel') + ' ' + cloudDirectMessage.requestId;
  const report = cloudDirectReport;
  $('cloudDirectResults').hidden = !report;
  if (!report) return;
  const restore = report.operation === 'restore';
  const successful = report.results.filter(host => host.success).length;
  const partial = report.results.filter(host => host.partial).length;
  const summary = $('cloudDirectSummary');
  summary.className = 'badge ' + (report.success ? 'ok' : successful || partial ? 'info' : 'err');
  const summaryKey = partial
    ? (restore ? 'cloudDirectRestorePartialSummary' : 'cloudDirectApplyPartialSummary')
    : (restore ? 'cloudDirectRestoreSummary' : 'cloudDirectApplySummary');
  summary.textContent = t(summaryKey, { ok: successful, total: report.results.length, partial });
  $('cloudDirectResultList').replaceChildren(...report.results.map(host => {
    const hostPartial = host.partial;
    const agents = host.results.map(agent => {
      const [kind, key] = agent.rollbackError ? ['err', 'cloudDirectRollbackFailed']
        : agent.rolledBack ? ['info', 'cloudDirectRolledBack']
          : agent.notRun ? ['', 'cloudDirectNotRun']
            : agent.skipped ? ['', 'cloudDirectSkipped']
              : agent.ok ? ['ok', restore ? 'cloudDirectRestored' : 'cloudDirectApplied'] : ['err', 'cloudDirectFailed'];
      const detail = [agent.error, agent.rollbackError].filter(Boolean).join(' · ');
      return el('li', {}, el('div', { class: 'row' },
        el('span', { class: 'grow sync-agent-name' }, t(CLOUD_DIRECT_AGENT_LABELS[agent.tool])),
        el('span', { class: 'badge ' + kind }, t(key))),
      detail ? el('span', { class: 'sync-detail-note err-text' }, detail) : null);
    });
    const [daemonKind, daemonKey] = CLOUD_DIRECT_DAEMON[host.daemon?.status] || [];
    const daemonDetail = host.daemon?.code ? t(host.daemon.code, host.daemon.params) : '';
    const [t3Kind, t3Key] = CLOUD_DIRECT_T3[host.t3?.status] || [];
    return el('article', { class: 'card sync-host-card' },
      el('div', { class: 'sync-host-head' },
        el('div', { class: 'sync-host-title' }, el('strong', {}, host.alias)),
        Number.isInteger(host.modelCount) ? el('span', { class: 'small muted' }, t('cloudDirectModelCount', { n: host.modelCount })) : null,
        el('span', { class: 'badge ' + (host.success ? 'ok' : hostPartial ? 'info' : 'err') },
          t(host.success ? (restore ? 'cloudDirectRestoreDone' : 'cloudDirectApplyDone') : hostPartial ? 'cloudDirectPartial' : 'cloudDirectIncomplete'))),
      el('div', { class: 'cloud-direct-outcome' },
        !host.success && report.requestId ? el('div', { class: 'small muted' }, t('requestIdLabel') + ' ' + report.requestId) : null,
        host.recoveredTool ? el('div', { class: 'small info-text' },
          t('cloudDirectRecovered', { agent: t(CLOUD_DIRECT_AGENT_LABELS[host.recoveredTool]) })) : null,
        host.error ? el('div', { class: 'small err-text' }, host.error) : null,
        host.errorCode === 'recovery-conflict' || host.results.some(agent => agent.rollbackErrorCode === 'recovery-conflict')
          ? el('div', { class: 'small err-text' }, t('cloudDirectRecoveryConflict')) : null,
        host.catalogHash ? el('div', { class: 'cloud-direct-fingerprint' },
          el('span', {}, t('cloudDirectProbeFingerprint')),
          el('code', { title: host.catalogHash }, host.catalogHash)) : null,
        hostPartial ? el('div', { class: 'small muted' }, t('cloudDirectPartialHint')) : null,
        agents.length ? el('ul', { class: 'cloud-direct-agents' }, agents) : null,
        daemonKey ? el('div', { class: 'cloud-direct-daemon' },
          el('div', { class: 'row small' }, el('span', { class: 'grow' }, t('cloudDirectDaemon')), el('span', { class: 'badge ' + daemonKind }, t(daemonKey))),
          daemonDetail && daemonDetail !== host.daemon.code && !daemonDetail.includes('{')
            ? el('span', { class: 'sync-detail-note' }, daemonDetail) : null) : null,
        t3Key ? el('div', { class: 'cloud-direct-daemon' },
          el('div', { class: 'row small' }, el('span', { class: 'grow' }, t('cloudDirectT3Bridge')), el('span', { class: 'badge ' + t3Kind }, t(t3Key))),
          host.t3.error ? el('span', { class: 'sync-detail-note err-text' }, host.t3.error) : null) : null));
  }));
}

async function submitCloudDirect(operation) {
  if (cloudDirectPending || exited) return;
  const aliases = cloudDirectSelection('cloudDirectHosts');
  const tools = cloudDirectSelection('cloudDirectAgentGroup');
  if (!aliases.length || !tools.length) return;
  const keyField = $('cloudDirectKey');
  const apiKey = operation === 'apply' ? keyField.value.trim() : '';
  const baseUrl = $('cloudDirectBase').value.trim();
  if (operation === 'apply') {
    let url;
    try { url = new URL(baseUrl); } catch { /* Report the invalid address below. */ }
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        (apiKey && !/^[!-~]{1,4096}$/.test(apiKey))) {
      cloudDirectMessage = { key: 'cloudDirectInvalid', kind: 'err-text' };
      renderCloudDirectResults();
      return;
    }
    if (!apiKey && !cloudDirectSettingsSaved) {
      cloudDirectMessage = { key: 'cloudDirectKeyRequired', kind: 'err-text' };
      renderCloudDirectResults();
      return;
    }
  }
  const redact = value => typeof value === 'string' && apiKey ? value.replaceAll(apiKey, '[redacted]') : value;
  const body = operation === 'apply' ? { aliases, tools, baseUrl, ...(apiKey ? { apiKey } : {}) } : { aliases, tools };
  keyField.value = '';
  cloudDirectPending = true;
  cloudDirectReport = null;
  cloudDirectMessage = { key: operation === 'apply' ? 'cloudDirectApplying' : 'cloudDirectRestoring', kind: 'info-text' };
  renderCloudDirectControls();
  renderCloudDirectResults();
  try {
    const reply = await api('POST', '/api/cloud-direct/' + operation, body);
    if (operation === 'apply') {
      cloudDirectSettingsSaved = true;
      cloudDirectSettingsLoaded = true;
      cloudDirectSavedBaseUrl = normalizedCloudDirectBase(baseUrl);
    }
    if (!Array.isArray(reply.results)) throw Object.assign(new Error(t('cloudDirectTransport')), { code: 'cloudDirectTransport' });
    const results = aliases.map(alias => {
      const host = reply.results.find(item => item.alias === alias);
      if (!host) return { alias, success: false, results: [], error: t('cloudDirectTransport') };
      const results = Array.isArray(host.results) ? tools.map(tool => {
        const agent = host.results.find(item => item.tool === tool);
        return agent ? { tool, ok: agent.ok, skipped: agent.skipped, notRun: agent.notRun, rolledBack: agent.rolledBack,
          rollbackErrorCode: agent.rollbackErrorCode,
          error: redact(agent.error), rollbackError: redact(agent.rollbackError) } : { tool, notRun: true };
      }) : [];
      const daemon = Object.hasOwn(CLOUD_DIRECT_DAEMON, host.daemon?.status) ? {
        status: host.daemon.status, code: redact(host.daemon.code),
        params: Object.fromEntries(Object.entries(host.daemon.params || {}).map(([key, value]) => [key, redact(value)])),
      } : null;
      const t3 = Object.hasOwn(CLOUD_DIRECT_T3, host.t3?.status)
        ? { status: host.t3.status, error: redact(host.t3.error) } : null;
      const success = host.outcome ? host.outcome === 'OK' : host.success && daemon?.status !== 'failed' && t3?.status !== 'failed';
      const partial = host.outcome ? host.outcome === 'PARTIAL' : !success && results.some(item =>
        item.ok && !item.skipped && !item.rolledBack && !item.notRun && !item.rollbackError);
      return { alias, success, partial, modelCount: host.modelCount, catalogHash: host.catalogHash,
        recoveredTool: host.recoveredTool, errorCode: host.errorCode, error: redact(host.error), results, daemon, t3 };
    });
    cloudDirectReport = { operation, requestId: reply.requestId, success: reply.success && results.every(host => host.success), results };
    cloudDirectMessage = null;
  } catch (error) {
    const key = error.code === 'cloudDirectInvalid' ? 'cloudDirectInvalid'
      : error.code === 'cloudDirectKeyRequired' ? 'cloudDirectKeyRequired'
      : error.code === 'cloudDirectTransport' ? 'cloudDirectTransport' : 'cloudDirectRequestFailed';
    cloudDirectMessage = { key, kind: 'err-text', requestId: error.requestId, detail: key === 'cloudDirectInvalid' ? '' : redact(error.message) };
    if (operation === 'apply' && apiKey) await loadCloudDirectSettings(true);
  } finally {
    cloudDirectPending = false;
    renderCloudDirectControls();
    renderCloudDirectResults();
    await refresh();
  }
}

$('cloudDirectForm').addEventListener('change', () => {
  cloudDirectProbeReport = null;
  if (!['cloudDirectSettingsLoadFailed', 'cloudDirectSettingsClearFailed'].includes(cloudDirectSettingsMessage?.key)) cloudDirectSettingsMessage = null;
  renderCloudDirectControls();
});

$('cloudDirectProbe').addEventListener('click', probeCloudDirect);
$('cloudDirectForm').addEventListener('input', () => {
  cloudDirectProbeReport = null;
  if (!['cloudDirectSettingsLoadFailed', 'cloudDirectSettingsClearFailed'].includes(cloudDirectSettingsMessage?.key)) cloudDirectSettingsMessage = null;
  renderCloudDirectControls();
});
$('cloudDirectForm').addEventListener('submit', event => { event.preventDefault(); submitCloudDirect('apply'); });
$('cloudDirectSaveSettings').onclick = saveCloudDirectPanelSettings;
$('cloudDirectClearSettings').onclick = clearCloudDirectPanelSettings;
$('cloudDirectRestore').onclick = () => submitCloudDirect('restore');
$('cloudDirectRefreshStatus').onclick = refreshCloudDirectStatus;

function eventText(entry) {
  return [R(entry.msg), entry.errorCode, entry.requestId].filter(Boolean).join(' · ');
}
function renderLogs() {
  const signature = JSON.stringify(latestLogs) + LANG;
  if (signature === logSignature) return;
  logSignature = signature;
  const box = $('log');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
  box.replaceChildren(...latestLogs.map(l => el('div', {},
    el('span', { class: 't' }, new Date(l.t).toLocaleTimeString()),
    l.alias ? el('span', { class: 'a' }, l.alias) : null, eventText(l))));
  if (atBottom) box.scrollTop = box.scrollHeight;
}
$('hosts').addEventListener('focusout', () => setTimeout(render, 0));
function fillSettings() {
  const s = state.settings;
  $('sLocalPort').value = s.localPort;
  $('sTestModel').value = s.testModel || '';
  $('sCodexModel').value = s.codexModel || '';
  $('sClaudeModel').value = s.claudeModel || '';
  $('sAgyModel').value = s.agyModel || '';
  $('sMagpieExe').value = s.magpieExe || '';
  $('sMagpieExe').placeholder = state.magpieExeFound || t('magpieExePlaceholder');
  $('sSyncMode').value = s.magpieSyncMode || 'trigger';
  $('sPollInterval').value = s.magpiePollIntervalSeconds || 60;
  updateSyncModeFields();
  $('sAutoSync').checked = s.autoSyncMagpie !== false;
  $('sBypass').checked = !!s.claudeBypass;
}
function updateSyncModeFields() {
  const trigger = $('sSyncMode').value === 'trigger';
  $('sPollInterval').disabled = trigger;
  $('sPollInterval').title = trigger ? t('pollIntervalTriggerHint') : '';
}
function updateAliasHint() {
  const a = $('addAlias').value.trim();
  const known = state && state.sshConfigHosts.includes(a);
  $('newHostFields').style.display = known ? 'none' : '';
  $('addAliasHint').textContent = known ? t('aliasKnown', { alias: a }) : t('aliasHint');
  $('addPasswordField').hidden = $('addAuth').value !== 'password';
}

async function refresh(force = false) {
  if (refreshing || exited) return;
  refreshing = true;
  try {
    const first = !state;
    state = await api('GET', '/api/state' + (force ? '?probe=1' : ''));
    if (first) fillSettings();
    render();
    latestLogs = await api('GET', '/api/logs');
    renderLogs();
  } catch (e) {
    $('magpieInfo').textContent = e.status === 401 ? t('sessionExpired') : t('backendDown', { error: e.message });
    $('magpieDot').className = 'dot err';
  } finally { refreshing = false; }
}

$('lang').onclick = () => {
  LANG = LANG === 'zh' ? 'en' : 'zh';
  localStorage.setItem(LANG_KEY, LANG);
  applyStatic();
  updateRepairModeHint();
  if (repairResult) showRepair(repairResult);
  if (backupPlan) showBackupPlan(backupPlan);
  if (state) {
    if (!state.magpieExeFound && !$('sMagpieExe').value) $('sMagpieExe').placeholder = t('magpieExePlaceholder');
    render();
    renderLogs();
  }
};
document.querySelectorAll('.sidebar button[data-view]').forEach(button => {
  button.addEventListener('click', () => activateView(button.dataset.view));
});
const THEME_KEY = 'magpie-ssh-theme';
function applyTheme(theme) {
  if (theme === 'dark' || theme === 'light') document.documentElement.setAttribute('data-theme', theme);
  else document.documentElement.removeAttribute('data-theme');
  $('theme').title = t('themeToggle');
}
applyTheme(localStorage.getItem(THEME_KEY));
$('theme').onclick = () => {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark'
    || (!document.documentElement.getAttribute('data-theme') && window.matchMedia('(prefers-color-scheme: dark)').matches);
  const next = isDark ? 'light' : 'dark';
  localStorage.setItem(THEME_KEY, next);
  applyTheme(next);
};
$('quickAutoSync').onchange = e => {
  const autoSyncMagpie = e.target.checked;
  $('sAutoSync').checked = autoSyncMagpie;
  act('settings', () => api('POST', '/api/settings', { autoSyncMagpie }), () => t('settingsSaved'));
};
$('sSyncMode').onchange = updateSyncModeFields;
$('refresh').onclick = () => refresh(true);
$('syncAll').onclick = () => act('syncAll', () => api('POST', '/api/sync/all'), r => {
  const ok = (r.results || []).filter(x => x.ok).length;
  const failures = (r.results || []).filter(x => !x.ok).map(x => x.alias + ': ' + x.error);
  return t('syncToast', { ok, total: (r.results || []).length, n: r.modelCount }) + (failures.length ? '\n' + failures.join('\n') : '');
});
$('allStart').onclick = () => act('all', () => api('POST', '/api/all/start'));
$('allStop').onclick = () => act('all', () => api('POST', '/api/all/stop'));
$('magpieStart').onclick = () => act('magpie', () => api('POST', '/api/magpie/start'), t('magpieStartedToast'));
$('addAlias').oninput = updateAliasHint;
$('addAuth').onchange = () => { $('addPassword').value = ''; updateAliasHint(); };
$('sshHostSelect').onchange = () => { if ($('sshHostSelect').value) { $('addAlias').value = $('sshHostSelect').value; updateAliasHint(); } };
$('scanSsh').onclick = () => act('sshScan', () => api('POST', '/api/ssh/rescan'));
$('addBtn').onclick = () => act('add', async () => {
  const body = {
    alias: $('addAlias').value.trim(),
    hostname: $('addHostname').value.trim(),
    user: $('addUser').value.trim(),
    port: Number($('addPort').value) || 22,
    remotePort: Number($('addRemotePort').value) || undefined,
    authMode: $('addAuth').value,
    password: $('addAuth').value === 'password' ? $('addPassword').value : undefined,
    identityFile: $('addAuth').value === 'key' ? $('addIdentity').value.trim() || undefined : undefined,
    autoStart: $('addAuto').checked,
  };
  $('addPassword').value = '';
  const r = await api('POST', '/api/hosts', body);
  if (r.login) { toast(t('addedOk', { alias: r.alias }), 'ok'); for (const id of ['addAlias', 'addHostname', 'addUser', 'addIdentity', 'addRemotePort']) $(id).value = ''; }
  else toast(t('addedNoLogin', { alias: r.alias, error: R(r.loginError) }), 'err');
});
$('saveSettings').onclick = () => {
  const bypassChanged = !!state && $('sBypass').checked !== !!state.settings.claudeBypass;
  const modelChanged = !!state && ['codexModel', 'claudeModel', 'agyModel'].some(key => $(key === 'codexModel' ? 'sCodexModel' : key === 'claudeModel' ? 'sClaudeModel' : 'sAgyModel').value.trim() !== (state.settings[key] || ''));
  const body = {
    localPort: Number($('sLocalPort').value), testModel: $('sTestModel').value, codexModel: $('sCodexModel').value,
    claudeModel: $('sClaudeModel').value, magpieExe: $('sMagpieExe').value,
    agyModel: $('sAgyModel').value,
    magpieSyncMode: $('sSyncMode').value,
    magpiePollIntervalSeconds: Number($('sPollInterval').value),
    autoSyncMagpie: $('sAutoSync').checked, claudeBypass: $('sBypass').checked,
  };
  act('settings', async () => {
    await api('POST', '/api/settings', body);
    if (!modelChanged || !state.hosts.length) return;
    const result = await api('POST', '/api/sync/all');
    const total = (result.results || []).length;
    const ok = (result.results || []).filter(item => item.ok).length;
    if (ok < total) throw new Error(t('modelSyncPartial', { ok, total }));
  }, () => t(modelChanged && state.hosts.length ? 'settingsSavedAndSynced' : bypassChanged ? 'settingsSavedBypass' : 'settingsSaved'));
};
$('keyCancel').onclick = () => $('keyDialog').close();
$('keyDialog').addEventListener('close', () => { $('keyPassword').value = ''; });

function openSshAuth(host) {
  if (authPending || $('authDialog').open) return;
  authAlias = host.alias;
  $('authHost').textContent = host.alias;
  $('authMode').value = host.authMode || 'key';
  $('authPassword').value = '';
  $('authResult').textContent = '';
  $('authPasswordField').hidden = $('authMode').value !== 'password';
  $('authDialog').showModal();
}
$('authMode').onchange = () => { $('authPassword').value = ''; $('authPasswordField').hidden = $('authMode').value !== 'password'; };
$('authCancel').onclick = () => $('authDialog').close();
$('authDialog').addEventListener('cancel', event => { if (authPending) event.preventDefault(); });
$('authDialog').addEventListener('close', () => { authAlias = null; $('authPassword').value = ''; });
$('authSubmit').onclick = async () => {
  if (authPending || !authAlias) return;
  const alias = authAlias, authMode = $('authMode').value;
  const password = authMode === 'password' ? $('authPassword').value : undefined;
  $('authPassword').value = '';
  authPending = true;
  for (const id of ['authSubmit', 'authCancel', 'authMode', 'authPassword']) $(id).disabled = true;
  $('authResult').textContent = t('adding');
  busy.add(alias + ':auth'); render();
  try {
    await api('POST', `/api/hosts/${enc(alias)}/auth`, { authMode, password, connect: true });
    $('authDialog').close();
    toast(t('sshAuthSaved'), 'ok');
  } catch (error) { $('authResult').textContent = error.message; }
  finally {
    authPending = false;
    for (const id of ['authSubmit', 'authCancel', 'authMode', 'authPassword']) $(id).disabled = false;
    busy.delete(alias + ':auth');
    await refresh();
  }
};

function openRepair(alias) {
  if ($('repairDialog').open) return;
  targetOptions($('repairTarget'), alias);
  selectRepairTarget(alias);
  $('repairDialog').showModal();
  $('repairSession').focus();
}
function selectRepairTarget(alias) {
  repairAlias = alias;
  repairPending = false;
  repairVerificationAvailable = alias !== LOCAL_TARGET;
  $('repairHost').textContent = targetLabel(alias);
  $('repairTargetHint').textContent = t(alias === LOCAL_TARGET ? 'repairLocalHint' : 'repairHint');
  $('repairTargetStatus').textContent = '';
  $('repairSession').value = '';
  $('repairError').value = '';
  $('repairVerify').checked = false;
  invalidateRepair();
  updateRepairModeHint();
  setRepairPending(false);
  $('repairSessions').replaceChildren();
  api('GET', `${codexApi(alias)}/codex-sessions`).then(r => {
    if (repairAlias !== alias) return;
    $('repairSessions').replaceChildren(...(r.sessions || []).map(s =>
      el('option', { value: s.id, label: s.name + ' · ' + s.at.slice(0, 10) + (s.archived ? ' · ' + t('archivedLabel') : '') })));
  }).catch(error => { if (repairAlias === alias) $('repairTargetStatus').textContent = error.message; });
  if (alias === LOCAL_TARGET) {
    $('repairVerify').disabled = true;
    api('GET', '/api/local/codex-status').then(status => {
      if (repairAlias !== alias) return;
      $('repairTargetStatus').textContent = t(status.clients?.length ? 'localCodexOccupied' : 'localCodexReady',
        { path: status.codexHome, pids: (status.clients || []).map(client => client.pid).join(', ') }) +
        (!status.binaryFound ? '\n' + t('localCodexBinaryMissing') : '');
      $('repairVerify').disabled = repairPending || !status.verificationAvailable;
      repairVerificationAvailable = status.verificationAvailable;
    }).catch(error => { if (repairAlias === alias) $('repairTargetStatus').textContent = error.message; });
  }
}
$('repairTarget').onchange = () => { if (!repairPending) selectRepairTarget($('repairTarget').value); };
$('localRepair').onclick = () => openRepair(LOCAL_TARGET);
$('localBackups').onclick = () => openBackups(LOCAL_TARGET);
function inferRepairMode(text) {
  const missingItem = /\bitem\b[\s\S]*not\s+found/i.test(text);
  const notStored = /\bstore\b['"]?\s*(?:=|:|(?:is\s+)?set\s+to)\s*false/i.test(text);
  if (/different\s+(?:(?:Azure|\*+)\s+)?OpenAI\s+resource/i.test(text) || (missingItem && notStored)) return 'combined';
  if (/encrypted\s+content[\s\S]*could\s+not\s+be\s+(?:verified|decrypted)/i.test(text)) return 'combined';
  return null;
}
function updateRepairModeHint() {
  const error = $('repairError').value.trim();
  $('repairModeHint').textContent = t(error ? inferRepairMode(error) ? 'repairErrorRecognized' :
    /\b429\b|rate[_ -]limit|too many requests|currently\s+experiencing\s+high\s+demand/i.test(error) ? 'repairTransientHint' : 'repairErrorUnknown' : 'repairCombinedHint');
}
function invalidateRepair() {
  repairResult = null;
  $('repairApply').disabled = repairPending || !$('repairSession').value.trim();
  $('repairDownload').hidden = true;
  $('repairOut').style.display = 'none';
  $('repairOut').textContent = '';
}
function setRepairPending(value) {
  repairPending = value;
  for (const id of ['repairTarget', 'repairSession', 'repairError', 'repairVerify', 'repairCancel', 'repairCheck', 'repairDownload', 'repairManageBackups']) $(id).disabled = value;
  $('repairVerify').disabled = value || !repairVerificationAvailable;
  $('repairApply').disabled = value || !$('repairSession').value.trim();
  $('repairApply').textContent = t(value ? 'repairBusy' : 'repairApply');
  if (repairAlias) {
    if (value) busy.add(repairAlias + ':repair');
    else busy.delete(repairAlias + ':repair');
    render();
  }
}
function showRepair(result) {
  repairResult = result;
  const out = $('repairOut');
  out.style.display = 'block';
  $('repairDownload').hidden = false;
  const r = result.report;
  if (!r) {
    out.textContent = t('repairStopped', { error: result.error || t('noOutput') });
    return false;
  }
  const c = r.counts || {};
  const completed = r.applied && !r.partial_apply;
  const changed = r.source_sha256 !== r.candidate_sha256;
  out.textContent = [
    t('repairSessionLine', { name: r.name || '', id: r.thread_id }),
    t('repairModeLine', { mode: t('repairModeCombined') }),
    r.history_segments ? t('repairHistorySegments', { n: r.history_segments }) : '',
    t(completed ? 'repairIdsCleared' : 'repairIdsPlanned', { n: c.server_item_ids_cleared || 0 }),
    t(completed ? 'repairCleared' : 'repairCipherPlanned', { n: c.reasoning_ciphertexts_cleared || 0 }),
    t(completed ? 'repairEmptyRemoved' : 'repairEmptyPlanned', { n: c.empty_reasoning_placeholders_removed || 0 }),
    c.encrypted_peer_parts_removed ? t(completed ? 'repairPeersRemoved' : 'repairPeersPlanned', { n: c.encrypted_peer_parts_removed }) : '',
    c.encrypted_peer_parts_preserved ? t('repairPeersKept', { n: c.encrypted_peer_parts_preserved }) : '',
    t('repairPreserved', { n: c.encrypted_compaction_records_preserved || 0 }),
    t(completed ? 'repairChanged' : 'repairChangesPlanned', { n: (c.changed_records || 0) + (c.empty_reasoning_records_removed || 0) }),
    r.partial_apply ? t('repairFilesPartial', { n: r.applied_files?.length || 0 }) : '',
    r.backup_directory ? t('repairBackupLine', { path: r.backup_directory }) : '',
    r.backup_directory ? t('repairReportLine', { path: r.backup_directory + '/report.json' }) : '',
    r.applied ? t(result.ok && !r.partial_apply && r.archived ? 'repairArchived' : result.ok && !r.partial_apply && c.encrypted_peer_parts_preserved ? 'repairKnownItemsDone' : result.ok && !r.partial_apply && r.reload_required ? 'repairLocalReopen' : result.ok && !r.partial_apply && r.resumed_thread_id ? 'repairDone' : 'repairAppliedPartial', { alias: targetLabel(repairAlias) }) : '',
    r.applied && r.verification === 'not_requested' ? t('repairUnverified') : '',
    r.verification === 'passed' ? t('repairVerified') : '',
    r.verification === 'failed' ? t('repairVerifyFailed') : '',
    !result.ok ? t('repairFailed', { error: result.error || t('noOutput') }) : '',
    result.ok && !r.applied ? t(changed ? 'repairCheckOk' : 'repairNothing') : '',
    r.backup_retention ? t('repairBackupRetention', { n: r.backup_retention.deletedCount || 0, size: formatBytes(r.backup_retention.deletedBytes) }) : '',
  ].filter(Boolean).join('\n');
}
$('repairSession').addEventListener('input', invalidateRepair);
$('repairError').addEventListener('input', updateRepairModeHint);
$('repairCheck').onclick = async () => {
  if (repairPending) return;
  const alias = repairAlias;
  const session = $('repairSession').value.trim();
  if (!session) { toast(t('repairNoSession'), 'err'); $('repairSession').focus(); return; }
  invalidateRepair();
  setRepairPending(true);
  try {
    const r = await api('POST', `${codexApi(alias)}/codex-repair`, { session });
    showRepair(r);
  } catch (e) { showRepair({ ok: false, error: e.message }); }
  finally { setRepairPending(false); }
};
$('repairApply').onclick = async () => {
  if (repairPending) return;
  const alias = repairAlias;
  const session = $('repairSession').value.trim();
  if (!session) { toast(t('repairNoSession'), 'err'); $('repairSession').focus(); return; }
  const inspectionId = repairResult?.inspectionId;
  invalidateRepair();
  setRepairPending(true);
  try {
    const r = await api('POST', `${codexApi(alias)}/codex-repair`, { session, apply: true, verify: $('repairVerify').checked, ...(inspectionId ? { inspectionId } : {}) });
    showRepair(r);
    if (r.ok && r.report?.applied) { toast(t(r.report.archived ? 'repairArchived' : r.report.counts?.encrypted_peer_parts_preserved ? 'repairKnownItemsDone' : r.report.reload_required ? 'repairLocalReopen' : 'repairDone', { alias: targetLabel(alias) }), 'ok'); refresh(); }
  } catch (e) { showRepair({ ok: false, error: e.message }); }
  finally { setRepairPending(false); }
};
$('repairDownload').onclick = () => {
  if (!repairResult) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(repairResult, null, 2)], { type: 'application/json' }));
  const link = el('a', { href: url, download: 'codex-history-repair-report.json' });
  link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
};
$('repairCancel').onclick = () => $('repairDialog').close();
$('repairDialog').addEventListener('cancel', e => { if (repairPending) e.preventDefault(); });
$('repairDialog').addEventListener('close', () => { repairAlias = null; });
$('repairManageBackups').onclick = () => { if (!repairPending) openBackups(repairAlias); };

function formatBytes(value) {
  let number = Number(value) || 0, unit = 0;
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  while (number >= 1024 && unit < units.length - 1) { number /= 1024; unit++; }
  return number.toLocaleString(LANG === 'zh' ? 'zh-CN' : 'en-US', { maximumFractionDigits: unit ? 1 : 0 }) + ' ' + units[unit];
}
function invalidateBackupPreview() {
  backupPlan = null;
  $('backupCleanup').disabled = true;
  $('backupClearAll').disabled = true;
  $('backupClearInfo').textContent = '';
  $('backupRows').replaceChildren();
  $('backupSummary').textContent = t('backupNeedPreview');
}
function setBackupPending(value) {
  backupPending = value;
  for (const id of ['backupTarget', 'backupClose', 'backupPreview']) $(id).disabled = value;
  $('backupCleanup').disabled = value || !backupPlan?.deleteCount;
  $('backupClearAll').disabled = value || !backupPlan?.clearAll?.ready || !backupPlan.clearAll.totalCount;
  $('backupPreview').textContent = t(value ? 'repairBusy' : 'backupPreview');
  if (backupAlias) {
    if (value) busy.add(backupAlias + ':backups');
    else busy.delete(backupAlias + ':backups');
    render();
  }
}
function showBackupPlan(plan) {
  backupPlan = plan;
  const all = plan.clearAll;
  const allSizes = new Map((all?.entries || []).map(entry => [entry.name, entry.bytes]));
  $('backupSummary').textContent = t('backupSummary', { total: plan.totalCount, size: formatBytes(all?.ready ? all.totalBytes : plan.totalBytes), n: plan.deleteCount, reclaim: formatBytes(plan.deleteBytes) });
  $('backupClearInfo').textContent = all?.ready ? t(all.totalCount ? 'backupClearSummary' : 'backupClearEmpty', { n: all.totalCount, size: formatBytes(all.totalBytes) }) : t('backupClearUnavailable', { error: all?.error || t('noOutput') });
  const reasons = { older: 'backupOlder', latest: 'backupLatest', incomplete: 'backupIncomplete', 'invalid-report': 'backupInvalidReport', 'unexpected-files': 'backupUnexpectedFiles', unrecognized: 'backupUnrecognized', unreadable: 'backupUnreadable' };
  $('backupRows').replaceChildren(...(plan.entries.length ? plan.entries.map(entry => el('tr', {},
    el('td', { class: 'mono' }, entry.name),
    el('td', {}, entry.threadName || entry.threadId || '—'),
    el('td', { style: 'white-space:nowrap' }, allSizes.has(entry.name) ? formatBytes(allSizes.get(entry.name)) : ['unrecognized', 'unreadable'].includes(entry.reason) ? '—' : formatBytes(entry.bytes)),
    el('td', {}, el('span', { class: 'badge ' + (entry.action === 'delete' ? 'warn' : '') }, t(reasons[entry.reason] || 'backupUnrecognized'))),
  )) : [el('tr', {}, el('td', { colspan: 4, class: 'muted' }, t('backupEmpty')))]));
  $('backupCleanup').disabled = backupPending || !plan.deleteCount;
  $('backupClearAll').disabled = backupPending || !all?.ready || !all.totalCount;
}
async function loadBackupPreview() {
  if (backupPending) return;
  invalidateBackupPreview();
  setBackupPending(true);
  try {
    const plan = await api('POST', `${codexApi(backupAlias)}/codex-backups/preview`, { keepPerSession: 1 });
    showBackupPlan(plan);
  } catch (error) { $('backupSummary').textContent = t('backupFailed', { error: error.message }); }
  finally { setBackupPending(false); }
}
function openBackups(alias) {
  if (!alias || $('backupDialog').open) return;
  targetOptions($('backupTarget'), alias);
  backupAlias = alias;
  $('backupHost').textContent = targetLabel(alias);
  $('backupResult').style.display = 'none';
  $('backupResult').textContent = '';
  $('backupDialog').showModal();
  loadBackupPreview();
}
$('backupTarget').onchange = () => {
  if (backupPending) return;
  backupAlias = $('backupTarget').value;
  $('backupHost').textContent = targetLabel(backupAlias);
  $('backupResult').style.display = 'none';
  loadBackupPreview();
};
$('backupPreview').onclick = loadBackupPreview;
async function deleteBackups(clearAll = false) {
  const selection = clearAll ? backupPlan?.clearAll : backupPlan;
  if (backupPending || !selection || (clearAll ? !selection.ready || !selection.totalCount : !selection.deleteCount)) return;
  if (!confirm(t(clearAll ? 'backupClearConfirm' : 'backupConfirm', { alias: targetLabel(backupAlias), n: clearAll ? selection.totalCount : selection.deleteCount, size: formatBytes(clearAll ? selection.totalBytes : selection.deleteBytes), path: selection.root }))) return;
  const previewId = backupPlan.previewId;
  backupPlan = null;
  setBackupPending(true);
  try {
    const result = await api('POST', `${codexApi(backupAlias)}/codex-backups/${clearAll ? 'clear' : 'cleanup'}`, { previewId });
    const lines = [];
    if (result.data) lines.push(t(clearAll ? 'backupClearDone' : 'backupDone', { n: result.data.deletedCount, files: result.data.deletedFiles ?? 0, links: result.data.deletedLinks ?? 0, size: formatBytes(result.data.deletedBytes), remaining: result.data.remainingCount ?? '—', remainingSize: result.data.remainingBytes == null ? '—' : formatBytes(result.data.remainingBytes) }));
    if (!result.ok) lines.push(t('backupFailed', { error: result.error }));
    for (const error of result.data?.errors || []) lines.push(`${error.name}: ${error.error}`);
    $('backupResult').style.display = 'block';
    $('backupResult').textContent = lines.join('\n');
    try {
      const plan = await api('POST', `${codexApi(backupAlias)}/codex-backups/preview`, { keepPerSession: 1 });
      showBackupPlan(plan);
    } catch (error) {
      $('backupResult').textContent += '\n' + t('backupPreviewFailed', { error: error.message });
      $('backupSummary').textContent = t('backupNeedPreview');
    }
  } catch (error) {
    $('backupResult').style.display = 'block';
    $('backupResult').textContent = t('backupFailed', { error: error.message });
  } finally { setBackupPending(false); }
}
$('backupCleanup').onclick = () => deleteBackups();
$('backupClearAll').onclick = () => deleteBackups(true);
$('backupClose').onclick = () => $('backupDialog').close();
$('backupDialog').addEventListener('cancel', event => { if (backupPending) event.preventDefault(); });
$('backupDialog').addEventListener('close', () => { backupAlias = null; backupPlan = null; });
$('keySubmit').onclick = () => {
  const password = $('keyPassword').value, alias = keyAlias;
  if (!password) { $('keyPassword').focus(); return; }
  $('keyDialog').close();
  act(alias + ':key', () => api('POST', `/api/hosts/${enc(alias)}/key`, { password }), t('keyDone', { alias }));
};
$('downloadLogs').onclick = () => {
  const text = latestLogs.map(l => `${new Date(l.t).toISOString()} [${l.alias || 'panel'}] ${eventText(l)}`).join('\n');
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const link = el('a', { href: url, download: 'magpie-panel-logs.txt' });
  link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
};
$('clearLogs').onclick = () => {
  if (!confirm(t('clearLogsConfirm'))) return;
  act('clearLogs', () => api('POST', '/api/logs/clear'), t('logsCleared'));
};
$('shutdown').onclick = async () => {
  if (!confirm(t('shutdownConfirm'))) return;
  try {
    await api('POST', '/api/shutdown');
    exited = true;
    $('hosts').replaceChildren(el('div', { class: 'card muted' }, t('exitedMsg')));
    $('magpieInfo').textContent = t('exitedInfo');
    document.querySelectorAll('button').forEach(b => { b.disabled = true; });
  } catch (e) { toast(e.message, 'err'); }
};

applyStatic();
refresh(true);
setInterval(() => { if (!document.hidden) refresh(); }, 15000);
