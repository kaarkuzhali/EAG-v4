import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createLlm } from '../src/llm.js';
import { createApp } from '../src/app.js';
import { loadConfig, validateConfig } from '../src/config.js';
import { FINAL_TOOL, NOTES_TOOL } from '../src/prompts.js';

const cfg = (extra = {}) => loadConfig({ GEMINI_API_KEY: 'test-key', LLM_RETRY_BASE_MS: '1', ...extra });
const reply = (status, body) => ({ ok: status < 400, status, headers: new Headers(), json: async () => body });
const ok = (text, extra = {}) => reply(200, { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP', ...extra }] });
const FINAL_JSON = '{"overview":"ok","key_points":["a"],"context":[],"caveats":[]}';

test('Gemini is the default provider, with Flash model and sensible limits', () => {
  const c = cfg();
  assert.equal(c.provider, 'gemini');
  assert.equal(c.geminiModel, 'gemini-3.8-flash');
  assert.equal(c.mapConcurrency, 2);
  assert.ok(c.maxOutputTokens >= 8192);
  assert.deepEqual(validateConfig(c), []);
  assert.equal(loadConfig({ GOOGLE_API_KEY: 'g' }).geminiApiKey, 'g', 'GOOGLE_API_KEY is accepted too');
});

test('request shape: key in header (not URL/body), system instruction, JSON-schema response format', async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, init, body: JSON.parse(init.body) }; return ok(FINAL_JSON); };
  const out = await createLlm(cfg(), fetchImpl).callTool({ system: 'SYS', user: 'USR', tool: FINAL_TOOL });
  assert.equal(out.overview, 'ok');
  assert.equal(seen.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
  assert.equal(seen.init.headers['x-goog-api-key'], 'test-key');
  assert.ok(!seen.url.includes('test-key') && !seen.init.body.includes('test-key'));
  assert.equal(seen.body.systemInstruction.parts[0].text, 'SYS');
  assert.equal(seen.body.contents[0].parts[0].text, 'USR');
  assert.equal(seen.body.contents[0].role, 'user');
  assert.deepEqual(seen.body.generationConfig.responseFormat, { text: { mimeType: 'APPLICATION_JSON', schema: FINAL_TOOL.input_schema } });
  assert.equal(seen.body.generationConfig.maxOutputTokens, 8192);
  assert.equal('temperature' in seen.body.generationConfig, false);
});

test('falls back once to the older field names if the API rejects responseFormat, then remembers', async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body); bodies.push(body);
    if (body.generationConfig.responseFormat) return reply(400, { error: { message: 'Invalid JSON payload received. Unknown name "responseFormat" at generation_config' } });
    return ok(FINAL_JSON);
  };
  const llm = createLlm(cfg(), fetchImpl);
  assert.equal((await llm.callTool({ system: 's', user: 'u', tool: FINAL_TOOL })).overview, 'ok');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(bodies[1].generationConfig.responseJsonSchema, FINAL_TOOL.input_schema);
  await llm.callTool({ system: 's', user: 'u', tool: NOTES_TOOL });
  assert.equal(bodies.length, 3, 'next call goes straight to the older spelling');
  assert.ok(bodies[2].generationConfig.responseJsonSchema);
});

test('ignores "thought" parts and joins answer parts', async () => {
  const fetchImpl = async () => reply(200, { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Let me think…', thought: true }, { text: '{"notes":["a",' }, { text: '"b"],"entities":[]}' }] } }] });
  const out = await createLlm(cfg(), fetchImpl).callTool({ system: 's', user: 'u', tool: NOTES_TOOL });
  assert.deepEqual(out.notes, ['a', 'b']);
});

test('retries 429 then succeeds; gives a rate-limit message if it keeps failing', async () => {
  let n = 0;
  const flaky = async () => (++n < 2 ? reply(429, { error: { message: 'quota' } }) : ok(FINAL_JSON));
  assert.equal((await createLlm(cfg(), flaky).callTool({ system: 's', user: 'u', tool: FINAL_TOOL })).overview, 'ok');
  assert.equal(n, 2);

  n = 0;
  const always = async () => { n++; return reply(429, { error: { message: 'quota' } }); };
  await assert.rejects(createLlm(cfg({ LLM_MAX_RETRIES: '2' }), always).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), (e) => /rate limit/.test(e.publicMessage));
  assert.equal(n, 3, '1 try + 2 retries');
});

test('bad key, missing model: clear messages, no retries, key never echoed', async () => {
  let n = 0;
  const badKey = async () => { n++; return reply(400, { error: { message: 'API key not valid. Please pass a valid API key.' } }); };
  await assert.rejects(createLlm(cfg(), badKey).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), (e) => e.publicMessage.includes('GEMINI_API_KEY') && !e.publicMessage.includes('test-key'));
  assert.equal(n, 1);
  const noModel = async () => reply(404, { error: { message: 'models/x is not found' } });
  await assert.rejects(createLlm(cfg({ GEMINI_MODEL: 'nope-flash' }), noModel).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), (e) => e.publicMessage.includes('nope-flash'));
});

