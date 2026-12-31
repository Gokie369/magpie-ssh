import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { Bridge, normalizeCatalog, routeRequest, stripHopByHopHeaders } from './agy-magpie-acp.mjs';

const catalog = normalizeCatalog({ data: [
  { id: 'auto/model-a', reasoning: true, reasoning_levels: ['low', 'high', 'max'], max_output_tokens: 8192 },
  { id: 'provider/model-b', reasoning: false, max_output_tokens: 32768 },
] });

test('catalog rejects malformed and empty responses and retains exact routing IDs', () => {
  assert.throws(() => normalizeCatalog({ models: [] }), /data array/);
  assert.throws(() => normalizeCatalog({ data: [{ id: 'bad?id' }] }), /no models/);
  assert.deepEqual([...catalog.keys()], ['magpie/auto/model-a', 'magpie/provider/model-b']);
});

test('generation uses selected Magpie route, effort and output limit without changing tool data', () => {
  const input = { contents: [{ role: 'user', parts: [{ text: 'Read my file' }] }], tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'object' } }] }], generationConfig: { maxOutputTokens: 65536, thinkingConfig: { thinkingBudget: 8192, includeThoughts: true } } };
  const before = structuredClone(input);
  const out = routeRequest('/v1beta/models/gemini-3.1-pro-preview:streamGenerateContent?alt=sse', input, { id: 'magpie/auto/model-a', effort: 'max' }, catalog);
  assert.equal(out.requestPath, '/v1beta/models/auto/model-a:streamGenerateContent?alt=sse');
  assert.deepEqual(out.data.generationConfig, { maxOutputTokens: 8192, thinkingConfig: { thinkingLevel: 'MAX', includeThoughts: true } });
  assert.deepEqual(out.data.tools, input.tools);
  assert.deepEqual(out.data.contents, input.contents);
  assert.deepEqual(input, before);
});

test('separate sessions route independently and nonreasoning models omit thinking controls', () => {
  const data = { generationConfig: { thinkingConfig: { thinkingBudget: -1 } } };
  const a = routeRequest('/v1beta/models/gemini-3.1-flash-lite:generateContent', data, { id: 'magpie/auto/model-a', effort: 'low' }, catalog);
  const b = routeRequest('/v1beta/models/gemini-3.1-flash-lite:generateContent', data, { id: 'magpie/provider/model-b' }, catalog);
  assert.match(a.requestPath, /auto\/model-a:/);
  assert.match(b.requestPath, /provider\/model-b:/);
  assert.equal(b.data.generationConfig.thinkingConfig, undefined);
  assert.ok(data.generationConfig.thinkingConfig);
});

test('thinking accepts alternate effort formats and respects an explicit reasoning opt-out', () => {
  const input = { generationConfig: { thinkingConfig: { thinkingBudget: 1024 } } };
  const select = { id: 'magpie/route', effort: 'high' };
  const request = model => routeRequest('/v1beta/models/native:generateContent', input, select,
    normalizeCatalog({ data: [{ id: 'route', ...model }] })).data.generationConfig.thinkingConfig;
  const info = { reasoning_levels: [], supported_reasoning_levels: ['low', { effort: 'high' }] };
  assert.equal(request(info).thinkingLevel, 'HIGH');
  assert.equal(request({ reasoning_levels: [{ effort: 'high' }] }).thinkingLevel, 'HIGH');
  assert.equal(request({ ...info, reasoning: false }), undefined);
});

test('native model choices, non-generation requests and countTokens retain their contract', () => {
  const data = { model: 'models/old', contents: [] };
  assert.equal(routeRequest('/v1beta/models/gemini-4-neon:generateContent', data, null, catalog).data, data);
  assert.equal(routeRequest('/files', data, { id: 'magpie/auto/model-a' }, catalog).data, data);
  const out = routeRequest('/v1beta/models/old:countTokens', data, { id: 'magpie/auto/model-a' }, catalog);
  assert.equal(out.data.model, 'models/auto/model-a');
  assert.equal(out.data.generationConfig, undefined);
});

test('hop-by-hop headers and connection-nominated headers are removed', () => {
  const headers = stripHopByHopHeaders({
    host: 'local', connection: 'keep-alive, x-private-hop', 'keep-alive': 'timeout=5',
    'x-private-hop': 'secret', 'content-type': 'application/json', 'content-length': '2',
  });
  assert.deepEqual(headers, { host: 'local', 'content-type': 'application/json', 'content-length': '2' });
});

test('cancellation notifications reach the native session without becoming requests', async () => {
  const writes = [];
  const b = new Bridge({ upstream: 'http://127.0.0.1:3425', binary: 'agy', args: ['acp'], emit: () => assert.fail('Notifications must not generate a response') });
  b.sessions.set('session-a', { write: m => writes.push(m) });
  const message = { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'session-a' } };
  await b.handle(message);
  assert.deepEqual(writes, [message]);
  assert.equal(Object.hasOwn(writes[0], 'id'), false);
});

