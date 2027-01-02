import test from 'node:test';
import assert from 'node:assert/strict';
import { createLlm, withFallback } from '../src/llm.js';
import { createApp } from '../src/app.js';
import { summarizeArticle } from '../src/pipeline.js';
import { loadConfig } from '../src/config.js';
import { FINAL_TOOL, NOTES_TOOL } from '../src/prompts.js';
import { UpstreamError } from '../src/errors.js';
import { readLines } from '../src/stream.js';

const reply = (status, body, headers = {}) => ({ ok: status < 400, status, headers: new Headers(headers), json: async () => body });
const ANSWER = { overview: 'The council approved a congestion fee.', key_points: ['Nine dollars'], context: [], caveats: [] };
const ok = () => reply(200, { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(ANSWER) }] } }] });
const overloaded = () => reply(503, { error: { code: 503, status: 'UNAVAILABLE', message: 'The model is overloaded. Please try again later.' } });
const gcfg = (extra = {}) => loadConfig({ GEMINI_API_KEY: 'k', LLM_RETRY_BASE_MS: '1', ...extra });
const ARTICLE = 'The city council met on Tuesday to discuss a new transit plan. '.repeat(12);

// ---- patient retries -------------------------------------------------------------------------------

test('hosted providers retry patiently by default (exponential 2s, 4s, 8s, 16s); local models stay quick', () => {
  const hosted = loadConfig({ GEMINI_API_KEY: 'k' });
  assert.equal(hosted.llmMaxRetries, 4);
  assert.equal(hosted.retryBaseMs, 2000);
  const local = loadConfig({ LLM_PROVIDER: 'ollama' });
  assert.equal(local.llmMaxRetries, 1);
  assert.equal(local.retryBaseMs, 800);
});

test('a 503 that clears on the 4th retry still succeeds, and every wait is announced as "retrying"', async () => {
  let n = 0;
  const stages = [];
  const fetchImpl = async () => (++n <= 4 ? overloaded() : ok());
  const out = await createLlm(gcfg(), fetchImpl).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onStage: (s) => stages.push(s) });
  assert.equal(out.overview, ANSWER.overview);
  assert.equal(n, 5, '1 try + 4 retries');
  assert.deepEqual(stages, ['retrying', 'retrying', 'retrying', 'retrying']);
});

test('when it never recovers, the message shows the real HTTP status and Google\'s reason, and how to fix it', async () => {
  await assert.rejects(
    createLlm(gcfg({ LLM_MAX_RETRIES: '1' }), async () => overloaded()).callTool({ system: 's', user: 'u', tool: FINAL_TOOL }),
    (e) => /HTTP 503/.test(e.publicMessage) && /overloaded/.test(e.publicMessage) && /GEMINI_FALLBACK_MODEL/.test(e.publicMessage) && e.status === 503,
  );
});

test('OpenAI retries announce "retrying" too', async () => {
  let n = 0;
  const stages = [];
  const cfg = loadConfig({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'k', LLM_RETRY_BASE_MS: '1' });
  const fetchImpl = async () => (++n < 3 ? reply(503, { error: { message: 'overloaded' } }) : reply(200, { choices: [{ message: { content: JSON.stringify(ANSWER) }, finish_reason: 'stop' }] }));
  await createLlm(cfg, fetchImpl).callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onStage: (s) => stages.push(s) });
  assert.deepEqual(stages, ['retrying', 'retrying']);
});

// ---- fallback model ---------------------------------------------------------------------------------

test('GEMINI_FALLBACK_MODEL: after the main model stays overloaded, the backup answers and is reported as the model used', async () => {
  const urls = [];
  const fetchImpl = async (url) => { urls.push(url); return url.includes('gemini-3.8-flash') ? overloaded() : ok(); };
  const llm = createLlm(gcfg({ GEMINI_FALLBACK_MODEL: 'gemini-3.6-flash', LLM_MAX_RETRIES: '2' }), fetchImpl);
  assert.equal(llm.model, 'gemini-3.8-flash');
  const stages = [];
  const out = await llm.callTool({ system: 's', user: 'u', tool: FINAL_TOOL, onStage: (s) => stages.push(s) });
  assert.equal(out.overview, ANSWER.overview);
  assert.equal(urls.filter((u) => u.includes('gemini-3.8-flash')).length, 3, 'main model got its full retries first');
  assert.equal(urls.filter((u) => u.includes('gemini-3.6-flash')).length, 1);
  assert.equal(llm.model, 'gemini-3.6-flash', 'reports the model that actually answered');
  assert.equal(llm.primaryModel, 'gemini-3.8-flash');
  assert.ok(stages.length >= 3, 'the UI was told about the retries and the switch');
});

