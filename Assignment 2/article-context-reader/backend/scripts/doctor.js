// npm run doctor
//
// Answers "why is it slow / timing out?" by running every layer of the real setup, timing each step,
// and saying which one is the problem. Uses your backend/.env exactly like `npm start` does.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig, validateConfig, configWarnings } from '../src/config.js';
import { createLlm, errorCode } from '../src/llm.js';
import { createApp } from '../src/app.js';
import { createWikipediaLookup } from '../src/references.js';
import { readLines } from '../src/stream.js';
import { FINAL_TOOL } from '../src/prompts.js';
import { validateFinalOutput } from '../src/validate.js';
import { describeIssues } from '../src/json-schema.js';

const envPath = fileURLToPath(new URL('../.env', import.meta.url));
let envLoaded = false;
try { process.loadEnvFile?.(envPath); envLoaded = true; } catch { /* no .env */ }

const config = loadConfig();
const fullRun = process.argv.includes('--full'); // npm run doctor -- --full
const hints = []; // collected "what to do" lines, printed at the end
let projectedTotalS; // Ollama only: estimated time for a complete summary at the single-pass limit
let failures = 0;

const sec = (ms) => `${(ms / 1000).toFixed(1)}s`;
const ok = (m) => console.log(`  ✔ ${m}`);
const warn = (m) => console.log(`  ! ${m}`);
const bad = (m) => { failures++; console.log(`  ✘ ${m}`); };
const section = (t) => console.log(`\n${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Live "…waiting 12s" line, so a slow step never looks like a hang. Returns a function that clears it. */
function ticker(label) {
  const started = Date.now();
  if (!process.stdout.isTTY) { console.log(`  … ${label} (this can take a while)`); return () => {}; }
  const draw = () => process.stdout.write(`\r  … ${label} ${Math.round((Date.now() - started) / 1000)}s   `);
  draw();
  const id = setInterval(draw, 1000);
  return () => { clearInterval(id); process.stdout.write(`\r${' '.repeat(78)}\r`); };
}

const SAMPLE_TITLE = 'Why Harborview is charging drivers to enter downtown';
const SAMPLE = `Starting in January, drivers entering Harborview's downtown core on weekdays will pay a daily fee of nine dollars, making it the first mid-sized city in the region to adopt congestion pricing. The city council approved the plan on Tuesday by a vote of seven to two, after nearly three years of studies and public hearings.

Supporters argue that the fee will cut traffic, improve air quality and raise money for buses. Harborview's planners modelled their approach on London, which introduced its congestion charge in 2003, and on Stockholm, which ran a trial in 2006.

Critics say the comparison is flawed because those cities have dense rail networks, while Harborview's buses run infrequently outside rush hour. The ordinance directs the first year of revenue toward bus service, protected bike lanes and a discount program, and the council will review the fee after eighteen months.`;

console.log('Article Context Reader: doctor');

// ---------------------------------------------------------------- 1. environment
section('1. Environment');
const [major, minor] = process.versions.node.split('.').map(Number);
(major > 20 || (major === 20 && minor >= 12)) ? ok(`Node ${process.versions.node}`) : bad(`Node ${process.versions.node} is too old: need 20.12 or newer`);
envLoaded ? ok('backend/.env found and loaded') : warn('no backend/.env: using environment variables and defaults');
const modelName = { gemini: config.geminiModel, openai: config.openaiModel, ollama: config.ollamaModel, anthropic: config.model, mock: 'mock' }[config.provider];
ok(`provider: ${config.provider} (${modelName}); model silence limit ${sec(config.llmTimeoutMs)}; single-pass ${config.singlePassChars} chars; sections ${config.chunkChars} chars`);
const problems = validateConfig(config);
if (problems.length) {
  problems.forEach((p) => bad(p));
  console.log('\nFix the configuration problems above first, then run this again.');
  process.exit(1);
}
ok('configuration is valid');
for (const w of configWarnings(config)) { warn(w); hints.push(w); }

// ---------------------------------------------------------------- 2. the model provider
section(`2. Model provider: ${config.provider}`);
const llm = createLlm(config);
let providerOk = true;

function networkAdvice(err) {
  const code = errorCode(err);
  if (['UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN'].includes(code)) {
    hints.push(`The connection to ${config.provider === 'gemini' ? 'Google' : 'the provider'} timed out (${code}). Check your internet, VPN or proxy. If your network has IPv6 problems, start the backend with NODE_OPTIONS=--dns-result-order=ipv4first.`);
  }
}

if (config.provider === 'ollama') {
  providerOk = await probeOllama();
} else if (config.provider === 'mock') {
  ok('mock provider needs no model');
} else {
  // gemini / anthropic: cheap check first (gemini only), then a tiny real streamed generation.
  if (typeof llm.check === 'function') {
    const t = Date.now();
    const check = await llm.check();
    if (check.ok) {
      ok(`API key and model accepted (${sec(Date.now() - t)})`);
      if (check.warning) { warn(check.warning); hints.push(check.warning); }
    }
    else { bad(check.message); providerOk = false; hints.push(check.message); }
  }
  if (providerOk) {
    const t = Date.now();
    let firstText = 0;
    try {
      const out = await llm.callTool({
        system: 'Summarize the article in the requested format.', user: `<article>\n${SAMPLE}\n</article>`, tool: FINAL_TOOL,
        onText: (txt) => { if (txt && !firstText) firstText = Date.now() - t; },
      });
      ok(`generated a streamed summary: first text after ${sec(firstText || Date.now() - t)}, finished after ${sec(Date.now() - t)}`);
      const v = validateFinalOutput(out);
      if (v.errors.length) { warn(`the answer did NOT match the required schema: ${describeIssues(v.errors, 3).join('; ')}`); hints.push('This model returned an answer in the wrong format. The backend retries with feedback (VALIDATION_RETRIES), but a larger or newer model avoids the extra calls.'); }
      else ok('the answer passed schema validation');
      if (firstText > 20_000) { warn('first text took over 20 s for a tiny article. That is unusually slow.'); hints.push('The model took a very long time to start even for a tiny article. Try again; if it persists, check the provider status page and your connection.'); }
    } catch (err) {
      providerOk = false;
      bad(`generation failed: ${err.publicMessage || err.message}`);
      console.log(`      detail: ${err.message}`);
      networkAdvice(err);
      if (err.publicMessage) hints.push(err.publicMessage);
    }
  }
}

/** Ollama: time the load, the prompt processing and the generation, using Ollama's own statistics. */
async function probeOllama() {
  const base = config.ollamaBaseUrl;
  let t = Date.now();
  const check = await llm.check();
  if (!check.ok) { bad(check.message); hints.push(check.message); return false; }
  ok(`Ollama is running at ${base} and "${config.ollamaModel}" is installed (${sec(Date.now() - t)})`);

  console.log('  … sending a small test request. The first one after Ollama starts must load the model into memory,');
  console.log('    which can take 30 to 120 seconds on a laptop. Press Ctrl+C only if it is still silent after ~5 minutes.');
  t = Date.now();
  let firstLine = 0; let firstText = 0; let text = ''; let stats = null; let thinking = false;
  const stop = ticker('waiting for the model');
  try {
    const res = await fetch(`${base}/api/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10 * 60_000),
      body: JSON.stringify({
        model: config.ollamaModel, stream: true, keep_alive: '10m', format: FINAL_TOOL.input_schema,
        ...(config.ollamaThink === undefined ? {} : { think: config.ollamaThink }),
        messages: [
          { role: 'system', content: 'Summarize the article. Reply with ONLY one JSON object that follows the provided schema.' },
          { role: 'user', content: `<article>\n${SAMPLE}\n</article>` },
        ],
        // Only ~60 tokens: enough to measure speed without waiting for a whole summary on a slow machine.
        options: { num_ctx: config.ollamaNumCtx, num_predict: 60 },
      }),
    });
    if (!res.ok) { stop(); bad(`Ollama answered ${res.status}: ${(await res.text()).slice(0, 200)}`); return false; }
    for await (const line of readLines(res.body)) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line);
      if (!firstLine) firstLine = Date.now() - t;
      if (obj.message?.thinking) thinking = true;
      if (obj.message?.content) { if (!firstText) firstText = Date.now() - t; text += obj.message.content; }
      if (obj.done) stats = obj;
    }
  } catch (err) {
    stop();
    bad(`generation failed: ${err.name}: ${err.message}`);
    return false;
  }
  stop();

  ok(`small test request: first output after ${sec(firstLine)}, first text after ${sec(firstText)}, 60 tokens done after ${sec(Date.now() - t)}`);
  if (firstLine > 45_000) hints.push(`Ollama needed ${sec(firstLine)} to load the model and start. Only the first request after Ollama (re)loads it pays this. Run "ollama ps" to check whether it runs on the GPU or the CPU (the PROCESSOR column).`);
  if (thinking) warn('this model "thinks" before answering (reasoning model). That delays the first text; OLLAMA_THINK=false can switch it off.');
  if (!text.trim().startsWith('{')) warn('the reply did not look like JSON. Small models sometimes struggle with structured output; try a larger one.');

  if (stats?.prompt_eval_count && stats?.prompt_eval_duration) {
    const promptTps = stats.prompt_eval_count / (stats.prompt_eval_duration / 1e9);
    const genTps = stats.eval_count && stats.eval_duration ? stats.eval_count / (stats.eval_duration / 1e9) : null;
    const loadS = (stats.load_duration || 0) / 1e9;
    ok(`speed: reads ${promptTps.toFixed(0)} tokens/s, writes ${genTps ? genTps.toFixed(1) : '?'} tokens/s, model load ${sec(loadS * 1000)}`);

    // What a full-size article will cost on THIS machine.
    const articleTokens = config.singlePassChars / 3.5;
    const firstTokenS = loadS + articleTokens / promptTps;
    const writeS = genTps ? 700 / genTps : null; // a typical summary + context is ~700 tokens
    projectedTotalS = firstTokenS + (writeS ?? 0);
    ok(`projection for an article at the single-pass limit (~${Math.round(articleTokens)} tokens): first text after ~${sec(firstTokenS * 1000)}${writeS ? `, finished after ~${sec((firstTokenS + writeS) * 1000)}` : ''}`);
    if (firstTokenS * 1000 > config.llmTimeoutMs * 0.6) {
      warn(`reading a long article takes ~${sec(firstTokenS * 1000)} before any text appears. That is close to the ${sec(config.llmTimeoutMs)} silence limit.`);
      hints.push(`Your machine reads only ~${promptTps.toFixed(0)} tokens/s, so a long article takes ~${sec(firstTokenS * 1000)} to start. In backend/.env lower SINGLE_PASS_CHARS (try ${Math.round(config.singlePassChars / 2)}) and CHUNK_CHARS (try ${Math.round(config.chunkChars / 2)}), use a smaller model, use a GPU build of Ollama, or raise LLM_TIMEOUT_MS.`);
    }
    if (genTps && genTps < 5) {
      warn(`writing at ${genTps.toFixed(1)} tokens/s is slow: a summary will take ~${sec(writeS * 1000)} to write.`);
      hints.push(`Generation is slow (${genTps.toFixed(1)} tokens/s). A smaller model (e.g. a 3B–4B one) or a GPU will help most. ${thinking ? 'OLLAMA_THINK=false also removes the thinking time.' : ''}`.trim());
    }
    if (loadS > 20) hints.push(`Loading the model took ${sec(loadS * 1000)}. Only the first request after Ollama (re)loads it pays this; keep_alive is set to 10 minutes.`);
  } else {
    warn("Ollama didn't report speed statistics, so the projection is skipped.");
  }
  return true;
}

// ---------------------------------------------------------------- 3. Wikipedia
section('3. References (Wikipedia lookup)');
let lookup = null;
if (!config.wikipediaLookup) {
  ok('switched off (WIKIPEDIA_LOOKUP=false): no outbound call, all context will be marked unverified');
} else {
  const t = Date.now();
  lookup = createWikipediaLookup();
  const ref = await lookup('Congestion pricing');
  if (ref) ok(`Wikipedia reachable (${sec(Date.now() - t)})`);
  else {
    warn(`Wikipedia was not reachable within 4 s (${sec(Date.now() - t)}). Summaries still work; references will show as unverified.`);
    hints.push('Wikipedia lookups failed. This only affects reference links, not summaries. Set WIKIPEDIA_LOOKUP=false to skip the attempt.');
  }
}

// ---------------------------------------------------------------- 4. the whole pipeline, as the popup uses it
section('4. Full pipeline (same code path as the popup)');
if (!providerOk) {
  warn('skipped, because the model provider check above failed');
} else if (config.provider === 'ollama' && !fullRun && !(projectedTotalS < 60)) {
  warn(`skipped: on this machine a complete summary would take ${projectedTotalS ? `about ${sec(projectedTotalS * 1000)}` : 'a while'}. Run "npm run doctor -- --full" to try one anyway.`);
} else {
  const app = createApp({ config, llm, lookup, log: () => {} });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const t0 = Date.now();
  const timeline = [];
  let summaries = 0; let firstSummary = 0; let lastSummary = 0; let resultAt = 0; let errorEvent = null; let retries = 0;
  try {
    const headers = { 'content-type': 'application/json', ...(config.accessToken ? { authorization: `Bearer ${config.accessToken}` } : {}) };
    const res = await fetch(`http://127.0.0.1:${app.address().port}/api/summarize/stream`, { method: 'POST', headers, body: JSON.stringify({ title: SAMPLE_TITLE, text: SAMPLE }) });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    for await (const line of readLines(res.body)) {
      if (!line.trim()) continue;
      const e = JSON.parse(line); const at = Date.now() - t0;
      if (e.type === 'summary') { summaries++; if (e.overview && !firstSummary) firstSummary = at; lastSummary = at; }
      else if (e.type === 'result') { resultAt = at; retries = e.meta?.validationRetries ?? 0; }
      else if (e.type === 'error') errorEvent = e;
      else if (e.type === 'progress') timeline.push(`+${sec(at)} ${e.stage}`);
    }
    if (errorEvent) { bad(`the request failed: ${errorEvent.message}`); hints.push(errorEvent.message); }
    else if (resultAt) {
      ok(`summary returned after ${sec(resultAt)}: ${timeline.join(' → ')}`);
      ok(`streaming: ${summaries} live updates (first text +${sec(firstSummary)}, last +${sec(lastSummary)}), final result +${sec(resultAt)}`);
      ok(retries === 0 ? 'validation: every model answer passed on the first try' : `validation: ${retries} answer(s) failed validation and were retried`);
      if (retries > 0) hints.push('Some model answers failed validation and had to be retried. A larger or newer model usually avoids this.');
      if (summaries < 3 && config.provider !== 'anthropic') warn('very few live updates arrived, so the summary will appear almost all at once.');
    } else bad('the stream ended without a result');
  } catch (err) {
    bad(`pipeline failed: ${err.message}`);
  } finally {
    await new Promise((r) => { app.closeAllConnections?.(); app.close(r); });
  }
}

// ---------------------------------------------------------------- 5. is YOUR backend reachable like the extension reaches it?
section(`5. Your running backend (port ${config.port})`);
const authHeader = config.accessToken ? { authorization: `Bearer ${config.accessToken}` } : {};
let reachable = false;
for (const host of ['localhost', '127.0.0.1']) {
  try {
    const t = Date.now();
    const res = await fetch(`http://${host}:${config.port}/health`, { headers: authHeader, signal: AbortSignal.timeout(2500) });
    if (res.status === 401) { warn(`http://${host}:${config.port} answered 401: the access token differs from the extension's setting`); reachable = true; continue; }
    const info = await res.json();
    reachable = true;
    ok(`http://${host}:${config.port} answers in ${sec(Date.now() - t)} (provider ${info.provider}, model ${info.model}${info.llm && !info.llm.ok ? `; MODEL PROBLEM: ${info.llm.message}` : ''})`);
    if (info.llm && !info.llm.ok) hints.push(info.llm.message);
    if (info.provider !== config.provider) { warn(`the running backend uses "${info.provider}" but backend/.env says "${config.provider}": restart it (npm start) to pick up .env changes`); hints.push('Restart the backend: it is still running with older settings.'); }
  } catch {
    warn(`nothing answered at http://${host}:${config.port}`);
  }
}
if (!reachable) {
  warn('no backend is running on this port. Start it with:  npm start');
  hints.push(`Start the backend with "npm start" (and keep that terminal open). The extension's backend address must match port ${config.port}.`);
}

// ---------------------------------------------------------------- verdict
console.log('\n' + '─'.repeat(60));
if (!failures && !hints.length) {
  console.log('Everything checks out. If the popup still fails, open it, right-click → Inspect popup → Console, and send me the red error plus the backend\'s log lines.');
} else {
  console.log(failures ? 'Problems found. Most likely causes and fixes:' : 'Works, with things worth knowing:');
  [...new Set(hints)].forEach((h, i) => console.log(`  ${i + 1}. ${h}`));
}
process.exit(failures ? 1 : 0);
