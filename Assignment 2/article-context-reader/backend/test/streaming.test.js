import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { parsePartialJson, partialSummaryView } from '../src/partial-json.js';
import { readLines, readSseData } from '../src/stream.js';
import { createLlm } from '../src/llm.js';
import { createApp } from '../src/app.js';
import { summarizeArticle } from '../src/pipeline.js';
import { loadConfig } from '../src/config.js';
import { FINAL_TOOL, NOTES_TOOL } from '../src/prompts.js';
import { UpstreamError } from '../src/errors.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = new TextEncoder();
/** Async-iterable body that yields the text in small byte slices (stress-tests chunk boundaries). */
const chunked = (str, size = 7) => (async function* () { const b = enc.encode(str); for (let i = 0; i < b.length; i += size) yield b.slice(i, i + size); })();
const streamRes = (str) => ({ ok: true, status: 200, headers: new Headers(), body: chunked(str) });
const sse = (objs) => objs.map((o) => `data: ${JSON.stringify(o)}\r\n\r\n`).join('');
const part = (text, extra = {}) => ({ candidates: [{ content: { parts: [{ text }] }, ...extra }] });

const SAMPLE = { overview: 'The city council met on Tuesday — “approved” it.\nLine two with a \\ backslash and \u00e9.', key_points: ['First point', 'Second "quoted" point', 'Third'], context: [{ term: 'T', kind: 'term', explanation: 'E', confidence: 'low' }], caveats: ['c'] };
const SAMPLE_JSON = JSON.stringify(SAMPLE);

// ---- partial JSON ---------------------------------------------------------------------------------

test('parsePartialJson: handles cuts mid-string, mid-key, after colon/comma, and mid-escape', () => {
  assert.equal(parsePartialJson('{"overview":"abc').overview, 'abc');
  assert.deepEqual(parsePartialJson('{"overview":"a","key_points":["x","y').key_points, ['x', 'y']);
  assert.equal(parsePartialJson('{"overview":"ab\\').overview, 'ab', 'dangling backslash');
  assert.equal(parsePartialJson('{"overview":"ab\\u00').overview, 'ab', 'half unicode escape');
  assert.deepEqual(parsePartialJson('{"overview":'), {}, 'key with no value yet');
  assert.deepEqual(parsePartialJson('{"overview":"x","key_po'), { overview: 'x' }, 'half-written key');
  assert.equal(parsePartialJson('{"overview":"x",').overview, 'x', 'trailing comma');
  assert.equal(parsePartialJson(''), null);
  assert.equal(parsePartialJson('not json at all'), null);
});

test('partialSummaryView: every prefix of a real answer parses, the overview only ever grows, and the full text is exact', () => {
  let previous = 0;
  for (let i = 1; i <= SAMPLE_JSON.length; i++) {
    const view = partialSummaryView(SAMPLE_JSON.slice(0, i));
    assert.ok(view.overview.length >= previous, `overview shrank at prefix ${i}`);
    previous = view.overview.length;
  }
  const full = partialSummaryView(SAMPLE_JSON);
  assert.equal(full.overview, SAMPLE.overview);
  assert.deepEqual(full.keyPoints, SAMPLE.key_points);
  assert.deepEqual(partialSummaryView('garbage'), { overview: '', keyPoints: [] });
});

// ---- stream readers -------------------------------------------------------------------------------

test('readSseData: CRLF, comments, multi-line data, and multi-byte characters split across chunks', async () => {
  const text = ': keep-alive\r\n\r\ndata: {"a":"é日本"}\r\n\r\ndata: line1\ndata: line2\n\ndata: tail-without-blank-line';
  const out = [];
  for await (const d of readSseData(chunked(text, 3))) out.push(d);
  assert.deepEqual(out, ['{"a":"é日本"}', 'line1\nline2', 'tail-without-blank-line']);
});

test('readLines: splits NDJSON across chunk boundaries', async () => {
  const out = [];
  for await (const l of readLines(chunked('{"a":1}\n{"b":"é"}\n{"c":3}', 4))) out.push(l);
  assert.deepEqual(out, ['{"a":1}', '{"b":"é"}', '{"c":3}']);
});

// ---- Gemini streaming -------------------------------------------------------------------------------

const gcfg = (extra = {}) => loadConfig({ GEMINI_API_KEY: 'k', LLM_RETRY_BASE_MS: '1', ...extra });

