// All configuration comes from environment variables (see backend/.env.example).

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export function loadConfig(env = process.env) {
  const int = (key, fallback) => {
    const n = Number.parseInt(env[key] ?? '', 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };

  // Local models are slower and have smaller context windows, so several defaults differ.
  const provider = env.LLM_PROVIDER || 'gemini';
  const local = provider === 'ollama';

  return {
    // --- server ---
    port: int('PORT', 8787),
    // Loopback by default so a laptop install is not exposed to the network.
    host: env.HOST || '127.0.0.1',
    // Optional shared secret. The extension sends it as "Authorization: Bearer <token>".
    accessToken: env.EXTENSION_TOKEN || '',
    rateLimitPerMin: int('RATE_LIMIT_PER_MIN', 10),
    // Only honour X-Forwarded-For when running behind your own reverse proxy.
    trustProxy: env.TRUST_PROXY === 'true',
    maxBodyBytes: int('MAX_BODY_BYTES', 2_000_000),

    // --- LLM ---
    provider, // "gemini" (default) | "openai" | "ollama" | "anthropic" | "mock"

    // OpenAI (Chat Completions). Create a key at https://platform.openai.com/api-keys
    openaiApiKey: env.OPENAI_API_KEY || '',
    // gpt-4o-mini still works but OpenAI has scheduled it to shut down on 2027-01-14; gpt-6-luna is the listed replacement.
    openaiModel: env.OPENAI_MODEL || 'gpt-6-luna',
    openaiBaseUrl: (env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    // Reasoning models (gpt-6-*, o-series) think before answering, which is slow and costly for summarising.
    // Default: "none" for gpt-6-* models, nothing sent for others (gpt-4o-mini rejects the parameter).
    // Set OPENAI_REASONING_EFFORT to low|medium|high|... to choose, or to "omit" to never send it.
    openaiReasoningEffort: (() => {
      const v = (env.OPENAI_REASONING_EFFORT ?? '').trim().toLowerCase();
      if (v === 'omit' || v === 'default') return undefined;
      if (v) return v;
      return /^gpt-6/i.test(env.OPENAI_MODEL || 'gpt-6-luna') ? 'none' : undefined;
    })(),

    // Google Gemini (Developer API). Get a key at https://aistudio.google.com/apikey
    geminiApiKey: env.GEMINI_API_KEY || env.GOOGLE_API_KEY || '',
    geminiModel: env.GEMINI_MODEL || 'gemini-3.8-flash',
    // Optional second model, used automatically when the main one stays overloaded (HTTP 429/5xx after all retries).
    geminiFallbackModel: env.GEMINI_FALLBACK_MODEL || '',
    geminiApiBase: (env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com').replace(/\/+$/, ''),

    // Mock provider only: delay between simulated streamed chunks (0 = instant).
    mockStreamDelayMs: Number.isFinite(Number(env.MOCK_STREAM_DELAY_MS)) && env.MOCK_STREAM_DELAY_MS !== undefined && env.MOCK_STREAM_DELAY_MS !== '' ? Number(env.MOCK_STREAM_DELAY_MS) : 20,

    // Ollama. (Not named OLLAMA_HOST on purpose: Ollama itself reads that variable.)
    ollamaBaseUrl: normalizeBaseUrl(env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434'),
    ollamaModel: env.OLLAMA_MODEL || 'llama3.1:8b',
    // Ollama's own default context window is small and silently drops input beyond it.
    ollamaNumCtx: int('OLLAMA_NUM_CTX', 16384),
    // Reasoning models (qwen3, deepseek-r1, gpt-oss…) "think" silently before answering. Leave unset to use
    // the model's default; "false" turns thinking off (much faster first text); "true" forces it on.
    ollamaThink: env.OLLAMA_THINK === 'true' ? true : env.OLLAMA_THINK === 'false' ? false : undefined,

    // Anthropic
    anthropicApiKey: env.ANTHROPIC_API_KEY || '',
    apiBase: (env.ANTHROPIC_API_BASE || 'https://api.anthropic.com').replace(/\/+$/, ''),
    model: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
    // Gemini 3 models can spend part of this budget on internal reasoning, so it is generous.
    maxOutputTokens: int('MAX_OUTPUT_TOKENS', local ? 2000 : provider === 'gemini' ? 8192 : 4000),
    llmTimeoutMs: int('LLM_TIMEOUT_MS', local ? 300_000 : 90_000),
    // Hosted providers return 503 "overloaded" during capacity spikes (Google's guidance: back off exponentially).
    // 4 retries at 2 s, 4 s, 8 s, 16 s (+ jitter) ≈ 30-40 s of patience before giving up; the popup shows "retrying".
    llmMaxRetries: int('LLM_MAX_RETRIES', local ? 1 : 4),
    retryBaseMs: int('LLM_RETRY_BASE_MS', local ? 800 : 2000),

    // --- validation ---
    // Extra model calls allowed when an answer fails schema validation (each retry tells the model what was wrong).
    // 0 disables retries. Local models are slow, so they get fewer.
    validationRetries: (() => { const n = Number.parseInt(env.VALIDATION_RETRIES ?? '', 10); return Number.isInteger(n) && n >= 0 ? n : (local ? 1 : 2); })(),
    // LOG_STREAM=true logs every chunk of model text as it arrives (includes article-derived text: off by default).
    logStream: env.LOG_STREAM === 'true' || env.LOG_STREAM === '1',

    // --- long-article handling (characters, not tokens: ~4 chars ≈ 1 token in English) ---
    maxArticleChars: int('MAX_ARTICLE_CHARS', local ? 60_000 : 150_000), // hard cap on what we analyse
    // Local defaults are deliberately modest: a CPU-only laptop may read only ~20 tokens/s, and the model
    // is silent while it reads the article, so a 12k-character article already means ~3 minutes of waiting.
    singlePassChars: int('SINGLE_PASS_CHARS', local ? 12_000 : 40_000), // up to this size: one model call
    chunkChars: int('CHUNK_CHARS', local ? 8_000 : 20_000), // target size of each section when chunking
    // Ollama serves one request at a time by default, so parallel calls would only queue (and time out).
    mapConcurrency: int('MAP_CONCURRENCY', local ? 1 : provider === 'gemini' ? 2 : 3),

    // --- references ---
    wikipediaLookup: env.WIKIPEDIA_LOOKUP !== 'false',
  };
}

/** Returns a list of human-readable problems that should stop the server from starting. */
function normalizeBaseUrl(value) {
  const v = String(value).trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(v) ? v : `http://${v}`;
}

export function validateConfig(config) {
  const problems = [];
  if (!['gemini', 'openai', 'ollama', 'anthropic', 'mock'].includes(config.provider)) {
    problems.push(`LLM_PROVIDER must be "gemini", "openai", "ollama", "anthropic" or "mock" (got "${config.provider}").`);
  }
  if (config.provider === 'openai' && !config.openaiApiKey) {
    problems.push('OPENAI_API_KEY is not set. Create a key at https://platform.openai.com/api-keys and add it to backend/.env (or run with LLM_PROVIDER=mock to try the UI).');
  }
  if (config.provider === 'gemini' && !config.geminiApiKey) {
    problems.push('GEMINI_API_KEY is not set. Create a key at https://aistudio.google.com/apikey and add it to backend/.env (or run with LLM_PROVIDER=mock to try the UI).');
  }
  if (config.provider === 'ollama') {
    // Rough budget at ~3 characters per token (pessimistic) + prompt overhead + the answer.
    const needed = Math.ceil(config.singlePassChars / 3) + 2500 + config.maxOutputTokens;
    if (needed > config.ollamaNumCtx) {
      problems.push(`OLLAMA_NUM_CTX (${config.ollamaNumCtx}) is too small for SINGLE_PASS_CHARS=${config.singlePassChars}: raise it to at least ${needed} or lower SINGLE_PASS_CHARS.`);
    }
  }
  if (config.provider === 'anthropic' && !config.anthropicApiKey) {
    problems.push('ANTHROPIC_API_KEY is not set. Add it to backend/.env, or run with LLM_PROVIDER=mock to try the UI.');
  }
  if (!LOOPBACK.has(config.host) && !config.accessToken) {
    problems.push('HOST is not a loopback address but EXTENSION_TOKEN is empty. Set a token before exposing the server.');
  }
  if (config.chunkChars > config.singlePassChars) {
    problems.push('CHUNK_CHARS should not exceed SINGLE_PASS_CHARS.');
  }
  return problems;
}

/**
 * Non-blocking warnings about the chosen model (printed at startup and by `npm run doctor`).
 * Checked against OpenAI's deprecation list in December 2026: the live check in llm.check() is authoritative.
 */
export function configWarnings(config) {
  const warnings = [];
  if (config.provider === 'openai' && /^(gpt-4o|gpt-4\.1-mini)/i.test(config.openaiModel)) {
    warnings.push(`OpenAI lists "${config.openaiModel}" as deprecated, with a shutdown date of 2027-01-14. It works until then; switch OPENAI_MODEL to gpt-6-luna (OpenAI's recommended replacement) before that date.`);
  }
  return warnings;
}
