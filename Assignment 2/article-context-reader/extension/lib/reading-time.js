// Pure helpers for word counting and reading time (no browser APIs → unit-testable in Node).

export const DEFAULT_WPM = 220;
export const MIN_WPM = 50;
export const MAX_WPM = 1000;

/** Clamp to a sane integer; anything unusable falls back to the default. */
export function sanitizeWpm(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_WPM;
  return Math.min(MAX_WPM, Math.max(MIN_WPM, Math.round(n)));
}

/**
 * Count words. Intl.Segmenter understands scripts without spaces (Chinese, Japanese, Thai)
 * where splitting on whitespace would count a whole paragraph as one "word".
 * Falls back to whitespace splitting where Segmenter is unavailable.
 */
export function countWords(text) {
  if (!text) return 0;
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    let count = 0;
    for (const part of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)) {
      if (part.isWordLike) count++;
    }
    return count;
  }
  return (text.match(/\S+/g) || []).length;
}

/** Minutes as a real number (e.g. 4.6). */
export function estimateReadingMinutes(wordCount, wpm = DEFAULT_WPM) {
  if (!(wordCount > 0)) return 0;
  return wordCount / sanitizeWpm(wpm);
}

/** Human label shown in the popup, always in minutes. */
export function formatReadingTime(wordCount, wpm = DEFAULT_WPM) {
  const minutes = estimateReadingMinutes(wordCount, wpm);
  if (minutes === 0) return '–';
  if (minutes < 1) return 'under 1 min';
  return `${Math.round(minutes)} min`;
}
