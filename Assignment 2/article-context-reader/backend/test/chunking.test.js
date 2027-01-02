import test from 'node:test';
import assert from 'node:assert/strict';
import { toParagraphs, prepareText, splitIntoChunks, mapWithConcurrency, OMISSION_MARKER } from '../src/chunking.js';

const para = (n, len = 300) => `P${n} ` + 'word '.repeat(Math.ceil(len / 5)).trim() + '.';
const article = (count, len) => Array.from({ length: count }, (_, i) => para(i, len)).join('\n\n');

test('toParagraphs splits giant paragraphs on sentence boundaries and respects the max', () => {
  const giant = Array.from({ length: 200 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
  const out = toParagraphs(giant, 500);
  assert.ok(out.length > 5);
  assert.ok(out.every((p) => p.length <= 500));
});

test('toParagraphs hard-slices text with no sentence boundaries', () => {
  const out = toParagraphs('x'.repeat(5000), 1000);
  assert.equal(out.length, 5);
});

test('prepareText leaves short text alone', () => {
  const r = prepareText(article(3, 200), 10_000);
  assert.equal(r.truncated, false);
  assert.equal(r.keptChars, r.originalChars);
});

test('prepareText caps long text, keeps head and tail, marks the gap', () => {
  const r = prepareText(article(100, 300), 5000);
  assert.equal(r.truncated, true);
  assert.ok(r.text.length <= 5000, `got ${r.text.length}`);
  assert.ok(r.text.includes(OMISSION_MARKER));
  assert.ok(r.text.startsWith('P0 '), 'keeps the beginning');
  assert.ok(r.text.includes('P99 '), 'keeps the ending');
  assert.ok(!r.text.includes('P50 '), 'drops the middle');
  assert.ok(r.keptChars < r.originalChars);
});

test('splitIntoChunks respects the target size and loses nothing', () => {
  const text = article(60, 400);
  const chunks = splitIntoChunks(text, 5000);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.length <= 5000 * 1.3));
  const rejoined = chunks.join('\n\n');
  for (let i = 0; i < 60; i++) assert.ok(rejoined.includes(`P${i} `), `paragraph ${i} missing`);
  // no duplicated paragraphs (no overlap)
  assert.equal((rejoined.match(/P7 /g) || []).length, 1);
});

test('splitIntoChunks folds a tiny trailing chunk into the previous one', () => {
  const chunks = splitIntoChunks(`${article(10, 400)}\n\nTail paragraph.`, 4100);
  assert.ok(chunks.at(-1).includes('Tail paragraph.'));
  assert.ok(chunks.at(-1).length >= 4100 * 0.25);
});

test('mapWithConcurrency bounds parallelism, keeps order, and stops after a failure', async () => {
  let active = 0, peak = 0;
  const out = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (n) => {
    active++; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--; return n * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60]);
  assert.ok(peak <= 2);

  let started = 0;
  await assert.rejects(mapWithConcurrency([1, 2, 3, 4, 5, 6], 1, async (n) => { started++; if (n === 2) throw new Error('boom'); }), /boom/);
  assert.equal(started, 2);
});
