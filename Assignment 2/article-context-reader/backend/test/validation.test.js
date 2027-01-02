import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateSchema, describeIssues, buildValidationFeedback } from '../src/json-schema.js';
import { FINAL_OUTPUT_SCHEMA, NOTES_OUTPUT_SCHEMA, RESULT_SCHEMA, toProviderSchema, LIMITS } from '../src/schemas.js';
import { validateFinalOutput, validateNotesOutput, stripNulls } from '../src/validate.js';
import { FINAL_TOOL, NOTES_TOOL } from '../src/prompts.js';
import { summarizeArticle } from '../src/pipeline.js';
import { createApp } from '../src/app.js';
import { createLlm } from '../src/llm.js';
import { loadConfig } from '../src/config.js';
import { UpstreamError } from '../src/errors.js';
import { readLines } from '../src/stream.js';
import { createFormatter } from '../scripts/stream-log.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const VALID = { overview: 'The council approved a congestion fee starting in January.', key_points: ['Nine dollars a day', 'Revenue funds buses'], context: [{ term: 'Congestion pricing', kind: 'term', explanation: 'A fee for driving into busy areas.', confidence: 'high' }], caveats: [] };
const para = (n) => `Paragraph ${n}. ` + 'The council debated the proposal at length. '.repeat(8);
const SHORT = Array.from({ length: 3 }, (_, i) => para(i)).join('\n\n');
const input = (text) => ({ text, title: '', url: '', lang: '', publishedTime: '' });
const cfg = (extra = {}) => ({ ...loadConfig({ LLM_PROVIDER: 'mock' }), singlePassChars: 3000, chunkChars: 1500, maxArticleChars: 20000, mapConcurrency: 1, validationRetries: 2, ...extra });

// ---- the validator --------------------------------------------------------------------------------

test('validator: types, required, enum, nesting, arrays, numbers, patterns, nullable and paths', () => {
  const schema = {
    type: 'object', required: ['a', 'list'], additionalProperties: false,
    properties: {
      a: { type: 'string', minLength: 2, pattern: '^[a-z]+$' },
      n: { type: 'integer', minimum: 1, maximum: 5 },
      maybe: { type: ['object', 'null'], properties: { x: { type: 'boolean' } } },
      kind: { type: 'string', enum: ['x', 'y'] },
      list: { type: 'array', minItems: 1, items: { type: 'object', required: ['k'], properties: { k: { type: 'string' } } } },
    },
  };
  assert.equal(validateSchema({ a: 'ok', list: [{ k: 'v' }], maybe: null, n: 3, kind: 'x' }, schema).errors.length, 0);
  const bad = validateSchema({ a: 'A', n: 9, maybe: { x: 'no' }, kind: 'z', list: [{}], extra: 1 }, schema).errors.map((e) => `${e.path} ${e.keyword}`).sort();
  assert.deepEqual(bad, ['$.a minLength', '$.a pattern', '$.extra additionalProperties', '$.kind enum', '$.list[0].k required', '$.maybe.x type', '$.n maximum'].sort());
  assert.equal(validateSchema({ a: 'ok', list: [] }, schema).errors[0].keyword, 'minItems');
  assert.equal(validateSchema({ list: [{ k: 'v' }] }, schema).errors[0].path, '$.a');
  assert.equal(validateSchema({ a: 'ok', list: [{ k: 'v' }], n: 1.5 }, schema).errors[0].keyword, 'type', '1.5 is not an integer');
  assert.equal(validateSchema('str', { type: 'object' }).errors[0].message, 'must be object (got string)');
});

test('validator: "too long" is a soft warning; everything else is a hard error', () => {
  const r = validateSchema({ a: 'x'.repeat(10), l: [1, 2, 3] }, { type: 'object', properties: { a: { type: 'string', maxLength: 5 }, l: { type: 'array', maxItems: 2 } } });
  assert.equal(r.errors.length, 0);
  assert.deepEqual(r.warnings.map((w) => w.keyword).sort(), ['maxItems', 'maxLength']);
});