test('T3 authentication keeps agy in Gemini gateway mode and routes the selected model', { timeout: 10000 }, async t => {
  const requests = [];
  const events = [];
  let currentModels = [...catalog.values()];
  const previousApiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'must-not-leak-to-child';
  const upstream = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: currentModels }));
    let body = '';
    for await (const part of req) body += part;
    requests.push({ path: req.url, headers: req.headers, body: JSON.parse(body) });
    res.end('{}');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  // Simulate the native ACP client. A second authenticate would select its SDK.
  const client = `
    const env = process.env;
    let direct = false;
    require('readline').createInterface({input:process.stdin}).on('line', async line => {
      const {id,method,params={}} = JSON.parse(line);
      let result = {};
      if (method === 'initialize') result = { protocol: env.AGY_LLM_GATEWAY_WIRE_PROTOCOL, args: process.argv, apiKeyMissing: env.GEMINI_API_KEY == null };
      if (method === 'authenticate') direct = true;
      if (method === 'session/new') {
        const ids = ['gemini-next', 'auto/model-a', 'magpie/auto/model-a'];
        result = { sessionId:'one', configOptions:[{id:'model',options:ids.map(value => ({value, name:value}))}],
          models: {availableModels:ids.map(modelId => ({modelId}))} };
      }
      if (method === 'session/prompt') {
        const url = env.AGY_LLM_GATEWAY_URL + '/v1beta/models/initial:streamGenerateContent?alt=sse';
        let response;
        if (params.invalidJson) response = await fetch(url, {method:'POST', body:'{', headers:{'content-type':'application/json'}});
        else if (params.compressed) response = await fetch(url, {method:'POST', body:'{}', headers:{'content-type':'application/json','content-encoding':'gzip'}});
        else if (params.doubleRequest) {
          await fetch(url, {method:'POST', body:'{}'});
          await new Promise(resolve => setTimeout(resolve, params.delay));
          response = await fetch(url, {method:'POST', body:'{}'});
        }
        else response = await fetch(url, {method:'POST', body:'{}', headers:{
          'user-agent':direct ? 'direct-client' : 'native-gateway-test',
          authorization:'Bearer ' + env.AGY_LLM_GATEWAY_API_KEY
        }});
        const responseBody = await response.text();
        if (params.invalidJson || params.compressed) result = { status: response.status, body: responseBody };
      }
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
    });
  `;
  const bridge = new Bridge({ upstream: 'http://127.0.0.1:' + upstream.address().port, apiKey: 'test-key',
    binary: process.execPath, args: ['-e', client, '--', 'acp'], emit: message => events.push(message) });
  t.after(() => {
    bridge.close(); upstream.close();
    if (previousApiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousApiKey;
  });
  const init = await bridge.dispatch('initialize', {});
  assert.equal(init.protocol, 'genai');
  assert.equal(init.apiKeyMissing, true);
  assert.deepEqual(init.args.slice(-2), ['--cli_dir_name', 'magpie-gateway']);
  await bridge.dispatch('authenticate', { methodId: 'gemini-api-key' });
  const { sessionId, models, configOptions: initial } = await bridge.dispatch('session/new', {});
  assert.deepEqual(models.availableModels.map(m => m.modelId), [...catalog.keys(), 'gemini-next']);
  assert.deepEqual(initial.find(o => o.id === 'model').options.map(o => o.value), [...catalog.keys(), 'gemini-next']);
  const set = (configId, value) => bridge.dispatch('session/set_config_option', { sessionId, configId, value });
  await set('model', 'magpie/provider/model-b');
  await bridge.dispatch('session/prompt', { sessionId });
  await set('model', 'magpie/auto/model-a');
  const { configOptions } = await set('thought_level', 'high');
  assert.equal(configOptions.find(o => o.id === 'thought_level').currentValue, 'high');
  await bridge.dispatch('session/prompt', { sessionId });
  assert.deepEqual(requests.map(r => r.path), [
    '/v1beta/models/provider/model-b:streamGenerateContent?alt=sse',
    '/v1beta/models/auto/model-a:streamGenerateContent?alt=sse',
  ]);
  assert.equal(requests[1].headers['user-agent'], 'native-gateway-test');
  assert.equal(requests[1].headers.authorization, 'Bearer test-key');
  assert.equal(requests[1].headers['x-api-key'], undefined);
  assert.equal(requests[1].body.generationConfig.thinkingConfig.thinkingLevel, 'HIGH');
  const inFlight = bridge.dispatch('session/prompt', { sessionId, doubleRequest: true, delay: 80 });
  while (requests.length < 3) await new Promise(resolve => setTimeout(resolve, 5));
  currentModels = [{ id: 'provider/model-b', reasoning: false, max_output_tokens: 32768 }];
  assert.equal(await bridge.refreshCatalog(true), true);
  assert.deepEqual([...bridge.catalog.keys()], ['magpie/provider/model-b']);
  await inFlight;
  assert.deepEqual(requests.slice(2).map(request => request.path), [
    '/v1beta/models/auto/model-a:streamGenerateContent?alt=sse',
    '/v1beta/models/auto/model-a:streamGenerateContent?alt=sse',
  ], 'an in-flight turn keeps the catalog snapshot it started with');
  assert.ok(events.some(message => message.method === 'session/update'), 'active sessions receive refreshed model options');
  await assert.rejects(bridge.dispatch('session/prompt', { sessionId }), /no longer available/);
  currentModels = [];
  assert.equal(await bridge.refreshCatalog(true), true);
  assert.equal(bridge.catalog.size, 0, 'an empty inventory clears stale models');
  currentModels = [...catalog.values()];
  assert.equal(await bridge.refreshCatalog(true), true);
  assert.equal((await bridge.dispatch('session/prompt', { sessionId, invalidJson: true })).status, 400);
  assert.equal((await bridge.dispatch('session/prompt', { sessionId, compressed: true })).status, 415);
});
