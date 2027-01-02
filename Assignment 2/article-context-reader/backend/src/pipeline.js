// The summarisation pipeline.
//   short article → one model call
//   long article  → MAP: notes per section (bounded concurrency)  →  REDUCE: one call that merges the notes
//
// EVERY model answer is validated against its JSON Schema (schemas.js) the moment it arrives:
//   valid                → continue
//   hard errors          → call the model again, telling it exactly what was wrong (up to VALIDATION_RETRIES)
//   still invalid        → fail with a clear error (never pass a malformed answer on)
//   soft issues (too long, missing uncertainty note) → log a warning; the sanitiser clamps/fills
// Then: sanitise → de-duplicate context → attach verified references → add honest caveats → and finally
// the assembled RESULT is validated against RESULT_SCHEMA before it leaves the backend.
//
// Events (if onEvent is given), all JSON-serialisable:
//   {type:'progress', stage:'reading', done, total}                     section notes finished (long articles)
//   {type:'progress', stage:'waiting'|'thinking'|'writing'|'retrying'}  state of the final summary call
//   {type:'progress', stage:'repairing', attempt, of}                   an answer failed validation; asking again
//   {type:'summary', overview, keyPoints}                               cumulative snapshot of the summary so far
//   {type:'progress', stage:'checking'}                                 verifying reference links
// Only article-sourced fields are streamed. Context appears only in the final, reference-checked result.
//
// onTextChunk({delta, total, reset}) reports each piece of raw model text as it arrives (used for logging).

import { prepareText, splitIntoChunks, mapWithConcurrency } from './chunking.js';
import {
  FINAL_SYSTEM, NOTES_SYSTEM, FINAL_TOOL, NOTES_TOOL,
  buildSinglePassMessage, buildChunkMessage, buildReduceMessage,
} from './prompts.js';
import { sanitizeFinal, sanitizeNotes, dedupeContext, validateFinalOutput, validateNotesOutput } from './validate.js';
import { validateSchema, describeIssues, buildValidationFeedback } from './json-schema.js';
import { RESULT_SCHEMA } from './schemas.js';
import { attachReferences } from './references.js';
import { partialSummaryView } from './partial-json.js';
import { UpstreamError } from './errors.js';

const SUMMARY_EMIT_INTERVAL_MS = 60;

function makeSummaryStreamer(emit, now = Date.now) {
  let text = '';
  let lastEmit = 0;
  let lastKey = '';
  const push = () => {
    const view = partialSummaryView(text);
    const key = JSON.stringify(view);
    if (key === lastKey) return;
    lastKey = key;
    emit({ type: 'summary', ...view });
  };
  return {
    onText(full) {
      text = full;
      if (!full) { lastEmit = 0; return push(); } // an attempt (re)started: clear what was shown
      const t = now();
      if (t - lastEmit >= SUMMARY_EMIT_INTERVAL_MS) { lastEmit = t; push(); }
    },
    // Flush the final snapshot. Passing the finished answer covers providers that cannot stream
    // (they never called onText) and any snapshot dropped by throttling.
    finish(finalAnswer) {
      if (finalAnswer && typeof finalAnswer === 'object') text = JSON.stringify(finalAnswer);
      push();
    },
  };
}

/**
 * Call the model, validate the answer, and retry with feedback if it is invalid.
 * `counter.retries` accumulates the extra calls made across the whole request.
 */
async function callValidated({ label, llm, system, user, tool, validate, signal, onText, onStage, onRepair, config, log, emit, counter }) {
  const maxAttempts = config.validationRetries + 1;
  let feedback = '';
  for (let attempt = 1; ; attempt++) {
    const raw = await llm.callTool({ system, user: feedback ? `${user}\n\n${feedback}` : user, tool, signal, onText, onStage });
    const { value, errors, warnings } = validate(raw);

    if (warnings.length) log?.('validation_warnings', { call: label, attempt, issues: describeIssues(warnings) });
    if (errors.length === 0) return value;

    log?.('validation_failed', { call: label, attempt, of: maxAttempts, issues: describeIssues(errors) });
    if (attempt >= maxAttempts) {
      const where = [...new Set(errors.map((e) => e.path.replace(/\[\d+\]/g, '[]')))].slice(0, 3).join(', ');
      throw new UpstreamError(`${label} answer failed validation after ${attempt} attempt(s): ${describeIssues(errors, 4).join('; ')}`, {
        publicMessage: `The model's answer didn't match the required format after ${attempt} attempt${attempt === 1 ? '' : 's'} (${where}). Try again, or use a more capable model.`,
      });
    }
    counter.retries++;
    const info = { attempt: attempt + 1, of: maxAttempts };
    if (onRepair) onRepair(info); else emit({ type: 'progress', stage: 'repairing', ...info });
    feedback = buildValidationFeedback(errors); // rule + path only: never the article-derived values
  }
}