test('validator messages describe the rule but never echo article-derived values', () => {
  const secret = 'TOPSECRET-article-text';
  const r = validateSchema({ overview: 5, key_points: 'x', context: [{ term: secret, kind: secret, explanation: 'e', confidence: secret }], caveats: [] }, FINAL_OUTPUT_SCHEMA);
  const text = JSON.stringify(r) + buildValidationFeedback(r.errors);
  assert.ok(r.errors.length >= 4);
  assert.ok(!text.includes(secret), 'values must not leak into logs or model feedback');
  assert.match(describeIssues(r.errors).join('\n'), /\$\.context\[0\]\.kind: must be one of: person, organization/);
});

// ---- the schemas -------------------------------------------------------------------------------------

test('model output schema: accepts a good answer; rejects each kind of mistake with a precise path', () => {
  assert.equal(validateFinalOutput(VALID).errors.length, 0);
  const cases = [
    [{ ...VALID, overview: '' }, '$.overview'],
    [{ ...VALID, overview: '   ' }, '$.overview'],                       // whitespace only: pattern \S
    [{ ...VALID, key_points: [] }, '$.key_points'],
    [{ ...VALID, key_points: 'not a list' }, '$.key_points'],
    [{ ...VALID, context: [{ ...VALID.context[0], kind: 'bogus' }] }, '$.context[0].kind'],
    [{ ...VALID, context: [{ ...VALID.context[0], confidence: 'certain' }] }, '$.context[0].confidence'],
    [{ ...VALID, context: [{ term: 'T', kind: 'term', confidence: 'high' }] }, '$.context[0].explanation'],
    [(({ caveats, ...rest }) => rest)(VALID), '$.caveats'],
    [null, '$'],
  ];
  for (const [value, path] of cases) {
    const { errors } = validateFinalOutput(value);
    assert.ok(errors.some((e) => e.path === path), `expected an error at ${path}, got ${JSON.stringify(errors.map((e) => e.path))}`);
  }
});

test('soft issues only warn: too-long text and a missing uncertainty note do not fail validation', () => {
  const v = validateFinalOutput({ ...VALID, overview: 'x'.repeat(LIMITS.overview + 50), context: [{ ...VALID.context[0], confidence: 'low' }] });
  assert.equal(v.errors.length, 0);
  assert.ok(v.warnings.some((w) => w.path === '$.overview' && w.keyword === 'maxLength'));
  assert.ok(v.warnings.some((w) => w.path === '$.context[0].uncertainty_note'));
});

test('OpenAI-style null optional fields are stripped before validation', () => {
  const v = validateFinalOutput({ ...VALID, context: [{ ...VALID.context[0], uncertainty_note: null, wikipedia_title: null }] });
  assert.equal(v.errors.length, 0);
  assert.ok(!('uncertainty_note' in v.value.context[0]));
  assert.deepEqual(stripNulls({ a: null, b: [{ c: null, d: 1 }] }), { b: [{ d: 1 }] });
});

test('notes schema validates section notes', () => {
  assert.equal(validateNotesOutput({ notes: ['a'], entities: [{ name: 'X', kind: 'person' }] }).errors.length, 0);
  assert.ok(validateNotesOutput({ notes: 'a', entities: [] }).errors.some((e) => e.path === '$.notes'));
  assert.ok(validateNotesOutput({ notes: [], entities: [{ name: 'X', kind: 'nope' }] }).errors.some((e) => e.path === '$.entities[0].kind'));
});

test('provider-facing schemas drop validation-only keywords but keep structure, enums and descriptions', () => {
  const banned = ['minLength', 'maxLength', 'minItems', 'maxItems', 'minimum', 'maximum', 'pattern', '$schema', 'title'];
  const scan = (node, where) => {
    if (Array.isArray(node)) return node.forEach((n) => scan(n, where));
    if (!node || typeof node !== 'object') return;
    for (const k of Object.keys(node)) if (k !== 'properties') assert.ok(!banned.includes(k), `${where} still has ${k}`);
    Object.values(node.properties ?? {}).forEach((v) => scan(v, where));
    Object.entries(node).filter(([k]) => k !== 'properties').forEach(([, v]) => scan(v, where));
  };
  scan(FINAL_TOOL.input_schema, 'FINAL_TOOL'); scan(NOTES_TOOL.input_schema, 'NOTES_TOOL');
  assert.deepEqual(FINAL_TOOL.input_schema.required, ['overview', 'key_points', 'context', 'caveats']);
  assert.ok(FINAL_TOOL.input_schema.properties.context.items.properties.kind.enum.includes('person'));
  assert.ok(FINAL_TOOL.input_schema.properties.overview.description.includes('2–4 sentences'));
  assert.ok(FINAL_OUTPUT_SCHEMA.properties.overview.maxLength, 'the validation schema keeps its limits');
  assert.ok(!JSON.stringify(FINAL_TOOL.input_schema).includes('x-pattern-message'), 'custom messages are not sent to providers');
  assert.match(describeIssues(validateFinalOutput({ ...VALID, overview: '   ' }).errors).join(' '), /visible text/, 'feedback to the model is specific');
  assert.equal(toProviderSchema(NOTES_OUTPUT_SCHEMA).properties.notes.maxItems, undefined);
});

