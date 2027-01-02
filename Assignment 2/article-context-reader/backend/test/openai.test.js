import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createLlm, toStrictSchema } from '../src/llm.js';
import { createApp } from '../src/app.js';
import { loadConfig, validateConfig, configWarnings } from '../src/config.js';
import { FINAL_TOOL, NOTES_TOOL } from '../src/prompts.js';
import { readLines } from '../src/stream.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = new TextEncoder();
const chunked = (str, size = 7) => (async function* () { const b = enc.encode(str); for (let i = 0; i < b.length; i += size) yield b.slice(i, i + size); })();
const streamRes = (str) => ({ ok: true, status: 200, headers: new Headers(), body: chunked(str) });
const reply = (status, body, headers = {}) => ({ ok: status < 400, status, headers: new Headers(headers), json: async () => body });
const completion = (content, extra = {}) => reply(200, { choices: [{ message: { content }, finish_reason: 'stop', ...extra }] });
const sse = (events) => events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
const delta = (content, extra = {}) => ({ choices: [{ delta: { content }, finish_reason: null, ...extra }] });

const ANSWER = { overview: 'The council approved a congestion fee starting in January after three years of study.', key_points: ['Fee is nine dollars', 'Revenue funds buses'], context: [{ term: 'Congestion pricing', kind: 'term', explanation: 'A fee for driving into busy areas.', confidence: 'high', uncertainty_note: null, wikipedia_title: null }], caveats: [] };
const ANSWER_JSON = JSON.stringify(ANSWER);
const ARTICLE = 'The city council met on Tuesday to discuss a new transit plan. '.repeat(12);

const ocfg = (extra = {}) => loadConfig({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test', LLM_RETRY_BASE_MS: '1', ...extra });

// ---- configuration --------------------------------------------------------------------------------

test('config: openai needs a key; defaults to gpt-6-luna; reasoning effort is only sent where it is accepted', () => {
  assert.ok(validateConfig(loadConfig({ LLM_PROVIDER: 'openai' })).some((p) => p.includes('OPENAI_API_KEY')));
  assert.deepEqual(validateConfig(ocfg()), []);
  const c = ocfg();
  assert.equal(c.openaiModel, 'gpt-6-luna');
  assert.equal(c.openaiBaseUrl, 'https://api.openai.com/v1');
  assert.equal(c.openaiReasoningEffort, 'none', 'gpt-6 models think by default: turn it off for summarising');
  assert.equal(ocfg({ OPENAI_MODEL: 'gpt-4o-mini' }).openaiReasoningEffort, undefined, 'gpt-4o-mini does not accept the parameter');
  assert.equal(ocfg({ OPENAI_REASONING_EFFORT: 'low' }).openaiReasoningEffort, 'low');
  assert.equal(ocfg({ OPENAI_REASONING_EFFORT: 'omit' }).openaiReasoningEffort, undefined);
  assert.equal(ocfg({ OPENAI_BASE_URL: 'https://proxy.example.com/v1/' }).openaiBaseUrl, 'https://proxy.example.com/v1');
});

test('config: gpt-4o-mini works but carries a deprecation warning; gpt-6-luna does not', () => {
  const w = configWarnings(ocfg({ OPENAI_MODEL: 'gpt-4o-mini' }));
  assert.equal(w.length, 1);
  assert.match(w[0], /2027-01-14/);
  assert.match(w[0], /gpt-6-luna/);
  assert.deepEqual(configWarnings(ocfg()), []);
  assert.deepEqual(configWarnings(loadConfig({ GEMINI_API_KEY: 'k' })), []);
});

// ---- strict schema conversion ---------------------------------------------------------------------

test('toStrictSchema: every object closed + fully required, optional fields nullable, original untouched', () => {
  const before = JSON.stringify(FINAL_TOOL.input_schema);
  for (const tool of [FINAL_TOOL, NOTES_TOOL]) {
    const strict = toStrictSchema(tool.input_schema);
    const check = (node, path = '$') => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'object') {
        assert.equal(node.additionalProperties, false, `${path} must set additionalProperties:false`);
        assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), `${path} must require every property`);
        Object.entries(node.properties).forEach(([k, v]) => check(v, `${path}.${k}`));
      }
      if (node.items) check(node.items, `${path}[]`);
    };
    check(strict);
  }
  const item = toStrictSchema(FINAL_TOOL.input_schema).properties.context.items;
  assert.deepEqual(item.properties.uncertainty_note.type, ['string', 'null'], 'optional → nullable');
  assert.deepEqual(item.properties.wikipedia_title.type, ['string', 'null']);
  assert.equal(item.properties.term.type, 'string', 'required stays plain');
  assert.equal(JSON.stringify(FINAL_TOOL.input_schema), before, 'the shared schema (used by other providers) is not mutated');
});