test('Gemini: streams via streamGenerateContent?alt=sse, reports cumulative text, skips thought parts', async () => {
  let url;
  const fetchImpl = async (u) => {
    url = u;
    const mid = Math.floor(SAMPLE_JSON.length / 2);
    return streamRes(sse([
      { candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }] } }] },
      part(SAMPLE_JSON.slice(0, mid)),
      part(SAMPLE_JSON.slice(mid), { finishReason: 'STOP' }),
    ]));
  };
  const seen = [];
  const out = await createLlm(gcfg(), fetchImpl).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onText: (t) => seen.push(t) });
  assert.ok(url.endsWith('gemini-3.8-flash:streamGenerateContent?alt=sse'));
  assert.deepEqual(out, SAMPLE);
  assert.equal(seen[0], '', 'reset signal at the start of the attempt');
  assert.ok(seen.length >= 3 && seen.at(-1) === SAMPLE_JSON);
  assert.ok(seen.slice(1).every((t, i, a) => i === 0 || t.startsWith(a[i - 1])), 'text only ever grows');
});

test('Gemini: a failure mid-stream is retried, and the UI is told to discard the partial text', async () => {
  let n = 0;
  const fetchImpl = async () => (++n === 1
    ? streamRes(sse([part('{"overview":"half'), { error: { code: 503, message: 'overloaded' } }]))
    : streamRes(sse([part(SAMPLE_JSON, { finishReason: 'STOP' })])));
  const seen = [];
  const out = await createLlm(gcfg(), fetchImpl).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onText: (t) => seen.push(t) });
  assert.deepEqual(out, SAMPLE);
  assert.equal(n, 2);
  assert.deepEqual(seen.filter((t) => t === '').length, 2, 'one reset per attempt');
  assert.ok(seen.indexOf('{"overview":"half') < seen.lastIndexOf(''), 'partial text came before the second reset');
});

test('Gemini: blocked content in a stream and an invalid stream give clear errors', async () => {
  const blocked = async () => streamRes(sse([part('{"overview":"x', { finishReason: 'SAFETY' })]));
  await assert.rejects(createLlm(gcfg(), blocked).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onText: () => {} }), (e) => /declined/.test(e.publicMessage));
  const junk = async () => streamRes(sse([part('Sure, here you go', { finishReason: 'STOP' })]));
  await assert.rejects(createLlm(gcfg({ LLM_MAX_RETRIES: '0' }), junk).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onText: () => {} }), (e) => /valid JSON/.test(e.publicMessage));
});

test('Gemini: without onText nothing changes (still the non-streaming endpoint)', async () => {
  let url;
  const fetchImpl = async (u) => { url = u; return { ok: true, status: 200, headers: new Headers(), json: async () => part(SAMPLE_JSON, { finishReason: 'STOP' }) }; };
  await createLlm(gcfg(), fetchImpl).callTool({ system: 's', user: 'u', tool: FINAL_TOOL });
  assert.ok(url.endsWith(':generateContent'));
});

// ---- Ollama streaming -------------------------------------------------------------------------------

test('Ollama: streams NDJSON with stream:true and reports cumulative text', async () => {
  let sent;
  const fetchImpl = async (url, init) => {
    sent = JSON.parse(init.body);
    const pieces = ['{"notes":["a",', '"b"],', '"entities":[]}'];
    const lines = pieces.map((p) => JSON.stringify({ message: { role: 'assistant', content: p }, done: false })).concat(JSON.stringify({ done: true, done_reason: 'stop' }));
    return streamRes(lines.join('\n') + '\n');
  };
  const seen = [];
  const out = await createLlm(loadConfig({ LLM_PROVIDER: 'ollama' }), fetchImpl).callTool({ system: 's', user: 'u', tool: NOTES_TOOL, onText: (t) => seen.push(t) });
  assert.equal(sent.stream, true);
  assert.deepEqual(out.notes, ['a', 'b']);
  assert.equal(seen.at(-1), '{"notes":["a","b"],"entities":[]}');
});

// ---- pipeline events --------------------------------------------------------------------------------

const pcfg = { ...loadConfig({ LLM_PROVIDER: 'mock' }), singlePassChars: 3000, chunkChars: 1500, maxArticleChars: 20000, mapConcurrency: 2 };
const para = (n) => `Paragraph ${n}. ` + 'The council debated the proposal at length. '.repeat(8);

function streamingFakeLlm() {
  return {
    provider: 'fake', model: 'fake',
    async callTool({ tool, onText }) {
      if (tool.name === NOTES_TOOL.name) return { notes: ['n'], entities: [] };
      if (onText) { onText(''); for (let i = 20; i < SAMPLE_JSON.length + 20; i += 20) { await sleep(35); onText(SAMPLE_JSON.slice(0, i)); } }
      return SAMPLE;
    },
  };
}

