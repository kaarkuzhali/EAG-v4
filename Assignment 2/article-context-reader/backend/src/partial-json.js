// Best-effort parsing of JSON that is still being generated.
//
// Models stream structured output as JSON text, e.g.  {"overview":"The city counc
// To show the summary while it is being written we repeatedly "close" the unfinished text
// (end the open string, close open arrays/objects) and parse that. If the cut point is
// awkward (a half-written key, a trailing comma, a dangling escape) we trim characters off
// the end until the result parses, so the user always sees the longest valid prefix.

const MAX_TRIM = 160;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function closeJson(text) {
  const stack = [];
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      if (stack.pop() !== ch) return null; // malformed: give up on this cut
    }
  }
  return text + (inString ? '"' : '') + stack.reverse().join('');
}

export function parsePartialJson(text) {
  if (typeof text !== 'string') return null;
  const src = text.trimStart();
  if (!src) return null;
  for (let cut = 0; cut <= Math.min(MAX_TRIM, src.length); cut++) {
    const candidate = closeJson(src.slice(0, src.length - cut));
    if (candidate === null) continue;
    try {
      const value = JSON.parse(candidate);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      /* trim one more character and retry */
    }
  }
  return null;
}

const clean = (v, max) => (typeof v === 'string' ? v.replace(CONTROL_CHARS, '').slice(0, max) : '');

/** What the popup may show while the final answer is still being written (article-sourced fields only). */
export function partialSummaryView(text) {
  const obj = parsePartialJson(text);
  if (!obj) return { overview: '', keyPoints: [] };
  return {
    overview: clean(obj.overview, 1500),
    keyPoints: (Array.isArray(obj.key_points) ? obj.key_points : []).map((p) => clean(p, 400)).filter(Boolean).slice(0, 10),
  };
}
