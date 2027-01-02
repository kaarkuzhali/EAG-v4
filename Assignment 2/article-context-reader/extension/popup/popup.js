// Popup controller.
//
// Flow
//   open popup → (activeTab grants access to this tab) → inject extractor → show reading time
//   click "Summarize" → re-extract → POST to the backend → render the streamed summary live, then the result
//
// Privacy rules enforced here
//   * Page text is read locally on open (for the reading time) but only SENT after a click.
//   * Nothing is written to chrome.storage except settings (see lib/settings.js).
//   * Model output is rendered with textContent only (never innerHTML) and links must be https.

import { countWords, formatReadingTime } from '../lib/reading-time.js';
import { getSettings } from '../lib/settings.js';

const MIN_WORDS_FOR_ARTICLE = 50;   // below this we say "no article found"
const MIN_WORDS_TO_SUMMARIZE = 100; // below this summarising isn't worthwhile
const MAX_CLIENT_CHARS = 400_000;   // safety cap on what the popup will ever send
// Streaming timeouts: give up if NOTHING arrives for a while (the backend sends a heartbeat every 15 s,
// so silence means a dead connection), and cap the whole run so it can never hang forever.
// While waiting, show elapsed time after 10 s and a reassuring hint after 45 s, so a slow model never looks frozen.
const ELAPSED_AFTER_MS = 10_000;
const HINT_AFTER_MS = 45_000;
const IDLE_TIMEOUT_MS = 90_000;
const MAX_TOTAL_MS = 30 * 60_000;

const $ = (id) => document.getElementById(id);
const VIEWS = ['state-checking', 'state-unsupported', 'state-no-article', 'article-panel', 'state-loading', 'state-error', 'results'];
const show = (...ids) => VIEWS.forEach((id) => { $(id).hidden = !ids.includes(id); });

const app = { tab: null, settings: null, article: null, controller: null, cancelled: false, streamShown: false, startedAt: 0, stage: '', baseText: '' };

// ---- small DOM helper (text only: no innerHTML anywhere) ---------------------------------

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else el.setAttribute(key, value);
  }
  for (const child of children.flat()) if (child) el.append(child);
  return el;
}

// ---- page support & extraction -----------------------------------------------------------

function checkSupported(url) {
  let u;
  try { u = new URL(url); } catch { return { ok: false, reason: "Chrome doesn't allow extensions to read this page." }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, reason: u.protocol === 'file:'
      ? 'Local files are not supported. Open the article from a web address instead.'
      : "Browser pages (like chrome:// or the new tab page) can't be read by extensions." };
  }
  if (u.hostname === 'chromewebstore.google.com' || (u.hostname === 'chrome.google.com' && u.pathname.startsWith('/webstore'))) {
    return { ok: false, reason: "Chrome doesn't let extensions run on the Chrome Web Store." };
  }
  if (u.pathname.toLowerCase().endsWith('.pdf')) {
    return { ok: false, reason: "PDFs open in Chrome's built-in viewer, which extensions can't read." };
  }
  return { ok: true };
}

/** Inject the extractor into the active tab (top frame only) and return its result. */
async function extractArticle(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content/extractor.js'] });
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => (globalThis.__ACE_extract ? globalThis.__ACE_extract() : { ok: false, error: 'extractor missing' }),
  });
  const result = injection?.result;
  if (!result?.ok) throw new Error(result?.error || 'Extraction failed');
  return { ...result, wordCount: countWords(result.text) };
}

// ---- init ------------------------------------------------------------------------------