test('pipeline events: single pass → writing, growing summary snapshots (article fields only), checking', async () => {
  const events = [];
  const out = await summarizeArticle({ text: Array.from({ length: 3 }, (_, i) => para(i)).join('\n\n'), title: '', url: '', lang: '', publishedTime: '' },
    { llm: streamingFakeLlm(), lookup: async () => null, config: pcfg, onEvent: (e) => events.push(e) });
  const types = events.map((e) => e.type + (e.stage ? `:${e.stage}` : ''));
  assert.equal(types[0], 'progress:waiting');
  assert.ok(types.indexOf('progress:writing') > 0, 'writing starts when the first text arrives');
  assert.equal(types.at(-1), 'progress:checking');
  const summaries = events.filter((e) => e.type === 'summary');
  assert.ok(summaries.length >= 3, `expected several snapshots, got ${summaries.length}`);
  assert.ok(summaries.every((s) => Object.keys(s).sort().join() === 'keyPoints,overview,type'), 'only article-sourced fields are streamed');
  assert.equal(summaries.at(-1).overview, SAMPLE.overview);
  assert.deepEqual(summaries.at(-1).keyPoints, SAMPLE.key_points);
  assert.equal(out.summary.overview, SAMPLE.overview);
});

test('pipeline events: long article reports section progress before writing', async () => {
  const events = [];
  const text = Array.from({ length: 40 }, (_, i) => para(i)).join('\n\n');
  const out = await summarizeArticle({ text, title: '', url: '', lang: '', publishedTime: '' }, { llm: streamingFakeLlm(), config: pcfg, onEvent: (e) => events.push(e) });
  const reading = events.filter((e) => e.stage === 'reading');
  assert.equal(reading[0].done, 0);
  assert.equal(reading.at(-1).done, out.meta.chunks);
  assert.ok(reading.every((e) => e.total === out.meta.chunks));
  assert.ok(events.findIndex((e) => e.stage === 'writing') > events.findLastIndex((e) => e.stage === 'reading'));
});

test('pipeline: a retry reset empties the snapshot, and a throwing listener cannot break summarising', async () => {
  const events = [];
  const llm = { provider: 'f', model: 'f', async callTool({ onText }) { onText('{"overview":"first try'); await sleep(70); onText(''); onText(SAMPLE_JSON); return SAMPLE; } };
  await summarizeArticle({ text: para(1).repeat(3), title: '', url: '', lang: '', publishedTime: '' }, { llm, config: pcfg, onEvent: (e) => { events.push(e); if (events.length === 1) throw new Error('listener bug'); } });
  const snaps = events.filter((e) => e.type === 'summary');
  assert.ok(snaps.some((s) => s.overview.startsWith('first try')));
  assert.ok(snaps.some((s) => s.overview === '' && s.keyPoints.length === 0), 'cleared on retry');
  assert.equal(snaps.at(-1).overview, SAMPLE.overview);
});

test('an LLM without streaming support (e.g. Anthropic) still works: just no summary snapshots', async () => {
  const events = [];
  const llm = { provider: 'x', model: 'x', callTool: async () => SAMPLE };
  const out = await summarizeArticle({ text: para(1).repeat(3), title: '', url: '', lang: '', publishedTime: '' }, { llm, config: pcfg, onEvent: (e) => events.push(e) });
  assert.equal(out.summary.overview, SAMPLE.overview);
  assert.ok(events.some((e) => e.type === 'summary' && e.overview === SAMPLE.overview), 'final snapshot is still flushed');
});

// ---- HTTP: /api/summarize/stream --------------------------------------------------------------------

async function readEvents(res) {
  const out = [];
  for await (const line of readLines(res.body)) if (line.trim()) out.push({ ...JSON.parse(line), _t: Date.now() });
  return out;
}

async function startApp(config, llm, log = () => {}) {
  const server = createApp({ config, llm, lookup: null, log });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}
const postStream = (base, body, headers = {}) => fetch(`${base}/api/summarize/stream`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const ARTICLE = 'The city council met on Tuesday to discuss a new transit plan. '.repeat(12);

test('stream endpoint (mock provider): NDJSON events in a sane order, ending in the full result', async () => {
  const config = { ...loadConfig({ LLM_PROVIDER: 'mock', MOCK_STREAM_DELAY_MS: '5' }) };
  const app = await startApp(config, createLlm(config));
  try {
    const res = await postStream(app.base, { text: ARTICLE, title: 'Transit' });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/x-ndjson/);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    const events = await readEvents(res);
    assert.equal(events[0].type, 'start');
    assert.equal(events.at(-1).type, 'result');
    assert.equal(events.filter((e) => e.type === 'result').length, 1);
    const summaries = events.filter((e) => e.type === 'summary');
    assert.ok(summaries.length >= 3, `got ${summaries.length} snapshots`);
    const lens = summaries.map((s) => s.overview.length);
    assert.deepEqual([...lens].sort((a, b) => a - b), lens, 'overview grows monotonically');
    const result = events.at(-1);
    assert.ok(result.summary.overview.startsWith('[MOCK]'));
    assert.equal(summaries.at(-1).overview, result.summary.overview, 'last snapshot equals the final answer');
    assert.ok(Array.isArray(result.context) && Array.isArray(result.caveats) && result.meta.chunks === 1);
    assert.ok(events.every((e) => e.type !== 'summary' || !('context' in e)), 'context is never streamed');
  } finally { await app.close(); }
});

