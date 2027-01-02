// HTTP layer using only Node built-ins. Deliberately sends NO CORS headers: the extension's
// popup is allowed to call this server via its host permissions, while ordinary web pages
// cannot read responses from it (so a random site can't use your local backend).
//
// Privacy: request bodies are never logged or stored. Logs contain sizes and timings only.

import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { HttpError, UpstreamError } from './errors.js';
import { validateRequest } from './validate.js';
import { summarizeArticle } from './pipeline.js';
import { createRateLimiter } from './ratelimit.js';
import { RESULT_SCHEMA, FINAL_OUTPUT_SCHEMA, NOTES_OUTPUT_SCHEMA } from './schemas.js';

const defaultLog = (event, fields = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }));

export function createApp({ config, llm, lookup = null, log = defaultLog }) {
  const limiter = createRateLimiter({ limit: config.rateLimitPerMin, windowMs: 60_000 });

  async function handle(req, res) {
    let abort = null; // set for summarize requests; fires when the client hangs up early
    const receivedAt = Date.now();
    try {
      const { pathname } = new URL(req.url, 'http://localhost');

      if (req.method === 'GET' && pathname === '/health') {
        requireAuth(req, config.accessToken);
        // ok = this backend is up; llm = whether the model behind it is usable (e.g. Ollama running, model pulled).
        const llmStatus = typeof llm.check === 'function' ? await llm.check() : { ok: true, message: '' };
        return send(res, 200, { ok: true, provider: llm.provider, model: llm.model, llm: llmStatus });
      }

      // The published contract: what this API returns, and what the model is required to produce.
      if (req.method === 'GET' && pathname === '/api/schema') {
        requireAuth(req, config.accessToken);
        return send(res, 200, { version: 1, result: RESULT_SCHEMA, modelOutput: FINAL_OUTPUT_SCHEMA, sectionNotesOutput: NOTES_OUTPUT_SCHEMA });
      }

      const isStream = pathname === '/api/summarize/stream';
      if (req.method === 'POST' && (pathname === '/api/summarize' || isStream)) {
        requireAuth(req, config.accessToken);

        const limit = limiter.check(clientKey(req, config));
        if (!limit.allowed) {
          throw new HttpError(429, 'rate_limited', `Too many requests. Try again in ${limit.retryAfterSec}s.`, {
            'Retry-After': String(limit.retryAfterSec),
          });
        }
        if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
          throw new HttpError(415, 'unsupported_media_type', 'Content-Type must be application/json.');
        }

        const parsed = validateRequest(await readJsonBody(req, config.maxBodyBytes));
        if (!parsed.ok) throw new HttpError(400, parsed.code, parsed.message);

        // If the popup is closed or cancelled, stop spending tokens.
        abort = new AbortController();
        res.on('close', () => { if (!res.writableFinished) abort.abort(); });

        // Streaming variant: from here on errors are reported as events, because the 200 header is already sent.
        if (isStream) return await streamSummary(res, parsed.value, abort, receivedAt);
        log('legacy_endpoint', { note: 'non-streaming /api/summarize was used. If this came from the extension, it is an OLD build: reload it at chrome://extensions (its version should be 1.1.0 or newer).' });

        const started = Date.now();
        const result = await summarizeArticle(parsed.value, { llm, lookup, config, signal: abort.signal, log });
        log('summarized', {
          chars: parsed.value.text.length, chunks: result.meta.chunks,
          truncated: result.meta.truncated, ms: Date.now() - started,
        });
        return send(res, 200, result);
      }

      throw new HttpError(404, 'not_found', 'Not found.');
    } catch (err) {
      // The popup was closed, the user pressed Cancel, or the popup timed out. Nobody is waiting for
      // an answer, so this is not an error: we already stopped the model call to save tokens.
      if (abort?.signal.aborted) return log('client_disconnected', { afterMs: Date.now() - receivedAt });
      return sendError(res, err, log);
    }
  }

  /**
   * POST /api/summarize/stream  →  newline-delimited JSON (application/x-ndjson), one event per line:
   *   {"type":"start"} · {"type":"progress",…} · {"type":"summary",…}* · {"type":"result",…} | {"type":"error",…}
   * plus {"type":"ping"} heartbeats so proxies and browsers don't treat a quiet wait as a dead connection.
   */
  async function streamSummary(res, input, abort, receivedAt) {
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Accel-Buffering': 'no', // tell nginx-style proxies not to buffer the stream
    });
    const write = (event) => {
      if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
    };
    write({ type: 'start' });
    const heartbeat = setInterval(() => write({ type: 'ping' }), 15_000);

    // Timings for diagnosing "it's slow / it timed out": which stage were we in, and when did text first appear?
    let lastStage = 'starting';
    let firstTextAt = 0;
    const onEvent = (event) => {
      if (event.type === 'progress') {
        lastStage = event.stage;
        log('stage', { stage: event.stage, atMs: Date.now() - receivedAt, ...(event.total ? { done: event.done, total: event.total } : {}) });
      } else if (event.type === 'summary' && event.overview && !firstTextAt) {
        firstTextAt = Date.now();
      }
      write(event);
    };

    // Text arriving from the model. Counting is always on; LOG_STREAM=true additionally logs every chunk
    // (that text is derived from the article, so it is off by default).
    let textChunks = 0;
    let textChars = 0;
    const onTextChunk = (chunk) => {
      if (chunk.reset) {
        if (config.logStream) log('text_reset', { atMs: Date.now() - receivedAt, note: 'attempt restarted: earlier text discarded' });
        textChunks = 0; textChars = 0;
        return;
      }
      textChunks++;
      textChars = chunk.total;
      if (config.logStream) log('text', { atMs: Date.now() - receivedAt, add: chunk.delta.length, total: chunk.total, delta: chunk.delta });
    };

    try {
      const result = await summarizeArticle(input, { llm, lookup, config, signal: abort.signal, onEvent, onTextChunk, log });
      log('summarized', {
        chars: input.text.length, chunks: result.meta.chunks, truncated: result.meta.truncated,
        ms: Date.now() - receivedAt, firstTextMs: firstTextAt ? firstTextAt - receivedAt : null, streamed: true,
        textChunks, textChars, validationRetries: result.meta.validationRetries,
      });
      write({ type: 'result', ...result });
    } catch (err) {
      if (abort.signal.aborted) {
        log('client_disconnected', { afterMs: Date.now() - receivedAt, streamed: true });
      } else {
        log('stream_failed', { stage: lastStage, afterMs: Date.now() - receivedAt });
        const { code, message } = describeError(err, log);
        write({ type: 'error', code, message });
      }
    } finally {
      clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    }
  }

  return http.createServer((req, res) => { handle(req, res); });
}