// ---- request shape --------------------------------------------------------------------------------

test('request: Chat Completions with strict json_schema, bearer key in the header only, no temperature', async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, init, body: JSON.parse(init.body) }; return completion(ANSWER_JSON); };
  const out = await createLlm(ocfg(), fetchImpl).callTool({ system: 'SYS', user: 'USR', tool: FINAL_TOOL });
  assert.equal(out.overview, ANSWER.overview);
  assert.equal(seen.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(seen.init.headers.authorization, 'Bearer sk-test');
  assert.ok(!seen.init.body.includes('sk-test'));
  assert.equal(seen.body.model, 'gpt-6-luna');
  assert.equal(seen.body.stream, false);
  assert.deepEqual(seen.body.messages, [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'USR' }]);
  assert.equal(seen.body.response_format.type, 'json_schema');
  assert.equal(seen.body.response_format.json_schema.strict, true);
  assert.equal(seen.body.response_format.json_schema.name, 'submit_summary');
  assert.equal(seen.body.response_format.json_schema.schema.additionalProperties, false);
  assert.equal(seen.body.max_completion_tokens, 4000);
  assert.equal(seen.body.reasoning_effort, 'none');
  assert.ok(!('temperature' in seen.body) && !('max_tokens' in seen.body));
});

test('request: gpt-4o-mini gets no reasoning_effort', async () => {
  let body;
  const fetchImpl = async (u, init) => { body = JSON.parse(init.body); return completion(ANSWER_JSON); };
  await createLlm(ocfg({ OPENAI_MODEL: 'gpt-4o-mini' }), fetchImpl).callTool({ system: 's', user: 'u', tool: FINAL_TOOL });
  assert.equal(body.model, 'gpt-4o-mini');
  assert.ok(!('reasoning_effort' in body));
});

test('null values from strict mode are cleaned by the sanitiser (optional fields come back as null)', async () => {
  const { sanitizeFinal } = await import('../src/validate.js');
  const final = sanitizeFinal(ANSWER);
  assert.equal(final.context[0].uncertaintyNote, '');
  assert.equal(final.context[0].wikipediaTitle, '');
});

// ---- streaming ------------------------------------------------------------------------------------

test('streaming: SSE deltas become cumulative text, [DONE] ends it, and the request asks for stream:true', async () => {
  let body;
  const fetchImpl = async (u, init) => {
    body = JSON.parse(init.body);
    const mid = Math.floor(ANSWER_JSON.length / 2);
    return streamRes(sse([{ choices: [{ delta: { role: 'assistant', content: '' } }] }, delta(ANSWER_JSON.slice(0, mid)), delta(ANSWER_JSON.slice(mid)), { choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]']));
  };
  const seen = [];
  const out = await createLlm(ocfg(), fetchImpl).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onText: (t) => seen.push(t) });
  assert.equal(body.stream, true);
  assert.deepEqual(out, ANSWER);
  assert.equal(seen[0], '', 'reset signal at the start of the attempt');
  assert.equal(seen.at(-1), ANSWER_JSON);
  assert.ok(seen.slice(1).every((t, i, a) => i === 0 || t.startsWith(a[i - 1])), 'only ever grows');
});

test('streaming: a mid-stream error is retried and the UI is told to discard the partial text', async () => {
  let n = 0;
  const fetchImpl = async () => (++n === 1
    ? streamRes(sse([delta('{"overview":"half'), { error: { message: 'The server had an error', type: 'server_error' } }]))
    : streamRes(sse([delta(ANSWER_JSON), '[DONE]'])));
  const seen = [];
  const out = await createLlm(ocfg(), fetchImpl).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onText: (t) => seen.push(t) });
  assert.deepEqual(out, ANSWER);
  assert.equal(n, 2);
  assert.equal(seen.filter((t) => t === '').length, 2, 'one reset per attempt');
});

// ---- adaptive parameters --------------------------------------------------------------------------