// ---- retry after a validation failure -----------------------------------------------------------------

function scriptedLlm(answers, { stream = false } = {}) {
  const calls = [];
  return {
    provider: 'fake', model: 'fake', calls,
    async callTool({ user, tool, onText }) {
      calls.push({ user, tool: tool.name });
      const next = tool.name === NOTES_TOOL.name ? { notes: ['n'], entities: [] } : answers[Math.min(calls.filter((c) => c.tool !== NOTES_TOOL.name).length - 1, answers.length - 1)];
      if (stream && onText && tool.name !== NOTES_TOOL.name) { onText(''); const j = JSON.stringify(next); for (let i = 15; i < j.length + 15; i += 15) { await sleep(25); onText(j.slice(0, i)); } }
      return next;
    },
  };
}

test('invalid answer → the model is called again WITH feedback → the valid answer is used', async () => {
  const SECRET = 'SECRET-VALUE-9f3';
  const invalid = { overview: '', key_points: 'oops', context: [{ term: SECRET, kind: SECRET, explanation: 'e', confidence: SECRET }], caveats: [] };
  const llm = scriptedLlm([invalid, VALID]);
  const events = []; const logs = [];
  const out = await summarizeArticle(input(SHORT), { llm, config: cfg(), onEvent: (e) => events.push(e), log: (event, f) => logs.push({ event, ...f }) });

  assert.equal(llm.calls.length, 2, 'one retry');
  assert.ok(!llm.calls[0].user.includes('rejected by automatic validation'));
  const retryPrompt = llm.calls[1].user;
  assert.match(retryPrompt, /rejected by automatic validation/);
  for (const path of ['$.overview', '$.key_points', '$.context[0].kind', '$.context[0].confidence']) assert.ok(retryPrompt.includes(path), `feedback names ${path}`);
  assert.ok(retryPrompt.startsWith(llm.calls[0].user), 'the original request is repeated in full');
  assert.ok(!retryPrompt.includes(SECRET), 'the invalid answer\'s values are not echoed back');

  assert.equal(out.summary.overview, VALID.overview);
  assert.equal(out.meta.validationRetries, 1);
  assert.deepEqual(events.find((e) => e.stage === 'repairing'), { type: 'progress', stage: 'repairing', attempt: 2, of: 3 });
  const failed = logs.find((l) => l.event === 'validation_failed');
  assert.deepEqual([failed.call, failed.attempt, failed.of], ['summary', 1, 3]);
  assert.ok(failed.issues.some((i) => i.startsWith('$.overview')) && !JSON.stringify(failed).includes(SECRET));
});

test('retries are bounded: still invalid after the allowed attempts → a clear error, never a malformed result', async () => {
  const SECRET = 'SECRET-VALUE-77';
  const bad = { overview: SECRET, key_points: [], context: [], caveats: [] }; // key_points needs at least one item
  const llm = scriptedLlm([bad]);
  const logs = [];
  await assert.rejects(
    summarizeArticle(input(SHORT), { llm, config: cfg({ validationRetries: 2 }), log: (e, f) => logs.push({ e, ...f }) }),
    (err) => err instanceof UpstreamError && /after 3 attempts/.test(err.publicMessage) && /\$\.key_points/.test(err.publicMessage) && !JSON.stringify([err.message, err.publicMessage]).includes(SECRET),
  );
  assert.equal(llm.calls.length, 3, '1 try + 2 retries');
  assert.equal(logs.filter((l) => l.e === 'validation_failed').length, 3);

  const once = scriptedLlm([bad]);
  await assert.rejects(summarizeArticle(input(SHORT), { llm: once, config: cfg({ validationRetries: 0 }) }), /after 1 attempt/);
  assert.equal(once.calls.length, 1, 'VALIDATION_RETRIES=0 disables retries');
});