// ---- helpers ---------------------------------------------------------------------

function send(res, status, body, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded) return;
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(data);
}

/** Map any error to a safe {status, code, message} (and log the details server-side). */
function describeError(err, log) {
  if (err instanceof HttpError) return { status: err.status, code: err.code, message: err.message, headers: err.headers };
  if (err instanceof UpstreamError) {
    log('upstream_error', { status: err.status, message: err.message });
    return { status: 502, code: 'upstream_error', message: err.publicMessage || 'The AI service failed or is busy. Please try again in a moment.' };
  }
  log('internal_error', { message: String(err?.message || err) });
  return { status: 500, code: 'internal_error', message: 'Something went wrong on the server.' };
}

function sendError(res, err, log) {
  const { status, code, message, headers } = describeError(err, log);
  return send(res, status, { error: { code, message } }, { ...(headers || {}), ...(err instanceof HttpError ? { Connection: 'close' } : {}) });
}

function requireAuth(req, token) {
  if (!token) return;
  const supplied = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] ?? '';
  // Hash both sides so the comparison is constant-time and length-independent.
  const a = createHash('sha256').update(supplied).digest();
  const b = createHash('sha256').update(token).digest();
  if (!timingSafeEqual(a, b)) throw new HttpError(401, 'unauthorized', 'Missing or invalid access token.');
}

function clientKey(req, config) {
  if (config.trustProxy) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress || 'unknown';
}

async function readJsonBody(req, maxBytes) {
  const tooBig = () => new HttpError(413, 'payload_too_large', `Request body exceeds ${Math.round(maxBytes / 1000)} KB.`);
  if (Number(req.headers['content-length']) > maxBytes) throw tooBig();

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw tooBig();
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body is not valid JSON.');
  }
}