export async function summarizeArticle(input, { llm, lookup = null, config, signal, onEvent, onTextChunk, log }) {
  const emit = (event) => { try { onEvent?.(event); } catch { /* a broken listener must not break summarising */ } };
  const streamer = onEvent ? makeSummaryStreamer(emit) : null;
  const counter = { retries: 0 };
  const common = { llm, signal, config, log, emit, counter };

  // The final call is the only one whose output is shown live. Stages the UI can show for it:
  //   waiting  (request sent: model loading / reading the article)  →  thinking (reasoning models only)
  //   →  writing (first text has arrived).  A retry returns to "waiting".
  const callFinal = async (user) => {
    let stage = '';
    let repair = null; // set while a rejected answer is being re-requested
    // Providers signal "attempt starting" immediately (stage "waiting"). During a repair that must not replace the
    // "asking the model to fix it" status in the same instant, so it stays until the new answer starts arriving.
    const setStage = (next) => {
      const label = next === 'waiting' && repair ? 'repairing' : next;
      const key = label === 'repairing' ? `repairing:${repair.attempt}` : label;
      if (key === stage) return;
      stage = key;
      emit(label === 'repairing' ? { type: 'progress', stage: 'repairing', ...repair } : { type: 'progress', stage: label });
    };
    setStage('waiting');
    let seen = 0;
    const onText = (streamer || onTextChunk) ? (full) => {
      if (onTextChunk) {
        // Providers signal "an attempt (re)started" with empty text. That is only a reset worth reporting
        // if text from the previous attempt had already arrived.
        if (full) onTextChunk({ delta: full.slice(seen), total: full.length });
        else if (seen > 0) onTextChunk({ reset: true, delta: '', total: 0 });
        seen = full.length;
      }
      if (!streamer) return;
      if (!full) { setStage('waiting'); return streamer.onText(full); }
      setStage('writing');
      streamer.onText(full);
    } : undefined;
    const value = await callValidated({ ...common, label: 'summary', system: FINAL_SYSTEM, user, tool: FINAL_TOOL, validate: validateFinalOutput, onText, onStage: setStage, onRepair: (info) => { repair = info; setStage('repairing'); } });
    streamer?.finish(value);
    return value;
  };

  const meta = { title: input.title, url: input.url, lang: input.lang, publishedTime: input.publishedTime };
  const prepared = prepareText(input.text, config.maxArticleChars);

  let answer;
  let chunkCount = 1;

  if (prepared.text.length <= config.singlePassChars) {
    answer = await callFinal(buildSinglePassMessage(meta, prepared.text));
  } else {
    const chunks = splitIntoChunks(prepared.text, config.chunkChars);
    chunkCount = chunks.length;

    // MAP: each section is read independently, so sections cannot repeat each other.
    let sectionsDone = 0;
    emit({ type: 'progress', stage: 'reading', done: 0, total: chunks.length });
    const partials = await mapWithConcurrency(chunks, config.mapConcurrency, async (chunk, i) => {
      let repairing = false; // this section's answer was rejected: keep showing that until its retry produces text
      const value = await callValidated({
        ...common,
        label: `section ${i + 1}/${chunks.length}`,
        system: NOTES_SYSTEM,
        user: buildChunkMessage(meta, chunk, i, chunks.length),
        tool: NOTES_TOOL,
        validate: validateNotesOutput,
        // Nothing is shown from these calls, but asking for a stream makes the provider apply its
        // timeout to SILENCE rather than total time: a slow model reading a long section is fine.
        // An empty text means "an attempt (re)started": show the normal reading status again.
        onText: (full) => { if (full === '' && !repairing) emit({ type: 'progress', stage: 'reading', done: sectionsDone, total: chunks.length }); },
        onStage: (stage) => { if (stage === 'retrying') emit({ type: 'progress', stage: 'retrying' }); },
        onRepair: (info) => { repairing = true; emit({ type: 'progress', stage: 'repairing', ...info }); },
      });
      emit({ type: 'progress', stage: 'reading', done: ++sectionsDone, total: chunks.length });
      return sanitizeNotes(value);
    });

    // REDUCE: a single call sees all the notes at once, so it can merge overlaps.
    answer = await callFinal(buildReduceMessage(meta, partials));
  }

  const final = sanitizeFinal(answer);
  if (lookup) emit({ type: 'progress', stage: 'checking' });
  const { items: context, checked } = await attachReferences(dedupeContext(final.context), lookup);

  // Caveats the *server* knows to be true, added after the model's own.
  const notes = [];
  if (prepared.truncated) {
    const dropped = Math.round(100 * (1 - prepared.keptChars / prepared.originalChars));
    notes.push(`This article is very long. About ${dropped}% of the text (from the middle) was not analysed, so the summary may miss material from it.`);
  }
  if (chunkCount > 1) {
    notes.push(`The article was read in ${chunkCount} sections and the results were merged, so small details may be lost.`);
  }
  if (llm.fallbackModel && llm.model === llm.fallbackModel) {
    notes.push(`The main model (${llm.primaryModel}) was overloaded, so this summary was written by the backup model (${llm.fallbackModel}).`);
  }
  if (llm.provider === 'ollama') {
    notes.push(`Generated by a local model (${llm.model}). Smaller local models miss details and get background wrong more often, so check the context items.`);
  }
  if (!checked) {
    notes.push('Reference lookup is switched off on this backend, so all context above is unverified.');
  }

  const result = {
    summary: { overview: final.overview, keyPoints: final.keyPoints },
    context,
    caveats: [...final.caveats, ...notes],
    meta: {
      model: llm.model,
      chunks: chunkCount,
      truncated: prepared.truncated,
      charsReceived: prepared.originalChars,
      charsAnalysed: prepared.keptChars,
      referencesChecked: checked,
      validationRetries: counter.retries,
    },
  };

  // Last line of defence: what we return must match the published contract (GET /api/schema).
  const check = validateSchema(result, RESULT_SCHEMA);
  if (check.warnings.length) log?.('result_warnings', { issues: describeIssues(check.warnings) });
  if (check.errors.length) {
    log?.('result_invalid', { issues: describeIssues(check.errors) });
    throw new Error(`Internal error: the result does not match RESULT_SCHEMA (${describeIssues(check.errors, 3).join('; ')})`);
  }
  return result;
}
