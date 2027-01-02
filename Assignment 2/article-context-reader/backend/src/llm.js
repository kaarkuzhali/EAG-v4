// LLM access. One method — callTool({system, user, tool, signal, onText}) — returns the parsed
// tool input (a plain object). Providers: gemini, openai, ollama, anthropic and mock (offline UI testing).
//
// Streaming: if the caller passes onText(cumulativeText), providers that support it stream the
// model's JSON output and call onText with everything received so far. onText('') means "a retry
// is starting, discard what you showed". Providers without streaming (anthropic) ignore onText
// and simply return the final result, so callers never need to care which one is configured.

import { UpstreamError } from './errors.js';
import { NOTES_TOOL } from './prompts.js';
import { readLines, readSseData } from './stream.js';
import { configWarnings } from './config.js';

const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createLlm(config, fetchImpl = fetch) {
  if (config.provider === 'mock') return createMockLlm(config);
  if (config.provider === 'gemini') {
    const primary = createGeminiLlm(config, fetchImpl);
    if (!config.geminiFallbackModel || config.geminiFallbackModel === config.geminiModel) return primary;
    return withFallback(primary, createGeminiLlm({ ...config, geminiModel: config.geminiFallbackModel }, fetchImpl));
  }
  if (config.provider === 'openai') return createOpenAiLlm(config, fetchImpl);
  if (config.provider === 'ollama') return createOllamaLlm(config, fetchImpl);
  if (config.provider === 'anthropic') return createAnthropicLlm(config, fetchImpl);
  throw new Error(`Unknown LLM provider "${config.provider}"`);
}

function createAnthropicLlm(config, fetchImpl) {
  return {
    provider: 'anthropic',
    model: config.model,

    async callTool({ system, user, tool, signal }) {
      // tool_choice forces the model to answer by calling our tool, so we get schema-shaped JSON.
      const body = JSON.stringify({
        model: config.model,
        max_tokens: config.maxOutputTokens,
        system,
        messages: [{ role: 'user', content: user }],
        tools: [tool],
        tool_choice: { type: 'tool', name: tool.name },
      });

      let lastError;
      for (let attempt = 0; attempt <= config.llmMaxRetries; attempt++) {
        if (signal?.aborted) throw new UpstreamError('Request cancelled.');

        const ctrl = new AbortController();
        const onAbort = () => ctrl.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => ctrl.abort(), config.llmTimeoutMs);

        try {
          const res = await fetchImpl(`${config.apiBase}/v1/messages`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-api-key': config.anthropicApiKey,
              'anthropic-version': '2023-06-01',
            },
            body,
            signal: ctrl.signal,
          });

          if (res.ok) {
            const data = await res.json();
            const block = data?.content?.find((b) => b.type === 'tool_use' && b.name === tool.name);
            if (!block) throw new UpstreamError('The model did not return structured output.', { retryable: true });
            return block.input;
          }

          const detail = await safeErrorMessage(res);
          lastError = new UpstreamError(`Model API error ${res.status}${detail ? `: ${detail}` : ''}`, {
            status: res.status,
            retryable: RETRYABLE_STATUS.has(res.status),
          });
          if (lastError.retryable) {
            const retryAfter = Number(res.headers.get('retry-after'));
            if (attempt < config.llmMaxRetries) {
              await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 10) * 1000 : backoff(config, attempt));
            }
            continue;
          }
          throw lastError; // 4xx: retrying won't help
        } catch (err) {
          if (signal?.aborted) throw new UpstreamError('Request cancelled.');
          if (err instanceof UpstreamError && !err.retryable) throw err;
          lastError = err instanceof UpstreamError ? err : new UpstreamError(`Could not reach the model API (${err?.name || 'error'}).`, { retryable: true });
          if (attempt < config.llmMaxRetries) await sleep(backoff(config, attempt));
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        }
      }
      throw lastError ?? new UpstreamError('Model call failed.');
    },
  };
}

const backoff = (config, attempt) => config.retryBaseMs * 2 ** attempt + Math.floor(Math.random() * config.retryBaseMs);

async function safeErrorMessage(res) {
  try {
    const data = await res.json();
    return String(data?.error?.message || '').slice(0, 200);
  } catch {
    return '';
  }
}

/** Sleep before a retry, telling the UI ("retrying") so a slow recovery never looks like a freeze. */
async function retrySleep(onStage, ms) {
  onStage?.('retrying');
  await sleep(ms);
}

const isOverload = (err) => err instanceof UpstreamError && (err.status === 429 || (err.status ?? 0) >= 500);

