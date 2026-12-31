'use strict';

const CLOUD_DIRECT_TOOLS = Object.freeze(['codex', 'claude', 'agy', 'agy-gateway']);
const helperCodes = new Set(['gateway-auth', 'catalog-read', 'cli-unsupported', 'config-changed',
  'config-write', 'config-restore', 'commit-failed', 'operation-busy', 'recovery-conflict',
  'recovery-failed', 'recovery-blocked', 'rollback-failed', 'invalid-request']);
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isCloudDiagnosticCode = code => helperCodes.has(code) || code === 'daemon-failed' || code === 't3-failed';

// Preserve the configuration result for API clients while reporting runtime
// refresh failures consistently in the UI and the persisted event history.
function cloudOutcome(result) {
  const followup = result.daemon?.status === 'failed' ? 'daemon-failed' : result.t3?.status === 'failed' ? 't3-failed' : undefined;
  const errorCode = result.errorCode || result.results?.find(item => item.rollbackErrorCode)?.rollbackErrorCode ||
    result.results?.find(item => item.errorCode)?.errorCode || followup;
  const partial = result.results?.some(item => item.ok && !item.skipped && !item.rolledBack && !item.notRun && !item.rollbackError);
  const status = result.success && !followup ? 'OK' : partial ? 'PARTIAL' : 'FAILED';
  return { status, errorCode };
}

function cloudErrorText(value, key, fallback) {
  const text = typeof value === 'string' && value.trim() ? value : fallback;
  return (key ? text.split(key).join('[redacted]') : text).slice(0, 800);
}

// Accept only the helper's JSON envelope. SSH diagnostics may quote the request.
function cloudHelperResponse(result, request, makeError) {
  const line = result.out.trimEnd().split(/\r?\n/).at(-1);
  if (result.code !== 0 || !line?.startsWith('{')) {
    throw makeError(502, /NEED_PYTHON3/.test(result.out) ? 'helperNoPython' : 'cloudDirectTransport');
  }
  let response;
  try { response = JSON.parse(line); } catch { throw makeError(502, 'helperBad'); }
  if (response.ok === true) return response.data;
  const text = cloudErrorText(response.error, request.apiKey, '');
  if (!text) throw makeError(502, 'helperBad');
  const error = makeError(502, 'raw', { text });
  if (helperCodes.has(response.errorCode)) error.helperCode = response.errorCode;
  throw error;
}

/** Coordinate cloud-catalog application across selected SSH hosts.
 *
 * The service owns request validation, bounded fan-out and result shaping.
 * Filesystem, SSH, logging and Agent-specific behavior stay behind injected
 * dependencies so this flow can be tested without a real server.
 */
