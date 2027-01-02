// Safe handling of long articles: normalise → cap → split on paragraph boundaries.

const MAX_PARAGRAPH_CHARS = 2000;
export const OMISSION_MARKER = '[… part of the article was omitted here for length …]';

/** Split text into paragraphs; over-long paragraphs are split on sentence boundaries. */
export function toParagraphs(text, maxParagraphChars = MAX_PARAGRAPH_CHARS) {
  const out = [];
  for (const raw of String(text).replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const para = raw.replace(/\s+/g, ' ').trim();
    if (!para) continue;
    if (para.length <= maxParagraphChars) out.push(para);
    else out.push(...splitLongParagraph(para, maxParagraphChars));
  }
  return out;
}

function splitLongParagraph(para, max) {
  const pieces = [];
  let current = '';
  for (const sentence of para.split(/(?<=[.!?。！？])\s+/)) {
    if (sentence.length > max) {
      // No usable sentence boundary (e.g. CJK text, minified blobs): hard-slice.
      if (current) pieces.push(current);
      current = '';
      for (let i = 0; i < sentence.length; i += max) pieces.push(sentence.slice(i, i + max));
    } else if (current && current.length + 1 + sentence.length > max) {
      pieces.push(current);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

const joinedLength = (paras) => paras.reduce((n, p) => n + p.length, 0) + Math.max(0, paras.length - 1) * 2;

/**
 * Enforce a hard cap on how much text we analyse.
 * If the article is too long we keep the first 75% of the budget and the last 25%
 * (introductions and conclusions carry the most summary-relevant content) and put
 * an explicit marker where text was dropped, so the model knows it is incomplete.
 */
export function prepareText(text, maxChars) {
  const paras = toParagraphs(text);
  const total = joinedLength(paras);
  if (total <= maxChars) {
    return { text: paras.join('\n\n'), truncated: false, originalChars: total, keptChars: total };
  }

  const headBudget = Math.floor(maxChars * 0.75);
  const tailBudget = Math.max(0, maxChars - headBudget - OMISSION_MARKER.length - 4);

  const head = [];
  let used = 0;
  let i = 0;
  for (; i < paras.length; i++) {
    const add = paras[i].length + (head.length ? 2 : 0);
    if (used + add > headBudget) break;
    head.push(paras[i]);
    used += add;
  }

  const tail = [];
  used = 0;
  for (let j = paras.length - 1; j >= i; j--) {
    const add = paras[j].length + (tail.length ? 2 : 0);
    if (used + add > tailBudget) break;
    tail.unshift(paras[j]);
    used += add;
  }

  const kept = joinedLength(head) + joinedLength(tail);
  return {
    text: [...head, OMISSION_MARKER, ...tail].join('\n\n'),
    truncated: true,
    originalChars: total,
    keptChars: kept,
  };
}

/**
 * Greedy paragraph-aligned chunking. No overlap on purpose: overlapping chunks are the
 * main cause of repeated points in map-reduce summaries.
 */
export function splitIntoChunks(text, targetChars) {
  const chunks = [];
  let current = [];
  let length = 0;
  for (const para of toParagraphs(text)) {
    const add = para.length + (current.length ? 2 : 0);
    if (current.length && length + add > targetChars) {
      chunks.push(current.join('\n\n'));
      current = [para];
      length = para.length;
    } else {
      current.push(para);
      length += add;
    }
  }
  if (current.length) chunks.push(current.join('\n\n'));

  // Fold a tiny trailing chunk into the previous one (a lone fragment summarises badly).
  if (chunks.length > 1 && chunks[chunks.length - 1].length < targetChars * 0.25) {
    const last = chunks.pop();
    chunks[chunks.length - 1] += `\n\n${last}`;
  }
  return chunks;
}

/** Run fn over items with bounded concurrency; stops scheduling new work after a failure. */
export async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  let failed = false;
  async function worker() {
    while (!failed) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index], index);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
