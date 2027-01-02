/*
 * Article extractor.
 *
 * Injected on demand by the popup via chrome.scripting.executeScript — it is NOT a
 * persistent content script, so it never runs on pages unless the user opens the popup.
 * It only READS the page (no DOM changes) and returns plain text to the popup.
 *
 * Approach (a small, dependency-free cousin of Mozilla Readability):
 *   1. Score every visible paragraph-ish node and credit its ancestors (nearer ancestors
 *      get more credit). Penalise containers that are mostly links. Prefer <article>/<main>.
 *   2. Take the best-scoring container, then collect its leaf-level blocks
 *      (paragraphs, headings, list items, quotes, code), skipping navigation, ads,
 *      share bars, comment sections, cookie banners, etc.
 *   3. If that yields too little text, fall back to a relaxed pass, then to raw text.
 *
 * Known limits are documented in the README ("Limitations").
 */
(() => {
  if (globalThis.__ACE_extract) return; // already injected in this page's isolated world

  const MIN_PARAGRAPH_CHARS = 40;
  const MAX_NODES_SCANNED = 4000;
  const MAX_OUTPUT_CHARS = 400_000;
  const MIN_ARTICLE_CHARS = 200;

  // Elements that are never article body. NOTE: <form> is deliberately absent — some sites
  // (e.g. classic ASP.NET) wrap the entire page in one.
  const BASE_UNWANTED = 'script,style,noscript,template,iframe,svg,canvas,nav,header,footer,aside,figcaption,button,select,textarea,input';
  const STRICT_UNWANTED = `${BASE_UNWANTED},dialog,[hidden],[aria-hidden="true"],[role="navigation"],[role="banner"],[role="contentinfo"],[role="complementary"],[role="search"],[role="dialog"]`;

  // Class/id words that mark page furniture inside the article container.
  const NOISE_RE = /(^|[\s_-])(ad|ads|advert|advertisement|sponsor|sponsored|promo|promoted|banner|cookie|cookies|consent|gdpr|newsletter|subscribe|subscription|signup|share|sharing|social|related|recommended|comments?|sidebar|widget|popup|modal|paywall|breadcrumbs?|toc|outbrain|taboola|read-more|more-stories)([\s_-]|$)/i;

  const SEMANTIC_ROOT = 'article, [itemprop="articleBody"], [role="main"], main';
  const BLOCKS = 'p, h1, h2, h3, h4, h5, h6, li, blockquote, pre';

  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();

  function isVisible(el) {
    try {
      if (typeof el.checkVisibility === 'function') {
        return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      }
    } catch { /* fall through */ }
    return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  }

  function linkDensity(el) {
    const total = norm(el.textContent).length;
    if (!total) return 1;
    let linked = 0;
    for (const a of el.querySelectorAll('a')) linked += norm(a.textContent).length;
    return Math.min(1, linked / total);
  }

  // ---- step 1: find the container ------------------------------------------------

  function findContainer(unwanted) {
    const scores = new Map();
    const credit = (el, points) => {
      if (el && el !== document.documentElement) scores.set(el, (scores.get(el) || 0) + points);
    };

    const nodes = Array.from(document.body.querySelectorAll('p, pre, blockquote')).slice(0, MAX_NODES_SCANNED);
    for (const node of nodes) {
      if (node.closest(unwanted) || !isVisible(node)) continue;
      const text = norm(node.textContent);
      if (text.length < MIN_PARAGRAPH_CHARS) continue;
      // More commas (or CJK/Arabic equivalents) and more length ≈ more "prose-like".
      const points = 1 + (text.match(/[,，、،]/g) || []).length + Math.min(Math.floor(text.length / 100), 3);
      const parent = node.parentElement;
      credit(parent, points);
      credit(parent?.parentElement, points / 2);
      credit(parent?.parentElement?.parentElement, points / 3);
    }

    let best = null;
    let bestScore = 0;
    for (const [el, raw] of scores) {
      let score = raw * (1 - linkDensity(el));
      if (el.matches(SEMANTIC_ROOT)) score *= 1.3;
      if (NOISE_RE.test(`${el.getAttribute('class') || ''} ${el.id || ''}`)) score *= 0.5;
      if (score > bestScore) { best = el; bestScore = score; }
    }
    return best;
  }

  // ---- step 2: collect clean text from the container -------------------------------

  function collect(root, unwanted) {
    const rootLen = norm(root.textContent).length;

    // Pre-compute "noisy" descendants. A noisy-looking wrapper that holds most of the text
    // (e.g. class="with-sidebar" around the whole article) is kept.
    const noisy = new Set();
    for (const el of root.querySelectorAll('[class], [id]')) {
      if (NOISE_RE.test(`${el.getAttribute('class') || ''} ${el.id || ''}`) &&
          norm(el.textContent).length < rootLen * 0.5) {
        noisy.add(el);
      }
    }
    const insideNoise = (el) => {
      for (let a = el; a && a !== root; a = a.parentElement) if (noisy.has(a)) return true;
      return false;
    };

    const lines = [];
    let previous = '';
    for (const el of root.querySelectorAll(BLOCKS)) {
      if (el.querySelector(BLOCKS)) continue; // only leaf blocks → avoids counting text twice
      const blocked = el.closest(unwanted);
      if (blocked && blocked !== root && root.contains(blocked)) continue;
      if (insideNoise(el) || !isVisible(el)) continue;

      const text = norm(el.textContent);
      if (!text) continue;
      const tag = el.tagName;
      const isHeading = /^H[1-6]$/.test(tag);
      if (!isHeading && text.length < 25 && !/[.!?。！？]$/.test(text)) continue; // stray labels, "Share", dates…
      if ((tag === 'LI' || text.length < 80) && linkDensity(el) > 0.6) continue; // link lists, "related" teasers
      if (text === previous) continue;
      previous = text;

      lines.push(isHeading ? `## ${text}` : tag === 'LI' ? `- ${text}` : text);
    }
    return lines.join('\n\n');
  }

  // ---- metadata ---------------------------------------------------------------------

  const meta = (sel) => norm(document.querySelector(sel)?.getAttribute('content'));

  function getTitle(root) {
    return (norm((root && root.querySelector('h1'))?.textContent) ||
            norm(document.querySelector('h1')?.textContent) ||
            meta('meta[property="og:title"]') ||
            norm(document.title)).slice(0, 300);
  }

  // ---- orchestration ----------------------------------------------------------------

  function attempt(unwanted) {
    const container = findContainer(unwanted);
    if (!container) return null;
    const text = collect(container, unwanted);
    return text.length >= MIN_ARTICLE_CHARS ? { container, text } : null;
  }

  globalThis.__ACE_extract = function extract() {
    try {
      let method = 'scored';
      let found = attempt(STRICT_UNWANTED);

      if (!found) { // e.g. a cookie wall set aria-hidden on the whole page
        method = 'relaxed';
        found = attempt(BASE_UNWANTED);
      }
      if (!found) { // last resort: all visible text in <main>/<article>/<body>
        method = 'raw-text';
        const root = document.querySelector(SEMANTIC_ROOT) || document.body;
        const text = norm(root.innerText || root.textContent);
        found = { container: root, text: text.length >= MIN_ARTICLE_CHARS ? text : '' };
      }

      let text = found.text.slice(0, MAX_OUTPUT_CHARS);
      const semantic = found.container.matches?.(SEMANTIC_ROOT);
      const confidence = method === 'raw-text' ? 'low' : semantic && text.length > 1500 ? 'high' : 'medium';

      return {
        ok: true,
        url: location.href,
        title: getTitle(found.container),
        lang: document.documentElement.lang || '',
        publishedTime: meta('meta[property="article:published_time"]') || meta('meta[name="date"]') ||
                       (document.querySelector('time[datetime]')?.getAttribute('datetime') || ''),
        text,
        truncated: found.text.length > MAX_OUTPUT_CHARS,
        method,
        confidence,
      };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  };
})();
