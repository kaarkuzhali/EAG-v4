import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createLlm } from '../src/llm.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { FINAL_TOOL, NOTES_TOOL } from '../src/prompts.js';

const cfg = (extra = {}) => loadConfig({ LLM_PROVIDER: 'ollama', LLM_RETRY_BASE_MS: '1', ...extra });
const json = (status, body) => ({ ok: status < 400, status, json: async () => body });

test('defaults for a local model: small chunks, no parallelism, big timeout, sized context', () => {
  const c = cfg();
  assert.equal(c.provider, 'ollama');
  assert.equal(c.mapConcurrency, 1);
  assert.ok(c.chunkChars <= 12_000 && c.llmTimeoutMs >= 300_000 && c.ollamaNumCtx >= 16384);
  assert.equal(c.ollamaBaseUrl, 'http://127.0.0.1:11434');
  assert.equal(cfg({ OLLAMA_BASE_URL: 'myhost:11434/' }).ollamaBaseUrl, 'http://myhost:11434');
});

test('request shape: schema as `format`, non-streaming, explicit context window', async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, body: JSON.parse(init.body) }; return json(200, { message: { content: '{"overview":"ok","key_points":[],"context":[],"caveats":[]}' } }); };
  const out = await createLlm(cfg({ OLLAMA_MODEL: 'qwen2.5:14b' }), fetchImpl).callTool({ system: 'SYS', user: 'USR', tool: FINAL_TOOL });
  assert.equal(out.overview, 'ok');
  assert.ok(seen.url.endsWith('/api/chat'));
  assert.equal(seen.body.model, 'qwen2.5:14b');
  assert.equal(seen.body.stream, false);
  assert.deepEqual(seen.body.format, FINAL_TOOL.input_schema);
  assert.equal(seen.body.options.num_ctx, 16384);
  assert.equal(seen.body.messages[0].role, 'system');
  assert.ok(seen.body.messages[0].content.includes('submit_summary'));
  assert.equal(seen.body.messages[1].content, 'USR');
});

test('tolerates a code-fenced JSON reply; retries invalid JSON once, then reports a helpful error', async () => {
  const fenced = async () => json(200, { message: { content: '```json\n{"notes":["a"],"entities":[]}\n```' } });
  assert.deepEqual((await createLlm(cfg(), fenced).callTool({ system: 's', user: 'u', tool: NOTES_TOOL })).notes, ['a']);

  let calls = 0;
  const garbage = async () => { calls++; return json(200, { message: { content: 'Sure! Here is a summary…' } }); };
  await assert.rejects(createLlm(cfg(), garbage).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), (e) => /valid JSON/.test(e.publicMessage));
  assert.equal(calls, 2, '1 try + 1 retry');
});

test('model not installed (404) and Ollama not running give actionable messages, without retrying', async () => {
  let calls = 0;
  const missing = async () => { calls++; return json(404, { error: 'model "llama3.1:8b" not found, try pulling it first' }); };
  await assert.rejects(createLlm(cfg(), missing).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), (e) => e.publicMessage.includes('ollama pull llama3.1:8b'));
  assert.equal(calls, 1);

  const down = async () => { calls++; throw new TypeError('fetch failed'); };
  await assert.rejects(createLlm(cfg(), down).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), (e) => e.publicMessage.includes('ollama serve'));
});

test('timeouts get a specific message; caller cancellation is not retried', async () => {
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  await assert.rejects(createLlm(cfg({ LLM_TIMEOUT_MS: '30' }), hang).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), (e) => /too long/.test(e.publicMessage));

  const ac = new AbortController(); ac.abort();
  await assert.rejects(createLlm(cfg(), hang).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, signal: ac.signal }), /cancelled/);
});

test('check(): reports not running / model missing / ready', async () => {
  const tags = (names) => async () => json(200, { models: names.map((name) => ({ name })) });
  assert.equal((await createLlm(cfg(), tags(['llama3.1:8b'])).check()).ok, true);
  assert.equal((await createLlm(cfg({ OLLAMA_MODEL: 'llama3.1' }), tags(['llama3.1:latest'])).check()).ok, true, 'bare name matches :latest');
  const missing = await createLlm(cfg(), tags(['mistral:7b'])).check();
  assert.equal(missing.ok, false); assert.ok(missing.message.includes('ollama pull'));
  const down = await createLlm(cfg(), async () => { throw new TypeError('fetch failed'); }).check();
  assert.equal(down.ok, false); assert.ok(down.message.includes('ollama serve'));
});

// ---- full path over real HTTP against a fake Ollama server ----------------------------------

function fakeOllama() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'llama3.1:8b' }] }));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      seen.push(body);
      const isNotes = body.format?.required?.includes('notes');
      res.end(JSON.stringify({ done: true, done_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(isNotes
        ? { notes: ['The section covers the council vote.'], entities: [{ name: 'Harborview', kind: 'place', how_article_describes_it: 'a city' }] }
        : { overview: 'A city adopts congestion pricing.', key_points: ['Fee starts in January.'], context: [{ term: 'Congestion pricing', kind: 'term', explanation: 'A fee for driving in busy zones.', confidence: 'high' }], caveats: [] }) } }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ seen, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}

test('end to end through the HTTP API with a fake Ollama: single pass, chunked, and /health', async () => {
  const ollama = await fakeOllama();
  const config = cfg({ OLLAMA_BASE_URL: ollama.url, SINGLE_PASS_CHARS: '3000', CHUNK_CHARS: '1500' });
  const app = createApp({ config, llm: createLlm(config), lookup: null, log: () => {} });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}`;
  const post = (text) => fetch(`${base}/api/summarize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) }).then((r) => r.json());
  try {
    const health = await (await fetch(`${base}/health`)).json();
    assert.deepEqual([health.provider, health.model, health.llm.ok], ['ollama', 'llama3.1:8b', true]);

    const short = await post('The council met to discuss the plan. '.repeat(20));
    assert.equal(short.summary.overview, 'A city adopts congestion pricing.');
    assert.equal(short.meta.chunks, 1);
    assert.ok(short.caveats.some((c) => c.includes('local model')));
    assert.equal(ollama.seen.length, 1);

    ollama.seen.length = 0;
    const long = await post(Array.from({ length: 40 }, (_, i) => `Paragraph ${i}. ` + 'The council debated at length. '.repeat(12)).join('\n\n'));
    assert.ok(long.meta.chunks > 1);
    assert.equal(ollama.seen.length, long.meta.chunks + 1, 'one call per chunk + one reduce');
    assert.ok(ollama.seen.every((b) => b.options.num_ctx === 16384));
  } finally { await new Promise((r) => app.close(r)); await ollama.close(); }
});

test('HTTP API surfaces a safe Ollama message when the model is missing', async () => {
  const config = cfg({ OLLAMA_BASE_URL: 'http://127.0.0.1:1' }); // nothing listens here
  const app = createApp({ config, llm: createLlm(config), lookup: null, log: () => {} });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${app.address().port}/api/summarize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'x'.repeat(400) }) });
    assert.equal(res.status, 502);
    assert.ok((await res.json()).error.message.includes('ollama serve'));
  } finally { await new Promise((r) => { app.closeAllConnections?.(); app.close(r); }); }
});
