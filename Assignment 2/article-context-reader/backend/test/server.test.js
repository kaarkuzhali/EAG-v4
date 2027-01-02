import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createLlm } from '../src/llm.js';
import { loadConfig, validateConfig } from '../src/config.js';
import { UpstreamError } from '../src/errors.js';

const silent = () => {};
const article = 'The city council met on Tuesday to discuss a new transit plan. '.repeat(10);

async function start(overrides = {}, llmOverride) {
  const config = { ...loadConfig({ LLM_PROVIDER: 'mock' }), ...overrides };
  const server = createApp({ config, llm: llmOverride ?? createLlm(config), lookup: null, log: silent });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}
const post = (base, body, headers = {}) =>
  fetch(`${base}/api/summarize`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('health + happy path with the mock provider', async () => {
  const s = await start();
  try {
    const health = await (await fetch(`${s.base}/health`)).json();
    assert.deepEqual([health.ok, health.provider], [true, 'mock']);

    const res = await post(s.base, { text: article, title: 'Transit', url: 'https://example.com/x' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), null, 'no CORS headers');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const data = await res.json();
    assert.ok(data.summary.overview.startsWith('[MOCK]'));
    assert.ok(Array.isArray(data.context) && Array.isArray(data.caveats));
  } finally { await s.close(); }
});

test('input validation errors', async () => {
  const s = await start({ maxBodyBytes: 5000 });
  try {
    assert.equal((await post(s.base, '{not json')).status, 400);
    assert.equal((await post(s.base, { text: 'tiny' })).status, 400);
    assert.equal((await post(s.base, { text: 'x'.repeat(6000) })).status, 413);
    const wrongType = await fetch(`${s.base}/api/summarize`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hi' });
    assert.equal(wrongType.status, 415);
    assert.equal((await fetch(`${s.base}/nope`)).status, 404);
  } finally { await s.close(); }
});

test('access token is enforced when configured', async () => {
  const s = await start({ accessToken: 's3cret' });
  try {
    assert.equal((await post(s.base, { text: article })).status, 401);
    assert.equal((await post(s.base, { text: article }, { authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await fetch(`${s.base}/health`)).status, 401);
    assert.equal((await post(s.base, { text: article }, { authorization: 'Bearer s3cret' })).status, 200);
  } finally { await s.close(); }
});

test('rate limiting returns 429 with Retry-After', async () => {
  const s = await start({ rateLimitPerMin: 2 });
  try {
    assert.equal((await post(s.base, { text: article })).status, 200);
    assert.equal((await post(s.base, { text: article })).status, 200);
    const limited = await post(s.base, { text: article });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  } finally { await s.close(); }
});

test('upstream failures become a clean 502 without leaking details', async () => {
  const s = await start({}, { provider: 'x', model: 'x', callTool: async () => { throw new UpstreamError('secret internal detail', { status: 500 }); } });
  try {
    const res = await post(s.base, { text: article });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.code, 'upstream_error');
    assert.ok(!JSON.stringify(body).includes('secret internal detail'));
  } finally { await s.close(); }
});

test('mock failure trigger exercises the error path', async () => {
  const s = await start();
  try { assert.equal((await post(s.base, { text: `${article} MOCK_FAIL` })).status, 502); }
  finally { await s.close(); }
});

test('Anthropic client: forced tool call, retry on 529, then success', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body), headers: init.headers });
    if (seen.length === 1) return { ok: false, status: 529, headers: new Headers(), json: async () => ({ error: { message: 'overloaded' } }) };
    return { ok: true, status: 200, json: async () => ({ content: [{ type: 'tool_use', name: 'submit_summary', input: { overview: 'ok' } }] }) };
  };
  const config = { ...loadConfig({ LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k', LLM_RETRY_BASE_MS: '1' }) };
  const llm = createLlm(config, fetchImpl);
  const out = await llm.callTool({ system: 's', user: 'u', tool: { name: 'submit_summary', input_schema: {} } });
  assert.equal(out.overview, 'ok');
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0].body.tool_choice, { type: 'tool', name: 'submit_summary' });
  assert.equal(seen[0].headers['x-api-key'], 'k');
  assert.ok(seen[0].url.endsWith('/v1/messages'));
});

test('Anthropic client: does not retry a 400', async () => {
  let n = 0;
  const fetchImpl = async () => { n++; return { ok: false, status: 400, headers: new Headers(), json: async () => ({ error: { message: 'bad' } }) }; };
  const llm = createLlm(loadConfig({ LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k', LLM_RETRY_BASE_MS: '1' }), fetchImpl);
  await assert.rejects(llm.callTool({ system: 's', user: 'u', tool: { name: 't', input_schema: {} } }), /400/);
  assert.equal(n, 1);
});

test('config validation', () => {
  assert.ok(validateConfig(loadConfig({})).some((p) => p.includes('GEMINI_API_KEY')), 'default provider is Gemini and needs a key');
  assert.deepEqual(validateConfig(loadConfig({ GEMINI_API_KEY: 'k' })), []);
  assert.deepEqual(validateConfig(loadConfig({ LLM_PROVIDER: 'ollama' })), [], 'Ollama needs no key');
  assert.ok(validateConfig(loadConfig({ LLM_PROVIDER: 'anthropic' })).some((p) => p.includes('ANTHROPIC_API_KEY')));
  assert.ok(validateConfig(loadConfig({ LLM_PROVIDER: 'ollama', OLLAMA_NUM_CTX: '2048' })).some((p) => p.includes('OLLAMA_NUM_CTX')), 'context window too small for the chunk sizes');
  assert.ok(validateConfig(loadConfig({ LLM_PROVIDER: 'nope' })).some((p) => p.includes('LLM_PROVIDER')));
  assert.deepEqual(validateConfig(loadConfig({ LLM_PROVIDER: 'mock' })), []);
  assert.ok(validateConfig(loadConfig({ LLM_PROVIDER: 'mock', HOST: '0.0.0.0' })).some((p) => p.includes('EXTENSION_TOKEN')));
});

test('client hang-up cancels the model call and is logged as a disconnect, not an upstream error', async () => {
  const events = [];
  let sawAbort = false;
  const slowLlm = {
    provider: 'x', model: 'x',
    callTool: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => { sawAbort = true; reject(new UpstreamError('Request cancelled.')); })),
  };
  const config = { ...loadConfig({ LLM_PROVIDER: 'mock' }) };
  const server = createApp({ config, llm: slowLlm, lookup: null, log: (event) => events.push(event) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const ac = new AbortController();
    const req = fetch(`http://127.0.0.1:${server.address().port}/api/summarize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: article }), signal: ac.signal }).catch(() => {});
    setTimeout(() => ac.abort(), 100);
    await req;
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(sawAbort, 'model call was cancelled');
    assert.deepEqual(events.filter((e) => e !== 'legacy_endpoint'), ['client_disconnected']);
  } finally { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); }
});

test('the old non-streaming endpoint logs a hint that the extension build is out of date', async () => {
  const events = [];
  const config = { ...loadConfig({ LLM_PROVIDER: 'mock', MOCK_STREAM_DELAY_MS: '0' }) };
  const server = createApp({ config, llm: createLlm(config), lookup: null, log: (event, fields) => events.push({ event, ...fields }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/summarize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: article }) });
    assert.equal(res.status, 200);
    const legacy = events.find((e) => e.event === 'legacy_endpoint');
    assert.ok(legacy && /reload it at chrome:\/\/extensions/.test(legacy.note));
  } finally { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); }
});