test('adapts once if the model rejects max_completion_tokens or reasoning_effort, and remembers', async () => {
  const bodies = [];
  const fetchImpl = async (u, init) => {
    const b = JSON.parse(init.body); bodies.push(b);
    if ('max_completion_tokens' in b) return reply(400, { error: { message: "Unsupported parameter: 'max_completion_tokens' is not supported with this model." } });
    if ('reasoning_effort' in b) return reply(400, { error: { message: "Unrecognized request argument supplied: reasoning_effort" } });
    return completion(ANSWER_JSON);
  };
  const llm = createLlm(ocfg({ LLM_MAX_RETRIES: '3' }), fetchImpl);
  assert.deepEqual(await llm.callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), ANSWER);
  assert.equal(bodies.length, 3);
  assert.ok('max_tokens' in bodies[2] && !('max_completion_tokens' in bodies[2]) && !('reasoning_effort' in bodies[2]));
  await llm.callTool({ system: 's', user: 'u', tool: FINAL_TOOL });
  assert.equal(bodies.length, 4, 'the next call goes straight to the accepted spelling');
});

// ---- errors ---------------------------------------------------------------------------------------

test('errors: bad key, missing model, no credit, rate limit, refusal and truncation each give a clear message', async () => {
  const run = (resp, extra = {}) => createLlm(ocfg(extra), async () => resp).callTool({ system: 's', user: 'u', tool: FINAL_TOOL });
  await assert.rejects(run(reply(401, { error: { message: 'Incorrect API key provided: sk-test' } })), (e) => /OPENAI_API_KEY/.test(e.publicMessage) && !e.publicMessage.includes('sk-test'));
  await assert.rejects(run(reply(404, { error: { message: 'model not found' } }), { OPENAI_MODEL: 'gpt-4o-mini' }), (e) => e.publicMessage.includes('gpt-4o-mini') && e.publicMessage.includes('gpt-6-luna'));

  let n = 0;
  const noCredit = createLlm(ocfg(), async () => { n++; return reply(429, { error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }); });
  await assert.rejects(noCredit.callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), (e) => /no remaining credit/.test(e.publicMessage));
  assert.equal(n, 1, 'out of credit is not retried');

  n = 0;
  const limited = createLlm(ocfg({ LLM_MAX_RETRIES: '1' }), async () => { n++; return reply(429, { error: { code: 'rate_limit_exceeded', message: 'Rate limit' } }, { 'retry-after': '0' }); });
  await assert.rejects(limited.callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), (e) => /rate limit/.test(e.publicMessage));
  assert.equal(n, 2, 'a real rate limit is retried');

  await assert.rejects(run(reply(200, { choices: [{ message: { content: null, refusal: "I can't help with that." }, finish_reason: 'stop' }] })), (e) => /declined/.test(e.publicMessage));
  await assert.rejects(run(completion('{"overview":"cut off', { finish_reason: 'length' }), { LLM_MAX_RETRIES: '0' }), (e) => /MAX_OUTPUT_TOKENS/.test(e.publicMessage));
});

test('network failures keep their cause; connection timeouts get the IPv4 hint', async () => {
  const connectTimeout = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) }); };
  await assert.rejects(createLlm(ocfg({ LLM_MAX_RETRIES: '0' }), connectTimeout).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }),
    (e) => e.message.includes('UND_ERR_CONNECT_TIMEOUT') && /dns-result-order=ipv4first/.test(e.publicMessage));
});

// ---- check() --------------------------------------------------------------------------------------

test('check(): valid key, model retirement date from OpenAI, static warning fallback, bad key, missing model', async () => {
  let seen;
  const ok = createLlm(ocfg(), async (u, init) => { seen = { u, init }; return reply(200, { id: 'gpt-6-luna', shutdown_date: null }); });
  const good = await ok.check();
  assert.equal(good.ok, true);
  assert.ok(!good.warning);
  assert.equal(seen.u, 'https://api.openai.com/v1/models/gpt-6-luna');
  assert.equal(seen.init.headers.authorization, 'Bearer sk-test');

  const iso = await createLlm(ocfg({ OPENAI_MODEL: 'gpt-4o-mini' }), async () => reply(200, { id: 'gpt-4o-mini', shutdown_date: '2027-01-14' })).check();
  assert.match(iso.warning, /shut down "gpt-4o-mini" on 2027-01-14|shut down .*2027-01-14/);
  const unix = await createLlm(ocfg({ OPENAI_MODEL: 'gpt-4o-mini' }), async () => reply(200, { id: 'x', shutdown_date: Date.UTC(2027, 0, 14) / 1000 })).check();
  assert.match(unix.warning, /2027-01-14/);
  const fallback = await createLlm(ocfg({ OPENAI_MODEL: 'gpt-4o-mini' }), async () => reply(200, { id: 'gpt-4o-mini' })).check();
  assert.match(fallback.warning, /2027-01-14/, 'static knowledge is used when the API does not say');

  assert.match((await createLlm(ocfg(), async () => reply(401, {})).check()).message, /OPENAI_API_KEY/);
  assert.match((await createLlm(ocfg(), async () => reply(404, {})).check()).message, /gpt-6-luna/);
  assert.match((await createLlm(ocfg(), async () => { throw new TypeError('fetch failed'); }).check()).message, /internet/);
});