/**
 * Use a second model when the first one stays overloaded (429/5xx after ALL its retries).
 * Google's own guidance for 503 is to "temporarily switch to another model". A short cool-down stops every
 * later call (e.g. each section of a long article) from waiting through the main model's retries again.
 */
export function withFallback(primary, fallback, { cooldownMs = 60_000, now = Date.now } = {}) {
  let primaryDownUntil = 0;
  let lastModel = primary.model;
  return {
    provider: primary.provider,
    get model() { return lastModel; }, // the model that actually produced the last answer
    primaryModel: primary.model,
    fallbackModel: fallback.model,
    check: primary.check?.bind(primary),
    async callTool(args) {
      if (now() >= primaryDownUntil) {
        try {
          const out = await primary.callTool(args);
          lastModel = primary.model;
          return out;
        } catch (err) {
          if (!isOverload(err) || args.signal?.aborted) throw err;
          primaryDownUntil = now() + cooldownMs;
          args.onStage?.('retrying'); // "switching to the backup model"
        }
      }
      const out = await fallback.callTool(args);
      lastModel = fallback.model;
      return out;
    },
  };
}

// ---- OpenAI provider -------------------------------------------------------------
// Chat Completions with Structured Outputs: response_format {type:"json_schema", strict:true}.
// Strict mode has two rules our shared schemas don't follow, so toStrictSchema() converts them:
//   every object needs additionalProperties:false, and EVERY property must be listed in "required"
//   (optional ones become nullable instead). Null values are dropped by our sanitiser afterwards.

export function toStrictSchema(schema) {
  const nullable = (prop) => {
    if (!prop || typeof prop !== 'object') return prop;
    const types = Array.isArray(prop.type) ? prop.type : [prop.type];
    if (types.includes('null')) return prop;
    const out = { ...prop, type: [...types, 'null'] };
    if (Array.isArray(out.enum)) out.enum = [...out.enum, null];
    return out;
  };
  const walk = (node) => {
    if (!node || typeof node !== 'object') return node;
    const out = { ...node };
    if (out.type === 'object' && out.properties) {
      const originallyRequired = new Set(out.required || []);
      out.properties = Object.fromEntries(
        Object.entries(out.properties).map(([key, value]) => {
          const converted = walk(value);
          return [key, originallyRequired.has(key) ? converted : nullable(converted)];
        }),
      );
      out.required = Object.keys(out.properties);
      out.additionalProperties = false;
    }
    if (out.items) out.items = walk(out.items);
    return out;
  };
  return walk(schema);
}

function openAiNetworkMessage(err) {
  const code = errorCode(err);
  if (CONNECT_PROBLEM_CODES.has(code)) {
    return `Can't connect to OpenAI (${code}). Check your internet connection and any proxy or VPN. If your network has IPv6 problems, restart the backend with NODE_OPTIONS=--dns-result-order=ipv4first.`;
  }
  return "Can't reach OpenAI. Check your internet connection.";
}