function createCloudDirectService({
  hostCount, getHost, locks, isAlias, validBase, isModel, loadSettings, saveSettings,
  makeError, message, renderError, nativeCall, refreshCodex, syncT3, saveData, log, now = Date.now,
  maxParallelHosts = 3,
}) {
  const dependencies = { hostCount, getHost, locks, isAlias, validBase, isModel, loadSettings, saveSettings,
    makeError, message, renderError, nativeCall, refreshCodex, syncT3, saveData, log };
  for (const [name, value] of Object.entries(dependencies)) {
    if (value === undefined || value === null) throw new TypeError('Missing cloud direct dependency: ' + name);
  }
  if (!Number.isSafeInteger(maxParallelHosts) || maxParallelHosts < 1) throw new TypeError('Invalid host concurrency');

  function errorText(value, key) {
    return cloudErrorText(value, key, message('helperBad'));
  }

  function nativeView(value, key) {
    if (!value || typeof value.active !== 'boolean') return null;
    return Object.fromEntries(['active', 'canRestore', 'conflict', 'configurationMismatch', 'changed', 'cloud',
      'provider', 'baseUrl', 'auth', 'mode', 'port', 'model', 'count'].filter(name => value[name] === null ||
        ['boolean', 'string', 'number'].includes(typeof value[name])).map(name => [name,
        typeof value[name] === 'string' && key ? value[name].split(key).join('[redacted]') : value[name]]));
  }

  async function run(operation, body, { requestId } = {}) {
    if (!['apply', 'restore', 'probe'].includes(operation)) throw makeError(400, 'cloudDirectInvalid');
    const { aliases, tools } = body || {};
    const probe = operation === 'probe';
    const selectedTools = probe ? [] : tools;
    const validToolSelection = probe
      ? tools === undefined || Array.isArray(tools) && tools.length === 0
      : Array.isArray(tools) && tools.length > 0 && new Set(tools).size === tools.length &&
        tools.every(tool => CLOUD_DIRECT_TOOLS.includes(tool));
    const aliasKeys = Array.isArray(aliases) ? aliases.map(alias => typeof alias === 'string' ? alias.toLowerCase() : alias) : [];
    if (!Array.isArray(aliases) || !aliases.length || aliases.length > hostCount() ||
        !aliases.every(alias => typeof alias === 'string' && isAlias(alias)) || new Set(aliasKeys).size !== aliases.length ||
        !validToolSelection ||
        (body.auth !== undefined && !['bearer', 'apiKey'].includes(body.auth))) {
      throw makeError(400, 'cloudDirectInvalid');
    }
    const hosts = aliases.map(getHost);
    const request = { action: 'cloud-direct', operation, tools: selectedTools };
    if (operation === 'apply' || probe) {
      const baseUrl = validBase(typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '');
      const suppliedKey = typeof body.apiKey === 'string' ? body.apiKey : '';
      if (!baseUrl || (suppliedKey && !/^[!-~]{1,4096}$/.test(suppliedKey))) throw makeError(400, 'cloudDirectInvalid');
      const saved = suppliedKey ? null : await loadSettings();
      const apiKey = suppliedKey || saved?.apiKey || '';
      if (!/^[!-~]{1,4096}$/.test(apiKey)) throw makeError(400, 'cloudDirectKeyRequired');
      if (!probe) await saveSettings({ baseUrl, apiKey });
      Object.assign(request, { baseUrl, apiKey });
    }

    const results = new Array(hosts.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(maxParallelHosts, hosts.length) }, async () => {
      while (next < hosts.length) {
        const index = next++;
        const host = hosts[index];
        const alias = host.alias;
        const result = results[index] = { alias, success: false };
        const busy = locks.has(alias);
        try {
          if (busy) { result.errorCode = 'operation-busy'; result.error = message('opBusy'); continue; }
          locks.add(alias);
          const reply = await nativeCall(alias, request);
          const validResults = probe
            ? reply?.results === undefined || (Array.isArray(reply.results) && reply.results.length === 0)
            : Array.isArray(reply?.results) && reply.results.length > 0 && reply.results.length <= selectedTools.length &&
              new Set(reply.results.map(item => item?.tool)).size === reply.results.length &&
              reply.results.every(item => selectedTools.includes(item?.tool) && typeof item.ok === 'boolean');
          const validCatalog = operation === 'restore' || (isCount(reply?.modelCount) && reply.modelCount > 0 &&
            typeof reply.catalogHash === 'string' && /^[a-f0-9]{64}$/.test(reply.catalogHash));
          if (reply?.operation !== operation || typeof reply.success !== 'boolean' || !validResults ||
              !validCatalog && operation !== 'probe') {
            throw makeError(502, 'helperBad');
          }
          result.modelCount = isCount(reply.modelCount) ? reply.modelCount : undefined;
          if (probe) {
            result.catalogHash = typeof reply.catalogHash === 'string' && /^[a-f0-9]{64}$/.test(reply.catalogHash)
              ? reply.catalogHash : undefined;
            result.success = reply.success && result.modelCount > 0 && !!result.catalogHash;
            if (!result.success) {
              result.errorCode = 'catalog-read';
              result.error = message('cloudDirectProbeInvalid');
            }
            continue;
          }
          if (operation === 'apply') result.catalogHash = reply.catalogHash;
          if (CLOUD_DIRECT_TOOLS.includes(reply.recoveredTool)) {
            result.recoveredTool = reply.recoveredTool;
            // Recovery may concern an Agent outside this selection. Drop its stale cached mode.
            if (host.native) delete host.native[reply.recoveredTool];
            if (host.nativeAt) delete host.nativeAt[reply.recoveredTool];
          }
          result.results = reply.results.map(item => {
            const entry = { tool: item.tool, ok: item.ok };
            if (item.skipped === true || item.data?.skipped === true && !item.data?.t3Bridge?.changed) entry.skipped = true;
            if (item.notRun === true) entry.notRun = true;
            if (helperCodes.has(item.errorCode)) entry.errorCode = item.errorCode;
            if (helperCodes.has(item.rollbackErrorCode)) entry.rollbackErrorCode = item.rollbackErrorCode;
            if (item.rolledBack === true) entry.rolledBack = true;
            if (item.rollbackError) entry.rollbackError = errorText(item.rollbackError, request.apiKey);
            if (item.error) entry.error = errorText(item.error, request.apiKey);
            if (entry.ok && !entry.skipped && !entry.notRun && !entry.rolledBack && !entry.rollbackError) {
              const value = item.data || {};
              const native = nativeView(value.native, request.apiKey);
              entry.data = { count: isCount(value.count) ? value.count : undefined,
                cacheCount: isCount(value.cacheCount) ? value.cacheCount : undefined,
                t3CacheCount: isCount(value.t3CacheCount) ? value.t3CacheCount : undefined,
                changed: operation === 'restore' || !!(value.changed || value.catalogChanged) };
              if (native) {
                host.native = { ...host.native, [entry.tool]: native };
                host.nativeAt = { ...host.nativeAt, [entry.tool]: now() };
              } else if (operation === 'restore' && value.restored) {
                host.native = { ...host.native, [entry.tool]: { active: false } };
                host.nativeAt = { ...host.nativeAt, [entry.tool]: now() };
              }
              if (host.magpieSync?.targets) {
                delete host.magpieSync.targets[entry.tool === 'agy-gateway' ? 'agyGateway' : entry.tool];
                if (value.t3Bridge?.changed) delete host.magpieSync.targets.t3;
              }
            }
            return entry;
          });
          result.success = reply.success && result.results.length === selectedTools.length &&
            result.results.every(item => item.ok && !item.notRun && !item.rolledBack && !item.rollbackError);
          const codex = result.results.find(item => item.tool === 'codex' && item.data);
          if (codex && (codex.data.changed || host.codexCatalogPending)) {
            host.codexCatalogPending = true;
            host.codexCatalogRefreshDeferred = false;
            host.codexCatalogEmpty = false;
            host.codexDaemon = null;
            result.daemon = await refreshCodex(alias);
          }
          if (operation === 'apply' && reply.results.some(item => item.ok && !item.skipped && !item.rolledBack &&
              !item.rollbackError && item.data?.t3Bridge?.cloud) && Array.isArray(reply.modelIds) &&
              reply.modelIds.length === result.modelCount && reply.modelIds.every(id => typeof id === 'string' && isModel(id))) {
            try {
              const t3 = await syncT3(alias, { models: reply.modelIds, catalogHash: reply.catalogHash }, { cloudDirect: true });
              result.t3 = { status: t3.skipped ? 'skipped' : 'done' };
            } catch (error) {
              result.t3 = { status: 'failed', error: errorText(renderError(error), request.apiKey) };
            }
          }
          saveData();
        } catch (error) {
          // The remote write may already have completed before a local follow-up
          // (status persistence or daemon refresh) fails. Report
          // the host as partial/failed so callers never mistake it for a clean
          // end-to-end success.
          result.success = false;
          if (helperCodes.has(error.helperCode)) result.errorCode = error.helperCode;
          else if (['helperBad', 'helperNoPython', 'cloudDirectTransport'].includes(error.msg?.key)) result.errorCode = error.msg.key;
          result.error = errorText(renderError(error), request.apiKey);
        } finally {
          if (!busy) locks.delete(alias);
          const diagnostic = cloudOutcome(result);
          result.outcome = diagnostic.status;
          log(alias, { operation, requestId, ...diagnostic });
        }
      }
    }));
    return { operation, success: results.every(result => result.success), results, ...(requestId && { requestId }) };
  }

  return Object.freeze({ run });
}

module.exports = { createCloudDirectService, cloudHelperResponse, CLOUD_DIRECT_TOOLS, isCloudDiagnosticCode };