test('stream endpoint: auth, validation and rate-limit failures are plain HTTP errors, before any streaming starts', async () => {
  const config = { ...loadConfig({ LLM_PROVIDER: 'mock', EXTENSION_TOKEN: 'tok', RATE_LIMIT_PER_MIN: '2' }) };
  const app = await startApp(config, createLlm(config));
  try {
    assert.equal((await postStream(app.base, { text: ARTICLE })).status, 401);
    const auth = { authorization: 'Bearer tok' };
    const bad = await postStream(app.base, { text: 'tiny' }, auth);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, 'text_too_short');
    assert.equal((await postStream(app.base, { text: 'tiny' }, auth)).status, 400, 'second authorised attempt');
    assert.equal((await postStream(app.base, { text: 'tiny' }, auth)).status, 429, 'third exceeds the limit of 2 per minute');
  } finally { await app.close(); }
});

test('stream endpoint: a model failure after streaming began is delivered as an error event with a safe message', async () => {
  const llm = { provider: 'x', model: 'x', callTool: async ({ onText }) => { onText('{"overview":"par'); throw new UpstreamError('secret detail', { publicMessage: 'Gemini rate limit or quota reached.' }); } };
  const app = await startApp(loadConfig({ LLM_PROVIDER: 'mock' }), llm);
  try {
    const res = await postStream(app.base, { text: ARTICLE });
    assert.equal(res.status, 200);
    const events = await readEvents(res);
    const last = events.at(-1);
    assert.equal(last.type, 'error');
    assert.equal(last.message, 'Gemini rate limit or quota reached.');
    assert.ok(!JSON.stringify(events).includes('secret detail'));
    assert.ok(!events.some((e) => e.type === 'result'));
  } finally { await app.close(); }
});

test('stream endpoint: client hang-up mid-stream cancels the model call and logs a disconnect', async () => {
  const logs = [];
  let aborted = false;
  const llm = { provider: 'x', model: 'x', callTool: ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => { aborted = true; reject(new UpstreamError('Request cancelled.')); })) };
  const app = await startApp(loadConfig({ LLM_PROVIDER: 'mock' }), llm, (event) => logs.push(event));
  try {
    const ac = new AbortController();
    const res = await fetch(`${app.base}/api/summarize/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: ARTICLE }), signal: ac.signal });
    const reader = res.body.getReader();
    await reader.read(); // got the "start" event
    ac.abort();
    await reader.read().catch(() => {});
    await sleep(150);
    assert.ok(aborted);
    assert.deepEqual(logs.filter((l) => l !== 'stage'), ['client_disconnected']);
  } finally { await app.close(); }
});

test('real streaming end to end: the popup-facing stream delivers summary text while Gemini is still generating', async () => {
  // Fake Gemini that emits its answer in 8 SSE chunks, 60 ms apart.
  const gemini = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const step = Math.ceil(SAMPLE_JSON.length / 8);
      for (let i = 0; i < SAMPLE_JSON.length; i += step) {
        const last = i + step >= SAMPLE_JSON.length;
        res.write(`data: ${JSON.stringify(part(SAMPLE_JSON.slice(i, i + step), last ? { finishReason: 'STOP' } : {}))}\r\n\r\n`);
        await sleep(60);
      }
      res.end();
    });
  });
  await new Promise((r) => gemini.listen(0, '127.0.0.1', r));
  const config = gcfg({ GEMINI_API_BASE: `http://127.0.0.1:${gemini.address().port}` });
  const app = await startApp(config, createLlm(config));
  try {
    const t0 = Date.now();
    const res = await postStream(app.base, { text: ARTICLE });
    const events = await readEvents(res);
    const firstSummary = events.find((e) => e.type === 'summary' && e.overview);
    const result = events.find((e) => e.type === 'result');
    assert.ok(firstSummary && result);
    assert.ok(result._t - firstSummary._t >= 150, `first text arrived ${result._t - firstSummary._t}ms before the result: that is real streaming`);
    assert.ok(firstSummary._t - t0 < result._t - t0);
    assert.equal(result.summary.overview, SAMPLE.overview);
  } finally { await app.close(); await new Promise((r) => { gemini.closeAllConnections?.(); gemini.close(r); }); }
});