test('soft issues are NOT retried: too-long text is clamped and a warning is logged', async () => {
  const long = { ...VALID, overview: 'x'.repeat(2000) };
  const llm = scriptedLlm([long]);
  const logs = [];
  const out = await summarizeArticle(input(SHORT), { llm, config: cfg(), log: (e, f) => logs.push({ e, ...f }) });
  assert.equal(llm.calls.length, 1);
  assert.equal(out.summary.overview.length, LIMITS.overview, 'clamped by the sanitiser');
  assert.equal(out.meta.validationRetries, 0);
  assert.ok(logs.some((l) => l.e === 'validation_warnings' && l.issues.some((i) => i.startsWith('$.overview'))));
});

test('long articles: an invalid SECTION answer is retried on its own, and the final merge is validated too', async () => {
  const calls = [];
  let notesCalls = 0;
  const llm = {
    provider: 'f', model: 'f',
    async callTool({ user, tool }) {
      calls.push(tool.name);
      if (tool.name === NOTES_TOOL.name) return ++notesCalls === 1 ? { notes: 'not a list', entities: [] } : { notes: ['ok'], entities: [] };
      return VALID;
    },
  };
  const events = [];
  const out = await summarizeArticle(input(Array.from({ length: 40 }, (_, i) => para(i)).join('\n\n')), { llm, config: cfg(), onEvent: (e) => events.push(e) });
  assert.equal(out.meta.validationRetries, 1);
  assert.equal(calls.filter((c) => c === NOTES_TOOL.name).length, out.meta.chunks + 1, 'one extra notes call for the bad section');
  assert.ok(events.some((e) => e.stage === 'repairing'));
});

test('the "repairing" status sticks: it is not overwritten by "waiting" when the retried attempt starts (providers reset instantly)', async () => {
  const bad = { overview: 'draft', key_points: [], context: [], caveats: [] };
  const events = [];
  await summarizeArticle(input(SHORT), { llm: scriptedLlm([bad, VALID], { stream: true }), config: cfg(), onEvent: (e) => events.push(e) });
  const stages = events.filter((e) => e.type === 'progress').map((e) => e.stage);
  assert.deepEqual(stages, ['waiting', 'writing', 'repairing', 'writing'], 'no "waiting" between repairing and the retried text');
  assert.deepEqual(events.find((e) => e.stage === 'repairing'), { type: 'progress', stage: 'repairing', attempt: 2, of: 3 });
});

test('streaming + retry: the live summary is cleared when an invalid attempt is replaced', async () => {
  const bad = { overview: 'First attempt text that will be rejected', key_points: [], context: [], caveats: [] };
  const llm = scriptedLlm([bad, VALID], { stream: true });
  const events = [];
  await summarizeArticle(input(SHORT), { llm, config: cfg(), onEvent: (e) => events.push(e) });
  const snaps = events.filter((e) => e.type === 'summary');
  const i = snaps.findIndex((s) => s.overview.startsWith('First attempt'));
  assert.ok(i >= 0, 'the first attempt was streamed');
  assert.ok(snaps.slice(i).some((s) => s.overview === '' && s.keyPoints.length === 0), 'cleared before the retry');
  assert.equal(snaps.at(-1).overview, VALID.overview);
});

// ---- result schema ----------------------------------------------------------------------------------------

test('every result the pipeline returns conforms to RESULT_SCHEMA (single, chunked, truncated, with references)', async () => {
  const lookup = async (title) => ({ source: 'Wikipedia', title, url: 'https://en.wikipedia.org/wiki/X', excerpt: 'An excerpt.' });
  const withWiki = { ...VALID, context: [{ ...VALID.context[0], wikipedia_title: 'Congestion pricing' }] };
  for (const [text, llmAnswer, extra] of [
    [SHORT, VALID, {}],
    [SHORT, withWiki, { lookup }],
    [Array.from({ length: 40 }, (_, i) => para(i)).join('\n\n'), withWiki, { lookup }],
    [Array.from({ length: 300 }, (_, i) => para(i)).join('\n\n'), VALID, {}],
  ]) {
    const out = await summarizeArticle(input(text), { llm: scriptedLlm([llmAnswer]), config: cfg(), ...extra });
    const { errors } = validateSchema(out, RESULT_SCHEMA);
    assert.deepEqual(errors, [], JSON.stringify(errors));
    assert.equal(out.meta.validationRetries, 0);
  }
});

