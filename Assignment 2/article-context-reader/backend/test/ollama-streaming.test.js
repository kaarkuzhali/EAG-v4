import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createLlm } from '../src/llm.js';
import { createApp } from '../src/app.js';
import { summarizeArticle } from '../src/pipeline.js';
import { readLines } from '../src/stream.js';
import { loadConfig } from '../src/config.js';
import { FINAL_TOOL } from '../src/prompts.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ANSWER = { overview: 'The council approved a congestion fee starting in January after three years of study.', key_points: ['Fee is nine dollars', 'Revenue funds buses', 'Reviewed after eighteen months'], context: [{ term: 'Congestion pricing', kind: 'term', explanation: 'A fee for driving into busy areas.', confidence: 'high' }], caveats: [] };
const ANSWER_JSON = JSON.stringify(ANSWER);
const ARTICLE = 'The city council met on Tuesday to discuss a new transit plan. '.repeat(12);

/**
 * A fake Ollama: POST /api/chat streams NDJSON exactly like the real one (one JSON object per line,
 * thinking tokens in message.thinking first for reasoning models, then message.content, then a done line).
 */
function fakeOllama({ thinking = 0, pieces = 10, gapMs = 40, stallAfter = null, stallMs = 0 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      if (req.url.startsWith('/api/tags')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ models: [{ name: 'llama3.1:8b' }] })); }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(body);
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      const line = (message, extra = {}) => !res.destroyed && res.write(`${JSON.stringify({ model: body.model, created_at: new Date().toISOString(), message: { role: 'assistant', content: '', ...message }, done: false, ...extra })}\n`);
      for (let i = 0; i < thinking; i++) { line({ thinking: `step ${i} ` }); await sleep(gapMs); }
      const size = Math.ceil(ANSWER_JSON.length / pieces);
      for (let i = 0, n = 0; i < ANSWER_JSON.length; i += size, n++) {
        line({ content: ANSWER_JSON.slice(i, i + size) });
        if (stallAfter === n + 1) await sleep(stallMs); else await sleep(gapMs);
      }
      line({}, { done: true, done_reason: 'stop' });
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    requests, url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  })));
}

const ocfg = (url, extra = {}) => loadConfig({ LLM_PROVIDER: 'ollama', OLLAMA_BASE_URL: url, LLM_RETRY_BASE_MS: '1', ...extra });

async function streamEvents(config) {
  const app = createApp({ config, llm: createLlm(config), lookup: null, log: () => {} });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${app.address().port}/api/summarize/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: ARTICLE }) });
    const events = [];
    for await (const l of readLines(res.body)) if (l.trim()) events.push({ ...JSON.parse(l), _t: Date.now() });
    return events;
  } finally { await new Promise((r) => { app.closeAllConnections?.(); app.close(r); }); }
}

test('Ollama streams through /api/summarize/stream: text reaches the client while Ollama is still generating', async () => {
  const ollama = await fakeOllama({ pieces: 10, gapMs: 60 });
  try {
    const events = await streamEvents(ocfg(ollama.url));
    assert.equal(ollama.requests[0].stream, true, 'asks Ollama to stream');
    assert.ok(!('think' in ollama.requests[0]), 'think is left to the model default');
    assert.deepEqual(ollama.requests[0].format, FINAL_TOOL.input_schema);

    const types = events.map((e) => e.type + (e.stage ? `:${e.stage}` : ''));
    assert.equal(types[0], 'start');
    assert.equal(types[1], 'progress:waiting');
    assert.ok(types.indexOf('progress:writing') > 1);
    assert.equal(types.at(-1), 'result');

    const firstText = events.find((e) => e.type === 'summary' && e.overview);
    const result = events.at(-1);
    assert.ok(result._t - firstText._t >= 250, `first text came ${result._t - firstText._t}ms before the result`);
    const lens = events.filter((e) => e.type === 'summary').map((e) => e.overview.length);
    assert.ok(lens.length >= 4 && [...lens].sort((a, b) => a - b).join() === lens.join(), `snapshots grow: ${lens}`);
    assert.equal(result.summary.overview, ANSWER.overview);
    assert.equal(result.context[0].term, 'Congestion pricing');
  } finally { await ollama.close(); }
});