// ---- real HTTP: silence-based timeout and the full pipeline ------------------------------------------

function fakeOpenAi({ pieces = 10, gapMs = 40, stallAfter = null, stallMs = 0 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      if (req.headers.authorization !== 'Bearer sk-test') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } })); }
      if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ id: 'gpt-6-luna', shutdown_date: null })); }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push({ url: req.url, body });
      const answer = body.response_format.json_schema.schema.required.includes('notes') ? JSON.stringify({ notes: ['The council voted.'], entities: [] }) : ANSWER_JSON;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const size = Math.ceil(answer.length / pieces);
      for (let i = 0, n = 0; i < answer.length; i += size, n++) {
        if (!res.destroyed) res.write(`data: ${JSON.stringify(delta(answer.slice(i, i + size)))}\n\n`);
        await sleep(stallAfter === n + 1 ? stallMs : gapMs);
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    requests, url: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  })));
}

test('timeout limits SILENCE, not total time: a slow steady stream succeeds, a stalled one fails clearly', async (t) => {
  const steady = await fakeOpenAi({ pieces: 10, gapMs: 70 });
  t.after(() => steady.close());
  const out = await createLlm(ocfg({ OPENAI_BASE_URL: steady.url, LLM_TIMEOUT_MS: '250', LLM_MAX_RETRIES: '0' })).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onText: () => {} });
  assert.equal(out.overview, ANSWER.overview);

  const stalled = await fakeOpenAi({ pieces: 10, gapMs: 20, stallAfter: 3, stallMs: 900 });
  t.after(() => stalled.close());
  await assert.rejects(
    createLlm(ocfg({ OPENAI_BASE_URL: stalled.url, LLM_TIMEOUT_MS: '250', LLM_MAX_RETRIES: '0' })).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onText: () => {} }),
    (e) => /stopped responding/.test(e.publicMessage),
  );
});

test('full pipeline over HTTP with a fake OpenAI: /health, streamed summary events, long article via streamed sections', async (t) => {
  const openai = await fakeOpenAi({ pieces: 8, gapMs: 30 });
  t.after(() => openai.close());
  const config = ocfg({ OPENAI_BASE_URL: openai.url, SINGLE_PASS_CHARS: '3000', CHUNK_CHARS: '1500' });
  const app = createApp({ config, llm: createLlm(config), lookup: null, log: () => {} });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { app.closeAllConnections?.(); app.close(r); }));
  const base = `http://127.0.0.1:${app.address().port}`;
  const stream = async (text) => {
    const res = await fetch(`${base}/api/summarize/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
    const events = [];
    for await (const l of readLines(res.body)) if (l.trim()) events.push(JSON.parse(l));
    return events;
  };

  const health = await (await fetch(`${base}/health`)).json();
  assert.deepEqual([health.provider, health.model, health.llm.ok], ['openai', 'gpt-6-luna', true]);

  const events = await stream(ARTICLE);
  assert.equal(events.at(-1).type, 'result');
  assert.equal(events.at(-1).summary.overview, ANSWER.overview);
  assert.ok(events.filter((e) => e.type === 'summary').length >= 3, 'live summary snapshots arrived');
  assert.equal(events.at(-1).context[0].term, 'Congestion pricing');
  assert.equal(openai.requests[0].body.stream, true);

  openai.requests.length = 0;
  const long = await stream(Array.from({ length: 40 }, (_, i) => `Paragraph ${i}. ` + 'The council debated at length. '.repeat(12)).join('\n\n'));
  const result = long.at(-1);
  assert.equal(result.type, 'result');
  assert.ok(result.meta.chunks > 1);
  assert.equal(openai.requests.length, result.meta.chunks + 1, 'one call per section + one merge');
  assert.ok(openai.requests.every((r) => r.body.stream === true), 'section calls stream too (silence-based timeout)');
});