function createOpenAiLlm(config, fetchImpl) {
  const model = config.openaiModel;
  const base = config.openaiBaseUrl;
  const authHeaders = { authorization: `Bearer ${config.openaiApiKey}` };
  const KEY_MSG = 'OpenAI rejected the API key. Check OPENAI_API_KEY in backend/.env.';
  const notFound = `OpenAI model "${model}" was not found, or your account can't use it. Check OPENAI_MODEL in backend/.env. (gpt-4o-mini shuts down on 2027-01-14; OpenAI recommends gpt-6-luna.)`;
  // Parameter spellings that differ between model generations. If the API rejects one, we adapt once and remember.
  let legacyTokenParam = false; // max_tokens instead of max_completion_tokens
  let dropReasoningEffort = false;

  const buildBody = (system, user, tool, streaming) => JSON.stringify({
    model,
    stream: streaming,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    response_format: { type: 'json_schema', json_schema: { name: tool.name, strict: true, schema: toStrictSchema(tool.input_schema) } },
    [legacyTokenParam ? 'max_tokens' : 'max_completion_tokens']: config.maxOutputTokens,
    ...(config.openaiReasoningEffort && !dropReasoningEffort ? { reasoning_effort: config.openaiReasoningEffort } : {}),
    // (No temperature override: reasoning models only accept the default.)
  });

  return {
    provider: 'openai',
    model,

    /** Token-free check for GET /health: key valid, model exists, and does OpenAI plan to retire it? */
    async check() {
      try {
        const res = await fetchImpl(`${base}/models/${encodeURIComponent(model)}`, { headers: authHeaders, signal: AbortSignal.timeout(5000) });
        if (res.status === 401) return { ok: false, message: KEY_MSG };
        if (res.status === 404) return { ok: false, message: notFound };
        if (!res.ok) return { ok: false, message: `OpenAI answered with status ${res.status}.` };
        const info = await res.json().catch(() => ({}));
        // OpenAI documents a shutdown_date field on model objects (null = none announced).
        const raw = info?.shutdown_date;
        const when = raw ? new Date(typeof raw === 'number' ? raw * 1000 : raw) : null;
        const warning = when && !Number.isNaN(when.getTime())
          ? `OpenAI will shut down "${model}" on ${when.toISOString().slice(0, 10)}. Switch OPENAI_MODEL to the replacement OpenAI recommends (gpt-6-luna).`
          : configWarnings(config)[0] || '';
        return { ok: true, message: '', ...(warning ? { warning } : {}) };
      } catch (err) {
        return { ok: false, message: openAiNetworkMessage(err) };
      }
    },

    async callTool({ system, user, tool, signal, onText, onStage }) {
      const streaming = typeof onText === 'function';
      let lastError;
      for (let attempt = 0; attempt <= config.llmMaxRetries; attempt++) {
        if (signal?.aborted) throw new UpstreamError('Request cancelled.');

        const ctrl = new AbortController();
        const onAbort = () => ctrl.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        let timedOut = false;
        // Streaming: the limit applies to SILENCE (each chunk re-arms it), not to total run time.
        let timer;
        const arm = () => { clearTimeout(timer); timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, config.llmTimeoutMs); };
        arm();

        try {
          let res;
          if (streaming) onText(''); // new attempt: whatever was shown before is void
          try {
            res = await fetchImpl(`${base}/chat/completions`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', ...authHeaders },
              body: buildBody(system, user, tool, streaming),
              signal: ctrl.signal,
            });
          } catch (err) {
            if (signal?.aborted) throw new UpstreamError('Request cancelled.');
            lastError = new UpstreamError(timedOut ? 'OpenAI timed out.' : `Could not reach OpenAI (${err?.name || 'error'}${errorCode(err) ? `: ${errorCode(err)}` : ''}).`, {
              retryable: true,
              publicMessage: timedOut ? 'OpenAI stopped responding for too long. Try again, or try a shorter article.' : openAiNetworkMessage(err),
            });
            if (attempt < config.llmMaxRetries) await retrySleep(onStage, backoff(config, attempt));
            continue;
          }

          if (!res.ok) {
            const { message: detail, code } = await safeOpenAiError(res);
            if (res.status === 400) {
              // A parameter this model generation doesn't accept: adapt once and retry.
              if (!legacyTokenParam && /max_completion_tokens/i.test(detail)) { legacyTokenParam = true; lastError = new UpstreamError(`OpenAI 400: ${detail}`, { status: 400, retryable: true }); continue; }
              if (!dropReasoningEffort && /reasoning_effort/i.test(detail)) { dropReasoningEffort = true; lastError = new UpstreamError(`OpenAI 400: ${detail}`, { status: 400, retryable: true }); continue; }
            }
            if (res.status === 401) throw new UpstreamError(`OpenAI 401: ${detail}`, { status: 401, publicMessage: KEY_MSG });
            if (res.status === 403) throw new UpstreamError(`OpenAI 403: ${detail}`, { status: 403, publicMessage: "OpenAI denied access. Check your account or project permissions, and that your key can use this model." });
            if (res.status === 404) throw new UpstreamError(`OpenAI 404: ${detail}`, { status: 404, publicMessage: notFound });
            if (res.status === 429 && code === 'insufficient_quota') {
              throw new UpstreamError(`OpenAI 429 insufficient_quota: ${detail}`, { status: 429, publicMessage: 'Your OpenAI account has no remaining credit or quota. Check billing at platform.openai.com.' });
            }
            const retryable = res.status === 429 || res.status >= 500;
            lastError = new UpstreamError(`OpenAI error ${res.status}: ${detail}`, {
              status: res.status,
              retryable,
              publicMessage: res.status === 429
                ? 'OpenAI rate limit reached. Wait a moment and try again.'
                : res.status >= 500
                  ? 'OpenAI is temporarily unavailable. Please try again in a moment.'
                  : `OpenAI rejected the request${detail ? `: ${detail}` : ` (${res.status})`}`,
            });
            if (!retryable) throw lastError;
            const retryAfter = Number(res.headers?.get?.('retry-after'));
            if (attempt < config.llmMaxRetries) await retrySleep(onStage, Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 10) * 1000 : backoff(config, attempt));
            continue;
          }

          let data;
          try {
            data = streaming ? await collectOpenAiStream(res, onText, { onActivity: arm }) : await res.json();
          } catch (err) {
            if (signal?.aborted) throw new UpstreamError('Request cancelled.');
            lastError = err instanceof UpstreamError ? err : new UpstreamError(timedOut ? 'OpenAI timed out.' : 'OpenAI response was interrupted.', {
              retryable: true,
              publicMessage: timedOut ? 'OpenAI stopped responding for too long. Try again, or try a shorter article.' : 'The connection to OpenAI was interrupted. Please try again.',
            });
            if (!lastError.retryable) throw lastError;
            if (attempt < config.llmMaxRetries) await retrySleep(onStage, backoff(config, attempt));
            continue;
          }

          const choice = data?.choices?.[0];
          if (choice?.message?.refusal || choice?.finish_reason === 'content_filter') {
            throw new UpstreamError('OpenAI refused or filtered the request.', { publicMessage: 'OpenAI declined to process this article.' });
          }
          const parsed = parseJsonObject(choice?.message?.content);
          if (parsed) return parsed;

          lastError = new UpstreamError('OpenAI returned output that is not valid JSON.', {
            retryable: true,
            publicMessage: choice?.finish_reason === 'length'
              ? 'OpenAI ran out of output space before finishing. Raise MAX_OUTPUT_TOKENS in backend/.env (reasoning models also spend it on thinking: see OPENAI_REASONING_EFFORT).'
              : "OpenAI didn't return valid JSON. Please try again.",
          });
          if (attempt < config.llmMaxRetries) await retrySleep(onStage, backoff(config, attempt));
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        }
      }
      throw lastError ?? new UpstreamError('OpenAI call failed.');
    },
  };
}

