import test from 'node:test';
import assert from 'node:assert/strict';
import { countWords, estimateReadingMinutes, formatReadingTime, sanitizeWpm, DEFAULT_WPM, MIN_WPM, MAX_WPM } from '../extension/lib/reading-time.js';
import { normalizeBackendUrl } from '../extension/lib/settings.js';

test('default speed is 220 wpm', () => assert.equal(DEFAULT_WPM, 220));

test('countWords counts English words, ignores punctuation and extra whitespace', () => {
  assert.equal(countWords('Hello, world!  This   is a test.'), 6);
  assert.equal(countWords("Don't split contractions — or hyphen-ated words badly."), 8);
  assert.equal(countWords(''), 0);
  assert.equal(countWords(null), 0);
});

test('countWords handles scripts without spaces', () => {
  assert.ok(countWords('今日は天気がいいので散歩に行きます。') > 3);
});

test('reading time: 220 words at 220 wpm is 1 minute; custom speed changes the result', () => {
  assert.equal(estimateReadingMinutes(220, 220), 1);
  assert.equal(formatReadingTime(2200, 220), '10 min');
  assert.equal(formatReadingTime(2200, 440), '5 min');
  assert.equal(formatReadingTime(2200), '10 min', 'defaults to 220 wpm');
  assert.equal(formatReadingTime(100, 220), 'under 1 min');
  assert.equal(formatReadingTime(0, 220), '–');
});

test('sanitizeWpm clamps and falls back to the default', () => {
  assert.equal(sanitizeWpm('abc'), DEFAULT_WPM);
  assert.equal(sanitizeWpm(undefined), DEFAULT_WPM);
  assert.equal(sanitizeWpm(5), MIN_WPM);
  assert.equal(sanitizeWpm(99999), MAX_WPM);
  assert.equal(sanitizeWpm('300.4'), 300);
  assert.equal(formatReadingTime(2200, 0), '44 min', 'zero is clamped to the 50 wpm minimum, so no divide-by-zero');
});

test('backend URL rules: https anywhere, http only for localhost', () => {
  assert.equal(normalizeBackendUrl('http://localhost:8787/'), 'http://localhost:8787');
  assert.equal(normalizeBackendUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(normalizeBackendUrl('https://api.example.com/v1/?x=1#h'), 'https://api.example.com/v1');
  assert.equal(normalizeBackendUrl('http://api.example.com'), null);
  assert.equal(normalizeBackendUrl('ftp://localhost'), null);
  assert.equal(normalizeBackendUrl('not a url'), null);
});
