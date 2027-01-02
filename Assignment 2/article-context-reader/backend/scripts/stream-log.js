// npm run stream-log -- article.txt      (use "-" to read the article from stdin; no argument = built-in sample)
//
// Shows text arriving incrementally, exactly as the extension receives it: every stage change and every
// new piece of the summary, with a timestamp. Needs the backend running (npm start) in another terminal.
// Uses the port (and EXTENSION_TOKEN, if any) from backend/.env.

import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.js';
import { readLines } from '../src/stream.js';

const SAMPLE = `Starting in January, drivers entering Harborview's downtown core on weekdays will pay a daily fee of nine dollars, making it the first mid-sized city in the region to adopt congestion pricing. The city council approved the plan on Tuesday by a vote of seven to two, after nearly three years of studies and public hearings.

Supporters argue that the fee will cut traffic, improve air quality and raise money for buses. Harborview's planners modelled their approach on London, which introduced its congestion charge in 2003, and on Stockholm, which ran a trial in 2006.

Critics say the comparison is flawed because those cities have dense rail networks, while Harborview's buses run infrequently outside rush hour. The ordinance directs the first year of revenue toward bus service, protected bike lanes and a discount program, and the council will review the fee after eighteen months.`;

const quote = (s) => JSON.stringify(s.length > 64 ? `${s.slice(0, 61)}…` : s);
const stageText = (e) => ({
  reading: `reading section ${e.done}/${e.total}`,
  repairing: `answer failed validation, asking the model to fix it (attempt ${e.attempt} of ${e.of})`,
  retrying: 'AI service busy, retrying',
}[e.stage] ?? e.stage);

/** Turns stream events into human-readable lines, showing only what is NEW since the previous snapshot. */
export function createFormatter() {
  let overview = '';
  let points = [];
  return function format(event, atMs) {
    const t = `+${(atMs / 1000).toFixed(2)}s`.padEnd(8);
    switch (event.type) {
      case 'start': return [`${t} connected`];
      case 'progress': return [`${t} stage: ${stageText(event)}`];
      case 'summary': {
        const lines = [];
        const restarted = !event.overview.startsWith(overview) || event.keyPoints.length < points.length;
        if (restarted) {
          if (overview || points.length) lines.push(`${t} ↺ reset: an attempt restarted, earlier text discarded`);
          overview = ''; points = [];
        }
        if (event.overview.length > overview.length) {
          const add = event.overview.slice(overview.length);
          lines.push(`${t} overview      +${String(add.length).padStart(3)} chars ${quote(add)}  (total ${event.overview.length})`);
          overview = event.overview;
        }
        event.keyPoints.forEach((p, i) => {
          const prev = points[i] ?? '';
          if (p.length > prev.length && p.startsWith(prev)) {
            lines.push(`${t} key point ${String(i + 1).padEnd(2)}  +${String(p.length - prev.length).padStart(3)} chars ${quote(p.slice(prev.length))}`);
          }
          points[i] = p;
        });
        return lines;
      }
      case 'result':
        return [`${t} ✔ result: ${event.summary.keyPoints.length} key points, ${event.context.length} context item(s), validation retries ${event.meta.validationRetries}, model ${event.meta.model}`];
      case 'error': return [`${t} ✘ error: ${event.message}`];
      default: return []; // heartbeats
    }
  };
}

async function main() {
  try { process.loadEnvFile?.(fileURLToPath(new URL('../.env', import.meta.url))); } catch { /* no .env */ }
  const config = loadConfig();
  const arg = process.argv[2];
  const text = arg ? fs.readFileSync(arg === '-' ? 0 : arg, 'utf8') : SAMPLE;
  const url = `http://127.0.0.1:${config.port}/api/summarize/stream`;
  console.log(`POST ${url}  (${text.length} characters${arg ? '' : ', built-in sample'})\n`);

  const t0 = Date.now();
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(config.accessToken ? { authorization: `Bearer ${config.accessToken}` } : {}) },
      body: JSON.stringify({ title: 'stream-log', text }),
    });
  } catch {
    console.error(`Could not reach the backend on port ${config.port}. Start it first with:  npm start`);
    process.exit(1);
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    console.error(`HTTP ${res.status}: ${body?.error?.message ?? 'request failed'}`);
    process.exit(1);
  }

  const format = createFormatter();
  let updates = 0;
  for await (const line of readLines(res.body)) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === 'summary') updates++;
    for (const out of format(event, Date.now() - t0)) console.log(out);
  }
  console.log(`\n${updates} live summary update(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
