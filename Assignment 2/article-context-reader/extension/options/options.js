import { DEFAULT_WPM, MIN_WPM, MAX_WPM } from '../lib/reading-time.js';
import { getSettings, saveSettings, normalizeBackendUrl } from '../lib/settings.js';

const $ = (id) => document.getElementById(id);
const status = (text, kind = '') => { $('status').textContent = text; $('status').className = kind; };
const originPattern = (url) => `${new URL(url).origin}/*`;

async function load() {
  const s = await getSettings();
  $('wpm').value = s.wpm;
  $('backend-url').value = s.backendUrl;
  $('token').value = s.accessToken;
}

/** Make sure Chrome lets the extension talk to this backend; asks the user if needed. */
async function ensureHostAccess(url) {
  const pattern = originPattern(url);
  if (await chrome.permissions.contains({ origins: [pattern] })) return true;
  return chrome.permissions.request({ origins: [pattern] }); // must follow a user gesture (the Save click)
}

$('reset-wpm').addEventListener('click', () => { $('wpm').value = DEFAULT_WPM; });

$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const wpm = Number($('wpm').value);
  if (!Number.isFinite(wpm) || wpm < MIN_WPM || wpm > MAX_WPM) {
    return status(`Reading speed must be between ${MIN_WPM} and ${MAX_WPM} words per minute.`, 'bad');
  }
  const backendUrl = normalizeBackendUrl($('backend-url').value);
  if (!backendUrl) return status('Enter an https:// address (http:// is only allowed for localhost).', 'bad');

  if (!(await ensureHostAccess(backendUrl))) {
    return status('Not saved: Chrome needs your permission to contact that address.', 'bad');
  }
  await saveSettings({ wpm, backendUrl, accessToken: $('token').value.trim() });
  $('backend-url').value = backendUrl;
  status('Saved.', 'ok');
});

$('test').addEventListener('click', async () => {
  const backendUrl = normalizeBackendUrl($('backend-url').value);
  if (!backendUrl) return status('Enter a valid backend address first.', 'bad');
  if (!(await chrome.permissions.contains({ origins: [originPattern(backendUrl)] }))) {
    return status('Click Save first so Chrome can grant access to this address.', 'bad');
  }
  const token = $('token').value.trim();
  status('Testing…');
  try {
    const res = await fetch(`${backendUrl}/health`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(5000), cache: 'no-store', credentials: 'omit',
    });
    if (res.status === 401) return status('Reached the backend, but the access token is missing or wrong.', 'bad');
    if (!res.ok) return status(`The backend answered with an error (${res.status}).`, 'bad');
    const info = await res.json().catch(() => ({}));
    if (info.llm && info.llm.ok === false) {
      return status(`Backend reachable, but its model isn't ready. ${info.llm.message || ''}`.trim(), 'bad');
    }
    status(`Connected${info.provider ? ` (${info.provider === 'mock' ? 'mock mode, placeholder output' : info.provider})` : ''}.${info.llm?.warning ? ` Warning: ${info.llm.warning}` : ''}`, 'ok');
  } catch {
    status('Could not reach the backend. Is it running at that address?', 'bad');
  }
});

load();