/** Read OpenAI's SSE stream (ends with "data: [DONE]"); calls onText(cumulative text). */
async function collectOpenAiStream(res, onText, { onActivity } = {}) {
  let text = '';
  let refusal = '';
  let finishReason;
  for await (const raw of readSseData(res.body)) {
    onActivity?.();
    if (raw.trim() === '[DONE]') break;
    let chunk;
    try { chunk = JSON.parse(raw); } catch { continue; }
    if (chunk.error) {
      const retryable = chunk.error.type === 'server_error' || chunk.error.code === 'rate_limit_exceeded';
      throw new UpstreamError(`OpenAI stream error: ${String(chunk.error.message || '').slice(0, 200)}`, {
        retryable,
        publicMessage: retryable ? 'OpenAI reported a temporary error while writing the summary. Please try again.' : `OpenAI reported an error: ${String(chunk.error.message || '').slice(0, 200)}`,
      });
    }
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    if (choice.delta?.refusal) refusal += choice.delta.refusal;
    const delta = choice.delta?.content;
    if (delta) { text += delta; onText(text); }
  }
  return { choices: [{ finish_reason: finishReason, message: { content: text, ...(refusal ? { refusal } : {}) } }] };
}

async function safeOpenAiError(res) {
  try {
    const data = await res.json();
    return { message: String(data?.error?.message || '').slice(0, 200), code: data?.error?.code || data?.error?.type || '' };
  } catch {
    return { message: '', code: '' };
  }
}

// ---- Gemini provider -------------------------------------------------------------
// Google Gemini Developer API, REST `generateContent`. Structured output: a JSON Schema in
// generationConfig.responseFormat.text.schema (documented REST shape). If the API rejects that
// field name, we retry once with the older responseMimeType/responseJsonSchema spelling and
// remember the choice. The API key travels in the x-goog-api-key header, never in the URL.

// Node's fetch (undici) hides the real reason inside err.cause. Keep it: "connection timed out" and "connection refused" need different fixes.
export const errorCode = (err) => err?.cause?.code || err?.code || '';
const CONNECT_PROBLEM_CODES = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'ECONNRESET']);

function geminiNetworkMessage(err) {
  const code = errorCode(err);
  if (CONNECT_PROBLEM_CODES.has(code)) {
    return `Can't connect to Google's Gemini API (${code}). Check your internet connection and any proxy or VPN. If your network has IPv6 problems, restart the backend with NODE_OPTIONS=--dns-result-order=ipv4first.`;
  }
  return "Can't reach Google's Gemini API. Check your internet connection.";
}

const BLOCK_FINISH = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION', 'IMAGE_SAFETY']);
const GEMINI_KEY_MSG = 'Gemini rejected the API key (or it has no access to this model). Check GEMINI_API_KEY in backend/.env.';