test('blocked prompts, truncated output and invalid JSON produce specific messages', async () => {
  const blocked = async () => reply(200, { promptFeedback: { blockReason: 'SAFETY' } });
  await assert.rejects(createLlm(cfg(), blocked).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), (e) => /declined.*SAFETY/.test(e.publicMessage));
  const cut = async () => ok('{"overview":"cut off', { finishReason: 'MAX_TOKENS' });
  await assert.rejects(createLlm(cfg(), cut).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), (e) => /MAX_OUTPUT_TOKENS/.test(e.publicMessage));
  const junk = async () => ok('Here you go!');
  await assert.rejects(createLlm(cfg(), junk).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), (e) => /valid JSON/.test(e.publicMessage));
});

test('timeouts and cancellation', async () => {
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('x'), { name: 'AbortError' }))));
  await assert.rejects(createLlm(cfg({ LLM_TIMEOUT_MS: '20', LLM_MAX_RETRIES: '1' }), hang).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), (e) => /too long/.test(e.publicMessage));
  const ac = new AbortController(); ac.abort();
  await assert.rejects(createLlm(cfg(), hang).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, signal: ac.signal }), /cancelled/);
});

test('check(): works / bad key / missing model / offline, and sends the key as a header', async () => {
  let headers;
  const good = async (url, init) => { headers = init.headers; return reply(200, { name: 'models/gemini-3.8-flash' }); };
  assert.equal((await createLlm(cfg(), good).check()).ok, true);
  assert.equal(headers['x-goog-api-key'], 'test-key');
  assert.match((await createLlm(cfg(), async () => reply(403, {})).check()).message, /GEMINI_API_KEY/);
  assert.match((await createLlm(cfg(), async () => reply(404, {})).check()).message, /gemini-3.8-flash/);
  assert.match((await createLlm(cfg(), async () => { throw new TypeError('fetch failed'); }).check()).message, /internet/);
});

// ---- full path over real HTTP against a fake Gemini server ------------------------------------

function fakeGemini() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.headers['x-goog-api-key'] !== 'test-key') { res.statusCode = 403; return res.end(JSON.stringify({ error: { message: 'bad key' } })); }
      if (req.method === 'GET') return res.end(JSON.stringify({ name: 'models/gemini-3.8-flash' }));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      seen.push({ url: req.url, body });
      const schema = body.generationConfig.responseFormat.text.schema;
      const out = schema.required.includes('notes')
        ? { notes: ['The section covers the council vote.'], entities: [] }
        : { overview: 'A city adopts congestion pricing.', key_points: ['Fee starts in January.'], context: [{ term: 'Congestion pricing', kind: 'term', explanation: 'A fee for driving in busy zones.', confidence: 'high', wikipedia_title: 'Congestion pricing' }], caveats: [] };
      const payload = { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(out) }] } }] };
      if (req.url.includes(':streamGenerateContent')) { res.setHeader('content-type', 'text/event-stream'); return res.end(`data: ${JSON.stringify(payload)}\r\n\r\n`); }
      res.end(JSON.stringify(payload));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ seen, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}

test('end to end through the HTTP API with a fake Gemini: /health, single pass, chunked, wrong key', async (t) => {
  const gemini = await fakeGemini();
  t.after(() => gemini.close()); // runs even when an assertion fails
  const mk = (extra = {}) => {
    const config = cfg({ GEMINI_API_BASE: gemini.url, SINGLE_PASS_CHARS: '3000', CHUNK_CHARS: '1500', ...extra });
    return createApp({ config, llm: createLlm(config), lookup: null, log: () => {} });
  };
  const app = mk();
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}`;
  const post = (text) => fetch(`${base}/api/summarize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
  try {
    const health = await (await fetch(`${base}/health`)).json();
    assert.deepEqual([health.provider, health.model, health.llm.ok], ['gemini', 'gemini-3.8-flash', true]);

    const short = await (await post('The council met to discuss the plan. '.repeat(20))).json();
    assert.equal(short.summary.overview, 'A city adopts congestion pricing.');
    assert.equal(short.meta.chunks, 1);
    assert.equal(short.context[0].term, 'Congestion pricing');
    assert.equal(gemini.seen.length, 1);
    assert.ok(gemini.seen[0].url.includes('gemini-3.8-flash:generateContent'));

    gemini.seen.length = 0;
    const long = await (await post(Array.from({ length: 40 }, (_, i) => `Paragraph ${i}. ` + 'The council debated at length. '.repeat(12)).join('\n\n'))).json();
    assert.ok(long.meta.chunks > 1);
    assert.equal(gemini.seen.length, long.meta.chunks + 1, 'one call per chunk + one reduce');
  } finally { await new Promise((r) => app.close(r)); }

  // wrong key → actionable message, no key leaked
  const bad = mk({ GEMINI_API_KEY: 'wrong-key' });
  await new Promise((r) => bad.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${bad.address().port}/api/summarize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'x'.repeat(400) }) });
    assert.equal(res.status, 502);
    const msg = (await res.json()).error.message;
    assert.ok(msg.includes('GEMINI_API_KEY') && !msg.includes('wrong-key'));
  } finally { await new Promise((r) => { bad.closeAllConnections?.(); bad.close(r); }); }
});
