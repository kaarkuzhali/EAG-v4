# Article Context Reader

A Chrome extension (Manifest V3) plus a small Node backend that helps you understand long articles. The backend uses **Google Gemini Flash by default**, with a local Ollama model or Anthropic available as alternatives.

- **Reading time** from the article's word count at a configurable speed (default 220 words/min), shown in minutes.
- **Summary**: only what the article says, **streamed live** into the popup as the model writes it.
- **Context**: background on people, terms and events, kept visually and structurally separate from the summary, with confidence levels and verified reference links where possible.

```
┌─────────────── Chrome ────────────────┐          ┌──────────── your backend ─────────────┐
│ popup.js ──(activeTab)──▶ extractor.js │          │ validate → cap/chunk → LLM (tool call)│
│    │  reading time computed locally    │  click   │ → sanitise → dedupe → Wikipedia check │
│    └──────── "Summarize" ──────────────┼─────────▶│ → JSON {summary, context, caveats}    │
│   (Gemini Flash by default)           │
└────────────────────────────────────────┘  HTTPS   └───────────────────────────────────────┘
```

## Project structure

```
article-context-reader/
├── package.json                 # "type": "module"; scripts: start, test
├── README.md
├── extension/                   # ← load THIS folder in Chrome
│   ├── manifest.json            # MV3; minimal permissions (see below)
│   ├── icons/                   # 16/32/48/128 px
│   ├── lib/
│   │   ├── reading-time.js      # word count + reading time (pure, unit-tested)
│   │   └── settings.js          # chrome.storage wrapper + backend URL rules
│   ├── content/extractor.js     # main-text extraction, injected on demand only
│   ├── popup/                   # popup.html / popup.css / popup.js
│   └── options/                 # options.html / options.css / options.js
├── backend/
│   ├── server.js                # entry point
│   ├── .env.example
│   ├── src/
│   │   ├── app.js               # HTTP routes, auth, rate limit, size limits
│   │   ├── config.js            # env parsing + startup validation
│   │   ├── chunking.js          # paragraph splitting, length cap, chunking, bounded concurrency
│   │   ├── prompts.js           # system prompts + forced-tool JSON schemas
│   │   ├── llm.js               # Gemini, Ollama, Anthropic clients (retries, timeouts, streaming) + offline mock
│   │   ├── stream.js            # SSE / NDJSON readers for streamed model responses
│   │   ├── partial-json.js      # parse half-written JSON so the summary can be shown live
│   │   ├── pipeline.js          # single-pass or map-reduce summarisation
│   │   ├── schemas.js           # THE CONTRACT: model-output, section-notes and result JSON Schemas + limits
│   │   ├── json-schema.js       # dependency-free JSON Schema validator + retry-feedback builder
│   │   ├── validate.js          # request validation + model-output sanitising
│   │   ├── references.js        # Wikipedia reference verification
│   │   ├── ratelimit.js         # in-memory sliding window
│   │   └── errors.js
│   └── test/                    # node:test suites (chunking, pipeline, server, gemini, ollama, streaming)
├── test/reading-time.test.js
└── samples/sample-article.html  # messy page (nav, ads, comments…) for manual testing
```

## Setup

Requirements: **Node ≥ 20.12** (no `npm install` needed: the backend has zero dependencies) and Chrome ≥ 105.

### 1. Backend

```bash
cp backend/.env.example backend/.env
# edit backend/.env → set GEMINI_API_KEY (create one at https://aistudio.google.com/apikey)
npm start                       # → http://localhost:8787
```