async function init() {
  $('version').textContent = `v${chrome.runtime.getManifest?.().version ?? '?'}`; // so you can tell which build is loaded
  $('open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('summarize-btn').addEventListener('click', summarize);
  $('retry-btn').addEventListener('click', summarize);
  const cancel = () => { app.cancelled = true; app.controller?.abort(); };
  $('cancel-btn').addEventListener('click', cancel);
  $('stream-cancel').addEventListener('click', cancel);

  show('state-checking');
  app.settings = await getSettings();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  app.tab = tab;
  const support = checkSupported(tab?.url);
  if (!support.ok) return unsupported(support.reason);

  try {
    app.article = await extractArticle(tab.id);
  } catch {
    // executeScript rejects on pages extensions may not touch (or that are still loading).
    return unsupported("Chrome doesn't allow extensions to read this page. If it is still loading, wait a moment and reopen this popup.");
  }

  if (app.article.wordCount < MIN_WORDS_FOR_ARTICLE) {
    $('no-article-reason').textContent = app.article.wordCount === 0
      ? "This page doesn't have any article text we could find."
      : `Only about ${app.article.wordCount} words of article text were found on this page.`;
    return show('state-no-article');
  }
  renderArticlePanel();
  show('article-panel');
}

function unsupported(reason) {
  $('unsupported-reason').textContent = reason;
  show('state-unsupported');
}

function renderArticlePanel() {
  const { article, settings } = app;
  $('article-title').textContent = article.title || 'Untitled page';
  $('article-source').textContent = hostOf(article.url);
  $('reading-time').textContent = formatReadingTime(article.wordCount, settings.wpm);
  $('word-count').textContent = `${article.wordCount.toLocaleString()} words`;
  $('wpm').textContent = `${settings.wpm} words/min`;
  $('backend-host').textContent = hostOf(settings.backendUrl);

  const warnings = [];
  if (article.confidence === 'low') warnings.push("This page doesn't look much like an article, so the text may include unrelated content.");
  if (article.truncated || article.text.length > MAX_CLIENT_CHARS) warnings.push('This page is extremely long. Only the first part will be sent.');
  if (article.wordCount < MIN_WORDS_TO_SUMMARIZE) warnings.push('This is quite short. A summary may not add much.');
  $('extract-warning').hidden = warnings.length === 0;
  $('extract-warning').textContent = warnings.join(' ');
  $('summarize-btn').disabled = false;
  $('summarize-btn').textContent = 'Summarize';
}

// ---- summarize (streaming) -------------------------------------------------------------
//
// The backend streams newline-delimited JSON events (see backend/src/app.js):
//   progress → status text      summary → growing article-only summary (shown live)
//   result   → final answer     error   → failure after streaming began
// Context is never shown from partial data: it appears with the final, reference-checked result.

async function summarize() {
  app.cancelled = false;
  $('summarize-btn').disabled = true;
  resetResultsView();
  app.startedAt = Date.now();
  app.stage = '';
  setProgress('Summarizing…');
  const elapsedTimer = setInterval(renderProgress, 1000);
  show('article-panel', 'state-loading');

  const controller = new AbortController();
  app.controller = controller;
  let timedOut = false;
  const abortTimedOut = () => { timedOut = true; controller.abort(); };
  const capTimer = setTimeout(abortTimedOut, MAX_TOTAL_MS);
  let idleTimer;
  const armIdle = () => { clearTimeout(idleTimer); idleTimer = setTimeout(abortTimedOut, IDLE_TIMEOUT_MS); };
  armIdle();

  try {
    // Re-extract so we send exactly what is on the page now (single-page apps change in place).
    const fresh = await extractArticle(app.tab.id).catch(() => app.article);
    app.article = fresh;
    const { backendUrl, accessToken } = app.settings;

    const response = await fetch(`${backendUrl}/api/summarize/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}) },
      body: JSON.stringify({
        title: fresh.title,
        url: stripQuery(fresh.url),      // never send query strings or fragments (may hold tokens)
        lang: fresh.lang,
        publishedTime: fresh.publishedTime,
        text: fresh.text.slice(0, MAX_CLIENT_CHARS),
      }),
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit',               // never attach the user's cookies for the backend's origin
    });

    // Auth, validation and rate-limit failures arrive as ordinary JSON errors, before streaming starts.
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new ApiError(response.status, data?.error?.code, data?.error?.message);
    }

    let finished = false;
    try {
      await readEvents(response.body, (event) => {
        armIdle(); // any event, including heartbeats, proves the backend is alive
        switch (event?.type) {
          case 'progress': app.stage = event.stage; setProgress(progressText(event)); break;
          case 'summary': showPartialSummary(event); break;
          case 'result': finished = true; showFinalResult(event); break;
          case 'error': throw new ApiError(502, event.code, event.message);
          default: break; // 'start' and 'ping' need no UI
        }
      });
    } catch (err) {
      if (err instanceof ApiError || controller.signal.aborted) throw err;
      throw new StreamEndedError(); // the connection dropped part-way through
    }
    if (!finished) throw new StreamEndedError();
    $('summarize-btn').textContent = 'Summarize again';
  } catch (err) {
    resetResultsView();
    if (app.cancelled) { show('article-panel'); }
    else {
      $('error-message').textContent = describeError(err, timedOut);
      show('article-panel', 'state-error');
    }
  } finally {
    clearTimeout(capTimer);
    clearTimeout(idleTimer);
    clearInterval(elapsedTimer);
    $('summarize-btn').disabled = false;
  }
}

/** Parse newline-delimited JSON from a streamed fetch body, calling onEvent for each line. */
async function readEvents(body, onEvent) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const dispatch = (line) => {
    if (!line.trim()) return;
    let event;
    try { event = JSON.parse(line); } catch { return; } // ignore a malformed line
    onEvent(event);
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep an incomplete trailing line for the next chunk
      lines.forEach(dispatch);
    }
    buffer += decoder.decode();
    dispatch(buffer);
  } finally {
    reader.cancel().catch(() => {}); // release the connection promptly on errors/cancel
  }
}

function setProgress(text) {
  app.baseText = text;
  renderProgress();
}

/** Status text plus elapsed time once it has been a while; re-rendered every second while waiting. */
function renderProgress() {
  const elapsed = Date.now() - app.startedAt;
  const text = elapsed >= ELAPSED_AFTER_MS ? `${app.baseText} (${Math.floor(elapsed / 1000)}s)` : app.baseText;
  $('loading-text').textContent = text;
  $('stream-text').textContent = text;
  $('loading-hint').hidden = elapsed < HINT_AFTER_MS;
}

function progressText(event) {
  const done = Number(event.done) || 0;
  const total = Number(event.total) || 0;
  if (event.stage === 'reading') return done >= total ? 'Combining the sections…' : `Reading section ${done + 1} of ${total}…`;
  if (event.stage === 'retrying') return 'The AI service is busy. Retrying…';
  if (event.stage === 'repairing') return `The answer failed validation. Asking the model to fix it (attempt ${Number(event.attempt) || 2} of ${Number(event.of) || 3})…`;
  if (event.stage === 'waiting') return 'Waiting for the model…';
  if (event.stage === 'thinking') return 'The model is thinking…';
  if (event.stage === 'writing') return 'Writing the summary…';
  if (event.stage === 'checking') return 'Checking references…';
  return 'Summarizing…';
}

/** Live view: only the article-sourced summary is shown while the model is still writing. */
function showPartialSummary(event) {
  const summary = { overview: str(event.overview), keyPoints: arr(event.keyPoints).map(str).filter(Boolean) };
  if (!app.streamShown) {
    if (!summary.overview && summary.keyPoints.length === 0) return; // nothing worth showing yet
    app.streamShown = true;
    $('summary-card').setAttribute('aria-busy', 'true');
    $('stream-status').hidden = false;
    $('context-card').hidden = true;
    $('context-pending').hidden = false;
    $('notes-card').hidden = true;
    show('article-panel', 'results');
  }
  renderSummary(summary);
}

function showFinalResult(data) {
  renderResults(data); // replaces the live preview with the authoritative result
  resetResultsView();
  show('article-panel', 'results');
}

/** Back to the non-streaming layout of the results section. */
function resetResultsView() {
  app.streamShown = false;
  $('summary-card').removeAttribute('aria-busy');
  $('stream-status').hidden = true;
  $('context-pending').hidden = true;
  $('context-card').hidden = false;
}

class ApiError extends Error {
  constructor(status, code, message) { super(message || `Server error ${status}`); this.status = status; this.code = code; }
}
class StreamEndedError extends Error {}

// Where the request was when it timed out: tells you whether the model was loading, reading or writing.
const STAGE_WHERE = {
  waiting: ' while waiting for the model to start',
  retrying: ' while retrying a busy AI service',
  repairing: ' while asking the model to fix an invalid answer',
  reading: ' while reading the article sections',
  thinking: ' while the model was thinking',
  writing: ' while the model was writing',
  checking: ' while checking references',
};

function describeError(err, timedOut) {
  const host = hostOf(app.settings.backendUrl);
  if (timedOut) return `The backend stopped responding${STAGE_WHERE[app.stage] ?? ' before it started'}. Try again, or try a shorter article.`;
  if (err instanceof ApiError) {
    if (err.status === 401) return 'The backend rejected the access token. Check the token in settings.';
    return err.message;
  }
  if (err instanceof StreamEndedError) return 'The connection ended before the summary was finished. Please try again.';
  if (err?.name === 'TypeError') {
    return `Couldn't reach the backend at ${host}. Check that it is running. If you changed the address in settings, make sure you allowed access when saving.`;
  }
  return 'Something went wrong while summarizing. Please try again.';
}

// ---- rendering (defensive: the response is validated again here) -------------------------

const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (typeof v === 'string' ? v : '');

function renderSummary(summary) {
  $('summary-overview').textContent = str(summary?.overview);
  $('summary-points').replaceChildren(...arr(summary?.keyPoints).map((p) => h('li', { text: str(p) })));
}

function renderResults(data) {
  renderSummary(data?.summary);

  const items = arr(data?.context);
  $('context-list').replaceChildren(...items.map(renderContextItem));
  $('context-empty').hidden = items.length > 0;

  const notes = arr(data?.caveats).map(str).filter(Boolean);
  $('notes-list').replaceChildren(...notes.map((n) => h('li', { text: n })));
  $('notes-card').hidden = notes.length === 0;
}

const CONF_LABEL = { high: 'High confidence', medium: 'Medium confidence', low: 'Low confidence: verify' };

function renderContextItem(item) {
  const confidence = ['high', 'medium', 'low'].includes(item?.confidence) ? item.confidence : 'low';
  const ref = item?.reference;
  const safeLink = ref && isHttps(ref.url);

  return h('li', { class: 'ctx' },
    h('div', { class: 'ctx-head' },
      h('span', { class: 'ctx-term', text: str(item?.term) }),
      h('span', { class: 'ctx-kind', text: str(item?.kind) }),
      h('span', { class: `conf conf-${confidence}`, text: CONF_LABEL[confidence] })),
    h('p', { text: str(item?.explanation) }),
    str(item?.uncertaintyNote) && h('p', { class: 'uncertainty', text: `Uncertain: ${item.uncertaintyNote}` }),
    safeLink
      ? h('div', { class: 'ref' },
          h('span', { text: 'Reference: ' }),
          h('a', { href: ref.url, target: '_blank', rel: 'noopener noreferrer', text: `${str(ref.source)}: ${str(ref.title)}` }),
          str(ref.excerpt) && h('q', { text: `${str(ref.source)} says: ${ref.excerpt}` }))
      : h('div', { class: 'ref none', text: 'No reference found. Check this before relying on it.' }));
}

// ---- utils -----------------------------------------------------------------------------

function hostOf(url) { try { return new URL(url).host; } catch { return ''; } }
function isHttps(url) { try { return new URL(url).protocol === 'https:'; } catch { return false; } }
function stripQuery(url) { try { const u = new URL(url); return `${u.origin}${u.pathname}`; } catch { return ''; } }

init().catch(() => unsupported('Something went wrong while opening this page. Please close and reopen the popup.'));