function createGeminiLlm(config, fetchImpl) {
  const model = config.geminiModel;
  const modelUrl = `${config.geminiApiBase}/v1beta/models/${encodeURIComponent(model)}`;
  const headers = { 'content-type': 'application/json', 'x-goog-api-key': config.geminiApiKey };
  const notFound = `Gemini model "${model}" was not found. Check GEMINI_MODEL in backend/.env.`;
  let legacyFormat = false; // flips to true if the API rejects `responseFormat`

  const buildBody = (system, user, schema) => JSON.stringify({
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    // (No temperature override: Google recommends the default for Gemini 3 models.)
    generationConfig: {
      maxOutputTokens: config.maxOutputTokens,
      ...(legacyFormat
        ? { responseMimeType: 'application/json', responseJsonSchema: schema }
        : { responseFormat: { text: { mimeType: 'APPLICATION_JSON', schema } } }),
    },
  });

  return {
    provider: 'gemini',
    model,

    /** Free, token-less check used by GET /health: does the key work and does the model exist? */
    async check() {
      try {
        const res = await fetchImpl(modelUrl, { headers: { 'x-goog-api-key': config.geminiApiKey }, signal: AbortSignal.timeout(5000) });
        if (res.ok) return { ok: true, message: '' };
        if (res.status === 404) return { ok: false, message: notFound };
        if ([400, 401, 403].includes(res.status)) return { ok: false, message: GEMINI_KEY_MSG };
        return { ok: false, message: `Gemini answered with status ${res.status}.` };
      } catch (err) {
        return { ok: false, message: geminiNetworkMessage(err) };
      }
    },

    async callTool({ system, user, tool, signal, onText, onStage }) {
      const streaming = typeof onText === 'function';
      let lastError;
      for (let attempt = 0; attempt <= config.llmMaxRetries; attempt++) {
        if (signal?.aborted) throw new UpstreamError('Request cancelled.');

        const ctrl = new AbortController();
        const onAbort = () => ctrl.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        let timedOut = false;
        // Streaming: the limit applies to SILENCE (every received chunk re-arms it), not to total run time.
        let timer;
        const arm = () => { clearTimeout(timer); timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, config.llmTimeoutMs); };
        arm();

        try {
          let res;
          if (streaming) onText(''); // new attempt: whatever was shown before is void
          try {
            res = await fetchImpl(streaming ? `${modelUrl}:streamGenerateContent?alt=sse` : `${modelUrl}:generateContent`, {
              method: 'POST', headers, body: buildBody(system, user, tool.input_schema), signal: ctrl.signal,
            });
          } catch (err) {
            if (signal?.aborted) throw new UpstreamError('Request cancelled.');
            lastError = new UpstreamError(timedOut ? 'Gemini timed out.' : `Could not reach Gemini (${err?.name || 'error'}${errorCode(err) ? `: ${errorCode(err)}` : ''}).`, {
              retryable: true,
              publicMessage: timedOut ? 'Gemini stopped responding for too long. Try again, or try a shorter article.' : geminiNetworkMessage(err),
            });
            if (attempt < config.llmMaxRetries) await retrySleep(onStage, backoff(config, attempt));
            continue;
          }

          if (!res.ok) {
            const detail = await safeGeminiError(res);
            // Older/newer API revisions may not know `responseFormat`: switch spelling once and retry.
            if (res.status === 400 && !legacyFormat && /responseFormat|response_format|unknown name|invalid json payload/i.test(detail)) {
              legacyFormat = true;
              lastError = new UpstreamError(`Gemini 400: ${detail}`, { status: 400, retryable: true });
              continue;
            }
            if (res.status === 401 || res.status === 403 || (res.status === 400 && /api key/i.test(detail))) {
              throw new UpstreamError(`Gemini ${res.status}: ${detail}`, { status: res.status, publicMessage: GEMINI_KEY_MSG });
            }
            if (res.status === 404) throw new UpstreamError(`Gemini 404: ${detail}`, { status: 404, publicMessage: notFound });
            const retryable = res.status === 429 || res.status >= 500;
            lastError = new UpstreamError(`Gemini error ${res.status}: ${detail}`, {
              status: res.status,
              retryable,
              publicMessage: res.status === 429
                ? 'Gemini rate limit or quota reached. Wait a moment and try again (free-tier limits are low).'
                : res.status >= 500
                  ? `Gemini is temporarily unavailable (HTTP ${res.status}${detail ? `: ${detail}` : ''}). Google's servers are overloaded or down; wait a moment and retry, or set GEMINI_FALLBACK_MODEL in backend/.env to switch models automatically.`
                  : `Gemini rejected the request${detail ? `: ${detail}` : ` (${res.status})`}`,
            });
            if (!retryable) throw lastError;
            if (attempt < config.llmMaxRetries) await retrySleep(onStage, backoff(config, attempt));
            continue;
          }

          let data;
          try {
            data = streaming ? await collectGeminiStream(res, onText, { onActivity: arm }) : await res.json();
          } catch (err) {
            if (signal?.aborted) throw new UpstreamError('Request cancelled.');
            lastError = err instanceof UpstreamError ? err : new UpstreamError(timedOut ? 'Gemini timed out.' : 'Gemini response was interrupted.', {
              retryable: true,
              publicMessage: timedOut ? 'Gemini stopped responding for too long. Try again, or try a shorter article.' : 'The connection to Gemini was interrupted. Please try again.',
            });
            if (!lastError.retryable) throw lastError;
            if (attempt < config.llmMaxRetries) await retrySleep(onStage, backoff(config, attempt));
            continue;
          }
          const blocked = data?.promptFeedback?.blockReason;
          const candidate = data?.candidates?.[0];
          if (blocked || !candidate || BLOCK_FINISH.has(candidate.finishReason)) {
            throw new UpstreamError(`Gemini blocked the request (${blocked || candidate?.finishReason || 'no candidates'}).`, {
              publicMessage: `Gemini declined to process this article (${blocked || candidate?.finishReason || 'no result'}).`,
            });
          }
          // Skip "thought" parts if the model returns its reasoning; keep only the answer text.
          const text = (candidate.content?.parts || []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
          const parsed = parseJsonObject(text);
          if (parsed) return parsed;

          lastError = new UpstreamError('Gemini returned output that is not valid JSON.', {
            retryable: true,
            publicMessage: candidate.finishReason === 'MAX_TOKENS'
              ? 'Gemini ran out of output space before finishing. Raise MAX_OUTPUT_TOKENS in backend/.env.'
              : "Gemini didn't return valid JSON. Please try again.",
          });
          if (attempt < config.llmMaxRetries) await retrySleep(onStage, backoff(config, attempt));
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        }
      }
      throw lastError ?? new UpstreamError('Gemini call failed.');
    },
  };
}