// ---- timeouts, diagnostics ---------------------------------------------------------------------------

function fakeGeminiSse({ pieces = 10, gapMs = 70, stallAfter = null, stallMs = 0 } = {}) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const size = Math.ceil(SAMPLE_JSON.length / pieces);
      for (let i = 0, n = 0; i < SAMPLE_JSON.length; i += size, n++) {
        const last = i + size >= SAMPLE_JSON.length;
        if (!res.destroyed) res.write(`data: ${JSON.stringify(part(SAMPLE_JSON.slice(i, i + size), last ? { finishReason: 'STOP' } : {}))}\r\n\r\n`);
        await sleep(stallAfter === n + 1 ? stallMs : gapMs);
      }
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) })));
}

test('Gemini timeout limits SILENCE, not total time: a slow steady stream succeeds, a stalled one fails clearly', async (t) => {
  const steady = await fakeGeminiSse({ pieces: 10, gapMs: 70 }); // ≈700 ms in total, over the 250 ms limit
  t.after(() => steady.close());
  const out = await createLlm(gcfg({ GEMINI_API_BASE: steady.url, LLM_TIMEOUT_MS: '250', LLM_MAX_RETRIES: '0' })).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onText: () => {} });
  assert.equal(out.overview, SAMPLE.overview);

  const stalled = await fakeGeminiSse({ pieces: 10, gapMs: 20, stallAfter: 3, stallMs: 900 });
  t.after(() => stalled.close());
  await assert.rejects(
    createLlm(gcfg({ GEMINI_API_BASE: stalled.url, LLM_TIMEOUT_MS: '250', LLM_MAX_RETRIES: '0' })).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onText: () => {} }),
    (e) => /stopped responding/.test(e.publicMessage),
  );
});

test('network failures keep their real cause: connection timeouts get an actionable hint, refusals do not', async () => {
  const connectTimeout = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) }); };
  await assert.rejects(
    createLlm(gcfg({ LLM_MAX_RETRIES: '0' }), connectTimeout).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }),
    (e) => e.message.includes('UND_ERR_CONNECT_TIMEOUT') && /dns-result-order=ipv4first/.test(e.publicMessage),
  );
  const check = await createLlm(gcfg(), connectTimeout).check();
  assert.match(check.message, /UND_ERR_CONNECT_TIMEOUT/);
  const plain = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(createLlm(gcfg({ LLM_MAX_RETRIES: '0' }), plain).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }), (e) => !/dns-result-order/.test(e.publicMessage));
});

test('long articles: section-reading calls are streamed too, so they use the silence-based timeout', async () => {
  const flags = [];
  const llm = { provider: 'f', model: 'f', async callTool({ tool, onText }) { flags.push([tool.name, typeof onText]); return tool.name === NOTES_TOOL.name ? { notes: ['n'], entities: [] } : SAMPLE; } };
  const text = Array.from({ length: 40 }, (_, i) => para(i)).join('\n\n');
  await summarizeArticle({ text, title: '', url: '', lang: '', publishedTime: '' }, { llm, config: pcfg });
  const notes = flags.filter(([name]) => name === NOTES_TOOL.name);
  assert.ok(notes.length >= 2 && notes.every(([, type]) => type === 'function'));
});

test('server logs each stage with timings, and names the stage a failed request died in', async () => {
  const logs = [];
  const llm = { provider: 'x', model: 'x', callTool: async ({ onText }) => { onText(''); await sleep(20); onText('{"overview":"par'); await sleep(20); throw new UpstreamError('boom', { publicMessage: 'Model failed.' }); } };
  const app = await startApp(loadConfig({ LLM_PROVIDER: 'mock' }), llm, (event, fields) => logs.push({ event, ...fields }));
  try {
    const events = await readEvents(await postStream(app.base, { text: ARTICLE }));
    assert.equal(events.at(-1).type, 'error');
    const stages = logs.filter((l) => l.event === 'stage').map((l) => l.stage);
    assert.deepEqual(stages, ['waiting', 'writing']);
    assert.ok(logs.filter((l) => l.event === 'stage').every((l) => typeof l.atMs === 'number'));
    const failed = logs.find((l) => l.event === 'stream_failed');
    assert.equal(failed.stage, 'writing', 'tells you it died while the model was writing');
  } finally { await app.close(); }
});