test('fallback circuit breaker: later calls skip the overloaded main model for a while, then try it again', async () => {
  let clock = 1_000;
  const calls = [];
  const primary = { provider: 'p', model: 'main', callTool: async () => { calls.push('main'); throw new UpstreamError('503', { status: 503, retryable: true }); } };
  const fallback = { provider: 'p', model: 'backup', callTool: async () => { calls.push('backup'); return ANSWER; } };
  const llm = withFallback(primary, fallback, { cooldownMs: 60_000, now: () => clock });
  await llm.callTool({});                       // main fails → backup
  await llm.callTool({});                       // within cool-down → straight to backup
  await llm.callTool({});
  assert.deepEqual(calls, ['main', 'backup', 'backup', 'backup']);
  clock += 61_000;                              // cool-down over
  await llm.callTool({});
  assert.deepEqual(calls.slice(4), ['main', 'backup'], 'the main model is tried again');
});

test('fallback is only for overload: bad keys, bad requests and cancellations are NOT masked by switching models', async () => {
  const mk = (err) => {
    const calls = [];
    const primary = { provider: 'p', model: 'main', callTool: async () => { calls.push('main'); throw err; } };
    const fallback = { provider: 'p', model: 'backup', callTool: async () => { calls.push('backup'); return ANSWER; } };
    return { llm: withFallback(primary, fallback), calls };
  };
  for (const status of [400, 401, 403, 404]) {
    const { llm, calls } = mk(new UpstreamError('x', { status }));
    await assert.rejects(llm.callTool({}));
    assert.deepEqual(calls, ['main'], `HTTP ${status} must not switch models`);
  }
  const ac = new AbortController(); ac.abort();
  const { llm, calls } = mk(new UpstreamError('Request cancelled.', { status: 503 }));
  await assert.rejects(llm.callTool({ signal: ac.signal }));
  assert.deepEqual(calls, ['main']);
});

test('no fallback configured (or same model): plain provider, nothing changes', () => {
  assert.equal(createLlm(gcfg()).fallbackModel, undefined);
  assert.equal(createLlm(gcfg({ GEMINI_FALLBACK_MODEL: 'gemini-3.8-flash' })).fallbackModel, undefined);
});

// ---- pipeline / UI --------------------------------------------------------------------------------

const pcfg = { ...loadConfig({ LLM_PROVIDER: 'mock' }), singlePassChars: 3000, chunkChars: 1500, maxArticleChars: 20000, mapConcurrency: 1 };
const para = (n) => `Paragraph ${n}. ` + 'The council debated the proposal at length. '.repeat(8);

test('the summary says so when the backup model wrote it', async () => {
  const llm = { provider: 'gemini', primaryModel: 'main', fallbackModel: 'backup', model: 'backup', callTool: async () => ANSWER };
  const out = await summarizeArticle({ text: para(1).repeat(3), title: '', url: '', lang: '', publishedTime: '' }, { llm, config: pcfg });
  assert.ok(out.caveats.some((c) => /main\) was overloaded.*backup model \(backup\)/.test(c)));
  assert.equal(out.meta.model, 'backup');
});

test('long articles: a retry while reading a section shows "retrying", then goes back to the normal reading status', async () => {
  const events = [];
  const llm = {
    provider: 'f', model: 'f',
    async callTool({ tool, onText, onStage }) {
      if (tool.name === NOTES_TOOL.name) { onText(''); onStage('retrying'); onText(''); return { notes: ['n'], entities: [] }; }
      return ANSWER;
    },
  };
  await summarizeArticle({ text: Array.from({ length: 12 }, (_, i) => para(i)).join('\n\n'), title: '', url: '', lang: '', publishedTime: '' }, { llm, config: pcfg, onEvent: (e) => events.push(e) });
  const stages = events.filter((e) => e.type === 'progress').map((e) => e.stage);
  const i = stages.indexOf('retrying');
  assert.ok(i > 0, 'retrying was reported');
  assert.equal(stages[i + 1], 'reading', 'and the status returns to "reading" when the next attempt starts');
});

test('mock provider can simulate a busy service (MOCK_BUSY) through the stream endpoint', async () => {
  const config = loadConfig({ LLM_PROVIDER: 'mock', MOCK_STREAM_DELAY_MS: '0' });
  const app = createApp({ config, llm: createLlm(config), lookup: null, log: () => {} });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${app.address().port}/api/summarize/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: `${ARTICLE} MOCK_BUSY` }) });
    const stages = [];
    for await (const l of readLines(res.body)) if (l.trim()) { const e = JSON.parse(l); if (e.type === 'progress') stages.push(e.stage); }
    assert.deepEqual(stages, ['waiting', 'retrying', 'writing']);
  } finally { await new Promise((r) => { app.closeAllConnections?.(); app.close(r); }); }
});