/** Read Gemini's SSE stream; calls onText(cumulative text) and returns a response-shaped object. */
async function collectGeminiStream(res, onText, { onActivity } = {}) {
  let text = '';
  let finishReason;
  let promptFeedback;
  for await (const raw of readSseData(res.body)) {
    onActivity?.();
    let chunk;
    try { chunk = JSON.parse(raw); } catch { continue; }
    if (chunk.error) {
      const code = Number(chunk.error.code) || null;
      throw new UpstreamError(`Gemini stream error ${code ?? ''}: ${String(chunk.error.message || '').slice(0, 200)}`, {
        status: code,
        retryable: code === 429 || (code ?? 500) >= 500,
        publicMessage: code === 429 ? 'Gemini rate limit or quota reached. Wait a moment and try again.' : 'Gemini reported an error while writing the summary. Please try again.',
      });
    }
    if (chunk.promptFeedback) promptFeedback = chunk.promptFeedback;
    const candidate = chunk.candidates?.[0];
    if (!candidate) continue;
    if (candidate.finishReason) finishReason = candidate.finishReason;
    const delta = (candidate.content?.parts || []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
    if (delta) { text += delta; onText(text); }
  }
  return { promptFeedback, candidates: [{ finishReason, content: { parts: [{ text }] } }] };
}

async function safeGeminiError(res) {
  try {
    const data = await res.json();
    return String(data?.error?.message || '').slice(0, 200);
  } catch {
    return '';
  }
}

// ---- Ollama provider -------------------------------------------------------------
// Ollama has no "forced tool call", so we use its structured-output feature instead:
// passing a JSON Schema in `format` constrains the model's output to that schema.
// (Docs: POST /api/chat with `format` = JSON schema, `stream: false`.)

function createOllamaLlm(config, fetchImpl) {
  const base = config.ollamaBaseUrl;
  const model = config.ollamaModel;
  const cannotReach = `Can't reach Ollama at ${base}. Start it with "ollama serve" (or open the Ollama app).`;
  const notInstalled = `The model "${model}" isn't installed in Ollama. Run: ollama pull ${model}`;

  return {
    provider: 'ollama',
    model,

    /** Used by GET /health so "Test connection" can say what is actually wrong. */
    async check() {
      try {
        const res = await fetchImpl(`${base}/api/tags`, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) return { ok: false, message: `Ollama answered with status ${res.status}.` };
        const data = await res.json();
        const names = (data?.models || []).map((m) => m.name || m.model);
        if (!names.some((n) => n === model || n === `${model}:latest`)) return { ok: false, message: notInstalled };
        return { ok: true, message: '' };
      } catch {
        return { ok: false, message: cannotReach };
      }
    },

    async callTool({ system, user, tool, signal, onText, onStage }) {
      const streaming = typeof onText === 'function';
      const body = JSON.stringify({
        model,
        stream: streaming,
        ...(config.ollamaThink === undefined ? {} : { think: config.ollamaThink }),
        keep_alive: '10m', // keep the model loaded between chunks / requests
        format: tool.input_schema,
        messages: [
          {
            role: 'system',
            content: `${system}\n\nOutput format: reply with ONLY one JSON object that follows the provided schema. It takes the place of the "${tool.name}" call. No markdown, no commentary.`,
          },
          { role: 'user', content: user },
        ],
        options: { num_ctx: config.ollamaNumCtx, num_predict: config.maxOutputTokens, temperature: 0.2 },
      });

      let lastError;
      for (let attempt = 0; attempt <= config.llmMaxRetries; attempt++) {
        if (signal?.aborted) throw new UpstreamError('Request cancelled.');

        const ctrl = new AbortController();
        const onAbort = () => ctrl.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        let timedOut = false;
        // When streaming, the timeout limits how long the model may stay SILENT (model loading, prompt
        // processing, a pause between tokens), not the total run: a slow local model that keeps producing
        // text is healthy. Every received chunk re-arms the timer.
        let timer;
        const arm = () => { clearTimeout(timer); timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, config.llmTimeoutMs); };
        arm();

        try {
          let res;
          if (streaming) onText(''); // new attempt: whatever was shown before is void
          try {
            res = await fetchImpl(`${base}/api/chat`, {
              method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: ctrl.signal,
            });
          } catch (err) {
            if (signal?.aborted) throw new UpstreamError('Request cancelled.');
            if (timedOut) {
              throw new UpstreamError('Ollama timed out.', {
                publicMessage: 'Ollama took too long (a large model loading, or a long article). Try a smaller model or a shorter article.',
              });
            }
            throw new UpstreamError(`Could not reach Ollama (${err?.name || 'error'}).`, { publicMessage: cannotReach });
          }

          if (!res.ok) {
            const detail = await safeOllamaError(res);
            if (res.status === 404) throw new UpstreamError(`Ollama 404: ${detail}`, { status: 404, publicMessage: notInstalled });
            lastError = new UpstreamError(`Ollama error ${res.status}: ${detail}`, {
              status: res.status,
              retryable: res.status >= 500,
              publicMessage: `Ollama reported an error${detail ? `: ${detail}` : ` (${res.status})`}`,
            });
            if (!lastError.retryable) throw lastError;
            if (attempt < config.llmMaxRetries) await sleep(backoff(config, attempt));
            continue;
          }

          let data;
          try {
            data = streaming ? await collectOllamaStream(res, onText, { onActivity: arm, onStage }) : await res.json();
          } catch (err) {
            if (signal?.aborted) throw new UpstreamError('Request cancelled.');
            lastError = err instanceof UpstreamError ? err : new UpstreamError(timedOut ? 'Ollama timed out.' : 'Ollama response was interrupted.', {
              retryable: !timedOut,
              publicMessage: timedOut
                ? 'Ollama took too long (a large model loading, or a long article). Try a smaller model or a shorter article.'
                : 'The connection to Ollama was interrupted. Is it still running?',
            });
            if (!lastError.retryable) throw lastError;
            if (attempt < config.llmMaxRetries) await sleep(backoff(config, attempt));
            continue;
          }
          const parsed = parseJsonObject(data?.message?.content);
          if (parsed) return parsed;

          lastError = new UpstreamError('Ollama returned output that is not valid JSON.', {
            retryable: true,
            publicMessage: data?.done_reason === 'length'
              ? 'The local model ran out of output space before finishing. Raise MAX_OUTPUT_TOKENS or use a shorter article.'
              : "The local model didn't return valid JSON. Try a larger or newer model (see the README).",
          });
          if (attempt < config.llmMaxRetries) await sleep(backoff(config, attempt));
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        }
      }
      throw lastError ?? new UpstreamError('Ollama call failed.');
    },
  };
}