test('safety net: a result that would break the contract is stopped inside the backend', async () => {
  const logs = [];
  const withWiki = { ...VALID, context: [{ ...VALID.context[0], wikipedia_title: 'X' }] };
  const insecure = async () => ({ source: 'Wikipedia', title: 'X', url: 'http://not-https.example/x', excerpt: '' }); // a bug upstream
  await assert.rejects(
    summarizeArticle(input(SHORT), { llm: scriptedLlm([withWiki]), lookup: insecure, config: cfg(), log: (e, f) => logs.push({ e, ...f }) }),
    /does not match RESULT_SCHEMA/,
  );
  assert.ok(logs.some((l) => l.e === 'result_invalid' && l.issues.some((i) => i.includes('reference.url'))));
});

// ---- HTTP: schema endpoint, text-arrival log, mock invalid -----------------------------------------------------

async function start(config, llm, log = () => {}) {
  const app = createApp({ config, llm, lookup: null, log });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  return { app, base: `http://127.0.0.1:${app.address().port}`, port: app.address().port, close: () => new Promise((r) => { app.closeAllConnections?.(); app.close(r); }) };
}
const stream = async (base, text, headers = {}) => {
  const res = await fetch(`${base}/api/summarize/stream`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ text }) });
  const events = [];
  for await (const l of readLines(res.body)) if (l.trim()) events.push(JSON.parse(l));
  return events;
};

test('GET /api/schema publishes the contract (auth enforced) and the served schema validates a real result', async (t) => {
  const config = loadConfig({ LLM_PROVIDER: 'mock', EXTENSION_TOKEN: 'tok', MOCK_STREAM_DELAY_MS: '0' });
  const s = await start(config, createLlm(config)); t.after(s.close);
  assert.equal((await fetch(`${s.base}/api/schema`)).status, 401);
  const doc = await (await fetch(`${s.base}/api/schema`, { headers: { authorization: 'Bearer tok' } })).json();
  assert.equal(doc.version, 1);
  assert.deepEqual(Object.keys(doc).sort(), ['modelOutput', 'result', 'sectionNotesOutput', 'version']);
  assert.equal(doc.result.title, 'ArticleContextResult');
  assert.deepEqual(doc.modelOutput.required, ['overview', 'key_points', 'context', 'caveats']);
  const events = await stream(s.base, para(1).repeat(3), { authorization: 'Bearer tok' });
  const { type, ...result } = events.at(-1);
  assert.equal(type, 'result');
  assert.deepEqual(validateSchema(result, doc.result).errors, [], 'a real result validates against the schema the API serves');
});

test('LOG_STREAM=true logs every chunk of text as it arrives (cumulative totals, timings, resets); off by default', async (t) => {
  const logs = [];
  const bad = { overview: 'x', key_points: [], context: [], caveats: [] };
  const mk = (extra) => ({ ...loadConfig({ LLM_PROVIDER: 'mock', ...extra }), validationRetries: 2 });

  const on = await start(mk({ LOG_STREAM: 'true' }), scriptedLlm([bad, VALID], { stream: true }), (event, f) => logs.push({ event, ...f })); t.after(on.close);
  const events = await stream(on.base, para(1).repeat(3));
  assert.equal(events.at(-1).type, 'result');
  const texts = logs.filter((l) => l.event === 'text');
  assert.ok(texts.length >= 4, `chunks logged: ${texts.length}`);
  assert.ok(texts.every((l) => typeof l.atMs === 'number' && l.add === l.delta.length && l.add > 0));
  assert.equal(logs.filter((l) => l.event === 'text_reset').length, 1, 'only the discarded first attempt is marked (not the start of the first attempt)');
  const reset = logs.findIndex((l) => l.event === 'text_reset');
  assert.ok(reset > 0);
  const lastAttempt = texts.filter((_, i) => logs.indexOf(texts[i]) > reset);
  assert.equal(lastAttempt.reduce((n, l) => n + l.add, 0), JSON.stringify(VALID).length, 'the pieces add up to the full JSON answer');
  assert.deepEqual(lastAttempt.map((l) => l.total), [...lastAttempt.map((l) => l.total)].sort((a, b) => a - b), 'totals only grow');
  assert.equal(lastAttempt.map((l) => l.delta).join(''), JSON.stringify(VALID));
  const done = logs.find((l) => l.event === 'summarized');
  assert.ok(done.textChunks >= 3 && done.textChars === JSON.stringify(VALID).length && done.validationRetries === 1);
  assert.ok(logs.some((l) => l.event === 'validation_failed'));

  const off = []; // default: no per-chunk text in the logs (it is article-derived), but counts are still there
  const quiet = await start(mk({}), scriptedLlm([VALID], { stream: true }), (event, f) => off.push({ event, ...f })); t.after(quiet.close);
  await stream(quiet.base, para(1).repeat(3));
  assert.ok(!off.some((l) => l.event === 'text'));
  assert.ok(off.find((l) => l.event === 'summarized').textChunks >= 3);
});