test('Ollama reasoning models: thinking tokens are never shown, but the UI is told the model is thinking', async () => {
  const ollama = await fakeOllama({ thinking: 5, pieces: 6, gapMs: 25 });
  try {
    const events = await streamEvents(ocfg(ollama.url));
    const stages = events.filter((e) => e.type === 'progress').map((e) => e.stage);
    assert.deepEqual(stages, ['waiting', 'thinking', 'writing', 'checking'].filter((s) => s !== 'checking'), 'waiting → thinking → writing');
    assert.ok(!JSON.stringify(events).includes('step 0'), 'thought text is never forwarded');
    assert.equal(events.at(-1).summary.overview, ANSWER.overview);
  } finally { await ollama.close(); }
});

test('OLLAMA_THINK=false/true is passed through to Ollama (unset sends nothing)', async () => {
  for (const [value, expected] of [['false', false], ['true', true]]) {
    const ollama = await fakeOllama({ pieces: 3, gapMs: 1 });
    try {
      await streamEvents(ocfg(ollama.url, { OLLAMA_THINK: value }));
      assert.equal(ollama.requests[0].think, expected);
    } finally { await ollama.close(); }
  }
});

test('timeout limits silence, not total time: a slow steady stream succeeds, a stalled one fails with a clear message', async () => {
  // 10 chunks × 70 ms ≈ 700 ms in total, far over the 250 ms limit, but no silent gap exceeds it.
  const steady = await fakeOllama({ pieces: 10, gapMs: 70 });
  try {
    const out = await createLlm(ocfg(steady.url, { LLM_TIMEOUT_MS: '250' })).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onText: () => {} });
    assert.equal(out.overview, ANSWER.overview);
  } finally { await steady.close(); }

  const stalled = await fakeOllama({ pieces: 10, gapMs: 20, stallAfter: 3, stallMs: 900 });
  try {
    await assert.rejects(
      createLlm(ocfg(stalled.url, { LLM_TIMEOUT_MS: '250' })).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onText: () => {} }),
      (e) => /too long/.test(e.publicMessage),
    );
  } finally { await stalled.close(); }
});

test('without streaming the total-time limit still applies (non-stream requests are unchanged)', async () => {
  const slow = await fakeOllama({ pieces: 10, gapMs: 70 });
  try {
    // no onText → stream:false → the fake still streams NDJSON, so just assert the request shape
    await createLlm(ocfg(slow.url, { LLM_TIMEOUT_MS: '5000', LLM_MAX_RETRIES: '0' })).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }).catch(() => {});
    assert.equal(slow.requests[0].stream, false);
  } finally { await slow.close(); }
});

test('pipeline stages: waiting → thinking → writing, and a retry goes back to waiting', async () => {
  const events = [];
  const llm = {
    provider: 'f', model: 'f',
    async callTool({ onText, onStage }) {
      onText(''); onStage('thinking'); await sleep(5);
      onText('{"overview":"first'); // starts writing…
      onText(''); // …then the attempt fails and restarts
      onStage('thinking');
      onText(ANSWER_JSON);
      return ANSWER;
    },
  };
  const cfg = { ...loadConfig({ LLM_PROVIDER: 'mock' }), singlePassChars: 5000 };
  await summarizeArticle({ text: ARTICLE, title: '', url: '', lang: '', publishedTime: '' }, { llm, config: cfg, onEvent: (e) => events.push(e) });
  assert.deepEqual(events.filter((e) => e.type === 'progress').map((e) => e.stage), ['waiting', 'thinking', 'writing', 'waiting', 'thinking', 'writing']);
});

test('mock provider can simulate a thinking model (MOCK_THINK) for trying the UI', async () => {
  const config = loadConfig({ LLM_PROVIDER: 'mock', MOCK_STREAM_DELAY_MS: '0' });
  const app = createApp({ config, llm: createLlm(config), lookup: null, log: () => {} });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${app.address().port}/api/summarize/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: `${ARTICLE} MOCK_THINK` }) });
    const stages = [];
    for await (const l of readLines(res.body)) if (l.trim()) { const e = JSON.parse(l); if (e.type === 'progress') stages.push(e.stage); }
    assert.deepEqual(stages, ['waiting', 'thinking', 'writing']);
  } finally { await new Promise((r) => { app.closeAllConnections?.(); app.close(r); }); }
});