function parseJsonObject(text) {
  if (typeof text !== 'string') return null;
  // `format` normally guarantees bare JSON; tolerate a stray code fence from older Ollama versions.
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const value = JSON.parse(cleaned);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Read Ollama's NDJSON stream; calls onText(cumulative text) and returns a response-shaped object. */
async function collectOllamaStream(res, onText, { onActivity, onStage } = {}) {
  let text = '';
  let doneReason;
  let announcedThinking = false;
  for await (const line of readLines(res.body)) {
    onActivity?.(); // any bytes from the model count as "still alive"
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj.error) {
      throw new UpstreamError(`Ollama stream error: ${String(obj.error).slice(0, 200)}`, {
        retryable: true,
        publicMessage: `Ollama reported an error: ${String(obj.error).slice(0, 200)}`,
      });
    }
    // Reasoning models stream their thoughts in message.thinking before the answer in message.content.
    // We never show the thoughts, but we tell the UI the model is busy thinking.
    if (obj.message?.thinking && !text && !announcedThinking) { announcedThinking = true; onStage?.('thinking'); }
    const delta = obj.message?.content;
    if (delta) { text += delta; onText(text); }
    if (obj.done) doneReason = obj.done_reason;
  }
  return { message: { content: text }, done_reason: doneReason };
}