test('mock MOCK_INVALID: a malformed first answer is repaired through the real HTTP path', async (t) => {
  const config = loadConfig({ LLM_PROVIDER: 'mock', MOCK_STREAM_DELAY_MS: '0' });
  const s = await start(config, createLlm(config)); t.after(s.close);
  const events = await stream(s.base, `${para(1).repeat(3)} MOCK_INVALID`);
  const stages = events.filter((e) => e.type === 'progress').map((e) => e.stage);
  assert.ok(stages.includes('repairing'));
  const result = events.at(-1);
  assert.equal(result.type, 'result');
  assert.equal(result.meta.validationRetries, 1);
  assert.ok(result.summary.overview.startsWith('[MOCK]'));
});

// ---- the CLI -----------------------------------------------------------------------------------------------------

test('stream-log formatter: prints only the NEW text of each snapshot, and shows resets', () => {
  const f = createFormatter();
  assert.deepEqual(f({ type: 'progress', stage: 'reading', done: 1, total: 3 }, 100), ['+0.10s   stage: reading section 1/3']);
  assert.match(f({ type: 'summary', overview: 'Hello', keyPoints: [] }, 200)[0], /overview\s+\+\s*5 chars "Hello"\s+\(total 5\)/);
  assert.match(f({ type: 'summary', overview: 'Hello wor', keyPoints: [] }, 300)[0], /\+\s*4 chars " wor"\s+\(total 9\)/);
  const two = f({ type: 'summary', overview: 'Hello world', keyPoints: ['A'] }, 400);
  assert.equal(two.length, 2);
  assert.match(two[1], /key point 1\s+\+\s*1 chars "A"/);
  assert.match(f({ type: 'summary', overview: '', keyPoints: [] }, 500)[0], /reset/);
  assert.match(f({ type: 'progress', stage: 'repairing', attempt: 2, of: 3 }, 600)[0], /asking the model to fix it \(attempt 2 of 3\)/);
  assert.deepEqual(f({ type: 'ping' }, 700), []);
  assert.match(f({ type: 'error', message: 'boom' }, 800)[0], /✘ error: boom/);
});

test('npm run stream-log: the CLI shows text arriving incrementally against a running backend', async (t) => {
  const config = loadConfig({ LLM_PROVIDER: 'mock', MOCK_STREAM_DELAY_MS: '20' });
  const s = await start(config, createLlm(config)); t.after(s.close);
  const script = fileURLToPath(new URL('../scripts/stream-log.js', import.meta.url));
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env: { ...process.env, PORT: String(s.port), EXTENSION_TOKEN: '' } });
    let buf = ''; child.stdout.on('data', (d) => (buf += d)); child.stderr.on('data', (d) => (buf += d));
    child.on('close', () => resolve(buf)); child.on('error', reject);
  });
  assert.match(out, /stage: waiting/);
  assert.ok((out.match(/overview\s+\+/g) || []).length >= 4, 'many separate overview updates');
  assert.match(out, /key point 1/);
  assert.match(out, /✔ result: .*validation retries 0/);
  assert.match(out, /\d+ live summary update\(s\)/);
});
