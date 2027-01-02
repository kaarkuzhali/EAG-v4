// Reference lookup. The model is NOT allowed to produce URLs (models invent plausible-looking
// links). Instead it may suggest an English Wikipedia *title*; we check that the page exists
// via Wikipedia's public REST API and build the link ourselves. Only verified links are returned.
//
// Limit: "the page exists" is not "the explanation is correct". The popup shows Wikipedia's own
// lead sentence next to the model's explanation so the reader can compare them.

const MAX_CACHE = 500;

export function createWikipediaLookup({ fetchImpl = fetch, timeoutMs = 4000, lang = 'en' } = {}) {
  const cache = new Map();

  return async function lookup(rawTitle) {
    const title = String(rawTitle || '').replace(/\s+/g, ' ').trim();
    if (!title) return null;
    if (cache.has(title)) return cache.get(title);

    let result = null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const url = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}?redirect=true`;
      const res = await fetchImpl(url, {
        headers: { accept: 'application/json', 'user-agent': 'ArticleContextReader/1.0 (self-hosted backend)' },
        signal: ctrl.signal,
      });
      if (res.ok) {
        const data = await res.json();
        const pageUrl = data?.content_urls?.desktop?.page;
        // "standard" excludes disambiguation pages (ambiguous) and the main page.
        if (data?.type === 'standard' && typeof pageUrl === 'string' && isWikipediaUrl(pageUrl)) {
          result = {
            source: 'Wikipedia',
            title: String(data.title || title).slice(0, 200),
            url: pageUrl,
            excerpt: String(data.extract || '').slice(0, 320),
          };
        }
      }
    } catch {
      result = null; // network problem or timeout → simply "no verified reference"
    } finally {
      clearTimeout(timer);
    }

    // Cache hits and clean misses. (Errors are cached as misses too; the cache is small and short-lived.)
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
    cache.set(title, result);
    return result;
  };
}

function isWikipediaUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && /(^|\.)wikipedia\.org$/.test(u.hostname);
  } catch {
    return false;
  }
}

/** Replace each item's model-suggested title with a verified reference object (or null). */
export async function attachReferences(items, lookup) {
  const withRefs = await Promise.all(
    items.map(async ({ wikipediaTitle, ...item }) => {
      let reference = null;
      if (lookup && wikipediaTitle) {
        try {
          reference = await lookup(wikipediaTitle);
        } catch {
          reference = null;
        }
      }
      return { ...item, reference };
    }),
  );
  return { items: withRefs, checked: Boolean(lookup) };
}