async function safeOllamaError(res) {
  try {
    const data = await res.json();
    return String(data?.error || '').slice(0, 200);
  } catch {
    return '';
  }
}

// ---- mock provider -------------------------------------------------------------
// Lets you exercise every UI state without an API key. Put MOCK_FAIL in an article to
// trigger the error state.

function createMockLlm(config = {}) {
  const chunkDelay = config.mockStreamDelayMs ?? 20;
  return {
    provider: 'mock',
    model: 'mock',
    async callTool({ user, tool, signal, onText, onStage }) {
      const isNotes = tool.name === NOTES_TOOL.name;
      if (typeof onText === 'function' && !isNotes) onText(''); // like real providers: reset at the start of an attempt
      if (!isNotes && user.includes('MOCK_BUSY')) { onStage?.('retrying'); await sleep(1500); } // simulate an overloaded service
      if (!isNotes && user.includes('MOCK_THINK')) { onStage?.('thinking'); await sleep(1200); } // simulate a reasoning model
      await sleep(isNotes ? 250 : 400); // so the loading state is visible
      if (user.includes('MOCK_FAIL')) throw new UpstreamError('Mock failure requested.', { status: 500 });

      const text = /<article>([\s\S]*)<\/article>/.exec(user)?.[1] ?? user;
      const sentences = text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length > 20);

      if (isNotes) {
        return { notes: sentences.slice(0, 5).map((s) => s.slice(0, 300)), entities: [] };
      }
      const step = Math.max(1, Math.floor(sentences.length / 5));
      const result = {
        overview: `[MOCK] ${sentences.slice(0, 2).join(' ').slice(0, 600)}`,
        key_points: sentences.filter((_, i) => i % step === 0).slice(0, 5).map((s) => `[MOCK] ${s.slice(0, 250)}`),
        context: [
          {
            term: 'Mock context item',
            kind: 'background',
            explanation: 'Placeholder shown in mock mode. No model was called, so no real background was generated.',
            confidence: 'low',
            uncertainty_note: 'Mock mode: this is not real context.',
            wikipedia_title: 'Wikipedia', // exercises the reference path when Wikipedia is reachable
          },
        ],
        caveats: ['Mock mode is on: this output is a placeholder for testing the interface.'],
      };

      // MOCK_INVALID: the first answer is malformed (empty summary, wrong types, bad enum); after the backend's
      // validation feedback ("rejected by automatic validation") the mock answers correctly, like a model that fixed it.
      if (user.includes('MOCK_INVALID') && !user.includes('rejected by automatic validation')) {
        const bad = { overview: '', key_points: 'not a list', context: [{ term: 'X', kind: 'bogus-kind', explanation: 'x', confidence: 'certain' }], caveats: [] };
        if (typeof onText === 'function') { onText(''); onText(JSON.stringify(bad).slice(0, 30)); await sleep(300); }
        return bad;
      }

      if (typeof onText === 'function') {
        // Imitate a model writing JSON a few characters at a time.
        const json = JSON.stringify(result);
        for (let i = 10; i < json.length + 10; i += 10) {
          if (chunkDelay) await sleep(chunkDelay);
          if (signal?.aborted) throw new UpstreamError('Request cancelled.');
          onText(json.slice(0, i));
        }
      }
      return result;
    },
  };
}
