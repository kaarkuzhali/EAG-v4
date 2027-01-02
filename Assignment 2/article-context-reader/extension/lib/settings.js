// Settings live in chrome.storage — never article text, never summaries.
//   sync  : reading speed + backend URL (harmless, follows the user across devices)
//   local : access token (a secret: deliberately NOT synced to the user's Google account)

import { DEFAULT_WPM, sanitizeWpm } from './reading-time.js';

export const DEFAULT_BACKEND_URL = 'http://localhost:8787';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Accept https URLs, or http only for localhost. Returns a normalised string
 * without trailing slash/query/hash, or null if unusable.
 */
export function normalizeBackendUrl(input) {
  try {
    const url = new URL(String(input).trim());
    const ok = url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname));
    if (!ok) return null;
    url.search = '';
    url.hash = '';
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export async function getSettings() {
  const [sync, local] = await Promise.all([
    chrome.storage.sync.get({ wpm: DEFAULT_WPM, backendUrl: DEFAULT_BACKEND_URL }),
    chrome.storage.local.get({ accessToken: '' }),
  ]);
  return {
    wpm: sanitizeWpm(sync.wpm),
    backendUrl: normalizeBackendUrl(sync.backendUrl) ?? DEFAULT_BACKEND_URL,
    accessToken: String(local.accessToken || ''),
  };
}

export async function saveSettings({ wpm, backendUrl, accessToken }) {
  await Promise.all([
    chrome.storage.sync.set({ wpm: sanitizeWpm(wpm), backendUrl }),
    chrome.storage.local.set({ accessToken }),
  ]);
}