The default model is `gemini-3.8-flash` (the newest stable Flash model in Google's model list when this was written). Change `GEMINI_MODEL` if you prefer another (for example `gemini-3.6-flash`, or the `gemini-flash-latest` alias, which Google re-points over time). If the key or model name is wrong, **Test connection** in the extension's settings and the popup both say which.

Other providers, set with `LLM_PROVIDER` in `backend/.env`:

| `LLM_PROVIDER` | What it does |
|---|---|
| `gemini` (default) | Google Gemini API. Needs `GEMINI_API_KEY`; model via `GEMINI_MODEL`. |
| `openai` | OpenAI Chat Completions. Needs `OPENAI_API_KEY`; model via `OPENAI_MODEL` (default `gpt-6-luna`). See *OpenAI notes* below. |
| `ollama` | Local model, so article text never leaves your machine. Needs Ollama running and a model pulled (`ollama pull llama3.1:8b`). Config: `OLLAMA_MODEL`, `OLLAMA_BASE_URL`, `OLLAMA_NUM_CTX`. Defaults use smaller chunks and one request at a time. Smaller local models invent background more often, and the results say so. |
| `anthropic` | Anthropic API. Needs `ANTHROPIC_API_KEY`; model via `ANTHROPIC_MODEL`. |
| `mock` | Placeholder output with no model, so you can try every UI state instantly: `LLM_PROVIDER=mock npm start`. |

**OpenAI notes.**

```env
LLM_PROVIDER=openai
OPENAI_API_KEY=sk-...
OPENAI_MODEL=gpt-6-luna
```

- **`gpt-4o-mini` is being retired.** It works today, but OpenAI's deprecation page lists it with a shutdown date of **2027-01-14** and recommends `gpt-6-luna`. You can still set `OPENAI_MODEL=gpt-4o-mini`; the backend then prints a warning at startup, `npm run doctor` repeats it, and *Test connection* shows it. When OpenAI reports a `shutdown_date` for the model, that date is used.
- **Structured output.** The backend asks for `response_format: json_schema` with `strict: true`. Strict mode requires every field to be listed as required and every object to forbid extra keys, so the shared schemas are converted automatically (optional fields become nullable). Streaming works the same as for Gemini.
- **Reasoning models.** `gpt-6-*` models think before answering, which is slow and costly for summaries, so `reasoning_effort` defaults to `none` for them (and is not sent to other models). Change it with `OPENAI_REASONING_EFFORT` (`low`, `medium`, …, or `omit` to never send it). Thinking tokens also count against `MAX_OUTPUT_TOKENS`.
- **If a parameter is rejected.** Models differ on `max_completion_tokens` vs `max_tokens` and on `reasoning_effort`. If the API rejects one, the backend adapts once and remembers.
- **Billing errors are specific.** "No remaining credit or quota" (not retried) is distinguished from a real rate limit (retried).
- **Privacy.** Article text is sent to OpenAI. Check their data-use terms before using it on sensitive pages, or use `LLM_PROVIDER=ollama`.

**Gemini notes.** Free-tier rate limits are low, so long articles (several parallel section calls) may hit "rate limit or quota reached"; the backend retries with backoff and limits itself to 2 parallel calls, and you can set `MAP_CONCURRENCY=1`. Gemini 3 models can spend part of the output budget on internal reasoning, so `MAX_OUTPUT_TOKENS` defaults to 8192; if you see "ran out of output space", raise it.

### 2. Extension

1. Open `chrome://extensions`, switch on **Developer mode**.
2. **Load unpacked** → choose the `extension/` folder.
3. Pin the extension, open an article, click the icon.

Settings (gear icon in the popup): reading speed (50–1000 wpm), backend address, optional access token.
If you point the extension at a non-localhost backend, Chrome asks permission for that one address when you press **Save**.

## Testing

**Automated**: `npm test` (125 tests, each limited to 60 s so a stuck test fails instead of hanging): chunking and truncation, map-reduce flow, sanitising, prompt-injection delimiter handling, Wikipedia verification rules, HTTP errors/auth/rate limit, Gemini, OpenAI, Anthropic and Ollama client behaviour (request shape, API key sent as a header, field-name fallback, retries, timeouts, blocked/truncated/invalid output, bad key, missing model, "Ollama not running"), full runs through the HTTP API against fake Gemini and Ollama servers, streaming (partial-JSON parsing of every prefix of an answer, SSE/NDJSON chunk boundaries, mid-stream failure and retry, event ordering, hang-up cancellation, and timing tests proving summary text reaches the client while Gemini or Ollama is still generating; Ollama thinking tokens, `OLLAMA_THINK`, and silence-based timeouts), reading-time maths, URL rules.

**Manual checklist**

| Check | How |
|---|---|
| Extraction | `python3 -m http.server 8000 --directory samples`, open `http://localhost:8000/sample-article.html`, open the popup. Expect "2 min", 380 words, and none of the ads/comments/sidebar in what is sent. |
| Reading speed | Settings → 440 wpm → reopen popup → time halves. |
| Loading / streaming | Click **Summarize**: the summary should type itself out (mock mode simulates this; set `MOCK_STREAM_DELAY_MS=60` to slow it). A **Cancel** button is in the status bar. |
| Error state | Stop the backend, click Summarize → "Couldn't reach the backend…". Or in mock mode, add the text `MOCK_FAIL` to a page. |
| Unsupported | Open the popup on `chrome://extensions`, the Web Store, or a `.pdf`. |
| No article | Open the popup on a login page or Google homepage. |
| Provider problems | Set a wrong `GEMINI_API_KEY` or `GEMINI_MODEL` (or quit Ollama if you use it) → Settings → Test connection, and try Summarize. Both should say what to fix. |
| Long article | Open a very long Wikipedia article; the notes section reports chunking/truncation. Expect several minutes on a laptop with a local model. |
| Network privacy | DevTools → Network on the popup (right-click icon → Inspect popup): nothing is requested until you click Summarize. |

> **What was and was not verified while building this.** Backend tests, the extractor (in real Chromium against the sample page), and the popup/options pages (in real Chromium with a stubbed `chrome.*` API and the mock backend) were run. The Gemini request formats (including `streamGenerateContent?alt=sse`) were taken from Google's current REST documentation, and streaming in the popup was verified in real Chromium against the real backend (with the mock model), but **no call to the real Gemini API, Anthropic, Ollama or Wikipedia was made** (no network in the build environment): those clients were tested against fake servers that mimic their responses. Also not run: loading the packaged extension into desktop Chrome with real `activeTab` behaviour. Please run the manual checklist once with your own key; output quality with Gemini Flash is the thing only you can judge.

## Streaming

The summary appears in the popup while the model is still writing it. Because the model answers in structured JSON, streaming is more than forwarding tokens:

```
model  ──SSE/NDJSON text──▶  backend  ──NDJSON events──▶  popup
         (cumulative JSON)    parse partial JSON            render live
```

1. **Model → backend.** With a callback `onText(cumulativeText)`, the Gemini client calls `…:streamGenerateContent?alt=sse` and Ollama uses `stream: true`; both report the JSON text received so far. (Anthropic doesn't stream in this project: it ignores the callback and the finished summary appears in one step.)
2. **Partial JSON → live summary.** `partial-json.js` "closes" the unfinished JSON (ends the open string, closes brackets, trims a half-written key) and parses it, so the longest valid prefix of `overview` and `key_points` is available at every moment. Snapshots are throttled to ~16 per second.
3. **Backend → popup.** `POST /api/summarize/stream` returns newline-delimited JSON (`application/x-ndjson`), one event per line, read in the popup with `fetch` and a stream reader:

| Event | Meaning |
|---|---|
| `{"type":"start"}` | Request accepted (auth, rate limit and validation errors come earlier as ordinary HTTP errors) |
| `{"type":"progress","stage":"reading","done":2,"total":8}` | Long articles: section notes finished |
| `{"type":"progress","stage":"writing"}` / `"checking"` | Final summary started / references being verified |
| `{"type":"summary","overview":"…","keyPoints":[…]}` | **Cumulative** snapshot of the summary so far (replace, don't append). An empty snapshot means a retry started |
| `{"type":"result", …}` | The full, authoritative answer (summary, context with references, caveats, meta) |
| `{"type":"error","code":"…","message":"…"}` | Failure after streaming began |
| `{"type":"ping"}` | Heartbeat every 15 s |

Try it without the extension:

```bash
curl -N -X POST http://localhost:8787/api/summarize/stream \
  -H 'content-type: application/json' \
  -d '{"title":"Test","text":"<paste 200+ characters of article text here>"}'
```

### Streaming with Ollama

Ollama streams out of the box: use `LLM_PROVIDER=ollama` (the default provider is Gemini, so this must be set in `backend/.env`). The backend sends `stream: true` and reads Ollama's newline-delimited JSON, turning it into the same events as above. What is specific to local models:

- **Honest status.** The popup shows *Waiting for the model…* (the first request may have to load the model and process the whole article before any text exists), then *The model is thinking…* for reasoning models, then *Writing the summary…* once text arrives. Reasoning models stream their thoughts separately (`message.thinking`); the thoughts are never forwarded or shown, only the fact that the model is thinking.
- **`OLLAMA_THINK`.** Reasoning models can spend a long time thinking before the first visible word. Set `OLLAMA_THINK=false` to switch thinking off (summaries usually start much sooner), `true` to force it on, or leave it unset for the model's default. It is sent to Ollama as the `think` option, which models without thinking support may reject: leave it unset for those.
- **Timeouts limit silence, not total time** (Gemini and Ollama, including the section-reading calls of long articles). `LLM_TIMEOUT_MS` (default 5 minutes for Ollama, 90 s for Gemini) is how long the model may produce *nothing*; every received chunk restarts the clock. A slow laptop that keeps streaming is healthy and is never cut off; a stalled model is. The popup likewise gives up after 90 s without any event (the backend sends a heartbeat every 15 s), with a 30-minute overall cap.
- **Long articles** read their sections one at a time (Ollama serves one request at a time), then stream the final merge.

**Design decisions**

- **Only article-sourced text streams.** The context section is *not* shown from partial output. It appears with the final result, after the backend has checked references, so unverified background never shows up looking settled. While waiting, the popup shows a dashed placeholder where the context will go.
- **Long articles stream the last step only.** Section notes are read first (progress: "Reading section 3 of 8…"); the final merge, which writes the summary, is what streams.
- **The final `result` replaces the live preview**, so what you end up with is identical to the non-streaming endpoint (`POST /api/summarize` still exists, unchanged).
- **Retries are visible, not silent.** If a model call fails mid-stream and is retried, the popup's partial text is cleared first.
- **Hang-ups still cancel the model call** (and are logged as `client_disconnected`). Failures after the first byte can't change the HTTP status, so they arrive as `error` events; the popup turns a dropped connection into "The connection ended before the summary was finished."
- **Accessibility.** The summary card is marked `aria-busy` while it is being written, so screen readers aren't flooded with every update; the status bar is a polite live region. The typing caret doesn't blink under `prefers-reduced-motion`.

## Result schema, validation and retry

**The contract.** `backend/src/schemas.js` defines three JSON Schemas, and `GET /api/schema` serves them (with your token, if one is set):

| Schema | Describes |
|---|---|
| `result` (`RESULT_SCHEMA`) | What the API returns: `summary` (article only), `context[]` (added background, each with `confidence`, `uncertaintyNote`, `reference` or `null`), `caveats[]`, `meta` |
| `modelOutput` | What the model must produce for the summary (also the final merge of a long article) |
| `sectionNotesOutput` | What the model must produce for each section of a long article |

```jsonc
// shape of a result (the stream's final event is this plus "type":"result")
{
  "summary": { "overview": "…", "keyPoints": ["…"] },                        // only what the article says
  "context": [{ "term": "…", "kind": "term", "explanation": "…", "confidence": "medium",
                "uncertaintyNote": "…", "reference": { "source": "Wikipedia", "title": "…", "url": "https://…", "excerpt": "…" } }],
  "caveats": ["…"],
  "meta": { "model": "…", "chunks": 1, "truncated": false, "charsReceived": 1200, "charsAnalysed": 1200,
            "referencesChecked": true, "validationRetries": 0 }
}
```

**Validation.** `src/json-schema.js` is a small dependency-free validator (types, `required`, `enum`, nesting, array and string limits, patterns, `additionalProperties`). It is applied at three points:

1. **Every model answer**, the moment it arrives (summary and each section). OpenAI-style `null` optional fields are removed first.
2. **After sanitising**, the assembled result is validated against `RESULT_SCHEMA` before it leaves the backend. If it ever failed (a bug), the request fails with an internal error and `result_invalid` is logged, rather than sending the extension malformed data.
3. **The doctor** checks that your model's answer passes.

Two severities:

| | Examples | What happens |
|---|---|---|
| **Error** (hard) | missing field, wrong type, invalid `kind`/`confidence`, empty or whitespace-only `overview`, no key points | The model is called again (below) |
| **Warning** (soft) | text longer than its limit, too many items, `confidence` below *high* without an `uncertainty_note` | Logged as `validation_warnings`; the sanitiser clamps or fills. No retry, so no extra cost |

Messages name the **rule and the path** (`$.context[2].kind: must be one of: person, organization, …`) and never the value, because values come from the article and these messages are logged and sent back to the model.

**Retry after a validation failure.** When an answer has hard errors, the pipeline calls the model again with the same request plus feedback:

```
Your previous answer was rejected by automatic validation:
- $.overview: must have at least 1 character(s)
- $.context[0].kind: must be one of: person, organization, term, event, place, background
Answer again with a corrected JSON object that satisfies every rule. Do not change the facts: only fix these format problems.
```

- Up to `VALIDATION_RETRIES` extra calls (default 2; 1 for Ollama). Still invalid → the request fails with a clear message (`The model's answer didn't match the required format after 3 attempts ($.overview, …)`); a malformed answer is never passed on.
- Each section of a long article is validated and retried independently.
- This is separate from the providers' own retries (network errors, 429/503, invalid JSON syntax): those happen first, inside the call.
- While streaming, the popup shows *"The answer failed validation. Asking the model to fix it (attempt 2 of 3)…"*, discards the rejected draft, and the status stays until the corrected answer starts arriving. `meta.validationRetries` reports how many extra calls were needed.
- The schema sent to providers has validation-only keywords (`minLength`, `maxItems`, `pattern`…) removed, because OpenAI strict mode and Gemini accept only a subset of JSON Schema; the backend enforces those limits itself.

## Watching text arrive

Three ways, from least to most detail:

1. **Always on:** the `summarized` log line has `firstTextMs`, `textChunks`, `textChars` and `validationRetries`, and each stage change is logged with `atMs`.
2. **`LOG_STREAM=true`** in `backend/.env` logs every chunk of raw model text as it arrives, plus resets when an attempt is discarded:

   ```json
   {"event":"stage","stage":"writing","atMs":410}
   {"event":"text","atMs":412,"add":10,"total":10,"delta":"{\"overview\""}
   {"event":"text","atMs":442,"add":10,"total":20,"delta":":\"The counci"}
   {"event":"validation_failed","call":"summary","attempt":1,"of":3,"issues":["$.overview: must have at least 1 character(s)"]}
   {"event":"stage","stage":"repairing","atMs":712}
   {"event":"text_reset","atMs":712,"note":"attempt restarted: earlier text discarded"}
   ```
   It is off by default because that text is derived from the article.
3. **`npm run stream-log`** shows what the extension receives, live, with timestamps, and needs no logging switch (start the backend first):

   ```bash
   npm run stream-log                       # built-in sample article
   npm run stream-log -- my-article.txt     # or "-" to read stdin
   ```
   ```
   +0.47s   stage: writing
   +0.58s   overview      + 17 chars "[MOCK] Starting i"  (total 17)
   +0.67s   overview      + 20 chars "n January, drivers e"  (total 37)
   +1.96s   key point 1   + 11 chars "[MOCK] Star"
   +0.77s   stage: answer failed validation, asking the model to fix it (attempt 2 of 3)
   +4.36s   ✔ result: 5 key points, 1 context item(s), validation retries 1, model mock
   ```

Try the repair path without a real model: put `MOCK_INVALID` in an article while running `LLM_PROVIDER=mock`.

## Troubleshooting: "it times out" / "nothing happens"

**Run the doctor first:**

```bash
npm run doctor
```

It uses your `backend/.env` exactly like `npm start`, times every layer, and prints what to fix: Node version, configuration, whether the model provider is reachable and how fast it is (for Ollama it reads Ollama's own speed statistics and projects how long a full-size article will take on your machine), Wikipedia, a full streamed summary with a timeline, and whether the backend you started is the one the extension can reach (including a stale backend still running with old settings).

**What the popup and logs tell you**

- The popup shows what it is waiting for (*Waiting for the model…* → *The model is thinking…* → *Writing the summary…*), plus elapsed seconds after 10 s and a reassurance after 45 s. A healthy slow model keeps the connection alive; you only need to wait.
- If it does time out, the message names the stage: *"The backend stopped responding **while waiting for the model to start**"* (model loading or reading the article) vs *"…while the model was writing"*.
- The backend log prints each stage with timings (`{"event":"stage","stage":"writing","atMs":4210}`), and on failure `stream_failed` with the stage it died in.

**Common causes**

| Symptom | Likely cause | Fix |
|---|---|---|
| Stuck on *Waiting for the model…*, Ollama | CPU-only machine: the model reads the whole article before writing anything (~20 tokens/s ⇒ minutes for a long article), or the model is loading | Lower `SINGLE_PASS_CHARS`/`CHUNK_CHARS`, use a smaller model, use a GPU build, or raise `LLM_TIMEOUT_MS` (it limits *silence*, not total time). The doctor projects the numbers. |
| Long delay with *The model is thinking…* | Reasoning model | `OLLAMA_THINK=false` |
| `UND_ERR_CONNECT_TIMEOUT` / "Can't connect to Google's Gemini API" | Network, VPN/proxy, or broken IPv6 | Start with `NODE_OPTIONS=--dns-result-order=ipv4first npm start` |
| "Gemini rate limit or quota reached" | Free-tier limits | Wait, or set `MAP_CONCURRENCY=1` |
| Popup shows "Couldn't reach the backend" | Backend not running, or a different port/address | `npm start` and keep the terminal open; check the address in the extension settings |
| "The model's answer didn't match the required format" | The model kept returning malformed JSON even after `VALIDATION_RETRIES` retries (usually a small local model) | Use a larger model, or raise `VALIDATION_RETRIES`; `LOG_STREAM=true` shows what it actually produced |
| Backend logs `client_disconnected` | The popup was closed (it closes whenever it loses focus) | Keep the popup open until done |
| Log shows `client_disconnected` **without** `"streamed":true`, or a `legacy_endpoint` line, and no `stage` lines; popup shows no version number | Chrome is still running an **old build of the extension**: Chrome does not pick up file changes by itself | Open `chrome://extensions`, click the **reload ↻** button on the extension (or Remove it and **Load unpacked** the `extension/` folder from this project again). The popup header must show **v1.1.0** or newer. |
| `npm run doctor` seems stuck after "Ollama is running…" | The first request after Ollama starts loads the model into memory (30–120 s on a laptop). The doctor now says so and shows a live timer | Wait; run `ollama ps` afterwards: the PROCESSOR column says GPU or CPU. For a quick, safe check of a slow machine the doctor skips the long full-summary test unless you run `npm run doctor -- --full` |
| Works in doctor, not after editing `.env` | Backend still running with old settings | Restart it |

## Permissions (and why)

| Permission | Why |
|---|---|
| `activeTab` | Read the current tab only after you open the popup. No always-on access to any site. |
| `scripting` | Inject `extractor.js` into that tab on demand. |
| `storage` | Save settings (speed, backend URL, token). Never article text or summaries. |
| host `localhost:8787` / `127.0.0.1:8787` | Call the default local backend. |
| optional hosts `https://*/*` | **Not granted at install.** Requested for one specific origin only if you set a remote backend. |

No content scripts are declared, so the extension does nothing on pages until you open the popup. There is no background service worker and no analytics.

## Key design choices

- **Extraction is local and heuristic.** The popup injects a small scoring extractor (paragraph scoring with link-density penalty, semantic-tag boost, noise-class filtering), which lets the reading time work with no network at all. Text leaves the browser only on **Summarize**.
- **The article text and the added context are separated in data, not just styling.** The model returns `overview/key_points` (article only) and `context[]` (outside knowledge) as different fields; the UI renders them in visually different cards with different badges.
- **Models can't mint links.** The prompt forbids URLs and the server strips any it finds. The model may only suggest a Wikipedia *title*; the backend verifies it through Wikipedia's API, skips disambiguation pages, and builds the URL itself. Items without a verified reference say so.
- **Uncertainty is first-class.** Each context item has `confidence` (high/medium/low) and an `uncertainty_note`; invalid values default to *low*. The server appends facts it knows (truncation %, chunk count, lookups disabled).
- **Long articles: bounded, then map-reduce.** Hard cap of 150k characters (keep the first 75% / last 25% of the budget, marked with an explicit omission note). Up to 40k characters → one call. Beyond that, paragraph-aligned chunks of ~20k characters (no overlap, which is what causes repetition) are read in parallel (max 3) into notes, then **one** reduce call merges notes into the summary and context, and the server de-duplicates context entities.
- **Structured output.** Gemini: the JSON Schema goes in `generationConfig.responseFormat` (with an automatic one-time fallback to the older `responseMimeType`/`responseJsonSchema` field names if the API rejects it). Ollama: the schema is passed as `format`. Anthropic: a forced tool call. Either way the response is schema-shaped JSON rather than parsed prose, and it is still clamped and type-checked afterwards (local models can still return empty or odd values).
- **Streaming** (see the section above): live, article-only summary; context only with the verified final result.
- **Provider-aware defaults.** The Gemini API key is sent in the `x-goog-api-key` header (never in a URL or log), with a token-free key/model check for `/health`; blocked prompts, truncated output and quota errors each get their own readable message.
- **Local-model realism (Ollama).** Smaller default sizes (12k-character single pass, 8k-character sections: a CPU-only machine may read only ~20 tokens/s and the model is silent while it reads), one request at a time (Ollama queues parallel requests), a 5-minute silence timeout (per gap, not per run), an explicit context window, a lower cap on analysed text (60k characters, to keep total time sane) and an automatic caveat in the results that a local model produced them.
- **Untrusted input everywhere.** Article text is wrapped in delimiters (closing tags inside it are neutralised) and the prompt tells the model to ignore instructions inside it. The popup renders only with `textContent` and accepts only `https:` links.
- **Backend defaults are conservative.** Loopback bind, no CORS headers (ordinary web pages can't read your local backend's responses), optional bearer token with constant-time compare (required if `HOST` is non-loopback), body-size limit, per-IP rate limit, request cancellation propagates to the model call, and request bodies are never logged.
- **Nothing is stored by default.** The popup keeps results in memory only; closing it discards them. The URL sent has its query string and fragment removed.

## Limitations

**Extraction**
- It is a heuristic, not a full Readability port. Unusual layouts, text inside `<div>`s without `<p>`, infinite-scroll feeds, forums and comment-heavy pages can produce partial or noisy text (the popup warns when confidence is low).
- Only the top frame is read: articles inside iframes, PDFs, and paywalled text that isn't in the DOM can't be extracted.
- Content loaded after you open the popup is missed (we re-extract at click time, which helps for most single-page apps).
- Word count uses `Intl.Segmenter`; the 220 wpm default is calibrated for English, so reading time for CJK and other languages is only a rough guide.

**Generated summary and context**
- Summaries can still omit or distort nuance, especially in very long articles where the middle is dropped or chunk summaries are merged. Small local models are weaker at this than hosted ones.
- Context comes from the model's general knowledge: it may be incomplete or out of date, and the model has no browsing. Small local models are more prone to confident-sounding mistakes here, so treat items without a verified reference with extra care. "Confidence" is self-reported by the model, not measured.
- A verified Wikipedia link shows that a page exists with that title, not that the model's explanation matches it. The popup shows Wikipedia's lead sentence next to the explanation so you can compare. Only English Wikipedia is consulted; non-English or niche subjects often get no reference.
- Prompt-injection defences reduce, but cannot eliminate, the chance that hostile page text influences the output.

**Streaming**
- Anthropic is not streamed in this project (its summary arrives in one piece). Gemini and Ollama stream. Ollama streaming was tested against a fake Ollama server that mimics its NDJSON format (including thinking tokens), not a real installation.
- The live preview is the model's unverified draft of the summary; it is replaced by the sanitised final result, so wording can differ slightly at the end.
- Closing the popup still cancels the request: streaming shows progress sooner but doesn't make the popup survive losing focus (a side panel would).
- Reverse proxies that buffer responses can delay events; the server sends `X-Accel-Buffering: no` for nginx-style proxies, other proxies may need buffering disabled for `/api/summarize/stream`.

**Operational**
- Rate limiting and the Wikipedia cache are in-memory (single instance). For multi-instance deployments use a shared store.
- With the `openai` provider the article text is sent to OpenAI, and with the default `gemini` provider **it is sent to Google**. Google's data-use terms differ between free and paid usage (see "Data logging and sharing" in the Gemini API docs), so check them before using the extension on private or sensitive pages. The same applies to `anthropic`. If that is a concern, use `LLM_PROVIDER=ollama`: article text then stays on your machine, and the only outbound calls are Wikipedia lookups, which send suggested page *titles* only (set `WIKIPEDIA_LOOKUP=false` to remove even that).
- Ollama has no auth of its own; keep it bound to localhost unless you trust your network. If you point `OLLAMA_BASE_URL` at another machine, that machine receives the text.

## Deploying beyond localhost

Put the backend behind HTTPS, set `HOST=0.0.0.0`, `EXTENSION_TOKEN=<long random string>` and `TRUST_PROXY=true` (if behind a proxy), then enter the `https://` address and token in the extension settings. The server refuses to start on a non-loopback host without a token.
