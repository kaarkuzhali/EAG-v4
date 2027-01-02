// Validation of incoming requests and sanitisation of model output.
// Model output is treated as untrusted: it is clamped, type-checked and URL-stripped
// before it reaches the extension.

import { UpstreamError } from './errors.js';
import { CONTEXT_KINDS, CONFIDENCE_LEVELS, FINAL_OUTPUT_SCHEMA, NOTES_OUTPUT_SCHEMA } from './schemas.js';
import { validateSchema } from './json-schema.js';

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const clip = (value, max) =>
  typeof value === 'string' ? value.replace(CONTROL_CHARS, '').trim().slice(0, max) : '';
const stripUrls = (s) => s.replace(/\b(?:https?:\/\/|www\.)\S+/gi, '[link removed]');
const strArray = (value, maxItems, maxLen) =>
  (Array.isArray(value) ? value : []).map((v) => clip(v, maxLen)).filter(Boolean).slice(0, maxItems);

// ---- request -----------------------------------------------------------------

/** Keep only origin + path of a URL (drop query strings, fragments and credentials). */
function safeUrl(value) {
  try {
    const u = new URL(String(value));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return `${u.origin}${u.pathname}`.slice(0, 500);
  } catch {
    return '';
  }
}

export function validateRequest(body, { minChars = 200 } = {}) {
  const fail = (code, message) => ({ ok: false, code, message });
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail('invalid_request', 'The request body must be a JSON object.');
  }
  if (typeof body.text !== 'string') return fail('invalid_request', '"text" (string) is required.');
  const text = body.text.replace(CONTROL_CHARS, '').trim();
  if (text.length < minChars) {
    return fail('text_too_short', `The article text is too short to summarise (minimum ${minChars} characters).`);
  }
  return {
    ok: true,
    value: {
      text,
      title: clip(body.title, 300),
      url: safeUrl(body.url),
      lang: clip(body.lang, 35),
      publishedTime: clip(body.publishedTime, 64),
    },
  };
}

// ---- model output ------------------------------------------------------------

// Wikipedia forbids these characters in titles; rejecting them also blocks odd injections.
const VALID_WIKI_TITLE = /^[^#<>[\]{}|\n\r]{1,200}$/;

function sanitizeContextItem(item) {
  if (!item || typeof item !== 'object') return null;
  const term = clip(item.term, 120);
  const explanation = stripUrls(clip(item.explanation, 700));
  if (!term || !explanation) return null;
  const wiki = clip(item.wikipedia_title, 200);
  return {
    term,
    kind: CONTEXT_KINDS.includes(item.kind) ? item.kind : 'background',
    explanation,
    // Anything the model didn't clearly mark as high/medium is treated as low.
    confidence: CONFIDENCE_LEVELS.includes(item.confidence) ? item.confidence : 'low',
    uncertaintyNote: stripUrls(clip(item.uncertainty_note, 300)),
    wikipediaTitle: VALID_WIKI_TITLE.test(wiki) ? wiki : '',
  };
}

export function sanitizeFinal(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const overview = clip(r.overview, 1500);
  if (!overview) throw new UpstreamError('The model returned an empty summary.', { retryable: true });
  return {
    overview,
    keyPoints: strArray(r.key_points, 10, 400),
    context: (Array.isArray(r.context) ? r.context : []).slice(0, 12).map(sanitizeContextItem).filter(Boolean),
    caveats: strArray(r.caveats, 6, 300),
  };
}

export function sanitizeNotes(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    notes: strArray(r.notes, 15, 500),
    entities: (Array.isArray(r.entities) ? r.entities : [])
      .slice(0, 15)
      .map((e) =>
        e && typeof e === 'object' && clip(e.name, 120)
          ? {
              name: clip(e.name, 120),
              kind: CONTEXT_KINDS.includes(e.kind) ? e.kind : 'background',
              describedAs: clip(e.how_article_describes_it, 250),
            }
          : null,
      )
      .filter(Boolean),
  };
}

/** Merge items that name the same thing (chunking often surfaces the same entity twice). */
export function dedupeContext(items, max = 8) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = item.term.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

// ---- validation of model answers --------------------------------------------------------------------

/** OpenAI strict mode returns optional fields as null; our schemas model "absent", so drop the nulls first. */
export function stripNulls(value) {
  if (Array.isArray(value)) return value.map(stripNulls);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null).map(([k, v]) => [k, stripNulls(v)]));
  }
  return value;
}

/**
 * Validate the model's summary answer. → { value (nulls removed), errors, warnings }
 * errors   = hard violations: the caller retries the model with feedback
 * warnings = soft ones (too long, uncertainty note missing): logged, then the sanitiser clamps/fills
 */
export function validateFinalOutput(raw) {
  const value = stripNulls(raw);
  const { errors, warnings } = validateSchema(value, FINAL_OUTPUT_SCHEMA);
  if (Array.isArray(value?.context)) {
    value.context.forEach((item, i) => {
      if (item && typeof item === 'object' && item.confidence && item.confidence !== 'high' && !item.uncertainty_note) {
        warnings.push({ path: `$.context[${i}].uncertainty_note`, keyword: 'semantic', message: 'recommended when confidence is not "high"', soft: true });
      }
    });
  }
  return { value, errors, warnings };
}

export function validateNotesOutput(raw) {
  const value = stripNulls(raw);
  return { value, ...validateSchema(value, NOTES_OUTPUT_SCHEMA) };
}
